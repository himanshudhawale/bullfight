import { Card, PokerPhase, PokerAction, PokerSeat, PokerPot, PokerTierConfig, PokerTableState, PokerSeatClient, TableTier } from '../../../../shared/types';
import { createDeck, shuffleDeck } from '../deck';
import { evaluatePokerHand, comparePokerHands, type PokerHandResult } from './handRanker';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const ACTION_TIMEOUT_SEC = 30;
const SHOWDOWN_DELAY_MS = 5000;
const MIN_PLAYERS_TO_START = 2;

// ---------------------------------------------------------------------------
// PokerTable — multiplayer Texas Hold'em table
// ---------------------------------------------------------------------------
export class PokerTable {
  readonly tableId: string;
  readonly config: PokerTierConfig;

  seats: (PokerSeat | null)[];
  communityCards: Card[] = [];
  pots: PokerPot[] = [];
  phase: PokerPhase = 'waiting';
  dealerSeat = -1;
  activeSeat = -1;
  handNumber = 0;
  countdown = 0;
  lastAction: { seat: number; action: PokerAction; amount?: number } | null = null;
  winners: { seatIndex: number; amount: number; hand?: string }[] | null = null;

  // Internal
  private deck: Card[] = [];
  private deckIdx = 0;
  private currentBet = 0;    // largest bet on the current street
  private minRaise = 0;      // minimum raise increment
  private actionTimer: ReturnType<typeof setInterval> | null = null;
  private showdownTimer: ReturnType<typeof setTimeout> | null = null;
  private handInProgress = false;
  private dealTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private collected = new Map<PokerSeat, number>();
  private actedThisStreet = new Set<number>();

  // Callbacks
  onStateChange: ((table: PokerTable) => void) | null = null;
  onSeatRemoved: ((seat: PokerSeat) => void) | null = null;
  onHandComplete: ((table: PokerTable, winners: { seatIndex: number; amount: number; hand?: string }[]) => void) | null = null;

  constructor(tableId: string, config: PokerTierConfig) {
    this.tableId = tableId;
    // Reserve five community cards and three burns from the 52-card deck.
    this.config = { ...config, maxSeats: Math.min(config.maxSeats, 22) };
    this.seats = new Array(this.config.maxSeats).fill(null);
  }

  // =========================================================================
  // Seat management
  // =========================================================================

  sitDown(userId: string, displayName: string, chips: number, preferredSeat?: number, isBot = false): number {
    if (this.destroyed) return -1;
    const existing = this.seats.findIndex(s => s?.userId === userId);
    if (existing >= 0) {
      this.seats[existing]!.sittingOut = false;
      return existing;
    }

    // Validate buy-in
    if (chips < this.config.minBuyIn) return -1;
    const buyIn = Math.min(chips, this.config.maxBuyIn);

    // Find seat
    let seatIdx = -1;
    if (preferredSeat !== undefined && preferredSeat >= 0 && preferredSeat < this.seats.length && !this.seats[preferredSeat]) {
      seatIdx = preferredSeat;
    } else {
      seatIdx = this.seats.findIndex(s => s === null);
    }
    if (seatIdx < 0) return -1;

    this.seats[seatIdx] = {
      seatIndex: seatIdx,
      userId,
      displayName,
      chips: buyIn,
      holeCards: [],
      currentBet: 0,
      totalBetThisRound: 0,
      folded: this.handInProgress,
      allIn: false,
      isBot,
      sittingOut: false,
    };

    // Auto-start if enough players and not in a hand
    if (!this.dealTimer && !this.handInProgress && this._activePlayers().length >= MIN_PLAYERS_TO_START) {
      this.dealTimer = setTimeout(() => this.startHand(), 1000);
    }

    return seatIdx;
  }

  standUp(userId: string): boolean {
    const idx = this.seats.findIndex(s => s?.userId === userId);
    if (idx < 0) return false;

    const seat = this.seats[idx]!;
    if (this.handInProgress && this.phase !== 'showdown' && seat.holeCards.length) {
      // Keep committed chips in the pot and all-in players eligible until settlement.
      seat.sittingOut = true;
      if (!seat.folded && !seat.allIn) this._doFold(idx);
      return true;
    }

    this.seats[idx] = null;
    this.onSeatRemoved?.(seat);
    return true;
  }

