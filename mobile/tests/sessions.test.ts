/// <reference types="../../server/node_modules/@types/jest" />
import axios from '../../mobile/node_modules/axios';
import * as tokens from '../../mobile/src/services/sessionTokens';
import { api } from '../../mobile/src/services/api';
import { socketService } from '../../mobile/src/services/socket';
import { useAuthStore } from '../../mobile/src/stores/authStore';
import { usePreferencesStore } from '../../mobile/src/stores/preferencesStore';
import { io } from '../../mobile/node_modules/socket.io-client';
import AsyncStorage from '../../mobile/node_modules/@react-native-async-storage/async-storage';
import * as reminders from '../../mobile/src/services/reminders';
import * as SecureStore from '../../mobile/node_modules/expo-secure-store';

jest.mock('../../mobile/node_modules/react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('../../mobile/node_modules/expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: jest.fn(async () => null), setItemAsync: jest.fn(async () => {}),
  deleteItemAsync: jest.fn(async () => {}),
}));
jest.mock('../../mobile/node_modules/@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null), setItem: jest.fn(async () => {}), removeItem: jest.fn(async () => {}),
}));
jest.mock('../../mobile/src/services/config', () => ({
  API_ORIGIN: 'http://127.0.0.1:3000', assertApiConfigured: () => {},
}));
jest.mock('../../mobile/src/services/reminders', () => ({
  scheduleDailyReminder: jest.fn(async () => 'reminder'), cancelDailyReminder: jest.fn(async () => {}),
}));
jest.mock('../../mobile/node_modules/socket.io-client', () => ({
  io: jest.fn((_url, options) => {
    const { EventEmitter } = require('events');
    const socket = new EventEmitter();
    socket.connected = false;
    socket.disconnect = jest.fn(() => { socket.connected = false; });
    socket.connect = jest.fn(() => {
      options.auth(() => { socket.connected = true; socket.emit('connect'); });
      return socket;
    });
    socket.timeout = () => socket;
    return socket;
  }),
}));

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const session = (name = 'alice', expiresIn = 900) => ({
  accessToken: `${name}-access`, refreshToken: `${name}-refresh`, expiresIn,
});
const setSession = (name = 'alice', expiresIn = 900) =>
  tokens.saveTokens(session(name, expiresIn), tokens.sessionGeneration());

beforeEach(async () => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  socketService.disconnect();
  await tokens.clearTokens();
  useAuthStore.setState({ user: null, isLoading: false, isAuthenticated: false });
  usePreferencesStore.setState({ hydrated: true, soundEffects: true, music: false, notifications: false });
});
afterEach(() => { socketService.disconnect(); });

test('parallel refreshes share one rotation and persist the replacement token', async () => {
  await setSession('alice', 1);
  const refresh = jest.spyOn(axios, 'post').mockResolvedValue({ data: session('fresh') });
  expect(await Promise.all([api.getAccessToken(), api.getAccessToken()])).toEqual(['fresh-access', 'fresh-access']);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect((await tokens.readTokens())?.refreshToken).toBe('fresh-refresh');
});

test('an in-flight refresh cannot restore a session after logout', async () => {
  await setSession('alice', 1);
  let release!: (value: any) => void;
  jest.spyOn(axios, 'post').mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const pending = api.getAccessToken();
  const rejected = expect(pending).rejects.toThrow('Session changed');
  await tick();
  await tokens.clearTokens();
  release({ data: session('stale') });
  await rejected;
  expect(await tokens.readTokens()).toBeNull();
});

