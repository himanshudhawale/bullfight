import axios, { AxiosInstance } from 'axios';
import { API_ORIGIN, assertApiConfigured } from './config';
import { clearTokens, readTokens, saveTokens, sessionGeneration } from './sessionTokens';

const API_URL = `${API_ORIGIN}/api`;
const sessionEndpoints = new Set(['/auth/signup', '/auth/login', '/auth/guest', '/auth/google', '/auth/apple', '/auth/facebook']);

class ApiService {
  private client: AxiosInstance;
  private refreshing: { generation: number; promise: Promise<string> } | null = null;

  constructor() {
    this.client = axios.create({
      baseURL: API_URL,
      timeout: 10000,
      headers: { 'Content-Type': 'application/json' },
    });

    // Attach access token to every request
    this.client.interceptors.request.use(async (config) => {
      const generation = (config as any)._sessionGeneration ?? sessionGeneration();
      assertApiConfigured();
      if (!sessionEndpoints.has(config.url || '')) {
        const tokens = await readTokens();
        if (tokens) config.headers.Authorization = `Bearer ${await this.getAccessToken()}`;
      }
      if (generation !== sessionGeneration()) throw new Error('Session changed');
      (config as any)._sessionGeneration = generation;
      return config;
    });

    // Auto-refresh on 401
    this.client.interceptors.response.use(
      (response) => response,
      async (error) => {
        const originalRequest = error.config;
        if (error.response?.status === 401 && originalRequest && !originalRequest._retry &&
            !sessionEndpoints.has(originalRequest.url || '') &&
            originalRequest._sessionGeneration === sessionGeneration()) {
          originalRequest._retry = true;
          try {
            const accessToken = await this.refreshSession();
            if (originalRequest._sessionGeneration !== sessionGeneration()) throw new Error('Session changed');
            originalRequest.headers.Authorization = `Bearer ${accessToken}`;
            return this.client(originalRequest);
          } catch {
            throw error;
          }
        }
        return Promise.reject(error);
      }
    );
  }

  // ---- Auth ----
  private async authenticate(path: string, payload: unknown) {
    const generation = sessionGeneration();
    const { data } = await this.client.post(path, payload, { _sessionGeneration: generation } as any);
    if (!await saveTokens(data.tokens, generation)) throw new Error('Sign-in was cancelled');
    return data;
  }

  async getAccessToken(): Promise<string> {
    const generation = sessionGeneration();
    const tokens = await readTokens();
    if (generation !== sessionGeneration()) throw new Error('Session changed');
    if (!tokens) throw new Error('Please sign in to play online');
    return tokens.expiresAt > Date.now() + 60_000 ? tokens.accessToken : this.refreshSession();
  }

  private refreshSession(): Promise<string> {
    const generation = sessionGeneration();
    if (this.refreshing?.generation === generation) return this.refreshing.promise;
    const promise = (async () => {
      try {
        assertApiConfigured();
        const tokens = await readTokens();
        if (!tokens) throw new Error('No session');
        const { data } = await axios.post(`${API_URL}/auth/refresh`, {
          refreshToken: tokens.refreshToken,
        }, { timeout: 10_000 });
        if (!await saveTokens(data, generation)) throw new Error('Session changed');
        return data.accessToken as string;
      } catch (error: any) {
        if (generation === sessionGeneration() && (!error.response || error.response.status === 401)) {
          // A network outage is not proof that a session was revoked.
          if (error.response?.status === 401) await clearTokens();
        }
        throw error;
      } finally {
        if (this.refreshing?.generation === generation) this.refreshing = null;
      }
    })();
    this.refreshing = { generation, promise };
    return promise;
  }

  async logout(accessToken: string) {
    assertApiConfigured();
    await axios.post(`${API_URL}/auth/logout`, {}, {
      headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10_000,
    });
  }

  async guestLogin() {
    return this.authenticate('/auth/guest', {});
  }

  async signup(email: string, password: string, displayName: string) {
    return this.authenticate('/auth/signup', { email, password, displayName });
  }

  async login(email: string, password: string) {
    return this.authenticate('/auth/login', { email, password });
  }

  async googleSignIn(idToken: string) {
    return this.authenticate('/auth/google', { idToken });
  }

  async appleSignIn(idToken: string) {
    return this.authenticate('/auth/apple', { idToken });
  }

  async facebookSignIn(accessToken: string) {
    return this.authenticate('/auth/facebook', { accessToken });
  }

  async getMe() {
    const { data } = await this.client.get('/auth/me');
    return data;
  }

  // ---- User / Profile ----
  async updateProfile(updates: Record<string, any>) {
    const { data } = await this.client.patch('/users/profile', updates);
    return data;
  }

  async getUserProfile(userId: string) {
    const { data } = await this.client.get(`/users/${userId}`);
    return data;
  }

  async getChipBalance() {
    const { data } = await this.client.get('/users/chips/balance');
    return data;
  }

  // buyChips removed — no IAP in v1.0

  // ---- Bonuses ----
  async claimStreakBonus() {
    const { data } = await this.client.post('/users/bonus/streak');
    return data;
  }

  async claimHourlyBonus() {
    const { data } = await this.client.post('/users/bonus/hourly');
    return data;
  }

  async claimBrokeBonus() {
    const { data } = await this.client.post('/users/bonus/broke');
    return data;
  }

  async claimPackageBonus(packageId: string) {
    const { data } = await this.client.post('/users/bonus/package', { packageId });
    return data;
  }

  // ---- VIP ----
  // subscribeVip removed — no IAP

  async claimVipDaily() {
    const { data } = await this.client.post('/users/vip/daily');
    return data;
  }

