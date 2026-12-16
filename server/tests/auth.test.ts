import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { generateKeyPairSync } from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../src/config';
import { appleSignIn, facebookSignIn, googleSignIn, guestLogin, login, signup } from '../src/auth/authService';
import { authenticateAccessToken, createSession, refreshAccessToken, revokeSession } from '../src/auth/sessions';
import { setupGameSocket } from '../src/socket/gameSocket';
import authRoutes from '../src/routes/auth';
import { Server as SocketIOServer } from 'socket.io';
import { io as connectSocket, Socket as ClientSocket } from '../../mobile/node_modules/socket.io-client';

jest.mock('../src/config', () => ({
  config: {
    jwt: { secret: 'test-access-secret-with-at-least-32-bytes', refreshSecret: 'test-refresh-secret-with-at-least-32-bytes' },
    google: { clientIds: ['test-google-client'] },
    apple: { clientId: 'com.bullfight.game' },
    facebook: { appId: 'test-facebook-app', appSecret: 'test-facebook-secret' },
  },
}));

const mockDocuments = new Map<string, any>();
let mockEtag = 0;
let mockReadBarrier: Promise<void> | null = null;
let mockReadStarted: (() => void) | null = null;
const mockKey = (container: string, id: string) => `${container}:${id}`;
const copy = (value: any) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
jest.mock('../src/config/cosmos', () => ({
  getContainer: (name: string) => ({
    items: {
      create: async (document: any) => {
        const key = mockKey(name, document.id);
        if (mockDocuments.has(key)) throw Object.assign(new Error('Conflict'), { code: 409 });
        mockDocuments.set(key, { ...copy(document), _etag: String(++mockEtag) });
      },
      query: (query: any) => ({
        fetchAll: async () => ({
          resources: [...mockDocuments.entries()]
            .filter(([key, value]) => {
              const params = Object.fromEntries(query.parameters.map((p: any) => [p.name, p.value])) as Record<string, any>;
              if (!key.startsWith(`${name}:`)) return false;
              if (params['@provider']) return value.id !== params['@id'] &&
                value.authProviders?.includes(params['@provider']) &&
                ((params['@email'] && value.email?.toLowerCase() === params['@email']) ||
                  (params['@provider'] === 'apple' && value.appleUserId === params['@subject']));
              return value.email?.toLowerCase() === params['@email'] && value.authProviders?.includes('email');
            })
            .map(([, value]) => copy(value)),
        }),
      }),
    },
    item: (id: string) => ({
      read: async () => {
        const resource = copy(mockDocuments.get(mockKey(name, id)));
        mockReadStarted?.();
        if (mockReadBarrier) await mockReadBarrier;
        return { resource };
      },
      replace: async (document: any, options?: any) => {
        const key = mockKey(name, id);
        const existing = mockDocuments.get(key);
        if (options?.accessCondition && existing?._etag !== options.accessCondition.condition) {
          throw Object.assign(new Error('Precondition failed'), { code: 412 });
        }
        mockDocuments.set(key, { ...copy(document), _etag: String(++mockEtag) });
      },
      patch: async (operations: any[]) => {
        const key = mockKey(name, id);
        const document = mockDocuments.get(key);
        if (!document) throw Object.assign(new Error('Not found'), { code: 404 });
        for (const operation of operations) document[operation.path.slice(1)] = operation.value;
        document._etag = String(++mockEtag);
      },
    }),
  }),
}));

const originalFetch = global.fetch;
const appleKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });

beforeEach(() => {
  mockDocuments.clear();
  mockReadBarrier = null;
  mockReadStarted = null;
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
  jest.useRealTimers();
});

test('guests receive a real account and revocable tokens; plaintext refresh tokens are not stored', async () => {
  const result = await guestLogin();
  expect(result.user.authProviders).toEqual(['guest']);
  expect(result.user.chips).toBeGreaterThan(0);
  expect((await authenticateAccessToken(result.tokens.accessToken)).sub).toBe(result.user.id);
  const stored = JSON.stringify([...mockDocuments.values()]);
  expect(stored).not.toContain(result.tokens.refreshToken);
  expect(stored).toContain('refreshTokenHash');
});

