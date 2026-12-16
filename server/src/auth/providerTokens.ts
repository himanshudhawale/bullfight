import { createHmac, createPublicKey, type JsonWebKey } from 'crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../config';

export interface ProviderIdentity {
  subject: string;
  email?: string;
  emailVerified: boolean;
  displayName: string;
  profilePicUrl?: string;
}

async function fetchJson(url: string, headers?: Record<string, string>) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('Identity provider could not verify the token');
  return response.json() as Promise<any>;
}

export async function verifyGoogleToken(idToken: string): Promise<ProviderIdentity> {
  if (!config.google.clientIds.length) throw new Error('Google sign-in is not configured');
  const ticket = await new OAuth2Client().verifyIdToken({
    idToken, audience: config.google.clientIds,
  });
  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email || !payload.email_verified) {
    throw new Error('A verified Google identity is required');
  }
  return {
    subject: payload.sub, email: payload.email, emailVerified: true,
    displayName: payload.name || payload.email.split('@')[0],
    profilePicUrl: payload.picture,
  };
}

let appleKeys: { keys: (JsonWebKey & { kid?: string })[]; expiresAt: number } | undefined;

export async function verifyAppleToken(idToken: string): Promise<ProviderIdentity> {
  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded || decoded.header.alg !== 'RS256' || typeof decoded.header.kid !== 'string') {
    throw new Error('Invalid Apple token');
  }
  if (!appleKeys || appleKeys.expiresAt <= Date.now() ||
      !appleKeys.keys.some(key => key.kid === decoded.header.kid)) {
    const data = await fetchJson('https://appleid.apple.com/auth/keys');
    if (!Array.isArray(data.keys)) throw new Error('Invalid Apple signing keys');
    appleKeys = { keys: data.keys, expiresAt: Date.now() + 60 * 60 * 1000 };
  }
  const jwk = appleKeys.keys.find(key => key.kid === decoded.header.kid && key.kty === 'RSA');
  if (!jwk) throw new Error('Invalid Apple signing key');
  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  const payload = jwt.verify(idToken, publicKey, {
    algorithms: ['RS256'], issuer: 'https://appleid.apple.com', audience: config.apple.clientId,
  });
  if (typeof payload === 'string' || !payload.sub || typeof payload.exp !== 'number') {
    throw new Error('Invalid Apple identity');
  }
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  return {
    subject: payload.sub,
    email: emailVerified && typeof payload.email === 'string' ? payload.email : undefined,
    emailVerified,
    displayName: 'Player',
  };
}

export async function verifyFacebookToken(accessToken: string): Promise<ProviderIdentity> {
  const { appId, appSecret } = config.facebook;
  if (!appId || !appSecret) throw new Error('Facebook sign-in is not configured');
  const debugUrl = new URL('https://graph.facebook.com/v24.0/debug_token');
  debugUrl.searchParams.set('input_token', accessToken);
  const { data } = await fetchJson(debugUrl.toString(), { Authorization: `Bearer ${appId}|${appSecret}` });
  const now = Math.floor(Date.now() / 1000);
  if (!data?.is_valid || data.app_id !== appId || typeof data.user_id !== 'string' ||
      typeof data.expires_at !== 'number' || data.expires_at <= now ||
      (data.data_access_expires_at && data.data_access_expires_at <= now)) {
    throw new Error('Invalid Facebook token');
  }
  const url = new URL('https://graph.facebook.com/v24.0/me');
  url.searchParams.set('fields', 'id,name,email,picture');
  url.searchParams.set('appsecret_proof', createHmac('sha256', appSecret).update(accessToken).digest('hex'));
  const profile = await fetchJson(url.toString(), { Authorization: `Bearer ${accessToken}` });
  if (profile.id !== data.user_id) throw new Error('Facebook identity mismatch');
  return {
    subject: profile.id, email: profile.email, emailVerified: false,
    displayName: typeof profile.name === 'string' ? profile.name : 'Player',
    profilePicUrl: profile.picture?.data?.url,
  };
}