  getPlayerCount(): number {
    return this.seats.filter(s => s !== null).length;
  }

  // =========================================================================
  // Hand lifecycle
  // =========================================================================

  startHand(): void {
    if (this.destroyed) return;
    if (this.dealTimer) clearTimeout(this.dealTimer);
    this.dealTimer = null;
    const activePlayers = this._activePlayers();
    if (activePlayers.length < MIN_PLAYERS_TO_START || this.handInProgress) return;

    this.handInProgress = true;
    this.collected.clear();
    this.handNumber++;
    this.phase = 'preflop';
    this.communityCards = [];
    this.pots = [];
    this.winners = null;
    this.lastAction = null;
    this.currentBet = 0;
    this.minRaise = this.config.bigBlind;

    // Reset seats
    for (const seat of this.seats) {
      if (!seat) continue;
      seat.holeCards = [];
      seat.currentBet = 0;
      seat.totalBetThisRound = 0;
      seat.folded = false;
      seat.allIn = false;
      // Remove sitting-out players with 0 chips
      if (seat.sittingOut || seat.chips <= 0) {
        seat.folded = true;
      }
    }

    // Advance dealer button
    this.dealerSeat = this._nextOccupiedSeat(this.dealerSeat);

    // Shuffle and deal
    this.deck = shuffleDeck(createDeck());
    this.deckIdx = 0;
    this._dealHoleCards();

    this.actedThisStreet.clear();
    this.activeSeat = this._postBlinds();
    this._advanceTurn(false);
  }

  // =========================================================================
  // Player actions
  // =========================================================================

  doAction(userId: string, action: PokerAction, raiseAmount?: number): { ok: boolean; error?: string } {
    const seatIdx = this.seats.findIndex(s => s?.userId === userId);
    if (seatIdx < 0) return { ok: false, error: 'Not seated' };
    if (seatIdx !== this.activeSeat) return { ok: false, error: 'Not your turn' };
    if (this.phase === 'waiting' || this.phase === 'showdown') return { ok: false, error: 'No active hand' };

    const seat = this.seats[seatIdx]!;
    if (seat.folded || seat.allIn) return { ok: false, error: 'Cannot act' };

    // Multiple short all-ins only reopen betting once their combined increase is a full raise.
    const toCall = this.currentBet - seat.currentBet;
    const raising = action === 'raise' || (action === 'all_in' && seat.chips > toCall);
    if (raising && this.actedThisStreet.has(seatIdx) && toCall < this.minRaise) {
      return { ok: false, error: 'Betting has not reopened' };
    }

    switch (action) {
      case 'fold':
        return this._doFold(seatIdx);
      case 'check':
        return this._doCheck(seatIdx);
      case 'call':
        return this._doCall(seatIdx);
      case 'raise':
        return this._doRaise(seatIdx, raiseAmount ?? 0);
      case 'all_in':
        return this._doAllIn(seatIdx);
      default:
        return { ok: false, error: 'Invalid action' };
    }
  }

  private _doFold(seatIdx: number): { ok: boolean } {
    this.seats[seatIdx]!.folded = true;
    this.lastAction = { seat: seatIdx, action: 'fold' };

    // Check if only one player remains
    const remaining = this._activePlayers().filter(s => !s.folded);
    if (remaining.length === 1) {
      this._awardPotToLastPlayer(remaining[0]);
      return { ok: true };
    }

    if (seatIdx === this.activeSeat) {
      this._advanceTurn();
    } else if (this._isBettingRoundComplete()) {
      this._clearActionTimer();
      this._collectBets();
      this._advancePhase();
    } else {
      this.onStateChange?.(this);
    }
    return { ok: true };
  }

