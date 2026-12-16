import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProjectConnectionManager, ProjectDbCredentials } from './project-connection.manager';

describe('ProjectConnectionManager.openIsolatedClient', () => {
  // Nothing listens on port 1, so connections are refused without touching a real database.
  const env: Record<string, string> = {
    DATABASE_URL: 'postgresql://platform_user:pw@127.0.0.1:1/platform_db',
  };
  const project: ProjectDbCredentials = {
    host: '127.0.0.1',
    port: 1,
    database: 'skynode_proj_abc',
    user: 'proj_abc_admin',
    password: 'secret',
  };

  let manager: ProjectConnectionManager;
  let defaultPoolConnect: jest.SpyInstance;

  beforeEach(() => {
    manager = new ProjectConnectionManager({ get: (key: string) => env[key] } as unknown as ConfigService);
    defaultPoolConnect = jest.spyOn((manager as any).defaultPool, 'connect');
  });

  afterEach(async () => {
    await manager.onModuleDestroy();
  });

  it.each([
    ['credentials marked for fallback', { forceFallback: true }],
    ['an empty password', { password: '' }],
    ['the platform database', { database: 'platform_db' }],
    ['the platform role', { user: 'platform_user' }],
    ["another project's database", { database: 'skynode_proj_other' }],
  ])('refuses %s without connecting anywhere', async (_label, overrides) => {
    await expect(
      manager.openIsolatedClient({ ...project, ...overrides }, { connectTimeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(defaultPoolConnect).not.toHaveBeenCalled();
  });

  it('returns 503 instead of falling back to the platform database when the project database is unreachable', async () => {
    await expect(manager.openIsolatedClient(project, { connectTimeoutMs: 1000 })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(defaultPoolConnect).not.toHaveBeenCalled();
  });

  it('does not reveal connection details in the error message', async () => {
    const err = await manager.openIsolatedClient(project, { connectTimeoutMs: 1000 }).catch((e: unknown) => e);
    const message = (err as ServiceUnavailableException).message;
    expect(message).not.toContain('secret');
    expect(message).not.toContain('127.0.0.1');
    expect(message).not.toContain('proj_abc_admin');
  });
});
