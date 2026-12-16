import * as fs from 'fs';
import * as path from 'path';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { AuthGuard } from './auth.guard';
import { ProjectOwnerGuard } from './project-owner.guard';
import { ApiGatewayController } from '../../api-gateway/api-gateway.controller';
import { GraphqlGatewayController } from '../../api-gateway/graphql.controller';
import { AppAuthAdminController } from '../../app-auth/app-auth-admin.controller';
import { AppAuthController } from '../../app-auth/app-auth.controller';
import { AuthController } from '../../auth/auth.controller';
import { DatabaseStudioController } from '../../database-studio/database-studio.controller';
import { HealthController } from '../../health/health.controller';
import { ProjectsController } from '../../projects/projects.controller';
import { StorageController } from '../../storage/storage.controller';
import { TenantsController } from '../../tenants/tenants.controller';

/**
 * C2 regression guard: every route that takes a project in its URL and is
 * authorized by a platform session must also check project ownership.
 *
 * Fails when a new controller is added without being listed here, or when a
 * platform-session route on a project is added without ProjectOwnerGuard.
 */
const CONTROLLERS: Array<new (...args: any[]) => unknown> = [
  ApiGatewayController,
  GraphqlGatewayController,
  AppAuthAdminController,
  AppAuthController,
  AuthController,
  DatabaseStudioController,
  HealthController,
  ProjectsController,
  StorageController,
  TenantsController,
];

/**
 * Controllers that authorize with a platform session but scope every lookup to
 * the caller inside the service layer instead of using ProjectOwnerGuard.
 * Adding to this list needs the same justification.
 */
const OWNER_SCOPED_IN_SERVICE = new Map<unknown, string>([
  [DatabaseStudioController, 'every handler resolves credentials via ProjectsService.getDataPlaneCredentials(identifier, userId)'],
  [ProjectsController, 'every handler passes the caller userId to owner-scoped ProjectsService queries'],
]);

interface RouteInfo {
  controller: string;
  handler: string;
  method: string;
  fullPath: string;
  guards: unknown[];
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return value === undefined ? [''] : [String(value)];
}

function routesOf(controller: new (...args: any[]) => unknown): RouteInfo[] {
  const classPaths = asList(Reflect.getMetadata(PATH_METADATA, controller));
  const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
  const proto = controller.prototype as Record<string, unknown>;
  const routes: RouteInfo[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    const handler = proto[name];
    if (typeof handler !== 'function') continue;
    const methodPath = Reflect.getMetadata(PATH_METADATA, handler);
    if (methodPath === undefined) continue; // not a route handler
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number] ?? '?';
    const guards = [...classGuards, ...((Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[]) ?? [])];
    for (const cp of classPaths) {
      for (const mp of asList(methodPath)) {
        routes.push({
          controller: controller.name,
          handler: name,
          method,
          fullPath: ['', cp, mp].join('/').replace(/\/+/g, '/').replace(/\/$/, ''),
          guards,
        });
      }
    }
  }
  return routes;
}

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(p);
    return e.name.endsWith('.controller.ts') ? [p] : [];
  });
}

describe('C2 route guards', () => {
  const all = CONTROLLERS.flatMap(routesOf);

  it('knows every controller in the code base', () => {
    const srcRoot = path.resolve(__dirname, '../..');
    const declared = controllerFiles(srcRoot).flatMap((file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(/export class (\w+Controller)\b/g)].map((m) => m[1]),
    );
    expect(declared.sort()).toEqual(CONTROLLERS.map((c) => c.name).sort());
  });

  it('every platform-session route on a project checks ownership (or is owner-scoped in its service)', () => {
    const offenders = all
      .filter((r) => /:(ref|identifier)\b/.test(r.fullPath))
      .filter((r) => r.guards.includes(AuthGuard))
      .filter((r) => !OWNER_SCOPED_IN_SERVICE.has(CONTROLLERS.find((c) => c.name === r.controller)))
      .filter((r) => {
        const a = r.guards.indexOf(AuthGuard);
        const o = r.guards.indexOf(ProjectOwnerGuard);
        return o === -1 || o < a; // ownership must be checked, after the session is established
      })
      .map((r) => `${r.method} ${r.fullPath} (${r.controller}.${r.handler})`);
    expect(offenders).toEqual([]);
  });

  it('puts AuthGuard then ProjectOwnerGuard on the whole admin and storage controllers', () => {
    for (const c of [AppAuthAdminController, StorageController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, c)).toEqual([AuthGuard, ProjectOwnerGuard]);
    }
  });

  it('serves all 12 project-auth admin routes from the guarded admin controller, at unchanged URLs', () => {
    const admin = routesOf(AppAuthAdminController)
      .map((r) => `${r.method} ${r.fullPath}`)
      .sort();
    expect(admin).toEqual(
      [
        'GET /projects/:ref/auth/admin/stats',
        'POST /projects/:ref/auth/admin/users',
        'GET /projects/:ref/auth/admin/users',
        'PATCH /projects/:ref/auth/admin/users/:userId/ban',
        'PATCH /projects/:ref/auth/admin/users/:userId/unban',
        'DELETE /projects/:ref/auth/admin/users/:userId',
        'DELETE /projects/:ref/auth/admin/users/:userId/mfa',
        'GET /projects/:ref/auth/admin/providers',
        'PUT /projects/:ref/auth/admin/providers/:provider',
        'DELETE /projects/:ref/auth/admin/providers/:provider',
        'GET /projects/:ref/auth/admin/sessions',
        'DELETE /projects/:ref/auth/admin/sessions/:sessionId',
      ].sort(),
    );
  });

  it('serves all 8 storage routes from the guarded storage controller', () => {
    expect(routesOf(StorageController)).toHaveLength(8);
  });

  it('leaves no admin route on the end-user auth controller', () => {
    const leftovers = routesOf(AppAuthController).filter((r) => /\/admin(\/|$)/.test(r.fullPath));
    expect(leftovers).toEqual([]);
  });
});