test('two sessions issued in the same second have different refresh tokens', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const first = await createSession('player');
  const second = await createSession('player');
  expect(first.refreshToken).not.toBe(second.refreshToken);
  expect(jwt.decode(first.refreshToken)).not.toMatchObject({ sid: (jwt.decode(second.refreshToken) as any).sid });
});

test('concurrent refreshes atomically consume the same token only once', async () => {
  const tokens = await createSession('player');
  const results = await Promise.allSettled([
    refreshAccessToken(tokens.refreshToken), refreshAccessToken(tokens.refreshToken),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
});

test('refresh-token reuse revokes the whole session, including its access tokens', async () => {
  const initial = await createSession('player');
  const rotated = await refreshAccessToken(initial.refreshToken);
  expect(rotated.refreshToken).not.toBe(initial.refreshToken);
  await expect(refreshAccessToken(initial.refreshToken)).rejects.toThrow();
  await expect(authenticateAccessToken(rotated.accessToken)).rejects.toThrow();
  await expect(refreshAccessToken(rotated.refreshToken)).rejects.toThrow();
});

test('logout invalidates access and refresh tokens without affecting other sessions', async () => {
  const first = await createSession('player');
  const second = await createSession('player');
  const claims = await authenticateAccessToken(first.accessToken);
  await revokeSession(claims.sub, claims.sid);
  await expect(authenticateAccessToken(first.accessToken)).rejects.toThrow();
  await expect(refreshAccessToken(first.refreshToken)).rejects.toThrow();
  await expect(authenticateAccessToken(second.accessToken)).resolves.toMatchObject({ sub: 'player' });
});

test('refresh tokens and legacy access tokens cannot authenticate API requests', async () => {
  const tokens = await createSession('player');
  await expect(authenticateAccessToken(tokens.refreshToken)).rejects.toThrow();
  const legacy = jwt.sign({ sub: 'player' }, config.jwt.secret, { expiresIn: 900 });
  await expect(authenticateAccessToken(legacy)).rejects.toThrow();
});

test('unsigned Apple tokens cannot select or modify an existing account', async () => {
  const existing = await signup('owner@example.com', 'StrongPassword123', 'Owner');
  const forged = jwt.sign({ sub: 'attacker', email: 'owner@example.com' }, '', { algorithm: 'none' });
  await expect(appleSignIn(forged)).rejects.toThrow();
  expect([...mockDocuments.keys()].filter(key => key.startsWith('users:'))).toHaveLength(1);
  expect((await login('owner@example.com', 'StrongPassword123')).user.id).toBe(existing.user.id);
});

function signedApple(overrides: Record<string, unknown> = {}, privateKey = appleKey.privateKey) {
  return jwt.sign({
    sub: 'verified-apple-subject', email: 'owner@example.com', email_verified: true,
    iss: 'https://appleid.apple.com', aud: 'com.bullfight.game',
    exp: Math.floor(Date.now() / 1000) + 600, ...overrides,
  }, privateKey, { algorithm: 'RS256', keyid: 'auth-test-key' });
}

function mockAppleKeys() {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ keys: [{ ...appleKey.publicKey.export({ format: 'jwk' }), kid: 'auth-test-key' }] }),
  }) as any;
}

test.each([
  { aud: 'another-app' }, { iss: 'https://untrusted.example' }, { exp: 1 },
])('Apple verifies issuer, audience and expiry: %j', async overrides => {
  mockAppleKeys();
  await expect(appleSignIn(signedApple(overrides))).rejects.toThrow();
  expect(mockDocuments.size).toBe(0);
});

test('Apple verifies the signature and never links by matching email', async () => {
  mockAppleKeys();
  await expect(appleSignIn(signedApple({}, otherKey.privateKey))).rejects.toThrow();
  const existing = await signup('owner@example.com', 'StrongPassword123', 'Owner');
  const apple = await appleSignIn(signedApple());
  expect(apple.user.id).not.toBe(existing.user.id);
  expect(apple.user).not.toHaveProperty('passwordHash');
});

