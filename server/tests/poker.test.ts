import { Card, POKER_TIERS } from '../../shared/types';
import { PokerTable } from '../src/game/poker/pokerTable';
import { PrivateRoomManager } from '../src/game/poker/privateRoomManager';
import { buyIn, saveChips, seatPlayer } from '../src/game/poker/cashChips';
import { getContainer } from '../src/config/cosmos';
import { evaluatePokerHand, comparePokerHands, PokerHandResult } from '../src/game/poker/handRanker';
import { startPokerGame, pokerAction, getClientState } from '../src/game/poker/gameSession';

jest.mock('../src/config/cosmos', () => ({ getContainer: jest.fn() }));

// Helper to build cards quickly
function card(rank: string, suit: string): Card {
  return { rank: rank as Card['rank'], suit: suit as Card['suit'] };
}

describe('PokerTable', () => {
  let table: PokerTable;

  beforeEach(() => {
    jest.useFakeTimers();
    table = new PokerTable('test', { ...POKER_TIERS[0], minBuyIn: 1 });
  });

  afterEach(() => {
    table.destroy();
    jest.useRealTimers();
  });

  test('a folded blind remains in the pot after leaving', () => {
    for (const id of ['a', 'b', 'c']) table.sitDown(id, id, 1000);
    table.startHand();
    table.doAction('a', 'call');
    table.doAction('b', 'fold');
    table.standUp('b');
    table.doAction('c', 'check');
    expect(table.pots.reduce((sum, pot) => sum + pot.amount, 0)).toBe(250);
  });

  test('leaving folds the active seat without revealing an uncontested winner', () => {
    table.sitDown('a', 'A', 500);
    table.sitDown('b', 'B', 500);
    table.startHand();
    table.standUp('a');
    expect(table.doAction('a', 'call').ok).toBe(false);
    expect(table.winners).toEqual([{ seatIndex: 1, amount: 150 }]);
    expect(table.getState('a').seats[1].holeCards).toEqual([]);
    expect(table.getState('b').seats[1].holeCards).toHaveLength(2);
  });

  test('leaving out of turn does not skip the current player or fold an all-in', () => {
    for (const id of ['a', 'b', 'c']) table.sitDown(id, id, 500);
    table.startHand();
    table.standUp('b');
    expect(table.doAction('a', 'all_in').ok).toBe(true);
    table.standUp('a');
    table.doAction('c', 'call');
    expect(table.getState('c').seats[0].holeCards).toHaveLength(2);
    expect(table.pots.some(p => p.eligible.includes('a'))).toBe(true);
  });

  test('a short all-in permits a call but not another raise', () => {
    table.sitDown('a', 'A', 1000);
    table.sitDown('b', 'B', 250);
    table.sitDown('c', 'C', 1000);
    table.startHand();
    table.doAction('a', 'raise', 100);
    table.doAction('b', 'all_in');
    table.doAction('c', 'call');
    expect(table.doAction('a', 'raise', 100).ok).toBe(false);
    expect(table.doAction('a', 'all_in').ok).toBe(false);
    expect(table.doAction('a', 'call').ok).toBe(true);
  });

  test('cumulative short raises can reopen betting', () => {
    table.sitDown('a', 'A', 250);
    table.sitDown('b', 'B', 300);
    table.sitDown('c', 'C', 1000);
    table.sitDown('d', 'D', 1000);
    table.startHand();
    table.doAction('d', 'raise', 100);
    table.doAction('a', 'all_in');
    table.doAction('b', 'all_in');
    table.doAction('c', 'call');
    expect(table.doAction('d', 'raise', 100).ok).toBe(true);
  });

  test('only net changes to the capped stack affect the account', async () => {
    const patch = jest.fn();
    (getContainer as jest.Mock).mockReturnValue({ item: () => ({ patch }) });
    const index = seatPlayer(table, 'a', 'A', 500_000);
    const seat = table.seats[index]!;
    await saveChips(seat);
    expect(patch).not.toHaveBeenCalled();
    seat.chips -= 200;
    await Promise.all([saveChips(seat), saveChips(seat)]);
    expect(buyIn(table, 'a', 'A', 499_800, 200)).toBe(true);
    seat.chips += 50;
    await saveChips(seat);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls.map(([body]) => body.operations[0].value)).toEqual([-200, 50]);
  });

  test('a failed final save retains the stack reservation until the retry succeeds', async () => {
    const patch = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    (getContainer as jest.Mock).mockReturnValue({ item: () => ({ patch }) });
    const other = new PokerTable('other', POKER_TIERS[0]);
    seatPlayer(table, 'owner', 'Owner', 1000);
    expect(seatPlayer(other, 'owner', 'Owner', 1000)).toBe(-1);
    table.seats[0]!.chips += 500;
    table.standUp('owner');
    await jest.advanceTimersByTimeAsync(0);
    expect(buyIn(other, 'owner', 'Owner', 1000, 1000)).toBe(false);
    await jest.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls[0][0].operations[0].value).toBe(500);
    expect(patch.mock.calls[1]).toEqual(patch.mock.calls[0]);
    expect(seatPlayer(other, 'owner', 'Owner', 1500)).toBe(0);
    other.destroy();
  });

  test('returning before cleanup keeps the seat but does not undo the fold', () => {
    for (const id of ['a', 'b', 'c']) table.sitDown(id, id, 1000);
    table.startHand();
    table.standUp('a');
    expect(table.sitDown('a', 'a', 1000)).toBe(0);
    expect(table.seats[0]!.folded).toBe(true);
    table.doAction('b', 'fold');
    jest.advanceTimersToNextTimer();
    expect(table.seats[0]?.folded).toBe(false);
    expect(table.seats[0]?.holeCards).toHaveLength(2);
  });

  test('destroy cancels pending deals', () => {
    table.sitDown('a', 'A', 1000);
    table.sitDown('b', 'B', 1000);
    table.destroy();
    jest.advanceTimersByTime(2000);
    expect(table.handNumber).toBe(0);
    expect(table.seats[0]?.chips).toBe(1000);
  });

  test('closing an active room stops the clock and returns all unfinished bets', async () => {
    const manager = new PrivateRoomManager();
    manager['rooms'].set('test', { table } as any);
    table.sitDown('a', 'A', 1000);
    table.sitDown('b', 'B', 1000);
    table.startHand();
    table.doAction('a', 'call');
    table.doAction('b', 'check');
    table.doAction('b', 'raise', 100);
    await manager['_closeRoom']('test');
    expect(jest.getTimerCount()).toBe(0);
    expect(table.seats.slice(0, 2).map(s => s?.chips)).toEqual([1000, 1000]);
  });

  test('a full table can run out the board without exhausting the deck', () => {
    for (let i = 0; i < 22; i++) expect(table.sitDown(String(i), 'Player', 500)).toBe(i);
    expect(table.sitDown('extra', 'Extra', 500)).toBe(-1);
    table.startHand();
    for (let i = 0; i < 22; i++) {
      expect(table.doAction(String(table.activeSeat), 'all_in').ok).toBe(true);
    }
    expect(table.phase).toBe('showdown');
    expect(table.communityCards).toHaveLength(5);
    const cards = [...table.communityCards, ...table.seats.flatMap(s => s!.holeCards)];
    expect(new Set(cards.map(c => c.rank + c.suit)).size).toBe(49);
  });

  test('late arrivals wait until the next deal', () => {
    table.sitDown('a', 'A', 500);
    table.sitDown('b', 'B', 500);
    table.startHand();
    table.sitDown('c', 'C', 500);
    table.doAction('a', 'call');
    table.doAction('b', 'check');
    expect(table.doAction('c', 'call').ok).toBe(false);
    expect(table.phase).toBe('flop');
    table.doAction('b', 'fold');
    jest.advanceTimersToNextTimer();
    while (table.phase === 'showdown') jest.advanceTimersToNextTimer();
    expect(table.seats[2]!.holeCards).toHaveLength(2);
    expect(table.seats[2]!.folded).toBe(false);
  });

  test('the big blind gets an option and both players must check the flop', () => {
    table.sitDown('a', 'A', 500);
    table.sitDown('b', 'B', 500);
    table.startHand();
    table.doAction('a', 'call');
    expect(table.phase).toBe('preflop');
    expect(table.doAction('b', 'check').ok).toBe(true);
    table.doAction('b', 'check');
    expect(table.phase).toBe('flop');
    table.doAction('a', 'check');
    expect(table.phase).toBe('turn');
  });

  test('a short stack cannot win the side pot', () => {
    table.sitDown('a', 'A', 50);
    table.sitDown('b', 'B', 100);
    table.sitDown('c', 'C', 100);
    table.startHand();
    table.doAction('a', 'all_in');
    table.doAction('b', 'call');
    expect(table.pots).toEqual([
      { amount: 150, eligible: ['a', 'b', 'c'] },
      { amount: 100, eligible: ['b', 'c'] },
    ]);
  });

  test('an all-in small blind goes straight to showdown heads-up', () => {
    table.sitDown('a', 'A', 50);
    table.sitDown('b', 'B', 500);
    table.startHand();
    expect(table.phase).toBe('showdown');
    expect(table.communityCards).toHaveLength(5);
    expect(table.seats[1]!.chips).toBeGreaterThanOrEqual(450);
  });
});

