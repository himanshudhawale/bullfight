import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { cancelDailyReminder, scheduleDailyReminder } from '../services/reminders';

interface Preferences {
  soundEffects: boolean;
  music: boolean;
  notifications: boolean;
}
interface PreferencesState extends Preferences {
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setAudio: (key: 'soundEffects' | 'music', enabled: boolean) => Promise<void>;
  setReminders: (enabled: boolean) => Promise<void>;
}
const KEY = 'bullfight.preferences';
let hydration: Promise<void> | null = null;
let writes = Promise.resolve();

export const usePreferencesStore = create<PreferencesState>((set, get) => {
  const save = async (updates: Partial<Preferences>) => {
    const current = get();
    const next = { soundEffects: current.soundEffects, music: current.music,
      notifications: current.notifications, ...updates };
    await AsyncStorage.setItem(KEY, JSON.stringify(next));
    set(next);
  };
  const enqueue = (action: () => Promise<void>) => {
    const pending = writes.catch(() => {}).then(async () => { await get().hydrate(); await action(); });
    writes = pending;
    return pending;
  };
  return {
    soundEffects: true, music: false, notifications: false, hydrated: false,
    hydrate: () => {
      if (hydration) return hydration;
      hydration = (async () => {
        try {
          const raw = await AsyncStorage.getItem(KEY);
          const data = raw ? JSON.parse(raw) : {};
          const safe: Partial<Preferences> = {};
          for (const key of ['soundEffects', 'music', 'notifications'] as const) {
            if (typeof data[key] === 'boolean') safe[key] = data[key];
          }
          set(safe);
        } catch { /* Keep safe defaults when stored preferences cannot be read. */ }
        finally { set({ hydrated: true }); }
      })();
      return hydration;
    },
    setAudio: (key, enabled) => enqueue(() => save({ [key]: enabled })),
    setReminders: enabled => enqueue(async () => {
      if (enabled) {
        await scheduleDailyReminder();
        try { await save({ notifications: true }); }
        catch (error) { await cancelDailyReminder(); throw error; }
      } else {
        await cancelDailyReminder();
        await save({ notifications: false });
      }
    }),
  };
});
