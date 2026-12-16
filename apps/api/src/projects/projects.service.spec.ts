import { Test, TestingModule } from '@nestjs/testing';
import { ProjectsService } from './projects.service';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseProvisionerService } from './provisioning/database-provisioner.service';
import { ConfigService } from '@nestjs/config';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { encrypt } from '../common/utils/crypto.util';

describe('ProjectsService', () => {
  let service: ProjectsService;

  const mockPrisma: any = {
    project: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    apiKey: {
      create: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
    $transaction: jest.fn((cb) => cb(mockPrisma)),
  };

  const mockProvisioner = {
    generateProjectRef: jest.fn(() => 'pabcdef12345'),
    provision: jest.fn(),
    teardown: jest.fn(),
  };

  const mockConfig = {
    get: jest.fn((key: string, defaultVal?: any) => defaultVal ?? 'test'),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: DatabaseProvisionerService, useValue: mockProvisioner },
        { provide: ConfigService, useValue: mockConfig },
      ],
    }).compile();

    service = module.get<ProjectsService>(ProjectsService);
  });

  describe('create', () => {
    it('should provision database, encrypt password, and create project with default API keys', async () => {
      mockPrisma.project.findUnique.mockResolvedValue(null);
      mockProvisioner.provision.mockResolvedValue({
        ref: 'pabcdef12345',
        dbHost: 'localhost',
        dbPort: 5432,
        dbName: 'skynode_proj_pabcdef12345',
        dbUser: 'proj_pabcdef12345_admin',
        dbPasswordPlain: 'super-secret-db-pass-1234',
      });

      mockPrisma.project.create.mockResolvedValue({
        id: 'proj-uuid',
        ref: 'pabcdef12345',
        slug: 'dugsihub',
        name: 'Dugsihub',
        description: 'Learning app',
        status: 'ACTIVE',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await service.create('user-uuid', {
        name: 'Dugsihub',
        description: 'Learning app',
      });

      expect(mockProvisioner.provision).toHaveBeenCalledWith('pabcdef12345');
      expect(mockPrisma.project.create).toHaveBeenCalled();
      expect(mockPrisma.apiKey.create).toHaveBeenCalledTimes(2);
      expect(res.name).toBe('Dugsihub');
      expect(res.slug).toBe('dugsihub');
      expect(res.anonKey).toBeDefined();
      expect(res.serviceKey).toBeDefined();
    });

    it('saves nothing when the project database cannot be provisioned', async () => {
      mockPrisma.project.findUnique.mockResolvedValue(null);
      mockProvisioner.provision.mockRejectedValue(
        new ServiceUnavailableException({ message: 'no database', error: 'PROJECT_PROVISIONING_FAILED' }),
      );

      await expect(service.create('user-uuid', { name: 'Broken' })).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(mockPrisma.project.create).not.toHaveBeenCalled();
      expect(mockPrisma.apiKey.create).not.toHaveBeenCalled();
      expect(mockProvisioner.teardown).not.toHaveBeenCalled();
    });

    it('removes the new database again when saving the project fails', async () => {
      mockPrisma.project.findUnique.mockResolvedValue(null);
      mockProvisioner.provision.mockResolvedValue({
        ref: 'pabcdef12345',
        dbHost: 'localhost',
        dbPort: 5432,
        dbName: 'skynode_proj_pabcdef12345',
        dbUser: 'proj_pabcdef12345_admin',
        dbPasswordPlain: 'super-secret-db-pass-1234',
      });
      mockPrisma.project.create.mockRejectedValue(new Error('Unique constraint failed on the fields: (`slug`)'));
      mockProvisioner.teardown.mockResolvedValue(undefined);

      await expect(service.create('user-uuid', { name: 'Dup' })).rejects.toThrow('Unique constraint');
      expect(mockProvisioner.teardown).toHaveBeenCalledWith('pabcdef12345');
    });
  });

  describe('getDataPlaneCredentials', () => {
    const record = (status: string, dbPasswordEnc = encrypt('pw-123')) => ({
      id: 'proj-1',
      ref: 'p12345678901',
      dbHost: '127.0.0.1',
      dbPort: 5432,
      dbName: 'skynode_proj_p12345678901',
      dbUser: 'proj_p12345678901_admin',
      dbPasswordEnc,
      status,
    });

    it('returns the credentials of an ACTIVE project, scoped to its owner', async () => {
      mockPrisma.project.findFirst.mockResolvedValue(record('ACTIVE'));
      await expect(service.getDataPlaneCredentials('sometrade', 'user-uuid')).resolves.toEqual({
        host: '127.0.0.1',
        port: 5432,
        database: 'skynode_proj_p12345678901',
        user: 'proj_p12345678901_admin',
        password: 'pw-123',
      });
      expect(mockPrisma.project.findFirst.mock.calls[0][0].where.ownerId).toBe('user-uuid');
    });

    it.each(['PROVISIONING', 'ERROR', 'PAUSED', 'DELETING'])('refuses (503) a %s project', async (status) => {
      mockPrisma.project.findFirst.mockResolvedValue(record(status));
      await expect(service.getDataPlaneCredentials('sometrade', 'user-uuid')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('returns an unusable empty password (never a fallback) when decryption fails', async () => {
      mockPrisma.project.findFirst.mockResolvedValue(record('ACTIVE', 'not-a-valid-ciphertext'));
      const creds = await service.getDataPlaneCredentials('sometrade', 'user-uuid');
      expect(creds.password).toBe('');
      expect(creds).not.toHaveProperty('forceFallback');
    });

    it("returns 404 for another user's project", async () => {
      mockPrisma.project.findFirst.mockResolvedValue(null);
      await expect(service.getDataPlaneCredentials('sometrade', 'someone-else')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('findOne', () => {
    it('should throw NotFoundException if project does not exist', async () => {
      mockPrisma.project.findFirst.mockResolvedValue(null);

      await expect(service.findOne('non-existent', 'user-uuid')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should return project details when found', async () => {
      mockPrisma.project.findFirst.mockResolvedValue({
        id: 'proj-1',
        ref: 'p12345678901',
        slug: 'sometrade',
        name: 'SomeTrade',
        status: 'ACTIVE',
        region: 'default',
        dbName: 'skynode_proj_p12345678901',
        createdAt: new Date(),
        updatedAt: new Date(),
        apiKeys: [],
      });

      const project = await service.findOne('sometrade', 'user-uuid');
      expect(project.name).toBe('SomeTrade');
      expect(project.slug).toBe('sometrade');
    });
  });

  describe('getDatabaseConfig', () => {
    it('should decrypt stored password and construct connection URI', async () => {
      const plaintextPass = 'my_raw_db_password_xyz';
      const encryptedPass = encrypt(plaintextPass);

      mockPrisma.project.findFirst.mockResolvedValue({
        id: 'proj-1',
        ref: 'p12345678901',
        slug: 'sometrade',
        dbHost: '127.0.0.1',
        dbPort: 5432,
        dbName: 'skynode_proj_p12345678901',
        dbUser: 'proj_p12345678901_admin',
        dbPasswordEnc: encryptedPass,
      });

      const config = await service.getDatabaseConfig('sometrade', 'user-uuid');
      expect(config.password).toBe(plaintextPass);
      expect(config.connectionUri).toContain(plaintextPass);
      expect(config.user).toBe('proj_p12345678901_admin');
    });
  });

  describe('remove', () => {
    it('should invoke provisioner teardown and delete project record', async () => {
      mockPrisma.project.findFirst.mockResolvedValue({
        id: 'proj-1',
        ref: 'p12345678901',
        slug: 'to-delete',
        name: 'To Delete',
        status: 'ACTIVE',
      });
      mockPrisma.project.update.mockResolvedValue({});
      mockProvisioner.teardown.mockResolvedValue(undefined);
      mockPrisma.project.delete.mockResolvedValue({});

      const res = await service.remove('to-delete', 'user-uuid');
      expect(mockProvisioner.teardown).toHaveBeenCalledWith('p12345678901');
      expect(mockPrisma.project.delete).toHaveBeenCalledWith({ where: { id: 'proj-1' } });
      expect(res.message).toContain('deleted successfully');
    });
  });

  describe('identifier resolution (C2: look-alike slugs)', () => {
    // The attacker named a project after the victim's ref, so its slug is the victim's ref.
    const victim = { id: 'v-id', ref: 'pvictim00001', slug: 'victim-app', ownerId: 'victim-owner', status: 'ACTIVE', apiKeys: [] };
    const squatter = { id: 's-id', ref: 'pattacker001', slug: 'pvictim00001', ownerId: 'attacker-owner', status: 'ACTIVE', apiKeys: [] };
    const matchesWhere = (row: any, where: Record<string, any>) =>
      Object.entries(where).every(([k, v]) =>
        v && typeof v === 'object' && 'not' in v ? row[k] !== v.not : row[k] === v,
      );

    beforeEach(() => {
      // Look-alike first, as the database may return it first for an unordered lookup.
      const rows = [squatter, victim];
      mockPrisma.project.findFirst.mockImplementation(async ({ where }: any) =>
        rows.find((r) => matchesWhere(r, where)) ?? null,
      );
    });
    afterEach(() => mockPrisma.project.findFirst.mockReset());

    it("validateApiKey never accepts the look-alike project's key for the victim's ref", async () => {
      const derive = (type: string, p: { id: string; ref: string }) =>
        (service as any).deriveDefaultApiKey(type, p.id, p.ref);
      await expect(service.validateApiKey(victim.ref, derive('service_role', victim))).resolves.toMatchObject({
        projectId: victim.id,
        role: 'service_role',
      });
      await expect(service.validateApiKey(victim.ref, derive('service_role', squatter))).resolves.toBeNull();
      await expect(service.validateApiKey(victim.ref, derive('anon', squatter))).resolves.toBeNull();
    });

    it('validateApiKey looks the ref up first, with an exact match instead of an unordered OR', async () => {
      await service.validateApiKey(victim.ref, 'sky_anon_x');
      const firstWhere = mockPrisma.project.findFirst.mock.calls[0][0].where;
      expect(firstWhere).toMatchObject({ ref: victim.ref });
      expect(firstWhere).not.toHaveProperty('OR');
    });

    it('findOne stays owner-scoped: each owner only ever gets their own project', async () => {
      await expect(service.findOne(victim.ref, 'victim-owner')).resolves.toMatchObject({ id: victim.id });
      // For the attacker the identifier names their own look-alike (by slug) — never the victim.
      await expect(service.findOne(victim.ref, 'attacker-owner')).resolves.toMatchObject({ id: squatter.id });
      await expect(service.findOne('victim-app', 'attacker-owner')).rejects.toBeInstanceOf(NotFoundException);
    });

    it("getDataPlaneCredentials prefers the owner's project whose ref matches", async () => {
      const own = { ...squatter, ownerId: 'victim-owner', id: 'own-2', ref: 'pvictim00002' };
      const rows = [own, victim].map((r) => ({ ...r, dbHost: 'h', dbPort: 5432, dbName: `skynode_proj_${r.ref}`, dbUser: `proj_${r.ref}_admin`, dbPasswordEnc: encrypt('pw') }));
      mockPrisma.project.findFirst.mockImplementation(async ({ where }: any) =>
        rows.find((r) => matchesWhere(r, where)) ?? null,
      );
      await expect(service.getDataPlaneCredentials(victim.ref, 'victim-owner')).resolves.toMatchObject({
        database: 'skynode_proj_pvictim00001',
      });
    });
  });
});
