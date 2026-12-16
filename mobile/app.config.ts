import type { ExpoConfig, ConfigContext } from 'expo/config';

export default ({ config }: ConfigContext): ExpoConfig => {
  const plugins = [...(config.plugins ?? []), 'expo-apple-authentication'];
  const googleScheme = process.env.EXPO_PUBLIC_GOOGLE_IOS_URL_SCHEME;
  if (googleScheme) {
    plugins.push(['@react-native-google-signin/google-signin', { iosUrlScheme: googleScheme }]);
  }
  const facebookId = process.env.EXPO_PUBLIC_FACEBOOK_APP_ID;
  const facebookClientToken = process.env.EXPO_PUBLIC_FACEBOOK_CLIENT_TOKEN;
  if (facebookId && facebookClientToken) {
    plugins.push(['react-native-fbsdk-next', {
      appID: facebookId, clientToken: facebookClientToken, displayName: config.name,
      scheme: `fb${facebookId}`, advertiserIDCollectionEnabled: false,
      autoLogAppEventsEnabled: false, isAutoInitEnabled: false,
    }]);
  }
  return { ...config, name: config.name!, slug: config.slug!, plugins,
    ios: { ...config.ios, usesAppleSignIn: true } };
};