  private _doCheck(seatIdx: number): { ok: boolean; error?: string } {
    const seat = this.seats[seatIdx]!;
    if (seat.currentBet < this.currentBet) {
      return { ok: false, error: 'Cannot check — must call or raise' };
    }
    this.lastAction = { seat: seatIdx, action: 'check' };
    this._advanceTurn();
    return { ok: true };
  }

  private _doCall(seatIdx: number): { ok: boolean } {
    const seat = this.seats[seatIdx]!;
    const toCall = Math.min(this.currentBet - seat.currentBet, seat.chips);

    seat.chips -= toCall;
    seat.currentBet += toCall;
    seat.totalBetThisRound += toCall;
    if (seat.chips <= 0) seat.allIn = true;

    this.lastAction = { seat: seatIdx, action: seat.allIn ? 'all_in' : 'call', amount: toCall };
    this._advanceTurn();
    return { ok: true };
  }

  private _doRaise(seatIdx: number, amount: number): { ok: boolean; error?: string } {
    const seat = this.seats[seatIdx]!;
    const toCall = this.currentBet - seat.currentBet;
    const totalNeeded = toCall + amount;

    // Minimum raise = previous raise size (or big blind)
    if (amount < this.minRaise && totalNeeded < seat.chips) {
      return { ok: false, error: `Minimum raise is ${this.minRaise}` };
    }

    // If they can't afford full raise, it's an all-in
    if (totalNeeded >= seat.chips) {
      return this._doAllIn(seatIdx);
    }

    seat.chips -= totalNeeded;
    seat.currentBet += totalNeeded;
    seat.totalBetThisRound += totalNeeded;
    this.minRaise = amount; // new minimum raise = this raise size
    this.currentBet = seat.currentBet;

    this.lastAction = { seat: seatIdx, action: 'raise', amount: totalNeeded };
    this._advanceTurn();
    return { ok: true };
  }

  private _doAllIn(seatIdx: number): { ok: boolean } {
    const seat = this.seats[seatIdx]!;
    const amount = seat.chips;

    seat.currentBet += amount;
    seat.totalBetThisRound += amount;
    seat.chips = 0;
    seat.allIn = true;

    // Update raise tracking
    const raiseBy = seat.currentBet - this.currentBet;
    if (raiseBy > 0) {
      if (raiseBy >= this.minRaise) this.minRaise = raiseBy;
      this.currentBet = seat.currentBet;
    }

    this.lastAction = { seat: seatIdx, action: 'all_in', amount };
    this._advanceTurn();
    return { ok: true };
  }

  // =========================================================================
  // Turn management
  // =========================================================================

  private _advanceTurn(afterAction = true): void {
    this._clearActionTimer();
    if (afterAction) this.actedThisStreet.add(this.activeSeat);

    // Check if betting round is complete
    if (this._isBettingRoundComplete()) {
      this._collectBets();
      this._advancePhase();
      return;
    }

    // Next active player
    this.activeSeat = this._nextActingSeat(this.activeSeat);
    this._startActionTimer();
    this.onStateChange?.(this);
  }

  private _isBettingRoundComplete(): boolean {
    const active = this._activePlayers().filter(s => !s.folded && !s.allIn);
    if (active.length <= 1) {
      return active.length === 0 || active[0].currentBet >= this.currentBet;
    }
    return active.every(s => this.actedThisStreet.has(s.seatIndex) && s.currentBet === this.currentBet);
  }

  private _advancePhase(): void {
    const remaining = this._activePlayers().filter(s => !s.folded);
    const canAct = remaining.filter(s => !s.allIn);

    // If only one player not folded, award pot
    if (remaining.length === 1) {
      this._awardPotToLastPlayer(remaining[0]);
      return;
    }

    // If everyone is all-in (or only one can act), deal remaining cards
    if (canAct.length <= 1) {
      // Run out the board
      this._dealRemainingBoard();
      this._resolveShowdown();
      return;
    }

    switch (this.phase) {
      case 'preflop':
        this.phase = 'flop';
        this._dealCommunity(3);
        break;
      case 'flop':
        this.phase = 'turn';
        this._dealCommunity(1);
        break;
      case 'turn':
        this.phase = 'river';
        this._dealCommunity(1);
        break;
      case 'river':
        this._resolveShowdown();
        return;
    }

    // Reset for new street
    this.actedThisStreet.clear();
    this.currentBet = 0;
    this.minRaise = this.config.bigBlind;
    for (const seat of this.seats) {
      if (seat) seat.currentBet = 0;
    }

    // First to act post-flop: first active seat after dealer
    this.activeSeat = this._nextActingSeat(this.dealerSeat);
    this._startActionTimer();
    this.onStateChange?.(this);
  }