test('Google uses verified subject identity, not an attacker-created password account', async () => {
  const existing = await signup('owner@example.com', 'StrongPassword123', 'Owner');
  jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation((async () => ({
    getPayload: () => ({ sub: 'google-subject', email: 'owner@example.com', email_verified: true, name: 'Owner' }),
  })) as any);
  const google = await googleSignIn('provider-token');
  expect(google.user.id).not.toBe(existing.user.id);
  expect((await googleSignIn('provider-token')).user.id).toBe(google.user.id);
  expect((await login('OWNER@example.com', 'StrongPassword123')).user.id).toBe(existing.user.id);
  expect(google.user).not.toHaveProperty('passwordHash');
});

test('Google rejects an unverified email identity', async () => {
  jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation((async () => ({
    getPayload: () => ({ sub: 'subject', email: 'owner@example.com', email_verified: false }),
  })) as any);
  await expect(googleSignIn('provider-token')).rejects.toThrow();
  expect(mockDocuments.size).toBe(0);
});

test('legacy provider progress is blocked for ownership recovery rather than silently replaced or linked', async () => {
  mockDocuments.set('users:legacy-owner', {
    id: 'legacy-owner', email: 'owner@example.com', authProviders: ['google'], chips: 123456,
  });
  jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation((async () => ({
    getPayload: () => ({ sub: 'verified-subject', email: 'owner@example.com', email_verified: true }),
  })) as any);
  await expect(googleSignIn('provider-token')).rejects.toMatchObject({ code: 'ACCOUNT_RECOVERY_REQUIRED' });
  expect(mockDocuments.size).toBe(1);
  expect(mockDocuments.get('users:legacy-owner').chips).toBe(123456);
});

test.each([
  { email: 'owner@example.com', appleUserId: 'old-untrusted-subject' },
  { email: 'different@example.com', appleUserId: 'verified-apple-subject' },
])('legacy unsigned Apple identifiers never grant access: %j', async legacy => {
  mockAppleKeys();
  mockDocuments.set('users:legacy-apple', {
    id: 'legacy-apple', authProviders: ['apple'], chips: 98765, ...legacy,
  });
  await expect(appleSignIn(signedApple())).rejects.toMatchObject({ code: 'ACCOUNT_RECOVERY_REQUIRED' });
  expect(mockDocuments.size).toBe(1);
  expect(mockDocuments.get('users:legacy-apple').chips).toBe(98765);
});

test.each(['wrong-app', 'expired', 'mismatched-user'])('Facebook rejects %s tokens', async failure => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
      is_valid: true, app_id: failure === 'wrong-app' ? 'other-app' : 'test-facebook-app',
      user_id: 'facebook-user', expires_at: failure === 'expired' ? 1 : Math.floor(Date.now() / 1000) + 600,
    } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'another-user', name: 'Player' }) }) as any;
  await expect(facebookSignIn('facebook-token')).rejects.toThrow();
  expect(mockDocuments.size).toBe(0);
});

test('Facebook verifies the app and user before issuing a game session', async () => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
      is_valid: true, app_id: 'test-facebook-app', user_id: 'facebook-user',
      expires_at: Math.floor(Date.now() / 1000) + 600,
    } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'facebook-user', name: 'Player' }) }) as any;
  const result = await facebookSignIn('facebook-token');
  expect(result.user.authProviders).toEqual(['facebook']);
  expect((await authenticateAccessToken(result.tokens.accessToken)).sub).toBe(result.user.id);
});

test('socket authentication checks revocation, expires connections and closes revoked sessions', async () => {
  jest.useFakeTimers();
  const tokens = await createSession('player');
  const handlers: Record<string, any> = {};
  const disconnectSockets = jest.fn();
  const io = {
    use: (fn: any) => { handlers.middleware = fn; },
    on: (event: string, fn: any) => { handlers[event] = fn; },
    in: jest.fn(() => ({ disconnectSockets })),
    engine: { on: (_: string, fn: any) => { handlers.close = fn; } },
  };
  const socket: any = {
    data: {},
    handshake: { auth: { token: tokens.accessToken }, headers: {} },
    join: jest.fn(), once: jest.fn(), on: jest.fn(), disconnect: jest.fn(),
  };
  setupGameSocket(io as any, { handleConnection: jest.fn() } as any);
  const next = jest.fn();
  await handlers.middleware(socket, next);
  expect(next).toHaveBeenCalledWith();
  handlers.connection(socket);
  expect(socket.userId).toBe('player');
  jest.advanceTimersByTime(900_000);
  expect(socket.disconnect).toHaveBeenCalledWith(true);
  await revokeSession('player', socket.sessionId);
  expect(disconnectSockets).toHaveBeenCalledWith(true);
  const rejected = jest.fn();
  await handlers.middleware(socket, rejected);
  expect(rejected.mock.calls[0][0].data.code).toBe('UNAUTHORIZED');
  handlers.close();
  jest.clearAllTimers();
});

