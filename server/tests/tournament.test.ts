import { Tournament, DEFAULT_SNG_BLINDS, SNG_6_PAYOUT, SNG_9_PAYOUT } from '../src/game/poker/tournament';
import { TournamentManager } from '../src/game/poker/tournamentManager';

const mockPatch = jest.fn();
const mockCreate = jest.fn();
jest.mock('../src/config/cosmos', () => ({
  getContainer: () => ({
    item: () => ({ read: async () => ({ resource: { chips: 10000 } }), patch: mockPatch }),
    items: { create: mockCreate },
  }),
}));

beforeEach(() => {
  jest.useFakeTimers();
  mockPatch.mockReset().mockResolvedValue({});
  mockCreate.mockReset().mockResolvedValue({});
});
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

function fill(count: number, seats = count) {
  const tournament = new Tournament({
    id: 'test', name: 'Test', type: 'sng', buyIn: 1000, entryFee: 100, startingChips: 1500,
    maxPlayers: count, minPlayers: count, seatsPerTable: seats, blindSchedule: DEFAULT_SNG_BLINDS,
    payoutStructure: count === 9 ? SNG_9_PAYOUT : SNG_6_PAYOUT, rebuyAllowed: false, rebuyLevels: 0,
  });
  for (let i = 0; i < count; i++) tournament.register(`p${i}`, `Player ${i}`);
  return tournament;
}

test.each([6, 9])('T01/T02: %i seats start with playable chips and no awards', count => {
  const tournament = fill(count);
  const [table] = tournament.tables.values();
  expect(table.seats.map(s => s?.chips)).toEqual(Array(count).fill(1500));
  jest.advanceTimersByTime(1000);
  expect(table.phase).toBe('preflop');
  expect(table.seats.reduce((sum, s) => sum + s!.chips + s!.currentBet, 0)).toBe(count * 1500);
  expect(tournament.status).toBe('running');
  expect(tournament.results).toEqual([]);
  tournament.destroy();
});

test('T03: final table waits for outstanding bets and preserves individual stacks', () => {
  const tournament = fill(8, 6);
  const [a, b] = tournament.tables.values();
  jest.advanceTimersByTime(1000);
  a.phase = 'showdown';
  a.seats.slice(0, 4).forEach((s, i) => { s!.chips = [0, 0, 4200, 1800][i]; });
  a.onHandComplete!(a, []);
  expect(tournament.status).toBe('running');
  b.phase = 'showdown';
  b.seats.slice(0, 4).forEach((s, i) => { s!.chips = [100, 900, 2000, 3000][i]; });
  b.onHandComplete!(b, []);
  expect(tournament.status).toBe('final_table');
  const [final] = tournament.tables.values();
  expect(final.seats.map(s => [s!.userId, s!.chips])).toEqual([
    ['p1', 100], ['p3', 900], ['p4', 4200], ['p5', 2000], ['p6', 1800], ['p7', 3000],
  ]);
  tournament.destroy();
});

function lobby() {
  const manager = new TournamentManager();
  const handlers: Record<string, (...args: any[]) => void> = {};
  const socket = {
    userId: 'p0', emit: jest.fn(), join: jest.fn(),
    on: (event: string, fn: () => void) => { handlers[event] = fn; },
  };
  const io = { fetchSockets: async () => [socket], in: () => io };
  manager.init(io as any);
  manager.handleConnection(socket as any, io as any);
  const ack = jest.fn();
  handlers['tournament:list']({}, ack);
  const list = ack.mock.calls[0][0];
  return { manager, handlers, socket, list, tournament: manager.getTournament(list.tournaments[0].id)! };
}

test('T04: wrapped list supports payload and callback-only requests, with viewer state', async () => {
  const { handlers, list, tournament, manager } = lobby();
  expect(list).toMatchObject({ ok: true, tournaments: expect.any(Array) });
  expect(list.tournaments[0]).toMatchObject({ registeredPlayers: 0, status: 'registration' });
  const ack = jest.fn();
  await handlers['tournament:register']({ tournamentId: tournament.id }, ack);
  expect(ack).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  handlers['tournament:list'](ack);
  expect(ack.mock.calls[1][0].tournaments[0]).toMatchObject({ registeredPlayers: 1, myInfo: { userId: 'p0' } });
  manager.shutdownAll();
});