  // =========================================================================
  // Dealing
  // =========================================================================

  private _drawCard(): Card {
    return this.deck[this.deckIdx++];
  }

  private _dealHoleCards(): void {
    // Deal 2 cards to each active player (2 rounds)
    const active = this._activePlayers();
    for (let round = 0; round < 2; round++) {
      for (const seat of active) {
        if (!seat.folded) {
          seat.holeCards.push(this._drawCard());
        }
      }
    }
  }

  private _dealCommunity(count: number): void {
    // Burn one card
    this.deckIdx++;
    for (let i = 0; i < count; i++) {
      this.communityCards.push(this._drawCard());
    }
  }

  private _dealRemainingBoard(): void {
    while (this.communityCards.length < 5) {
      this._dealCommunity(this.communityCards.length === 0 ? 3 : 1);
    }
  }

  // =========================================================================
  // Blinds
  // =========================================================================

  private _postBlinds(): number {
    const active = this._activePlayers().filter(s => !s.folded);
    if (active.length < 2) return -1;

    let sbSeat: PokerSeat;
    let bbSeat: PokerSeat;

    if (active.length === 2) {
      // Heads-up: dealer posts SB, other posts BB
      sbSeat = this.seats[this.dealerSeat]!;
      bbSeat = this.seats[this._nextActiveSeat(this.dealerSeat)]!;
    } else {
      sbSeat = this.seats[this._nextActiveSeat(this.dealerSeat)]!;
      bbSeat = this.seats[this._nextActiveSeat(sbSeat.seatIndex)]!;
    }

    // Post small blind
    const sbAmount = Math.min(this.config.smallBlind, sbSeat.chips);
    sbSeat.chips -= sbAmount;
    sbSeat.currentBet = sbAmount;
    sbSeat.totalBetThisRound = sbAmount;
    if (sbSeat.chips <= 0) sbSeat.allIn = true;

    // Post big blind
    const bbAmount = Math.min(this.config.bigBlind, bbSeat.chips);
    bbSeat.chips -= bbAmount;
    bbSeat.currentBet = bbAmount;
    bbSeat.totalBetThisRound = bbAmount;
    if (bbSeat.chips <= 0) bbSeat.allIn = true;

    this.currentBet = active.length === 2 ? bbAmount : this.config.bigBlind;
    return bbSeat.seatIndex;
  }

  // =========================================================================
  // Pot management & side pots
  // =========================================================================

  private _collectBets(): void {
    const bettors = this._activePlayers().filter(s => s.totalBetThisRound > 0);
    if (bettors.length === 0) return;

    // Sort by total bet ascending to create side pots
    const sorted = [...bettors].sort((a, b) => a.totalBetThisRound - b.totalBetThisRound);

    let prevLevel = 0;
    for (const seat of sorted) {
      const level = seat.totalBetThisRound;
      if (level <= prevLevel) continue;

      let amount = 0;
      const eligible: string[] = [];
      for (const s of bettors) {
        const contribution = Math.min(s.totalBetThisRound, level) - Math.min(s.totalBetThisRound, prevLevel);
        amount += contribution;
        if (!s.folded && contribution > 0) eligible.push(s.userId!);
      }

      if (amount > 0) {
        // Merge with existing pot if same eligibility
        const existingPot = this.pots.find(p =>
          p.eligible.length === eligible.length && p.eligible.every(e => eligible.includes(e))
        );
        if (existingPot) {
          existingPot.amount += amount;
        } else {
          this.pots.push({ amount, eligible });
        }
      }

      prevLevel = level;
    }

    // Reset bets
    for (const seat of this.seats) {
      if (seat && seat.totalBetThisRound > 0) {
        this.collected.set(seat, (this.collected.get(seat) ?? 0) + seat.totalBetThisRound);
        seat.totalBetThisRound = 0;
      }
    }
  }

