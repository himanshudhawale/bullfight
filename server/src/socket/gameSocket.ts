import { Server as SocketIOServer, Socket } from 'socket.io';
import { authenticateAccessToken, isInvalidSession, SessionError, sessionEvents, verifyAccessToken } from '../auth/sessions';
import { BullfightManager } from '../game/bullfightManager';
import { PokerManager } from '../game/poker/pokerManager';
import { PrivateRoomManager } from '../game/poker/privateRoomManager';
import { TournamentManager } from '../game/poker/tournamentManager';

interface AuthSocket extends Socket {
  userId?: string;
  sessionId?: string;
  tokenExpiresAt?: number;
}

export function setupGameSocket(
  io: SocketIOServer,
  bullfightManager: BullfightManager,
  pokerManager?: PokerManager,
  privateRoomManager?: PrivateRoomManager,
  tournamentManager?: TournamentManager,
): void {
  const pendingSessions = new Map<string, Set<{ socket: AuthSocket; revoked: boolean }>>();
  // JWT auth middleware
  io.use(async (socket: AuthSocket, next) => {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.split(' ')[1];

    let untrack = () => {};
    try {
      if (!token || typeof token !== 'string') throw new Error('Missing token');
      const claims = verifyAccessToken(token);
      const entry = { socket, revoked: false };
      if (!pendingSessions.has(claims.sid)) pendingSessions.set(claims.sid, new Set());
      pendingSessions.get(claims.sid)!.add(entry);
      untrack = () => {
        const entries = pendingSessions.get(claims.sid);
        entries?.delete(entry);
        if (!entries?.size) pendingSessions.delete(claims.sid);
      };
      socket.once('disconnect', untrack);
      socket.conn?.once('close', untrack);
      const payload = await authenticateAccessToken(token);
      if (entry.revoked || payload.exp * 1000 <= Date.now()) {
        untrack();
        const error = new Error('Session ended') as Error & { code: number };
        error.code = 404;
        throw error;
      }
      socket.userId = payload.sub;
      socket.data.userId = payload.sub;
      socket.sessionId = payload.sid;
      socket.tokenExpiresAt = payload.exp * 1000;
      next();
    } catch (cause) {
      untrack();
      const invalid = !token || isInvalidSession(cause);
      const error = new Error(invalid ? 'Invalid or expired session' : 'Authentication is temporarily unavailable') as Error & { data: { code: string } };
      error.data = { code: invalid ? 'UNAUTHORIZED' : 'UNAVAILABLE' };
      next(error);
    }
  });

  io.on('connection', (socket: AuthSocket) => {
    socket.join(`session:${socket.sessionId}`);
    let expiration: ReturnType<typeof setTimeout>;
    const expire = () => {
      clearTimeout(expiration);
      expiration = setTimeout(() => socket.disconnect(true), Math.max(0, socket.tokenExpiresAt! - Date.now()));
      expiration.unref();
    };
    expire();
    socket.once('disconnect', () => clearTimeout(expiration));
    socket.on('session:refresh', async (data: { token?: string }, ack?: (response: any) => void) => {
      try {
        if (typeof data?.token !== 'string') throw new SessionError('Missing token');
        const claims = await authenticateAccessToken(data.token);
        if (!socket.connected || claims.sub !== socket.userId || claims.sid !== socket.sessionId ||
            claims.exp * 1000 <= Date.now()) throw new SessionError('Session changed');
        socket.tokenExpiresAt = claims.exp * 1000;
        expire();
        ack?.({ ok: true });
      } catch (error) {
        const invalid = isInvalidSession(error);
        ack?.({ ok: false, code: invalid ? 'UNAUTHORIZED' : 'UNAVAILABLE' });
        if (invalid) socket.disconnect(true);
      }
    });
    bullfightManager.handleConnection(socket, io);
    if (pokerManager) {
      pokerManager.handleConnection(socket, io);
    }
    if (privateRoomManager) {
      privateRoomManager.handleConnection(socket, io);
    }
    if (tournamentManager) {
      tournamentManager.handleConnection(socket, io);
    }
  });
  const onRevoked = (sessionId: string) => {
    for (const entry of pendingSessions.get(sessionId) ?? []) {
      entry.revoked = true;
      entry.socket.disconnect(true);
    }
    io.in(`session:${sessionId}`).disconnectSockets(true);
  };
  sessionEvents.on('revoked', onRevoked);
  const cleanup = () => { sessionEvents.off('revoked', onRevoked); pendingSessions.clear(); };
  io.engine.on('close', cleanup);
  io.httpServer?.once('close', cleanup);
}
