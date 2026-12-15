import type { PokerSeat } from '../../../../shared/types';
import { getContainer } from '../../config/cosmos';
import type { PokerTable } from './pokerTable';
import { randomUUID } from 'crypto';

// The account includes the stack. Only poker gains and losses change its balance.
const settled = new WeakMap<PokerSeat, number>();
const active = new Map<string, PokerSeat>();
const pending = new WeakMap<PokerSeat, Promise<void>>();

function release(seat: PokerSeat): void {
  const id = seat.userId;
  if (!id || active.get(id) !== seat) return;
  if (!pending.has(seat) && settled.get(seat) === seat.chips) {
    active.delete(id);
    return;
  }
  void saveChips(seat).then(() => {
    if (active.get(id) === seat) active.delete(id);
  });
}

export function seatedElsewhere(table: PokerTable, id: string): boolean {
  const seat = active.get(id);
  return !!seat && !table.seats.includes(seat);
}

export function seatPlayer(table: PokerTable, userId: string, name: string, chips: number): number {
  if (seatedElsewhere(table, userId)) return -1;
  const index = table.sitDown(userId, name, chips);
  const seat = table.seats[index];
  if (seat && !settled.has(seat)) {
    table.onSeatRemoved = release;
    active.set(userId, seat);
    settled.set(seat, seat.chips);
  }
  return index;
}

export function buyIn(table: PokerTable, userId: string, name: string, balance: number, amount: number): boolean {
  const seat = table.seats.find(s => s?.userId === userId);
  const stack = (seat?.chips ?? 0) + amount;
  if (!Number.isSafeInteger(amount) || amount <= 0 || stack > table.config.maxBuyIn) return false;
  if (!seat) {
    return amount <= balance && seatPlayer(table, userId, name, amount) >= 0;
  }
  const previous = settled.get(seat) ?? seat.chips;
  if (previous + amount > balance) return false;
  settled.set(seat, previous + amount);
  seat.chips = stack;
  return true;
}

export function saveChips(seat: PokerSeat): Promise<void> {
  const userId = seat.userId;
  const previous = settled.get(seat);
  const prior = pending.get(seat) ?? Promise.resolve();
  if (!userId || previous === undefined || previous === seat.chips) return prior;
  const delta = seat.chips - previous;
  settled.set(seat, seat.chips);
  const write = prior.then(() => persistDelta(userId, delta));
  pending.set(seat, write);
  return write.finally(() => {
    if (pending.get(seat) === write) pending.delete(seat);
  });
}

async function persistDelta(userId: string, delta: number): Promise<void> {
  // Serialize each stack's writes so a lost acknowledgement can safely be retried.
  const id = randomUUID();
  let delay = 1000;
  while (true) {
    try {
      await getContainer('users').item(userId, userId).patch({
        condition: `FROM c WHERE NOT IS_DEFINED(c.lastPokerWrite) OR c.lastPokerWrite != "${id}"`,
        operations: [
          { op: 'incr', path: '/chips', value: delta },
          { op: 'set', path: '/lastPokerWrite', value: id },
        ],
      });
      return;
    } catch (error) {
      if ((error as { code?: number }).code === 412) return;
      console.error('Retrying poker settlement', error);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30000);
    }
  }
}
