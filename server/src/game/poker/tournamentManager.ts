import { Server as SocketIOServer, Socket } from 'socket.io';
import { Tournament, TournamentConfig, DEFAULT_SNG_BLINDS, SNG_6_PAYOUT, SNG_9_PAYOUT, BlindLevel } from './tournament';
import { getContainer } from '../../config/cosmos';
import { PokerTable } from './pokerTable';
import { missionService } from '../../services/missionService';

interface AuthSocket extends Socket {
  userId?: string;
}

// Pre-defined SNG configs
const SNG_CONFIGS: Record<string, Omit<TournamentConfig, 'id' | 'type' | 'blindSchedule' | 'rebuyAllowed' | 'rebuyLevels'>> = {
  sng_6_low: {
    name: 'SNG 6-Max (Low)',
    buyIn: 1_000,
    entryFee: 100,
    startingChips: 1_500,
    maxPlayers: 6,
    minPlayers: 6,
    seatsPerTable: 6,
    payoutStructure: SNG_6_PAYOUT,
  },
  sng_6_mid: {
    name: 'SNG 6-Max (Mid)',
    buyIn: 10_000,
    entryFee: 1_000,
    startingChips: 1_500,
    maxPlayers: 6,
    minPlayers: 6,
    seatsPerTable: 6,
    payoutStructure: SNG_6_PAYOUT,
  },
  sng_6_high: {
    name: 'SNG 6-Max (High)',
    buyIn: 100_000,
    entryFee: 10_000,
    startingChips: 1_500,
    maxPlayers: 6,
    minPlayers: 6,
    seatsPerTable: 6,
    payoutStructure: SNG_6_PAYOUT,
  },
  sng_9_low: {
    name: 'SNG 9-Max (Low)',
    buyIn: 1_000,
    entryFee: 100,
    startingChips: 1_500,
    maxPlayers: 9,
    minPlayers: 9,
    seatsPerTable: 9,
    payoutStructure: SNG_9_PAYOUT,
  },
  sng_9_mid: {
    name: 'SNG 9-Max (Mid)',
    buyIn: 10_000,
    entryFee: 1_000,
    startingChips: 1_500,
    maxPlayers: 9,
    minPlayers: 9,
    seatsPerTable: 9,
    payoutStructure: SNG_9_PAYOUT,
  },
};

export class TournamentManager {
  private tournaments = new Map<string, Tournament>();
  private io: SocketIOServer | null = null;

  // Map userId → tournamentId for quick lookup
  private playerTournaments = new Map<string, string>();
  private changingEntries = new Set<string>();
  private changingPlayers = new Set<string>();

  init(io: SocketIOServer): void {
    this.io = io;

    // Create one SNG lobby per config — they auto-recreate when one fills up
    for (const [key, partial] of Object.entries(SNG_CONFIGS)) {
      this._createSNG(key, partial);
    }

    console.log('🏆 Tournament Manager initialized');
  }

  private _createSNG(
    key: string,
    partial: Omit<TournamentConfig, 'id' | 'type' | 'blindSchedule' | 'rebuyAllowed' | 'rebuyLevels'>,
  ): Tournament {
    const id = `${key}_${Date.now()}`;
    const config: TournamentConfig = {
      id,
      type: 'sng',
      blindSchedule: DEFAULT_SNG_BLINDS,
      rebuyAllowed: false,
      rebuyLevels: 0,
      ...partial,
    };

    const tournament = new Tournament(config);
    this._wireCallbacks(tournament, key);
    this.tournaments.set(id, tournament);
    return tournament;
  }

