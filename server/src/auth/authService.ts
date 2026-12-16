import bcrypt from 'bcryptjs';
import { createHash, randomUUID } from 'crypto';
import { getContainer } from '../config/cosmos';
import { VipLevel } from '../../../shared/types';
import { SIGNUP_BONUS_CHIPS } from '../../../shared/constants';
import { createSession } from './sessions';
import { verifyAppleToken, verifyFacebookToken, verifyGoogleToken, ProviderIdentity } from './providerTokens';

export { refreshAccessToken, verifyAccessToken } from './sessions';

type AuthProvider = 'email' | 'guest' | 'google' | 'apple' | 'facebook';

function newPlayer(id: string, provider: AuthProvider, displayName: string) {
  return {
    id, email: '', emailVerified: false, displayName: displayName.trim().slice(0, 30) || 'Player',
    authProviders: [provider],
    chips: SIGNUP_BONUS_CHIPS, vipLevel: VipLevel.BRONZE, vipXp: 0,
    gamesPlayed: 0, gamesWon: 0, biggestWin: 0,
    totalChipsEarned: SIGNUP_BONUS_CHIPS, onlineStatus: 'online',
    createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString(),
  };
}

function safeUser(user: any) {
  const { passwordHash: _, _rid, _self, _etag, _attachments, _ts, ...profile } = user;
  return profile;
}

function identityId(provider: AuthProvider, subject: string) {
  return `${provider}_${createHash('sha256').update(subject).digest('hex')}`;
}

async function completeLogin(user: any) {
  return { user: safeUser(user), tokens: await createSession(user.id) };
}

export async function signup(email: string, password: string, displayName: string) {
  email = email.trim().toLowerCase();
  const container = getContainer('users');
  const { resources } = await container.items.query({
    query: 'SELECT c.id FROM c WHERE LOWER(c.email) = @email AND ARRAY_CONTAINS(c.authProviders, "email")',
    parameters: [{ name: '@email', value: email }],
  }).fetchAll();
  if (resources.length) throw new Error('Email already registered');

  const user = {
    ...newPlayer(identityId('email', email), 'email', displayName),
    email, passwordHash: await bcrypt.hash(password, 12),
  };
  try {
    await container.items.create(user);
  } catch (error: any) {
    if (error.code === 409) throw new Error('Email already registered');
    throw error;
  }
  return completeLogin(user);
}

export async function login(email: string, password: string) {
  const container = getContainer('users');
  const { resources } = await container.items.query({
    query: 'SELECT * FROM c WHERE LOWER(c.email) = @email AND ARRAY_CONTAINS(c.authProviders, "email")',
    parameters: [{ name: '@email', value: email.trim().toLowerCase() }],
  }).fetchAll();
  const user = resources[0];
  if (!user?.passwordHash || !await bcrypt.compare(password, user.passwordHash)) {
    throw new Error('Invalid email or password');
  }
  user.lastLoginAt = new Date().toISOString();
  user.onlineStatus = 'online';
  await container.item(user.id, user.id).replace(user);
  return completeLogin(user);
}

export async function guestLogin() {
  const id = randomUUID();
  const user = newPlayer(id, 'guest', `Guest_${id.slice(0, 6)}`);
  await getContainer('users').items.create(user);
  return completeLogin(user);
}

async function providerSignIn(
  provider: 'google' | 'apple' | 'facebook',
  identity: ProviderIdentity,
) {
  const container = getContainer('users');
  const id = identityId(provider, identity.subject);
  let user: any;
  let isNewUser = false;
  try {
    const { resource } = await container.item(id, id).read();
    user = resource;
  } catch (error: any) {
    if (error.code !== 404) throw error;
  }
  if (!user) {
    if (provider !== 'facebook') {
      const { resources: legacy } = await container.items.query({
        query: `SELECT c.id FROM c WHERE c.id != @id AND ARRAY_CONTAINS(c.authProviders, @provider)
          AND ((@email != "" AND LOWER(c.email) = @email) OR (@provider = "apple" AND c.appleUserId = @subject))`,
        parameters: [
          { name: '@email', value: identity.emailVerified ? (identity.email ?? '').toLowerCase() : '' },
          { name: '@id', value: id }, { name: '@provider', value: provider },
          { name: '@subject', value: identity.subject },
        ],
      }).fetchAll();
      if (legacy.length) {
        throw Object.assign(new Error('This existing account needs secure recovery. Use its email/password login if available, or contact the game operator.'), {
          code: 'ACCOUNT_RECOVERY_REQUIRED',
        });
      }
    }
    user = {
      ...newPlayer(id, provider, identity.displayName),
      providerSubject: identity.subject,
      email: identity.email || '', emailVerified: identity.emailVerified,
      ...(identity.profilePicUrl ? { profilePicUrl: identity.profilePicUrl } : {}),
    };
    try {
      await container.items.create(user);
      isNewUser = true;
    } catch (error: any) {
      if (error.code !== 409) throw error;
      const { resource } = await container.item(id, id).read();
      if (!resource) throw new Error('Could not load player account');
      user = resource;
    }
  }
  // Email is profile data, never proof that two provider accounts may be linked.
  if (user.providerSubject !== identity.subject || !user.authProviders?.includes(provider)) {
    throw new Error('Identity does not match player account');
  }
  user.lastLoginAt = new Date().toISOString();
  user.onlineStatus = 'online';
  await container.item(id, id).replace(user);
  return { ...await completeLogin(user), isNewUser };
}

export async function googleSignIn(idToken: string) {
  return providerSignIn('google', await verifyGoogleToken(idToken));
}

export async function appleSignIn(idToken: string) {
  return providerSignIn('apple', await verifyAppleToken(idToken));
}

export async function facebookSignIn(accessToken: string) {
  return providerSignIn('facebook', await verifyFacebookToken(accessToken));
}

export async function getUserById(userId: string) {
  try {
    const { resource } = await getContainer('users').item(userId, userId).read();
    return resource ? safeUser(resource) : null;
  } catch (error: any) {
    if (error.code === 404) return null;
    throw error;
  }
}
