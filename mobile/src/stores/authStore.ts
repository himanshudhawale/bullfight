import { create } from 'zustand';
import { api } from '../services/api';
import { socketService } from '../services/socket';
import { clearTokens, onSessionCleared, readTokens, sessionGeneration } from '../services/sessionTokens';

interface User {
  id: string;
  email: string;
  displayName: string;
  profilePicUrl?: string;
  statusText?: string;
  chips: number;
  vipLevel: number;
  vipXp: number;
  gamesPlayed: number;
  gamesWon: number;
  biggestWin?: number;
  loginStreak?: number;
  lastStreakClaimDate?: string;
  lastHourlyBonusAt?: string;
  lastBrokeBonusAt?: string;
  claimedPackages?: string[];
  authProviders?: string[];
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  signup: (email: string, password: string, displayName: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  guestLogin: () => Promise<void>;
  googleSignIn: (idToken: string) => Promise<void>;
  appleSignIn: (idToken: string) => Promise<void>;
  facebookSignIn: (accessToken: string) => Promise<void>;
  logout: () => Promise<void>;
  loadUser: () => Promise<void>;
  clearError: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => {
  const authenticate = async (action: () => Promise<{ user: User }>) => {
    if (get().isLoading) return;
    set({ isLoading: true, error: null });
    socketService.disconnect();
    let generation = sessionGeneration();
    try {
      const clearing = clearTokens(false);
      generation = sessionGeneration();
      await clearing;
      const { user } = await action();
      if (generation !== sessionGeneration()) return;
      set({ user, isAuthenticated: true, isLoading: false });
    } catch (error: any) {
      if (generation !== sessionGeneration()) return;
      await clearTokens(false).catch(() => {});
      set({
        user: null, isAuthenticated: false, isLoading: false,
        error: error.response?.data?.error || error.message || 'Sign-in failed. Please try again.',
      });
      throw error;
    }
  };
  return {
    user: null, isAuthenticated: false, isLoading: true, error: null,
    signup: (email, password, name) => authenticate(() => api.signup(email, password, name)),
    login: (email, password) => authenticate(() => api.login(email, password)),
    guestLogin: () => authenticate(() => api.guestLogin()),
    googleSignIn: token => authenticate(() => api.googleSignIn(token)),
    appleSignIn: token => authenticate(() => api.appleSignIn(token)),
    facebookSignIn: token => authenticate(() => api.facebookSignIn(token)),
    logout: async () => {
      socketService.disconnect();
      const tokens = await readTokens();
      let warning: string | null = null;
      await clearTokens().catch(() => { warning = 'Could not clear secure storage. Please retry signing out when connected.'; });
      const generation = sessionGeneration();
      set({ user: null, isAuthenticated: false, isLoading: false, error: null });
      if (tokens) await api.logout(tokens.accessToken).catch(() => {
        warning = 'Signed out locally. Your online session could not be revoked; reconnect to sign in and retry logout.';
      });
      if (generation === sessionGeneration() && warning) set({ error: warning });
    },
    loadUser: async () => {
      const generation = sessionGeneration();
      try {
        if (!await readTokens()) {
          if (generation === sessionGeneration()) set({ isLoading: false });
          return;
        }
        const user = await api.getMe();
        if (generation === sessionGeneration()) set({ user, isAuthenticated: true, isLoading: false });
      } catch (error: any) {
        if (generation !== sessionGeneration()) return;
        if (error.response?.status === 401 || error.response?.status === 404) await clearTokens();
        set({ isLoading: false, error: 'Could not load your profile. Check your connection and try again.' });
      }
    },
    clearError: () => set({ error: null }),
  };
});

onSessionCleared(() => {
  socketService.disconnect();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false });
});