  private _wireCallbacks(tournament: Tournament, sngKey?: string): void {
    tournament.onStateChange = (_t) => {
      this._broadcastTournamentState(tournament);
    };

    tournament.onBlindUp = (level: BlindLevel) => {
      if (!this.io) return;
      // Notify all players in the tournament
      for (const [userId] of tournament.players) {
        this._emitToUser(userId, 'tournament:blind_up', {
          tournamentId: tournament.id,
          level: level.level,
          smallBlind: level.smallBlind,
          bigBlind: level.bigBlind,
          ante: level.ante,
        });
      }
    };

    tournament.onPlayerEliminated = (userId: string, place: number) => {
      this._emitToUser(userId, 'tournament:eliminated', {
        tournamentId: tournament.id,
        place,
        totalPlayers: tournament.players.size,
      });
      this.playerTournaments.delete(userId);
    };

    tournament.onTournamentEnd = async (results) => {
      for (const { userId } of results) {
        if (this.playerTournaments.get(userId) === tournament.id) this.playerTournaments.delete(userId);
      }
      // Persist results and pay out prizes
      await this._handleTournamentEnd(tournament, results);

      // If this was an SNG, create a new one in its place
      if (sngKey) {
        const partial = SNG_CONFIGS[sngKey];
        if (partial) {
          setTimeout(() => this._createSNG(sngKey, partial), 3000);
        }
      }
    };

    tournament.onTableStateChange = (table: PokerTable) => {
      this._broadcastTableState(tournament, table);
    };
  }