  // =========================================================================
  // Showdown
  // =========================================================================

  private _resolveShowdown(): void {
    this._clearActionTimer();
    this.phase = 'showdown';

    // Collect any remaining bets
    this._collectBets();

    const remaining = this._activePlayers().filter(s => !s.folded);
    const results = new Map<string, PokerHandResult>();

    for (const seat of remaining) {
      const allCards = [...seat.holeCards, ...this.communityCards];
      if (allCards.length >= 5) {
        results.set(seat.userId!, evaluatePokerHand(allCards));
      }
    }

    // Award each pot
    this.winners = [];
    for (const pot of this.pots) {
      const eligible = pot.eligible
        .filter(uid => results.has(uid))
        .map(uid => ({ uid, hand: results.get(uid)! }));

      if (eligible.length === 0) continue;

      // Find best hand(s)
      eligible.sort((a, b) => comparePokerHands(b.hand, a.hand));
      const bestHand = eligible[0].hand;
      const potWinners = eligible.filter(e => comparePokerHands(e.hand, bestHand) === 0);

      const share = Math.floor(pot.amount / potWinners.length);
      let remainder = pot.amount - share * potWinners.length;

      for (const w of potWinners) {
        const seat = this.seats.find(s => s?.userId === w.uid)!;
        const award = share + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;

        seat.chips += award;
        this.winners.push({
          seatIndex: seat.seatIndex,
          amount: award,
          hand: w.hand.rankName,
        });
      }
    }

    this.onStateChange?.(this);
    this.onHandComplete?.(this, this.winners);
    if (this.destroyed) return;

    // Schedule next hand
    this.showdownTimer = setTimeout(() => {
      this._cleanupHand();
      if (this._activePlayers().length >= MIN_PLAYERS_TO_START) {
        this.startHand();
      } else {
        this.phase = 'waiting';
        this.handInProgress = false;
        this.onStateChange?.(this);
      }
    }, SHOWDOWN_DELAY_MS);
  }

  handContribution(seat: PokerSeat): number {
    return (this.collected.get(seat) ?? 0) + seat.totalBetThisRound;
  }

  private _awardPotToLastPlayer(winner: PokerSeat): void {
    this._clearActionTimer();
    this.phase = 'showdown';
    this._collectBets();

    let totalWon = 0;
    for (const pot of this.pots) {
      winner.chips += pot.amount;
      totalWon += pot.amount;
    }

    this.winners = [{ seatIndex: winner.seatIndex, amount: totalWon }];
    this.onStateChange?.(this);
    this.onHandComplete?.(this, this.winners);
    if (this.destroyed) return;

    this.showdownTimer = setTimeout(() => {
      this._cleanupHand();
      if (this._activePlayers().length >= MIN_PLAYERS_TO_START) {
        this.startHand();
      } else {
        this.phase = 'waiting';
        this.handInProgress = false;
        this.onStateChange?.(this);
      }
    }, SHOWDOWN_DELAY_MS);
  }

  // =========================================================================
  // State serialization
  // =========================================================================

  shouldRevealCards(seat: PokerSeat): boolean {
    return this.phase === 'showdown' && !seat.folded && !!this.winners?.some(w => w.hand);
  }

