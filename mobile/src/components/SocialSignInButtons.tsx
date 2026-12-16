import React, { useEffect, useState } from 'react';
import { Alert, Platform, Text, View } from 'react-native';
import Constants from 'expo-constants';
import * as Google from 'expo-auth-session/providers/google';
import * as WebBrowser from 'expo-web-browser';
import * as AppleAuthentication from 'expo-apple-authentication';
import GradientButton from './GradientButton';
import { useAuthStore } from '../stores/authStore';
import { colors } from '../theme';

WebBrowser.maybeCompleteAuthSession();
const googleId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
const facebookConfigured = Boolean(process.env.EXPO_PUBLIC_FACEBOOK_APP_ID &&
  process.env.EXPO_PUBLIC_FACEBOOK_CLIENT_TOKEN);
const nativeBuild = Constants.executionEnvironment !== 'storeClient';

function GoogleWebButton() {
  const signIn = useAuthStore(state => state.googleSignIn);
  const [request, response, prompt] = Google.useIdTokenAuthRequest({ clientId: googleId! });
  useEffect(() => {
    if (response?.type === 'success') {
      const token = response.params.id_token;
      if (token) void signIn(token).catch(() => {});
    } else if (response?.type === 'error') {
      Alert.alert('Google sign-in', 'Sign-in could not be completed. Please try again.');
    }
  }, [response, signIn]);
  return <GradientButton title="Continue with Google" variant="secondary" disabled={!request}
    onPress={() => { void prompt().catch(() => Alert.alert('Google sign-in', 'Unable to open sign-in.')); }} />;
}

export default function SocialSignInButtons() {
  const { googleSignIn, facebookSignIn, appleSignIn } = useAuthStore();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await action(); } catch (error: any) {
      if (error.code !== 'ERR_REQUEST_CANCELED' && error.code !== 'SIGN_IN_CANCELLED') {
        Alert.alert('Sign-in unavailable', error.response?.data?.error ??
          'Check your connection and provider configuration. Native sign-in requires a development or release build.');
      }
    } finally { setBusy(false); }
  };
  const googleNative = () => run(async () => {
    const { GoogleSignin } = await import('@react-native-google-signin/google-signin');
    GoogleSignin.configure({ webClientId: googleId,
      iosClientId: process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID });
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const result = await GoogleSignin.signIn();
    if (result.type === 'success') {
      if (!result.data.idToken) throw new Error('Google did not provide an identity token');
      await googleSignIn(result.data.idToken);
    }
  });
  const facebook = () => run(async () => {
    const { Settings, LoginManager, AccessToken } = await import('react-native-fbsdk-next');
    Settings.initializeSDK();
    LoginManager.logOut();
    const result = await LoginManager.logInWithPermissions(['public_profile', 'email']);
    if (!result.isCancelled) {
      const token = await AccessToken.getCurrentAccessToken();
      if (!token) throw new Error('Facebook did not provide an access token');
      await facebookSignIn(token.accessToken);
    }
  });
  return (
    <View style={{ gap: 10 }}>
      {googleId && Platform.OS === 'web' ? <GoogleWebButton /> :
        <GradientButton title="Continue with Google" variant="secondary"
          disabled={!googleId || !nativeBuild || busy || (Platform.OS === 'ios' &&
            (!process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID || !process.env.EXPO_PUBLIC_GOOGLE_IOS_URL_SCHEME))}
          onPress={googleNative} />}
      <GradientButton title="Continue with Facebook" variant="secondary"
        disabled={!facebookConfigured || !nativeBuild || Platform.OS !== 'android' || busy} onPress={facebook} />
      {Platform.OS === 'ios' && <AppleAuthentication.AppleAuthenticationButton
        buttonType={AppleAuthentication.AppleAuthenticationButtonType.SIGN_IN}
        buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.WHITE}
        cornerRadius={12} style={{ height: 48, width: '100%' }}
        onPress={() => { void run(async () => {
          const result = await AppleAuthentication.signInAsync({ requestedScopes: [
            AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
            AppleAuthentication.AppleAuthenticationScope.EMAIL,
          ] });
          if (result.identityToken) await appleSignIn(result.identityToken);
        }); }} />}
      {(!googleId || !facebookConfigured || !nativeBuild || Platform.OS !== 'android') &&
        <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18, textAlign: 'center' }}>
          Unavailable sign-in options need provider setup. Facebook is available in configured Android builds.
        </Text>}
    </View>
  );
}