  handleConnection(socket: AuthSocket, _io: SocketIOServer): void {
    const userId = socket.userId!;

    // ---- List Tournaments ----
    socket.on('tournament:list', (payload: unknown, ack?: (res: unknown) => void) => {
      const respond = typeof payload === 'function' ? payload : ack;
      const list = [...this.tournaments.values()]
        .filter(t => t.status === 'registration' || t.status === 'running' || t.status === 'final_table')
        .map(t => t.getState(userId));
      respond?.({ ok: true, tournaments: list });
    });

    // ---- Register for Tournament ----
    socket.on('tournament:register', async ({ tournamentId }: { tournamentId: string }, ack?: (res: unknown) => void) => {
      const tournament = this.tournaments.get(tournamentId);
      if (!tournament) {
        ack?.({ ok: false, error: 'Tournament not found' });
        return;
      }

      // Check if already in another tournament
      if (this.playerTournaments.has(userId)) {
        ack?.({ ok: false, error: 'Already in a tournament' });
        return;
      }

      if (this.changingEntries.has(tournamentId) || this.changingPlayers.has(userId)) {
        ack?.({ ok: false, error: 'Registration busy, please retry' });
        return;
      }
      if (tournament.status !== 'registration' || tournament.players.has(userId) ||
          tournament.players.size >= tournament.config.maxPlayers) {
        ack?.({ ok: false, error: 'Registration unavailable' });
        return;
      }
      // Keep the last seat from starting a hand before its debit is confirmed.
      this.changingEntries.add(tournamentId);
      this.changingPlayers.add(userId);
      const totalCost = tournament.config.buyIn + tournament.config.entryFee;
      try {
        const container = getContainer('users');
        const { resource: user } = await container.item(userId, userId).read();
        if (!user || user.chips < totalCost) {
          ack?.({ ok: false, error: `Need ${totalCost.toLocaleString()} chips (${tournament.config.buyIn.toLocaleString()} buy-in + ${tournament.config.entryFee.toLocaleString()} fee)` });
          return;
        }

        const displayName = user.displayName || 'Player';
        await container.item(userId, userId).patch({
          condition: `FROM c WHERE c.chips >= ${totalCost}`,
          operations: [{ op: 'incr', path: '/chips', value: -totalCost }],
        });
        tournament.register(userId, displayName);
        this.playerTournaments.set(userId, tournamentId);

        // Join Socket.IO room
        const sockets = await this.io!.fetchSockets().catch(() => [socket]);
        for (const s of sockets) {
          if ((s as any).userId === userId) {
            s.join(`tournament:${tournamentId}`);
          }
        }

        ack?.({ ok: true, state: tournament.getState(userId) });
      } catch (err) {
        console.error('[tournament] registration error:', err);
        ack?.({ ok: false, error: 'Registration failed' });
      } finally {
        this.changingEntries.delete(tournamentId);
        this.changingPlayers.delete(userId);
      }
    });

    // ---- Unregister ----
    socket.on('tournament:unregister', async ({ tournamentId }: { tournamentId: string }, ack?: (res: unknown) => void) => {
      const tournament = this.tournaments.get(tournamentId);
      if (!tournament) {
        ack?.({ ok: false, error: 'Tournament not found' });
        return;
      }

      if (tournament.status !== 'registration' || !tournament.players.has(userId)) {
        ack?.({ ok: false, error: 'Cannot unregister' });
        return;
      }
      if (this.changingEntries.has(tournamentId) || this.changingPlayers.has(userId)) {
        ack?.({ ok: false, error: 'Registration busy, please retry' });
        return;
      }
      this.changingEntries.add(tournamentId);
      this.changingPlayers.add(userId);
      const totalCost = tournament.config.buyIn + tournament.config.entryFee;
      try {
        await getContainer('users').item(userId, userId).patch([
          { op: 'incr', path: '/chips', value: totalCost },
        ]);
        tournament.unregister(userId);
        this.playerTournaments.delete(userId);
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Refund failed, please retry' });
      } finally {
        this.changingEntries.delete(tournamentId);
        this.changingPlayers.delete(userId);
      }
    });

    // ---- Get Tournament State ----
    socket.on('tournament:state', ({ tournamentId }: { tournamentId: string }, ack?: (res: unknown) => void) => {
      const tournament = this.tournaments.get(tournamentId);
      if (!tournament) {
        ack?.({ ok: false, error: 'Tournament not found' });
        return;
      }
      const state = tournament.getState(userId);
      if (state.myInfo) socket.join(`tournament:${tournamentId}`);
      const table = state.myInfo?.tableId && tournament.tables.get(state.myInfo.tableId);
      ack?.({ ok: true, state, table: table ? table.getState(userId) : null });
    });

    // ---- Player Action (in tournament table) ----
    socket.on('tournament:action', ({ tournamentId, action, amount }: { tournamentId: string; action: string; amount?: number }) => {
      const tournament = this.tournaments.get(tournamentId);
      if (!tournament) {
        socket.emit('error', { message: 'Tournament not found' });
        return;
      }

      const player = tournament.players.get(userId);
      if (!player || !player.tableId) {
        socket.emit('error', { message: 'Not seated at a table' });
        return;
      }

      const table = tournament.tables.get(player.tableId);
      if (!table) {
        socket.emit('error', { message: 'Table not found' });
        return;
      }

      const result = table.doAction(userId, action as any, amount);
      if (!result.ok) {
        socket.emit('error', { message: result.error });
        return;
      }
      socket.emit('poker:action_ok', { action, amount });
    });

    // ---- Rebuy ----
    socket.on('tournament:rebuy', async ({ tournamentId }: { tournamentId: string }, ack?: (res: unknown) => void) => {
      const tournament = this.tournaments.get(tournamentId);
      if (!tournament) {
        ack?.({ ok: false, error: 'Tournament not found' });
        return;
      }

      // Deduct rebuy cost
      try {
        const container = getContainer('users');
        const { resource: user } = await container.item(userId, userId).read();
        if (!user || user.chips < tournament.config.buyIn) {
          ack?.({ ok: false, error: 'Insufficient chips for rebuy' });
          return;
        }

        const result = tournament.rebuy(userId);
        if (!result.ok) {
          ack?.({ ok: false, error: result.error });
          return;
        }

        user.chips -= tournament.config.buyIn;
        await container.item(userId, userId).replace(user);

        ack?.({ ok: true, state: tournament.getState(userId) });
      } catch {
        ack?.({ ok: false, error: 'Rebuy failed' });
      }
    });

    // ---- Disconnect ----
    socket.on('disconnect', () => {
      // Tournament players don't leave on disconnect — they're blinded out
    });
  }

  // ---- Broadcasting ----

