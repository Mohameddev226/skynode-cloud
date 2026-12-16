import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiGatewayService } from '../api-gateway.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { ProjectConnectionManager } from '../../database-studio/project-connection.manager';
import type { ResolvedApiContext } from '../guards/tenant-api.guard';
import { pgErrorToHttpException } from './pg-error.util';

const pgError = (code: string, message: string, detail?: string) =>
  Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

describe('pgErrorToHttpException', () => {
  it.each([
    ['42703', 'column "nocol" does not exist', BadRequestException],
    ['42883', 'operator does not exist: text > integer', BadRequestException],
    ['42804', 'column "n" is of type integer but expression is of type boolean', BadRequestException],
    ['22P02', 'invalid input syntax for type integer: "abc"', BadRequestException],
    ['22003', 'value "99999999999" is out of range for type integer', BadRequestException],
    ['22007', 'invalid input syntax for type timestamp: "yesterday-ish"', BadRequestException],
    ['22001', 'value too long for type character varying(5)', BadRequestException],
    ['2201B', 'invalid regular expression: brackets [] not balanced', BadRequestException],
    ['23502', 'null value in column "title" violates not-null constraint', BadRequestException],
    ['23503', 'insert or update violates foreign key constraint', BadRequestException],
    ['23514', 'new row violates check constraint', BadRequestException],
    ['23505', 'duplicate key value violates unique constraint', ConflictException],
    ['23P01', 'conflicting key value violates exclusion constraint', ConflictException],
    ['42501', 'permission denied for table todos', ForbiddenException],
    ['42P01', 'relation "public.nope" does not exist', NotFoundException],
    ['57014', 'canceling statement due to statement timeout', GatewayTimeoutException],
  ])('maps PostgreSQL %s to %p', (code, message, expected) => {
    expect(pgErrorToHttpException(pgError(code, message))).toBeInstanceOf(expected);
  });

  it('answers client mistakes with the PostgreSQL message (detail first when present)', () => {
    const plain = pgErrorToHttpException(pgError('42703', 'column "nocol" does not exist')) as HttpException;
    expect(plain.getStatus()).toBe(400);
    expect(plain.message).toBe('column "nocol" does not exist');

    const withDetail = pgErrorToHttpException(
      pgError('23503', 'insert or update violates foreign key constraint', 'Key (station_id)=(x) is not present.'),
    ) as HttpException;
    expect(withDetail.message).toBe('Key (station_id)=(x) is not present.');
  });

  it('does not reveal the timeout message details', () => {
    const timeout = pgErrorToHttpException(pgError('57014', 'canceling statement due to statement timeout')) as HttpException;
    expect(timeout.getStatus()).toBe(504);
    expect(JSON.stringify(timeout.getResponse())).not.toMatch(/canceling statement/);
  });

  it.each([
    ['XX000', 'internal error'],
    ['53300', 'too many connections for role'],
    ['08006', 'connection failure'],
    ['42601', 'syntax error at or near "FROM"'],
  ])('leaves server-side errors (%s) unchanged so they stay a 500 without details', (code, message) => {
    const err = pgError(code, message);
    expect(pgErrorToHttpException(err)).toBe(err);
  });

  it('passes HTTP exceptions and errors without a code through unchanged', () => {
    const unavailable = new ServiceUnavailableException('PROJECT_DATABASE_UNAVAILABLE');
    expect(pgErrorToHttpException(unavailable)).toBe(unavailable);
    const plain = new Error('boom');
    expect(pgErrorToHttpException(plain)).toBe(plain);
    expect(pgErrorToHttpException(undefined)).toBeUndefined();
  });
});

describe('REST API answers 4xx for unknown columns (audit checks E3/E4)', () => {
  const ctx: ResolvedApiContext = {
    projectId: 'proj-1',
    projectRef: 'p12345678901',
    creds: { host: 'localhost', port: 5432, database: 'skynode_proj_p12345678901', user: 'proj_p12345678901_admin', password: 'secret' },
    apiRole: 'service_role',
  };

  function serviceFailingWith(err: Error) {
    const client = { query: jest.fn().mockRejectedValue(err) };
    const connManager = {
      withTenantTransaction: jest.fn((_c: any, _r: any, _ctx: any, fn: any) => fn(client)),
    } as unknown as ProjectConnectionManager;
    return new ApiGatewayService(connManager, { broadcast: jest.fn() } as unknown as RealtimeService);
  }

  it('E3: unknown column in a filter -> 400', async () => {
    const service = serviceFailingWith(pgError('42703', 'column "nocol" does not exist'));
    await expect(service.getRows(ctx, 'public', 'todos', { nocol: 'eq.1' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('E4: unknown column in an insert -> 400', async () => {
    const service = serviceFailingWith(pgError('42703', 'column "nope" of relation "todos" does not exist'));
    await expect(service.insertRow(ctx, 'public', 'todos', { nope: 1 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('statement timeout -> 504', async () => {
    const service = serviceFailingWith(pgError('57014', 'canceling statement due to statement timeout'));
    await expect(service.getRows(ctx, 'public', 'todos', {})).rejects.toBeInstanceOf(GatewayTimeoutException);
  });

  it('unexpected database errors are not turned into client errors', async () => {
    const err = pgError('XX000', 'internal error');
    const service = serviceFailingWith(err);
    await expect(service.getRows(ctx, 'public', 'todos', {})).rejects.toBe(err);
  });
});