describe('Hand Evaluator', () => {
  test('detects Royal Flush', () => {
    const cards: Card[] = [
      card('A', 'spades'), card('K', 'spades'), card('Q', 'spades'),
      card('J', 'spades'), card('10', 'spades'),
      card('3', 'hearts'), card('7', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(9);
    expect(result.rankName).toBe('Royal Flush');
  });

  test('detects Straight Flush', () => {
    const cards: Card[] = [
      card('9', 'hearts'), card('8', 'hearts'), card('7', 'hearts'),
      card('6', 'hearts'), card('5', 'hearts'),
      card('2', 'clubs'), card('K', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(8);
    expect(result.rankName).toBe('Straight Flush');
  });

  test('detects Four of a Kind', () => {
    const cards: Card[] = [
      card('J', 'hearts'), card('J', 'diamonds'), card('J', 'clubs'),
      card('J', 'spades'), card('A', 'hearts'),
      card('3', 'clubs'), card('7', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(7);
    expect(result.rankName).toBe('Four of a Kind');
  });

  test('detects Full House', () => {
    const cards: Card[] = [
      card('K', 'hearts'), card('K', 'diamonds'), card('K', 'clubs'),
      card('9', 'spades'), card('9', 'hearts'),
      card('2', 'clubs'), card('5', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(6);
    expect(result.rankName).toBe('Full House');
  });

  test('detects Flush', () => {
    const cards: Card[] = [
      card('A', 'diamonds'), card('J', 'diamonds'), card('9', 'diamonds'),
      card('6', 'diamonds'), card('3', 'diamonds'),
      card('K', 'clubs'), card('2', 'spades'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(5);
    expect(result.rankName).toBe('Flush');
  });

  test('detects Straight', () => {
    const cards: Card[] = [
      card('10', 'hearts'), card('9', 'clubs'), card('8', 'diamonds'),
      card('7', 'spades'), card('6', 'hearts'),
      card('2', 'clubs'), card('K', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(4);
    expect(result.rankName).toBe('Straight');
  });

  test('detects Three of a Kind', () => {
    const cards: Card[] = [
      card('8', 'hearts'), card('8', 'diamonds'), card('8', 'clubs'),
      card('A', 'spades'), card('K', 'hearts'),
      card('3', 'clubs'), card('5', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(3);
    expect(result.rankName).toBe('Three of a Kind');
  });

  test('detects Two Pair', () => {
    const cards: Card[] = [
      card('A', 'hearts'), card('A', 'diamonds'), card('9', 'clubs'),
      card('9', 'spades'), card('K', 'hearts'),
      card('3', 'clubs'), card('5', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(2);
    expect(result.rankName).toBe('Two Pair');
  });

  test('detects One Pair', () => {
    const cards: Card[] = [
      card('Q', 'hearts'), card('Q', 'diamonds'), card('A', 'clubs'),
      card('9', 'spades'), card('7', 'hearts'),
      card('3', 'clubs'), card('2', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(1);
    expect(result.rankName).toBe('One Pair');
  });

  test('detects High Card', () => {
    const cards: Card[] = [
      card('A', 'hearts'), card('K', 'diamonds'), card('9', 'clubs'),
      card('7', 'spades'), card('4', 'hearts'),
      card('3', 'clubs'), card('2', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(0);
    expect(result.rankName).toBe('High Card');
  });

  test('detects Ace-low straight (A-2-3-4-5)', () => {
    const cards: Card[] = [
      card('A', 'hearts'), card('2', 'diamonds'), card('3', 'clubs'),
      card('4', 'spades'), card('5', 'hearts'),
      card('9', 'clubs'), card('K', 'diamonds'),
    ];
    const result = evaluatePokerHand(cards);
    expect(result.rank).toBe(4);
    expect(result.rankName).toBe('Straight');
    expect(result.kickers[0]).toBe(5); // 5-high straight
  });
});

describe('Hand Comparison', () => {
  test('flush beats straight', () => {
    const flush = evaluatePokerHand([
      card('A', 'diamonds'), card('J', 'diamonds'), card('9', 'diamonds'),
      card('6', 'diamonds'), card('3', 'diamonds'),
      card('K', 'clubs'), card('2', 'spades'),
    ]);
    const straight = evaluatePokerHand([
      card('10', 'hearts'), card('9', 'clubs'), card('8', 'diamonds'),
      card('7', 'spades'), card('6', 'hearts'),
      card('2', 'clubs'), card('3', 'diamonds'),
    ]);
    expect(comparePokerHands(flush, straight)).toBeGreaterThan(0);
  });

  test('higher pair beats lower pair', () => {
    const aces = evaluatePokerHand([
      card('A', 'hearts'), card('A', 'diamonds'), card('9', 'clubs'),
      card('7', 'spades'), card('4', 'hearts'),
      card('3', 'clubs'), card('2', 'diamonds'),
    ]);
    const kings = evaluatePokerHand([
      card('K', 'hearts'), card('K', 'diamonds'), card('9', 'clubs'),
      card('7', 'spades'), card('4', 'hearts'),
      card('3', 'clubs'), card('2', 'diamonds'),
    ]);
    expect(comparePokerHands(aces, kings)).toBeGreaterThan(0);
  });
});

describe('Game Session', () => {
  test('startPokerGame creates a valid game state', async () => {
    const state = await startPokerGame('test-user', 'monte_carlo');
    expect(state.id).toBeTruthy();
    expect(state.phase).toBe('preflop');
    expect(state.playerHole).toHaveLength(2);
    expect(state.botHole).toHaveLength(2);
    expect(state.community).toHaveLength(0);
    expect(state.smallBlind).toBe(50);
    expect(state.bigBlind).toBe(100);
    expect(state.pot).toBe(150); // SB + BB
    expect(state.playerChips).toBe(950);  // 1000 - 50 SB
    expect(state.botChips).toBe(900);     // 1000 - 100 BB
  });

  test('player fold gives pot to bot', async () => {
    const state = await startPokerGame('test-user', 'monte_carlo');
    const result = await pokerAction(state.id, 'test-user', 'fold');
    expect(result.phase).toBe('complete');
    expect(result.result?.winner).toBe('bot');
    expect(result.result?.payout).toBe(0);
  });

  test('getClientState hides bot cards during play', async () => {
    const state = await startPokerGame('test-user', 'monte_carlo');
    const client = getClientState(state);
    expect(client.botHole).toBeUndefined();
    expect(client.playerHole).toHaveLength(2);
  });

  test('getClientState reveals bot cards after game over', async () => {
    const state = await startPokerGame('test-user', 'monte_carlo');
    const result = await pokerAction(state.id, 'test-user', 'fold');
    const client = getClientState(result);
    expect(client.botHole).toHaveLength(2);
    expect(client.result).toBeDefined();
  });

  test('rejects invalid tier', async () => {
    await expect(startPokerGame('test-user', 'invalid_tier')).rejects.toThrow('Invalid tier');
  });
});
