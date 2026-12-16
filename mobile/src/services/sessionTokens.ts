import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface StoredTokens extends Tokens {
  expiresAt: number;
}

const KEY = 'bullfight.session';
let cached: StoredTokens | null | undefined;
let generation = 0;
let writes = Promise.resolve();
const clearedListeners = new Set<() => void>();

function enqueue(write: () => Promise<void>): Promise<void> {
  const pending = writes.catch(() => {}).then(write);
  writes = pending;
  return pending;
}

export function sessionGeneration(): number {
  return generation;
}

export function onSessionCleared(listener: () => void): () => void {
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

export async function readTokens(): Promise<StoredTokens | null> {
  if (cached !== undefined) return cached;
  const started = generation;
  // Old unencrypted tokens are deliberately invalidated, not migrated.
  await Promise.all([AsyncStorage.removeItem('accessToken'), AsyncStorage.removeItem('refreshToken')]);
  const raw = Platform.OS === 'web' ? null : await SecureStore.getItemAsync(KEY);
  let tokens: StoredTokens | null = null;
  try {
    const parsed = raw ? JSON.parse(raw) : null;
    if (typeof parsed?.accessToken === 'string' && typeof parsed?.refreshToken === 'string' &&
        Number.isFinite(parsed?.expiresAt)) tokens = parsed;
  } catch {
    tokens = null;
  }
  if (generation !== started) return cached ?? null;
  cached = tokens;
  return cached;
}

export async function saveTokens(tokens: Tokens, expectedGeneration: number): Promise<boolean> {
  if (generation !== expectedGeneration) return false;
  if (!tokens.accessToken || !tokens.refreshToken || !Number.isFinite(tokens.expiresIn) || tokens.expiresIn <= 0) {
    throw new Error('The server returned an invalid session');
  }
  const stored = { ...tokens, expiresAt: Date.now() + tokens.expiresIn * 1000 };
  cached = stored;
  if (Platform.OS !== 'web') {
    await enqueue(() => SecureStore.setItemAsync(KEY, JSON.stringify(stored), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }));
  }
  return generation === expectedGeneration;
}

export async function clearTokens(notify = true): Promise<void> {
  generation++;
  cached = null;
  if (notify) for (const listener of clearedListeners) listener();
  await enqueue(async () => {
    await Promise.all([AsyncStorage.removeItem('accessToken'), AsyncStorage.removeItem('refreshToken')]);
    if (Platform.OS !== 'web') await SecureStore.deleteItemAsync(KEY);
  });
}
