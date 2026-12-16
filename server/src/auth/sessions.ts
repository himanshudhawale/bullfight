import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { EventEmitter } from 'events';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { config } from '../config';
import { getContainer } from '../config/cosmos';

const ISSUER = 'bullfight';
const AUDIENCE = 'bullfight-mobile';
const SESSION_SECONDS = 7 * 24 * 60 * 60;

interface Session {
  id: string;
  userId: string;
  refreshTokenHash: string;
  expiresAt: string;
  revokedAt?: string;
  _etag?: string;
}

export interface AccessClaims extends JwtPayload {
  sub: string;
  sid: string;
  type: 'access';
  exp: number;
}

export const sessionEvents = new EventEmitter();
export class SessionError extends Error {}

export function isInvalidSession(error: unknown): boolean {
  return error instanceof SessionError || error instanceof jwt.JsonWebTokenError ||
    (error as { code?: number })?.code === 404 || (error as { code?: number })?.code === 412;
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function tokensFor(userId: string, sessionId: string, expiresAt: string) {
  const remaining = Math.floor((Date.parse(expiresAt) - Date.now()) / 1000);
  if (remaining <= 0) throw new Error('Session expired');
  const expiresIn = Math.min(900, remaining);
  const options = { algorithm: 'HS256' as const, issuer: ISSUER, audience: AUDIENCE };
  return {
    accessToken: jwt.sign(
      { sub: userId, sid: sessionId, type: 'access', jti: randomUUID() },
      config.jwt.secret, { ...options, expiresIn },
    ),
    refreshToken: jwt.sign(
      { sub: userId, sid: sessionId, type: 'refresh', jti: randomUUID() },
      config.jwt.refreshSecret, { ...options, expiresIn: remaining },
    ),
    expiresIn,
  };
}

export async function createSession(userId: string) {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  const tokens = tokensFor(userId, id, expiresAt);
  await getContainer('refreshTokens').items.create({
    id, userId, refreshTokenHash: hash(tokens.refreshToken), expiresAt,
    createdAt: new Date().toISOString(), ttl: SESSION_SECONDS,
  });
  return tokens;
}

function verify(token: string, type: 'access' | 'refresh') {
  const payload = jwt.verify(
    token, type === 'access' ? config.jwt.secret : config.jwt.refreshSecret,
    { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE },
  );
  if (typeof payload === 'string' || payload.type !== type ||
      typeof payload.sub !== 'string' || typeof payload.sid !== 'string' ||
      typeof payload.jti !== 'string' || typeof payload.exp !== 'number') {
    throw new SessionError('Invalid token');
  }
  return payload as AccessClaims;
}

async function readSession(userId: string, sessionId: string): Promise<Session> {
  const { resource } = await getContainer('refreshTokens').item(sessionId, userId).read<Session>();
  if (!resource || resource.userId !== userId || resource.revokedAt ||
      Date.parse(resource.expiresAt) <= Date.now() || !Number.isFinite(Date.parse(resource.expiresAt))) {
    throw new SessionError('Session expired or revoked');
  }
  return resource;
}

export function verifyAccessToken(token: string): AccessClaims {
  return verify(token, 'access');
}

export async function authenticateAccessToken(token: string): Promise<AccessClaims> {
  const claims = verifyAccessToken(token);
  await readSession(claims.sub, claims.sid);
  return claims;
}

export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  try {
    await getContainer('refreshTokens').item(sessionId, userId).patch([
      { op: 'set', path: '/revokedAt', value: new Date().toISOString() },
    ]);
  } catch (error: any) {
    if (error.code !== 404) throw error;
  }
  sessionEvents.emit('revoked', sessionId);
}

export async function refreshAccessToken(refreshToken: string) {
  const claims = verify(refreshToken, 'refresh');
  const session = await readSession(claims.sub, claims.sid);
  const expected = Buffer.from(session.refreshTokenHash, 'hex');
  const actual = Buffer.from(hash(refreshToken), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    await revokeSession(claims.sub, claims.sid);
    throw new SessionError('Refresh token already used');
  }
  if (!session._etag) throw new Error('Could not validate session');
  const tokens = tokensFor(claims.sub, claims.sid, session.expiresAt);
  // Only one refresh can consume this token, even across server instances.
  await getContainer('refreshTokens').item(claims.sid, claims.sub).replace(
    { ...session, refreshTokenHash: hash(tokens.refreshToken) },
    { accessCondition: { type: 'IfMatch', condition: session._etag } },
  );
  return tokens;
}
