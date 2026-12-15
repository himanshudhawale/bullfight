import type { PokerSeat } from '../../../../shared/types';
import { getContainer } from '../../config/cosmos';
import type { PokerTable } from './pokerTable';

// The account includes the stack. Only poker gains and losses change its balance.
const settled = new WeakMap<PokerSeat, number>();

export function seatPlayer(table: PokerTable, userId: string, name: string, chips: number): number {
  const index = table.sitDown(userId, name, chips);
  const seat = table.seats[index];
  if (seat && !settled.has(seat)) settled.set(seat, seat.chips);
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

export async function saveChips(seat: PokerSeat): Promise<void> {
  const previous = settled.get(seat);
  if (!seat.userId || previous === undefined || previous === seat.chips) return;
  const delta = seat.chips - previous;
  // Hand completion and disconnect can overlap.
  settled.set(seat, seat.chips);
  try {
    await getContainer('users').item(seat.userId, seat.userId).patch([
      { op: 'incr', path: '/chips', value: delta },
    ]);
  } catch (error) {
    settled.set(seat, settled.get(seat)! - delta);
    console.error('Failed to settle poker chips', error);
  }
}