  private _broadcastTournamentState(tournament: Tournament): void {
    if (!this.io) return;
    this.io.in(`tournament:${tournament.id}`).fetchSockets().then(sockets => {
      for (const s of sockets) {
        const uid = (s as any).userId as string | undefined;
        s.emit('tournament:state', tournament.getState(uid));
      }
    });
  }

  private _broadcastTableState(tournament: Tournament, table: PokerTable): void {
    if (!this.io) return;
    this.io.in(`tournament:${tournament.id}`).fetchSockets().then(sockets => {
      for (const s of sockets) {
        const uid = (s as any).userId as string | undefined;
        if (!uid) continue;
        const player = tournament.players.get(uid);
        if (player?.tableId === table.tableId) {
          s.emit('poker:table_state', table.getState(uid));
        }
      }
    });
  }

  private async _emitToUser(userId: string, event: string, data: unknown): Promise<void> {
    if (!this.io) return;
    const sockets = await this.io.fetchSockets();
    for (const s of sockets) {
      if ((s as any).userId === userId) {
        s.emit(event, data);
        break;
      }
    }
  }

  // ---- Tournament End: Persist & Pay Out ----

  private async _handleTournamentEnd(tournament: Tournament, results: Tournament['results']): Promise<void> {
    const container = getContainer('users');
    const dataContainer = getContainer('data');
    const now = new Date().toISOString();
    const unpaid: Tournament['results'] = [];

    for (const result of results) {
      if (result.userId.startsWith('bot:')) continue;

      // Credit prize chips
      if (result.prize > 0) {
        try {
          // Record the receipt and credit in the same atomic account update.
          const receipt = `paid_${tournament.id}`;
          await container.item(result.userId, result.userId).patch({
            condition: `FROM c WHERE NOT IS_DEFINED(c["${receipt}"])`,
            operations: [
              { op: 'set', path: `/${receipt}`, value: true },
              { op: 'incr', path: '/chips', value: result.prize },
              { op: 'incr', path: '/gamesPlayed', value: 1 },
              { op: 'incr', path: '/gamesWon', value: result.place === 1 ? 1 : 0 },
            ],
          });
        } catch (err) {
          // The conditional patch returns 412 if the credit already succeeded.
          if ((err as { code?: number }).code !== 412) {
            console.error(`[tournament] chip credit error for ${result.userId}:`, err);
            unpaid.push(result);
            continue;
          }
        }
      }

      void missionService.record(result.userId, {
        play_tournament: 1, win_tournament: result.place === 1 ? 1 : 0, earn_chips: result.prize,
      });
      // Persist result
      try {
        await dataContainer.items.create({
          id: `tresult_${tournament.id}_${result.userId}`,
          docType: 'tournament_result',
          userId: result.userId,
          tournamentId: tournament.id,
          tournamentName: tournament.config.name,
          place: result.place,
          prize: result.prize,
          totalPlayers: tournament.players.size,
          buyIn: tournament.config.buyIn,
          createdAt: now,
          ttl: 90 * 24 * 60 * 60, // 90 day retention
        });
      } catch (error) {
        if ((error as { code?: number }).code === 409) continue;
        unpaid.push(result);
        continue;
      }

      // Send final result
      this._emitToUser(result.userId, 'tournament:result', {
        tournamentId: tournament.id,
        place: result.place,
        prize: result.prize,
        totalPlayers: tournament.players.size,
      });
    }

    if (unpaid.length) {
      setTimeout(() => this._handleTournamentEnd(tournament, unpaid), 5000);
      return;
    }
    // Cleanup after delay
    setTimeout(() => {
      this.tournaments.delete(tournament.id);
      tournament.destroy();
    }, 60_000);
  }

  // ---- Public ----

  getTournament(id: string): Tournament | undefined {
    return this.tournaments.get(id);
  }

  shutdownAll(): void {
    for (const [, t] of this.tournaments) {
      t.destroy();
    }
    this.tournaments.clear();
  }
}
