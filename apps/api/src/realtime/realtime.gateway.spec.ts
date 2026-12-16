import { RealtimeGateway } from './realtime.gateway';

/**
 * C2 — an API key only authenticates a realtime connection for the project it
 * was issued to.
 */
describe('RealtimeGateway connection authentication', () => {
  const project = { id: 'victim-proj-id', ref: 'pvictim00001', slug: 'victim-app', creds: {} };
  const projectsService = { validateApiKey: jest.fn() };
  const appAuthService = { resolveProject: jest.fn().mockResolvedValue(project), verifyToken: jest.fn() };
  const gateway = new RealtimeGateway(
    {} as any,
    {} as any,
    projectsService as any,
    appAuthService as any,
    { withClient: jest.fn() } as any,
  );
  const authenticate = (params: Record<string, string | null>) =>
    (gateway as any).authenticateConnection(params);

  beforeEach(() => projectsService.validateApiKey.mockReset());

  it.each(['service_role', 'anon'] as const)(
    'refuses a valid %s key that belongs to a different project',
    async (role) => {
      projectsService.validateApiKey.mockResolvedValue({ projectId: 'attacker-proj-id', ref: 'pattacker001', role });
      await expect(authenticate({ project: project.ref, apikey: 'sky_x' })).rejects.toThrow('Invalid or revoked API key');
    },
  );

  it('refuses an unknown key', async () => {
    projectsService.validateApiKey.mockResolvedValue(null);
    await expect(authenticate({ project: project.ref, apikey: 'sky_x' })).rejects.toThrow('Invalid or revoked API key');
  });

  it("accepts the project's own key", async () => {
    projectsService.validateApiKey.mockResolvedValue({ projectId: project.id, ref: project.ref, role: 'anon' });
    await expect(authenticate({ project: project.ref, apikey: 'sky_x' })).resolves.toMatchObject({
      authenticated: true,
      projectRef: project.ref,
      apiRole: 'anon',
    });
  });
});