  getState(viewerUserId?: string): PokerTableState {
    const seats: PokerSeatClient[] = this.seats.map((seat, idx) => {
      if (!seat) {
        return {
          seatIndex: idx,
          userId: null,
          displayName: '',
          chips: 0,
          holeCards: null,
          currentBet: 0,
          folded: false,
          allIn: false,
          isBot: false,
          sittingOut: false,
        };
      }

      // Show hole cards only to the owner or at showdown (if not folded)
      const showCards = seat.userId === viewerUserId || this.shouldRevealCards(seat);

      return {
        seatIndex: idx,
        userId: seat.userId,
        displayName: seat.displayName,
        chips: seat.chips,
        holeCards: showCards ? seat.holeCards : (seat.holeCards.length > 0 ? [] : null),
        currentBet: seat.currentBet,
        folded: seat.folded,
        allIn: seat.allIn,
        isBot: seat.isBot,
        sittingOut: seat.sittingOut,
      };
    });

    return {
      tableId: this.tableId,
      tier: this.config.tier,
      phase: this.phase,
      seats,
      communityCards: this.communityCards,
      pots: this.pots,
      dealerSeat: this.dealerSeat,
      activeSeat: this.activeSeat,
      minRaise: this.minRaise,
      countdown: this.countdown,
      handNumber: this.handNumber,
      lastAction: this.lastAction,
      winners: this.winners,
    };
  }

  // =========================================================================
  // Timer
  // =========================================================================

  private _startActionTimer(): void {
    this.countdown = ACTION_TIMEOUT_SEC;
    this._clearActionTimer();

    this.actionTimer = setInterval(() => {
      this.countdown--;
      if (this.countdown <= 0) {
        // Auto-fold on timeout
        const seat = this.seats[this.activeSeat];
        if (seat && !seat.folded && !seat.allIn) {
          // Check if they can check (free option)
          if (seat.currentBet >= this.currentBet) {
            this._doCheck(this.activeSeat);
          } else {
            this._doFold(this.activeSeat);
          }
        }
      }
      this.onStateChange?.(this);
    }, 1000);
  }

  private _clearActionTimer(): void {
    if (this.actionTimer) {
      clearInterval(this.actionTimer);
      this.actionTimer = null;
    }
  }

  // =========================================================================
  // Helpers
  // =========================================================================

  private _activePlayers(): PokerSeat[] {
    return this.seats.filter((s): s is PokerSeat => s !== null && s.chips > 0 || (s !== null && !s.folded));
  }

  private _nextOccupiedSeat(fromSeat: number): number {
    const len = this.seats.length;
    for (let i = 1; i <= len; i++) {
      const idx = (fromSeat + i) % len;
      if (this.seats[idx]) return idx;
    }
    return fromSeat;
  }

  private _nextActiveSeat(fromSeat: number): number {
    const len = this.seats.length;
    for (let i = 1; i <= len; i++) {
      const idx = (fromSeat + i) % len;
      const seat = this.seats[idx];
      if (seat && !seat.folded && !seat.allIn) return idx;
    }
    return -1;
  }

  /** Next seat that can still act (not folded, not all-in) */
  private _nextActingSeat(fromSeat: number): number {
    return this._nextActiveSeat(fromSeat);
  }

  private _cleanupHand(): void {
    this.handInProgress = false;
    this._clearActionTimer();
    if (this.showdownTimer) {
      clearTimeout(this.showdownTimer);
      this.showdownTimer = null;
    }

    // Remove busted players
    for (let i = 0; i < this.seats.length; i++) {
      const seat = this.seats[i];
      if (seat && (seat.chips <= 0 || seat.sittingOut)) {
        this.seats[i] = null;
        this.onSeatRemoved?.(seat);
      }
    }

    // Reset hand state
    this.communityCards = [];
    this.pots = [];
    this.winners = null;
    this.lastAction = null;
    this.activeSeat = -1;
    this.currentBet = 0;
    this.phase = 'waiting';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.dealTimer) clearTimeout(this.dealTimer);
    this.dealTimer = null;
    for (const seat of this.seats) {
      if (!seat) continue;
      if (this.handInProgress && this.phase !== 'showdown') {
        seat.chips += (this.collected.get(seat) ?? 0) + seat.totalBetThisRound;
      }
      this.onSeatRemoved?.(seat);
    }
    this.phase = 'waiting';
    this.activeSeat = -1;
    this._clearActionTimer();
    if (this.showdownTimer) {
      clearTimeout(this.showdownTimer);
      this.showdownTimer = null;
    }
    this.handInProgress = false;
  }

  /** Expose current bet for external use (bot AI) */
  _getCurrentBet(): number {
    return this.currentBet;
  }
}