describe('REST guest sessions', () => {
  let server: Server;
  let baseUrl: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth`;
  });

  describe('real Socket.IO authentication', () => {
    let server: Server;
    let io: SocketIOServer;
    let origin: string;
    let sockets: ClientSocket[];
    const handleConnection = jest.fn();
    beforeAll(async () => {
      server = createServer();
      io = new SocketIOServer(server);
      setupGameSocket(io, { handleConnection } as any);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    beforeEach(() => { sockets = []; handleConnection.mockClear(); });
    afterEach(() => { for (const socket of sockets) socket.disconnect(); });
    afterAll(async () => { await new Promise<void>(resolve => io.close(() => resolve())); });
    const connect = (token: string) => {
      const socket = connectSocket(origin, { autoConnect: false, auth: { token }, transports: ['websocket'], reconnection: false });
      sockets.push(socket);
      return socket;
    };
    const opened = (socket: ClientSocket) => new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve); socket.once('connect_error', reject); socket.connect();
    });
    test('refreshing the same session preserves the connection, but cannot switch its account or session', async () => {
      const first = await createSession('player');
      const socket = connect(first.accessToken);
      await opened(socket);
      const refreshed = await refreshAccessToken(first.refreshToken);
      expect(await socket.timeout(2000).emitWithAck('session:refresh', { token: refreshed.accessToken })).toEqual({ ok: true });
      const other = await createSession('another-player');
      expect(await socket.timeout(2000).emitWithAck('session:refresh', { token: other.accessToken }))
        .toEqual({ ok: false, code: 'UNAUTHORIZED' });
    });
    test('logout disconnects an already authenticated connection', async () => {
      const tokens = await createSession('player');
      const socket = connect(tokens.accessToken);
      await opened(socket);
      const closed = new Promise<string>(resolve => socket.once('disconnect', resolve));
      await revokeSession('player', (jwt.decode(tokens.accessToken) as any).sid);
      expect(await closed).toBe('io server disconnect');
    });
    test('logout racing an in-flight handshake cannot revive an authenticated socket', async () => {
      const tokens = await createSession('player');
      let release!: () => void;
      mockReadBarrier = new Promise<void>(resolve => { release = resolve; });
      const reading = new Promise<void>(resolve => { mockReadStarted = resolve; });
      const socket = connect(tokens.accessToken);
      const rejected = new Promise<any>(resolve => socket.once('connect_error', resolve));
      socket.connect();
      try {
        await reading;
        await revokeSession('player', (jwt.decode(tokens.accessToken) as any).sid);
      } finally { release(); mockReadBarrier = null; mockReadStarted = null; }
      expect((await rejected).data.code).toBe('UNAUTHORIZED');
      expect(handleConnection).not.toHaveBeenCalled();
    });
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  test('guest → authenticated profile → logout → denied old token', async () => {
    const response = await originalFetch(`${baseUrl}/guest`, { method: 'POST' });
    expect(response.status).toBe(201);
    const result = await response.json() as any;
    const headers = { Authorization: `Bearer ${result.tokens.accessToken}` };
    const me = await originalFetch(`${baseUrl}/me`, { headers });
    expect((await me.json() as any).id).toBe(result.user.id);
    expect((await originalFetch(`${baseUrl}/logout`, { method: 'POST', headers })).status).toBe(204);
    expect((await originalFetch(`${baseUrl}/me`, { headers })).status).toBe(401);
  });
});