test('failed last debit does not start a tournament or add to the pool', async () => {
  const { tournament, manager, handlers } = lobby();
  for (let i = 1; i < 6; i++) tournament.register(`p${i}`, 'Player');
  mockPatch.mockRejectedValueOnce(new Error('offline'));
  const ack = jest.fn();
  await handlers['tournament:register']({ tournamentId: tournament.id }, ack);
  expect(ack).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  expect(tournament.status).toBe('registration');
  expect(tournament.players.has('p0')).toBe(false);
  expect(tournament.prizePool).toBe(5000);
  manager.shutdownAll();
});

test('failed refund preserves registration for a retry', async () => {
  const { tournament, manager, handlers } = lobby();
  const payload = { tournamentId: tournament.id };
  await handlers['tournament:register'](payload);
  mockPatch.mockRejectedValueOnce(new Error('offline'));
  const ack = jest.fn();
  await handlers['tournament:unregister'](payload, ack);
  expect(ack).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  expect(tournament.players.has('p0')).toBe(true);
  await handlers['tournament:unregister'](payload, ack);
  expect(ack).toHaveBeenLastCalledWith({ ok: true });
  expect(tournament.prizePool).toBe(0);
  manager.shutdownAll();
});

test('failed credit is retried before announcement and replay cannot pay twice', async () => {
  const { tournament, manager, socket } = lobby();
  const results = [{ userId: 'p0', displayName: 'P', place: 1, prize: 3900 }];
  let balance = 0;
  const receipts = new Set<string>();
  mockPatch.mockRejectedValueOnce(new Error('offline')).mockImplementation(async ({ condition, operations }) => {
    const key = operations[0].path.slice(1);
    if (condition.includes(key) && receipts.has(key)) throw { code: 412 };
    receipts.add(key);
    balance += operations[1].value;
  });
  await manager['_handleTournamentEnd'](tournament, results);
  expect(mockCreate).not.toHaveBeenCalled();
  expect(socket.emit).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(5000);
  expect(socket.emit).toHaveBeenCalledWith('tournament:result', expect.objectContaining({ prize: 3900 }));
  await manager['_handleTournamentEnd'](tournament, results);
  expect(balance).toBe(3900);
  manager.shutdownAll();
});

test('T05: personalized result event reports actual prize', async () => {
  const { tournament, socket, manager } = lobby();
  for (let i = 0; i < 6; i++) tournament.register(`p${i}`, 'Same name');
  const [table] = tournament.tables.values();
  table.seats.forEach((s, i) => { s!.chips = i === 0 ? 9000 : 0; });
  table.onHandComplete!(table, []);
  await jest.advanceTimersByTimeAsync(0);
  expect(socket.emit).toHaveBeenCalledWith('tournament:result', {
    tournamentId: tournament.id, place: 1, prize: 3900, totalPlayers: 6,
  });
  manager.shutdownAll();
});

test('T06: a normal hand broadcasts settled standings without eliminations', () => {
  const tournament = fill(6);
  const [table] = tournament.tables.values();
  const changed = jest.fn();
  tournament.onStateChange = changed;
  jest.advanceTimersByTime(1000);
  for (let i = 0; i < 5; i++) {
    expect(table.doAction(table.seats[table.activeSeat]!.userId, 'fold').ok).toBe(true);
  }
  expect(changed).toHaveBeenCalledWith(tournament);
  const leader = tournament.getState().topPlayers[0];
  expect(leader.chips).toBeGreaterThan(1500);
  for (const seat of table.seats) {
    expect(tournament.getState(seat!.userId).myInfo?.chips).toBe(seat!.chips);
  }
  tournament.destroy();
});
