import { Platform } from 'react-native';
import Constants from 'expo-constants';

const configuredOrigin = process.env.EXPO_PUBLIC_API_URL?.trim().replace(/\/+$/, '');
const developmentHost = Constants.expoConfig?.hostUri?.split(':')[0];

export const API_ORIGIN = configuredOrigin || (__DEV__
  ? developmentHost ? `http://${developmentHost}:3000`
    : Platform.OS === 'android' ? 'http://10.0.2.2:3000' : 'http://localhost:3000'
  : '');

export function assertApiConfigured(): void {
  if (!API_ORIGIN) throw new Error('The game server is not configured. Set EXPO_PUBLIC_API_URL before building.');
  const url = new URL(API_ORIGIN);
  if ((!__DEV__ && url.protocol !== 'https:') ||
      !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The game server must be a valid HTTPS origin without a path.');
  }
}
