import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { useAudioPlayer, useAudioPlayerStatus, setAudioModeAsync } from 'expo-audio';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useAuthStore } from '../stores/authStore';
import { onSoundEffect } from '../services/audioEffects';

export default function AudioManager() {
  const { hydrated, music, soundEffects } = usePreferencesStore();
  const signedIn = useAuthStore(state => state.isAuthenticated);
  const [active, setActive] = useState(AppState.currentState === 'active');
  const loop = useAudioPlayer(require('../../assets/audio/lounge.wav'));
  const bet = useAudioPlayer(require('../../assets/audio/bet.wav'));
  const win = useAudioPlayer(require('../../assets/audio/win.wav'));
  const status = useAudioPlayerStatus(loop);
  useEffect(() => {
    void setAudioModeAsync({ playsInSilentMode: false, shouldPlayInBackground: false,
      interruptionMode: 'mixWithOthers' }).catch(() => {});
    const subscription = AppState.addEventListener('change', state => setActive(state === 'active'));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    loop.loop = true; loop.volume = 0.13;
    if (hydrated && music && signedIn && active && status.isLoaded) loop.play();
    else loop.pause();
  }, [loop, hydrated, music, signedIn, active, status.isLoaded]);
  useEffect(() => {
    if (!soundEffects || !active || !signedIn) { bet.pause(); win.pause(); }
  }, [soundEffects, active, signedIn, bet, win]);
  useEffect(() => onSoundEffect(effect => {
    const prefs = usePreferencesStore.getState();
    if (!prefs.hydrated || !prefs.soundEffects || !active || !signedIn) return;
    const player = effect === 'bet' ? bet : win;
    player.volume = 0.25;
    void player.seekTo(0).then(() => {
      if (usePreferencesStore.getState().soundEffects && AppState.currentState === 'active' &&
          useAuthStore.getState().isAuthenticated) player.play();
    }).catch(() => {});
  }), [bet, win, active, signedIn]);
  return null;
}