  // ---- Mail / Inbox ----
  async getMail() {
    const { data } = await this.client.get('/mail');
    return data;
  }

  async claimMail(id: string) {
    const { data } = await this.client.post(`/mail/${id}/claim`);
    return data;
  }

  async markMailRead(id: string) {
    const { data } = await this.client.post(`/mail/${id}/read`);
    return data;
  }

  async deleteMail(id: string) {
    const { data } = await this.client.delete(`/mail/${id}`);
    return data;
  }

  async claimAllMail() {
    const { data } = await this.client.post('/mail/claim-all');
    return data;
  }

  // ---- Leaderboard ----
  async getLeaderboard(): Promise<Array<{ userId: string; displayName: string; netChips: number; totalChips: number; vipLevel: number }>> {
    const { data } = await this.client.get('/game/leaderboard');
    return data;
  }

  // ---- Friends ----
  async sendFriendRequest(toUserId: string) {
    const { data } = await this.client.post('/friends/request', { toUserId });
    return data;
  }

  async acceptFriendRequest(friendshipId: string) {
    const { data } = await this.client.post('/friends/accept', { requestId: friendshipId });
    return data;
  }

  async removeFriend(friendUserId: string, block = false) {
    const { data } = await this.client.post('/friends/remove', { friendUserId, block });
    return data;
  }

  async declineFriendRequest(requestId: string) {
    await this.client.post('/friends/decline', { requestId });
  }

  async getFriendsList() {
    const { data } = await this.client.get('/friends/list');
    return data.map((friend: { userId: string; online: boolean; onlineStatus?: string }) => ({
      ...friend, id: friend.userId, friendId: friend.userId,
      onlineStatus: friend.onlineStatus ?? (friend.online ? 'online' : 'offline'),
    }));
  }

  async getPendingRequests() {
    const { data } = await this.client.get('/friends/pending');
    return data.map((request: { requestId: string }) => ({ ...request, id: request.requestId }));
  }

  async searchUsers(q: string) {
    const { data } = await this.client.get('/users/search', { params: { q } });
    return data;
  }

  // ---- Gifts ----
  async sendGift(toUserId: string, amount: number) {
    const { data } = await this.client.post('/friends/gift', { friendUserId: toUserId, amount });
    return data;
  }

  async getGiftHistory() {
    const { data } = await this.client.get('/friends/gifts');
    return data;
  }

  async getGiftLimit() {
    const { data } = await this.client.get('/friends/gift-limit');
    return data;
  }

  // ---- Clubs ----
  async createClub(body: { name: string; description?: string; isPublic?: boolean; minVipLevel?: number }) {
    const { name, description, ...settings } = body;
    const { data } = await this.client.post('/clubs', { name, description, settings });
    return data;
  }

  async getClubs({ search, page = 1, mine }: { search?: string; page?: number; mine?: boolean } = {}) {
    const { data } = await this.client.get('/clubs', { params: { name: search, offset: (page - 1) * 20, mine } });
    return data;
  }

  async getClub(clubId: string) {
    const { data } = await this.client.get(`/clubs/${clubId}`);
    return {
      ...data, ...data.settings,
      members: data.members.map((m: { memberUserId: string }) => ({ ...m, userId: m.memberUserId })),
    };
  }

  async joinClub(clubId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/join`);
    return data;
  }

  async leaveClub(clubId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/leave`);
    return data;
  }

  async inviteToClub(clubId: string, friendId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/invite`, { friendId });
    return data;
  }

  async approveClubMember(clubId: string, userId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/approve`, { userId });
    return data;
  }

  async kickClubMember(clubId: string, userId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/kick`, { userId });
    return data;
  }

  async promoteClubMember(clubId: string, userId: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/promote`, { userId });
    return data;
  }

  async donateToClub(clubId: string, amount: number) {
    const { data } = await this.client.post(`/clubs/${clubId}/donate`, { amount });
    return data;
  }

  async getClubRankings(clubId: string) {
    const { data } = await this.client.get(`/clubs/${clubId}/rankings`);
    return data.map((entry: { donorUserId: string; donorDisplayName: string; totalDonated: number }) => ({
      userId: entry.donorUserId, displayName: entry.donorDisplayName, amount: entry.totalDonated,
    }));
  }

  async getClubChat(clubId: string) {
    const { data } = await this.client.get(`/clubs/${clubId}/chat`);
    return data;
  }

  async sendClubChat(clubId: string, message: string) {
    const { data } = await this.client.post(`/clubs/${clubId}/chat`, { message });
    return data;
  }

  async updateClubSettings(clubId: string, settings: Record<string, any>) {
    const { data } = await this.client.put(`/clubs/${clubId}/settings`, settings);
    return data;
  }

  async deleteClub(clubId: string) {
    const { data } = await this.client.delete(`/clubs/${clubId}`);
    return data;
  }

  // ---- Missions & Achievements ----
  async getMissions() {
    const { data } = await this.client.get('/missions');
    return data;
  }

  async getAchievements() {
    const { data } = await this.client.get('/missions/achievements');
    return data.achievements;
  }

  async claimMission(missionId: string) {
    const { data } = await this.client.post(`/missions/${encodeURIComponent(missionId)}/claim`);
    return data;
  }

  // ---- Lucky Spin ----
  async getSpinStatus() {
    const { data } = await this.client.get('/lucky-spin/status');
    return data;
  }

  async spin(useFree: boolean) {
    const { data } = await this.client.post('/lucky-spin', { useFree });
    return data;
  }

  async getSpinHistory() {
    const { data } = await this.client.get('/lucky-spin/history');
    return data;
  }

  async getJackpot() {
    const { data } = await this.client.get('/lucky-spin/jackpot');
    return data;
  }

}

export const api = new ApiService();