test('parallel unauthorized requests rotate once and retry with the new identity-bound token', async () => {
  await setSession();
  const refresh = jest.spyOn(axios, 'post').mockResolvedValue({ data: session('fresh') });
  (api as any).client.defaults.adapter = async (config: any) => {
    if (!config._retry) throw { config, response: { status: 401 } };
    expect(config.headers.Authorization).toBe('Bearer fresh-access');
    return { data: { id: 'alice' }, status: 200, statusText: 'OK', headers: {}, config };
  };
  expect(await Promise.all([api.getMe(), api.getMe()])).toEqual([{ id: 'alice' }, { id: 'alice' }]);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test('network outages retain the session, while a rejected refresh clears it', async () => {
  await setSession('alice', 1);
  const refresh = jest.spyOn(axios, 'post').mockRejectedValueOnce(new Error('offline'));
  await expect(api.getAccessToken()).rejects.toThrow('offline');
  expect(await tokens.readTokens()).not.toBeNull();
  refresh.mockRejectedValueOnce({ response: { status: 401 } });
  await expect(api.getAccessToken()).rejects.toMatchObject({ response: { status: 401 } });
  expect(await tokens.readTokens()).toBeNull();
});

test('a protected request cannot switch to another account while waiting for credentials', async () => {
  await setSession();
  const original = await tokens.readTokens();
  let release!: (value: any) => void;
  jest.spyOn(tokens, 'readTokens').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const adapter = jest.fn();
  (api as any).client.defaults.adapter = adapter;
  const pending = api.getMe();
  const rejected = expect(pending).rejects.toThrow('Session changed');
  await tick();
  await tokens.clearTokens();
  await setSession('bob');
  release(original);
  await rejected;
  expect(adapter).not.toHaveBeenCalled();
});

test('socket connection is single-flight and retains listeners registered before connection', async () => {
  await setSession();
  const listener = jest.fn();
  socketService.on('game_state', listener);
  const first = socketService.connect();
  const second = socketService.connect();
  expect(first).toBe(second);
  const socket = await first;
  socket.emit('game_state', { stage: 'preflop' });
  expect(io).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledTimes(1);
});

test('logout closes the old authenticated socket and the next account creates a new connection', async () => {
  await setSession();
  const oldSocket = await socketService.connect();
  const revoke = jest.spyOn(api, 'logout').mockResolvedValue();
  await useAuthStore.getState().logout();
  expect(oldSocket.disconnect).toHaveBeenCalled();
  expect(socketService.getSocket()).toBeNull();
  expect(await tokens.readTokens()).toBeNull();
  expect(revoke).toHaveBeenCalledWith('alice-access');
  await setSession('bob');
  expect(await socketService.connect()).not.toBe(oldSocket);
});

test('a delayed connection cannot create an authenticated socket after logout', async () => {
  await setSession();
  let release!: (value: string) => void;
  jest.spyOn(api, 'getAccessToken').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = socketService.connect();
  const rejected = expect(pending).rejects.toThrow('Session changed');
  await tokens.clearTokens();
  release('alice-access');
  await rejected;
  expect(io).not.toHaveBeenCalled();
});

test('secure-storage failure during sign-in never leaves a loading or authenticated session', async () => {
  jest.spyOn(SecureStore, 'deleteItemAsync').mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(useAuthStore.getState().guestLogin()).rejects.toThrow('storage unavailable');
  expect(useAuthStore.getState()).toMatchObject({ isLoading: false, isAuthenticated: false, user: null });
  expect(await tokens.readTokens()).toBeNull();
});

test('audio preferences persist serial updates without overwriting each other', async () => {
  await Promise.all([
    usePreferencesStore.getState().setAudio('music', true),
    usePreferencesStore.getState().setAudio('soundEffects', false),
  ]);
  expect(usePreferencesStore.getState()).toMatchObject({ music: true, soundEffects: false });
  expect(JSON.parse((AsyncStorage.setItem as jest.Mock).mock.calls.at(-1)[1]))
    .toMatchObject({ music: true, soundEffects: false });
});

test('denied notification permission never enables reminders', async () => {
  jest.spyOn(reminders, 'scheduleDailyReminder').mockRejectedValueOnce(new Error('permission denied'));
  await expect(usePreferencesStore.getState().setReminders(true)).rejects.toThrow('permission denied');
  expect(usePreferencesStore.getState().notifications).toBe(false);
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
});

test('disabling reminders cancels the real schedule and persists the disabled preference', async () => {
  await usePreferencesStore.getState().setReminders(true);
  expect(usePreferencesStore.getState().notifications).toBe(true);
  await usePreferencesStore.getState().setReminders(false);
  expect(reminders.cancelDailyReminder).toHaveBeenCalled();
  expect(usePreferencesStore.getState().notifications).toBe(false);
});
