import 'reflect-metadata';
import { Controller, Get, INestApplication, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Throttle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as fs from 'fs';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { THROTTLER_NAMES, resolveTrustProxy, throttlerOptions } from './rate-limit.config';

jest.setTimeout(30_000);

describe('throttlerOptions', () => {
  it('keeps the previous limits by default (short 10/s, long 100/min)', () => {
    expect(throttlerOptions({})).toEqual([
      { name: 'short', ttl: 1000, limit: 10 },
      { name: 'long', ttl: 60_000, limit: 100 },
    ]);
  });

  it('reads RATE_LIMIT_TTL (seconds) and RATE_LIMIT_MAX for the long throttler', () => {
    expect(throttlerOptions({ RATE_LIMIT_TTL: '120', RATE_LIMIT_MAX: '600' })).toContainEqual({
      name: 'long',
      ttl: 120_000,
      limit: 600,
    });
  });

  it.each([['0'], ['-1'], ['abc'], ['1.5'], ['99999999']])('ignores an invalid value %p', (bad) => {
    expect(throttlerOptions({ RATE_LIMIT_TTL: bad, RATE_LIMIT_MAX: bad })).toContainEqual({
      name: 'long',
      ttl: 60_000,
      limit: 100,
    });
  });
});

describe('resolveTrustProxy', () => {
  it.each([
    [{}, false],
    [{ RENDER: 'true' }, 1],
    [{ TRUST_PROXY: '2' }, 2],
    [{ TRUST_PROXY: ' 1 ' }, 1],
    [{ TRUST_PROXY: '0', RENDER: 'true' }, false],
    [{ TRUST_PROXY: 'false', RENDER: 'true' }, false],
    [{ TRUST_PROXY: 'FALSE' }, false],
    [{ TRUST_PROXY: '2', RENDER: 'true' }, 2],
  ] as Array<[NodeJS.ProcessEnv, number | false]>)('%p -> %p', (env, expected) => {
    const setting = resolveTrustProxy(env);
    expect(setting.value).toBe(expected);
    expect(setting.warning).toBeUndefined();
  });

  it.each([['true'], ['6'], ['-1'], ['loopback'], ['10.0.0.0/8']])(
    'refuses TRUST_PROXY=%p (would let clients choose their address) and keeps the default',
    (bad) => {
      expect(resolveTrustProxy({ TRUST_PROXY: bad })).toMatchObject({ value: false, warning: expect.any(String) });
      expect(resolveTrustProxy({ TRUST_PROXY: bad, RENDER: 'true' })).toMatchObject({ value: 1, warning: expect.any(String) });
    },
  );
});

describe('@Throttle overrides name a configured throttler', () => {
  // @nestjs/throttler silently ignores overrides for names that are not configured: the end-user
  // sign-in routes used `default` and so had no stricter limit.
  const srcRoot = path.resolve(__dirname, '../..');
  const controllerFiles = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return controllerFiles(full);
      return e.name.endsWith('.controller.ts') ? [full] : [];
    });

  it('finds the controllers', () => {
    expect(controllerFiles(srcRoot).length).toBeGreaterThanOrEqual(10);
  });

  it('every @Throttle in every controller uses short or long', () => {
    const offenders: string[] = [];
    let overrides = 0;
    for (const file of controllerFiles(srcRoot)) {
      const mod = require(file);
      for (const exported of Object.values(mod)) {
        if (typeof exported !== 'function') continue;
        const targets: Array<[string, object]> = [[exported.name, exported]];
        for (const key of Object.getOwnPropertyNames(exported.prototype ?? {})) {
          const member = (exported.prototype as any)[key];
          if (key !== 'constructor' && typeof member === 'function') targets.push([`${exported.name}.${key}`, member]);
        }
        for (const [label, target] of targets) {
          for (const metaKey of Reflect.getMetadataKeys(target) as unknown[]) {
            if (typeof metaKey !== 'string' || !metaKey.startsWith('THROTTLER:LIMIT')) continue;
            overrides += 1;
            const name = metaKey.slice('THROTTLER:LIMIT'.length);
            if (!(THROTTLER_NAMES as readonly string[]).includes(name)) offenders.push(`${label} uses "${name}"`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
    expect(overrides).toBeGreaterThanOrEqual(11); // 5 platform sign-in routes + 6 end-user sign-in routes
  });

  it('the end-user sign-in routes have their stricter per-minute limits', () => {
    const { AppAuthController } = require('../../app-auth/app-auth.controller');
    const limits: Record<string, number> = {};
    for (const key of Object.getOwnPropertyNames(AppAuthController.prototype)) {
      const limit = Reflect.getMetadata('THROTTLER:LIMITshort', AppAuthController.prototype[key]);
      if (limit !== undefined) limits[key] = limit;
    }
    expect(limits).toEqual({
      register: 10,
      login: 15,
      sendMagicLink: 5,
      verifyMagicLink: 15,
      verifyMfaChallenge: 15,
      requestPasswordReset: 5,
    });
  });
});

@Controller('t')
class ProbeController {
  @Get('ip')
  ip(): string {
    return 'ok';
  }

  @Post('login')
  @Throttle({ short: { limit: 2, ttl: 60_000 } })
  login(): string {
    return 'ok';
  }
}

describe('rate limiting per client over HTTP', () => {
  async function start(trustProxy: number | false) {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(throttlerOptions({}))],
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', trustProxy);
    let lastIp = '';
    app.use((req: any, _res: any, next: () => void) => {
      lastIp = req.ip;
      next();
    });
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const send = async (pathName: string, xff?: string) => {
      const res = await fetch(`${base}${pathName}`, {
        method: pathName.endsWith('login') ? 'POST' : 'GET',
        headers: xff ? { 'x-forwarded-for': xff } : {},
      });
      return { status: res.status, ip: lastIp };
    };
    return { app, send };
  }

  let app: INestApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('with one trusted hop, each client has its own counter and cannot pick its address', async () => {
    const s = await start(1);
    app = s.app;
    // the proxy (here: the test client on 127.0.0.1) appends the real client address
    expect(await s.send('/t/ip', '203.0.113.1')).toEqual({ status: 200, ip: '203.0.113.1' });
    expect((await s.send('/t/login', '203.0.113.1')).status).toBe(201);
    expect((await s.send('/t/login', '203.0.113.1')).status).toBe(201);
    expect((await s.send('/t/login', '203.0.113.1')).status).toBe(429);
    // another client is not affected
    expect((await s.send('/t/login', '203.0.113.2')).status).toBe(201);
    // a client that sends its own X-Forwarded-For only adds an entry on the left: still counted as itself
    expect(await s.send('/t/login', '198.51.100.7, 203.0.113.1')).toEqual({ status: 429, ip: '203.0.113.1' });
  });

  it('without trust proxy every request behind a proxy shares one counter (the problem on Render)', async () => {
    const s = await start(false);
    app = s.app;
    expect((await s.send('/t/login', '203.0.113.1')).status).toBe(201);
    expect((await s.send('/t/login', '203.0.113.2')).status).toBe(201);
    const third = await s.send('/t/login', '203.0.113.3');
    expect(third.status).toBe(429);
    expect(third.ip).toBe('127.0.0.1');
  });
});
