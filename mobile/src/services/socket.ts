import { io, Socket } from 'socket.io-client';
import type { PrivateRoomConfig } from '../../../shared/types';
import { api } from './api';
import { API_ORIGIN, assertApiConfigured } from './config';
import { clearTokens, readTokens, sessionGeneration } from './sessionTokens';

class SocketService {
  private socket: Socket | null = null;
  private socketGeneration = -1;
  private connecting: Promise<Socket> | null = null;
  private listeners = new Map<string, Set<(...args: any[]) => void>>();
  private pendingConnections = new Set<() => void>();
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;

  connect(): Promise<Socket> {
    const generation = sessionGeneration();
    if ((this.socket || this.connecting) && this.socketGeneration !== generation) this.disconnect();
    if (this.socket?.connected && this.socketGeneration === generation) return Promise.resolve(this.socket);
    if (this.connecting && this.socketGeneration === generation) return this.connecting;
    this.socketGeneration = generation;
    const pending = this.openConnection(generation);
    this.connecting = pending;
    void pending.finally(() => {
      if (this.connecting === pending) this.connecting = null;
    }).catch(() => {});
    return pending;
  }

  private async openConnection(generation: number): Promise<Socket> {
    assertApiConfigured();
    await api.getAccessToken();
    if (generation !== sessionGeneration()) throw new Error('Session changed');
    let socket = this.socket;
    if (!socket) {
      let authFailure: unknown = null;
      socket = io(API_ORIGIN, {
        autoConnect: false,
        auth: callback => {
          api.getAccessToken().then(token => {
            authFailure = null;
            callback({ token: generation === sessionGeneration() ? token : '' });
          }).catch(error => {
            authFailure = error;
            callback({});
          });
        },
        transports: ['websocket'], timeout: 10_000,
        reconnection: true, reconnectionAttempts: 10, reconnectionDelay: 1000,
      });
      this.socket = socket;
      for (const [event, listeners] of this.listeners) {
        for (const listener of listeners) socket.on(event, listener);
      }
      const currentSocket = socket;
      socket.on('connect', () => { void this.scheduleRenewal(currentSocket, generation); });
      socket.on('connect_error', error => {
        if ((error as Error & { data?: { code?: string } }).data?.code === 'UNAUTHORIZED' &&
            !authFailure && generation === sessionGeneration()) {
          void clearTokens().catch(() => {});
        }
      });
      socket.on('disconnect', reason => {
        if (reason === 'io server disconnect' && this.socket === currentSocket &&
            generation === sessionGeneration()) currentSocket.connect();
      });
    }
    if (socket.connected) return socket;
    const currentSocket = socket;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        currentSocket.off('connect', onConnect);
        currentSocket.off('connect_error', onError);
        this.pendingConnections.delete(cancel);
      };
      const cancel = () => { cleanup(); reject(new Error('Session ended')); };
      const onConnect = () => {
        cleanup();
        if (generation !== sessionGeneration()) reject(new Error('Session changed'));
        else resolve(currentSocket);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      this.pendingConnections.add(cancel);
      currentSocket.once('connect', onConnect);
      currentSocket.once('connect_error', onError);
      currentSocket.connect();
    });
  }

  disconnect(): void {
    if (this.renewalTimer) clearTimeout(this.renewalTimer);
    this.renewalTimer = null;
    for (const cancel of [...this.pendingConnections]) cancel();
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = null;
    this.connecting = null;
    this.socketGeneration = -1;
    this.listeners.clear();
  }

  private async scheduleRenewal(socket: Socket, generation: number, retryDelay?: number): Promise<void> {
    const tokens = await readTokens();
    if (!tokens || this.socket !== socket || !socket.connected || generation !== sessionGeneration()) return;
    if (this.renewalTimer) clearTimeout(this.renewalTimer);
    this.renewalTimer = setTimeout(() => {
      if (this.socket !== socket || !socket.connected || generation !== sessionGeneration()) return;
      void api.getAccessToken().then(token => {
        if (this.socket !== socket || !socket.connected || generation !== sessionGeneration()) return;
        socket.timeout(8000).emit('session:refresh', { token }, (error: Error | null, response: any) => {
          if (generation !== sessionGeneration()) return;
          if (!error && response?.code === 'UNAUTHORIZED') void clearTokens().catch(() => {});
          else void this.scheduleRenewal(socket, generation, error || !response?.ok ? 15_000 : undefined);
        });
      }).catch(() => { void this.scheduleRenewal(socket, generation, 15_000); });
    }, retryDelay ?? Math.max(1000, tokens.expiresAt - Date.now() - 60_000));
    (this.renewalTimer as any).unref?.();
  }

  getSocket(): Socket | null {
    return this.socket;
  }

  // ---- Bull Fight Actions ----
  joinTier(tier: string): void {
    this.socket?.emit('join_tier', { tier });
  }

  leaveTier(tier: string): void {
    this.socket?.emit('leave_tier', { tier });
  }

  placeBet(tier: string, betType: string, amount: number): void {
    this.socket?.emit('bet', { tier, betType, amount });
  }

  getLeaderboard(tier: string): void {
    this.socket?.emit('get_leaderboard', { tier });
  }

  sendEmote(tier: string, emoteId: string, target: 'a' | 'b'): void {
    this.socket?.emit('send_emote', { tier, emoteId, target });
  }

  sendPokerChat(tableId: string, messageId: string): void {
    this.socket?.emit('poker:send_chat', { tableId, messageId });
  }

  getHistory(tier: string): void {
    this.socket?.emit('get_history', { tier });
  }

  // ---- Chat / DM ----
  sendMessage(toUserId: string, text: string, cb: (result: { ok: boolean; error?: string }) => void): void {
    void this.request('send_message', { toUserId, text }, cb);
  }

  getChatHistory(withUserId: string, limit = 50): void {
    this.socket?.emit('get_chat_history', { withUserId, limit });
  }

  // ---- Private Rooms ----
  private async request(event: string, payload: unknown, cb?: (res: any) => void): Promise<void> {
    const generation = sessionGeneration();
    try {
      const socket = await this.connect();
      if (generation !== sessionGeneration()) throw new Error('Session changed');
      socket.timeout(8000).emit(event, payload, (err: Error | null, res: unknown) => {
        cb?.(err ? { ok: false, error: 'The server did not respond. Please try again.' } : res);
      });
    } catch (error) {
      cb?.({ ok: false, error: error instanceof Error ? error.message : 'Connection failed' });
    }
  }

  createPrivateRoom(config: PrivateRoomConfig, cb?: (res: any) => void): void {
    void this.request('private_room:create', config, cb);
  }

  listPrivateRooms(cb?: (res: any) => void): void {
    void this.request('private_room:list', {}, cb);
  }

  joinPrivateRoom(roomId: string, password?: string, cb?: (res: any) => void): void {
    void this.request('private_room:join', { roomId, password }, cb);
  }

  leavePrivateRoom(roomId: string): void {
    this.socket?.emit('private_room:leave', { roomId });
  }

  privateRoomAction(roomId: string, action: string, amount?: number): void {
    this.socket?.emit('private_room:action', { roomId, action, amount });
  }

  privateRoomBuyChips(roomId: string, amount: number): void {
    this.socket?.emit('private_room:buy_in', { roomId, amount });
  }

  inviteToPrivateRoom(roomId: string, friendId: string, cb?: (res: any) => void): void {
    void this.request('private_room:invite', { roomId, friendId }, cb);
  }

  closePrivateRoom(roomId: string): void {
    this.socket?.emit('private_room:close', { roomId });
  }

  // ---- Tournaments ----
  listTournaments(cb?: (res: any) => void): void {
    void this.request('tournament:list', {}, cb);
  }

  registerTournament(tournamentId: string, cb?: (res: any) => void): void {
    void this.request('tournament:register', { tournamentId }, cb);
  }

  unregisterTournament(tournamentId: string, cb?: (res: any) => void): void {
    void this.request('tournament:unregister', { tournamentId }, cb);
  }

  getTournamentState(tournamentId: string, cb?: (res: any) => void): void {
    void this.request('tournament:state', { tournamentId }, cb);
  }

  tournamentAction(tournamentId: string, action: string, amount?: number): void {
    this.socket?.emit('tournament:action', { tournamentId, action, amount });
  }

  tournamentRebuy(tournamentId: string, cb?: (res: any) => void): void {
    void this.request('tournament:rebuy', { tournamentId }, cb);
  }

  // ---- Club Chat ----
  joinClubChat(clubId: string, cb: (res: { ok: boolean }) => void): void {
    void this.request('club:join_chat', { clubId }, cb);
  }

  leaveClubChat(clubId: string): void {
    this.socket?.emit('club:leave_chat', { clubId });
  }

  sendClubChat(clubId: string, message: string, cb: (res: { ok: boolean }) => void): void {
    void this.request('club:chat', { clubId, message }, cb);
  }

  // ---- Listeners ----
  on(event: string, callback: (...args: any[]) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    if (this.listeners.get(event)!.has(callback)) return;
    this.listeners.get(event)!.add(callback);
    this.socket?.on(event, callback);
  }

  off(event: string, callback?: (...args: any[]) => void): void {
    const listeners = this.listeners.get(event);
    if (callback) {
      listeners?.delete(callback);
      this.socket?.off(event, callback);
    } else {
      for (const listener of listeners ?? []) this.socket?.off(event, listener);
      this.listeners.delete(event);
    }
  }
}

export const socketService = new SocketService();
