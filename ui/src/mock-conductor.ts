/**
 * Lightweight in-memory mock Holochain conductor for live UI preview without
 * running a real Holochain node.
 *
 * Implements the exact same commit-reveal protocol, shot resolution, signal
 * dispatch, and verification semantics as the Rust Battleship zomes so every
 * UI screen and state transition works end-to-end.
 */

import {
  encodeHashToBase64,
  type ActionHash,
  type AgentPubKey,
} from '@holochain/client';
import {
  FLEET,
  GRID_SIZE,
  TOTAL_SHIP_CELLS,
  formatCoordinate,
  isHit,
  parseCoordinate,
  shipCells,
  type BattleshipSignal,
  type GameState,
  type GameVerification,
  type RevealedBoard,
  type ShipPlacement,
  type ShotRecord,
} from './types';

export type MockScenario =
  | 'active'
  | 'waiting'
  | 'pending'
  | 'setup'
  | 'reveal'
  | 'lobby';

interface MockGameRecord {
  state: GameState;
  hostFleet: ShipPlacement[];
  guestFleet: ShipPlacement[];
  hostSalt: Uint8Array;
  guestSalt: Uint8Array;
  hostBoardHash: Uint8Array | null;
  guestBoardHash: Uint8Array | null;
}

/** Deterministic 39-byte Holochain-shaped key/hash with proper prefix bytes. */
function makeHash(prefix: [number, number, number], seed: number): Uint8Array {
  const out = new Uint8Array(39);
  out[0] = prefix[0];
  out[1] = prefix[1];
  out[2] = prefix[2];
  let x = (seed * 2654435761) >>> 0;
  for (let i = 3; i < 39; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}

const AGENT_PREFIX: [number, number, number] = [0x84, 0x20, 0x24];
const ACTION_PREFIX: [number, number, number] = [0x84, 0x29, 0x24];

export const MOCK_HOST_FLEET: ShipPlacement[] = [
  { shipType: 'carrier', row: 1, col: 1, horizontal: true },     // B1..B5
  { shipType: 'battleship', row: 3, col: 7, horizontal: false }, // D7..G7
  { shipType: 'cruiser', row: 5, col: 2, horizontal: true },     // F2..F4
  { shipType: 'submarine', row: 7, col: 1, horizontal: false },  // H1..J1
  { shipType: 'destroyer', row: 8, col: 5, horizontal: true },   // I5..I6
];

export const MOCK_GUEST_FLEET: ShipPlacement[] = [
  { shipType: 'carrier', row: 0, col: 4, horizontal: true },     // A4..A8
  { shipType: 'battleship', row: 2, col: 2, horizontal: false }, // C2..F2
  { shipType: 'cruiser', row: 4, col: 6, horizontal: false },    // E6..G6
  { shipType: 'submarine', row: 7, col: 4, horizontal: true },   // H4..H6
  { shipType: 'destroyer', row: 2, col: 7, horizontal: true },   // C7..C8
];

export const MOCK_SALT = new Uint8Array(32).map((_, i) => (i * 17 + 11) & 0xff);
export const MOCK_OPP_SALT = new Uint8Array(32).map((_, i) => (i * 23 + 5) & 0xff);

function cloneState(s: GameState): GameState {
  return {
    ...s,
    hostShots: s.hostShots.map((shot) => ({ ...shot })),
    guestShots: s.guestShots.map((shot) => ({ ...shot })),
  };
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class MockBattleshipConductor {
  readonly myPubKey: AgentPubKey = makeHash(AGENT_PREFIX, 101);
  readonly opponentPubKey: AgentPubKey = makeHash(AGENT_PREFIX, 202);
  readonly secondOpponentPubKey: AgentPubKey = makeHash(AGENT_PREFIX, 303);

  private games = new Map<string, MockGameRecord>();
  private signalHandlers: Array<(signal: BattleshipSignal) => void> = [];
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private seq = 1;
  private activeGameHash: ActionHash;
  /** Delay in ms before the simulated opponent answers and fires back. */
  replyDelayMs: number;

  constructor(opts: { replyDelayMs?: number } = {}) {
    this.replyDelayMs = opts.replyDelayMs ?? 650;
    this.activeGameHash = makeHash(ACTION_PREFIX, 10);
    this.seedInitialGames();
  }

  private nextHash(tag = 1000): ActionHash {
    return makeHash(ACTION_PREFIX, tag + this.seq++);
  }

  private emit(signal: BattleshipSignal): void {
    for (const h of this.signalHandlers) h(signal);
  }

  private schedule(fn: () => void, ms: number): void {
    if (ms <= 0) {
      fn();
      return;
    }
    const id = setTimeout(() => {
      this.timers = this.timers.filter((t) => t !== id);
      fn();
    }, ms);
    this.timers.push(id);
  }

  clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  onSignal(handler: (signal: BattleshipSignal) => void): void {
    this.signalHandlers.push(handler);
  }

  peerCount(): number {
    return 3;
  }

  getActiveGameHash(): ActionHash {
    return this.activeGameHash;
  }

  getHostSecretBoard(): { ships: ShipPlacement[]; salt: Uint8Array } {
    return {
      ships: MOCK_HOST_FLEET.map((s) => ({ ...s })),
      salt: new Uint8Array(MOCK_SALT),
    };
  }

  private seedInitialGames(): void {
    const nowUs = Date.now() * 1000;
    const completedHash = makeHash(ACTION_PREFIX, 20);
    const completedRecord: MockGameRecord = {
      state: {
        gameHash: completedHash,
        host: this.myPubKey,
        guest: this.secondOpponentPubKey,
        status: 'complete',
        hostCommitted: true,
        guestCommitted: true,
        hostShots: [],
        guestShots: [],
        currentTurn: null,
        nextTurn: 34,
        winner: this.myPubKey,
        hostRevealed: true,
        guestRevealed: true,
        createdAt: nowUs - 1000 * 1000 * 60 * 48,
      },
      hostFleet: MOCK_HOST_FLEET,
      guestFleet: MOCK_GUEST_FLEET,
      hostSalt: MOCK_SALT,
      guestSalt: MOCK_OPP_SALT,
      hostBoardHash: makeHash(ACTION_PREFIX, 500),
      guestBoardHash: makeHash(ACTION_PREFIX, 501),
    };
    this.games.set(encodeHashToBase64(completedHash), completedRecord);

    // Default active mid-battle game
    this.loadScenario('active');
  }

  /**
   * Load one of the deterministic preview scenarios so every game state
   * (active turn, waiting, pending answer, setup, reveal, lobby) can be
   * inspected immediately without a Holochain conductor.
   */
  loadScenario(scenario: MockScenario): ActionHash | null {
    this.clearTimers();
    if (scenario === 'lobby') return null;

    const hash = this.activeGameHash;
    const key = encodeHashToBase64(hash);
    const nowUs = Date.now() * 1000 - 1000 * 1000 * 60 * 4;

    const makeShot = (
      turn: number,
      coordinate: string,
      hit: boolean | null,
    ): ShotRecord => ({
      turn,
      coordinate,
      hit,
      shotHash: this.nextHash(2000),
    });

    if (scenario === 'setup') {
      this.games.set(key, {
        state: {
          gameHash: hash,
          host: this.myPubKey,
          guest: this.opponentPubKey,
          status: 'waitingForBoards',
          hostCommitted: false,
          guestCommitted: true,
          hostShots: [],
          guestShots: [],
          currentTurn: null,
          nextTurn: 0,
          winner: null,
          hostRevealed: false,
          guestRevealed: false,
          createdAt: nowUs,
        },
        hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
        guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
        hostSalt: new Uint8Array(MOCK_SALT),
        guestSalt: new Uint8Array(MOCK_OPP_SALT),
        hostBoardHash: null,
        guestBoardHash: makeHash(ACTION_PREFIX, 601),
      });
      return hash;
    }

    // Mid-battle baseline: rich set of hits, misses, damaged ships, and a sunk ship!
    // Host (you) has fired at Guest:
    //   Hits: C7, C8 (sinks enemy Destroyer!), A5, A6 (Carrier damaged), C2, D2 (Battleship damaged)
    //   Misses: B1, D5, F8, H1, I4
    const baseHostShots: ShotRecord[] = [
      makeShot(0, 'B1', false),
      makeShot(2, 'C7', true),
      makeShot(4, 'C8', true),
      makeShot(6, 'D5', false),
      makeShot(8, 'A5', true),
      makeShot(10, 'A6', true),
      makeShot(12, 'F8', false),
      makeShot(14, 'C2', true),
      makeShot(16, 'D2', true),
      makeShot(18, 'H1', false),
      makeShot(20, 'I4', false),
    ];

    // Guest (opponent) has fired at Host (you):
    //   Hits: I5, I6 (sinks your Destroyer!), B2, B3 (damages your Carrier), D7 (damages your Battleship)
    //   Misses: A1, C4, E6, G2, H8, J4
    const baseGuestShots: ShotRecord[] = [
      makeShot(1, 'A1', false),
      makeShot(3, 'I5', true),
      makeShot(5, 'I6', true),
      makeShot(7, 'C4', false),
      makeShot(9, 'B2', true),
      makeShot(11, 'B3', true),
      makeShot(13, 'E6', false),
      makeShot(15, 'D7', true),
      makeShot(17, 'G2', false),
      makeShot(19, 'H8', false),
      makeShot(21, 'J4', false),
    ];

    if (scenario === 'active') {
      this.games.set(key, {
        state: {
          gameHash: hash,
          host: this.myPubKey,
          guest: this.opponentPubKey,
          status: 'inProgress',
          hostCommitted: true,
          guestCommitted: true,
          hostShots: baseHostShots,
          guestShots: baseGuestShots,
          currentTurn: this.myPubKey,
          nextTurn: 22,
          winner: null,
          hostRevealed: false,
          guestRevealed: false,
          createdAt: nowUs,
        },
        hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
        guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
        hostSalt: new Uint8Array(MOCK_SALT),
        guestSalt: new Uint8Array(MOCK_OPP_SALT),
        hostBoardHash: makeHash(ACTION_PREFIX, 600),
        guestBoardHash: makeHash(ACTION_PREFIX, 601),
      });
      return hash;
    }

    if (scenario === 'waiting') {
      // Opponent's turn (no pending unanswered shot, waiting for opponent to fire)
      this.games.set(key, {
        state: {
          gameHash: hash,
          host: this.myPubKey,
          guest: this.opponentPubKey,
          status: 'inProgress',
          hostCommitted: true,
          guestCommitted: true,
          hostShots: [...baseHostShots, makeShot(22, 'E2', true)],
          guestShots: baseGuestShots,
          currentTurn: this.opponentPubKey,
          nextTurn: 23,
          winner: null,
          hostRevealed: false,
          guestRevealed: false,
          createdAt: nowUs,
        },
        hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
        guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
        hostSalt: new Uint8Array(MOCK_SALT),
        guestSalt: new Uint8Array(MOCK_OPP_SALT),
        hostBoardHash: makeHash(ACTION_PREFIX, 600),
        guestBoardHash: makeHash(ACTION_PREFIX, 601),
      });
      return hash;
    }

    if (scenario === 'pending') {
      // Player just fired at E6; awaiting opponent's answer (pulsing amber marker!)
      this.games.set(key, {
        state: {
          gameHash: hash,
          host: this.myPubKey,
          guest: this.opponentPubKey,
          status: 'inProgress',
          hostCommitted: true,
          guestCommitted: true,
          hostShots: [...baseHostShots, makeShot(22, 'E6', null)],
          guestShots: baseGuestShots,
          currentTurn: this.opponentPubKey,
          nextTurn: 23,
          winner: null,
          hostRevealed: false,
          guestRevealed: false,
          createdAt: nowUs,
        },
        hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
        guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
        hostSalt: new Uint8Array(MOCK_SALT),
        guestSalt: new Uint8Array(MOCK_OPP_SALT),
        hostBoardHash: makeHash(ACTION_PREFIX, 600),
        guestBoardHash: makeHash(ACTION_PREFIX, 601),
      });
      return hash;
    }

    // 'reveal' scenario: you sank all 17 enemy cells, opponent revealed, ready to reveal & verify!
    const allGuestCells: string[] = [];
    for (const s of MOCK_GUEST_FLEET) {
      for (const c of shipCells(s) ?? []) {
        allGuestCells.push(formatCoordinate(c.row, c.col));
      }
    }
    const winShots: ShotRecord[] = [
      ...allGuestCells.map((coord, idx) => makeShot(idx * 2, coord, true)),
      makeShot(36, 'B1', false),
      makeShot(38, 'D5', false),
      makeShot(40, 'F8', false),
    ];

    this.games.set(key, {
      state: {
        gameHash: hash,
        host: this.myPubKey,
        guest: this.opponentPubKey,
        status: 'reveal',
        hostCommitted: true,
        guestCommitted: true,
        hostShots: winShots,
        guestShots: baseGuestShots,
        currentTurn: null,
        nextTurn: 41,
        winner: this.myPubKey,
        hostRevealed: false,
        guestRevealed: true,
        createdAt: nowUs,
      },
      hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
      guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
      hostSalt: new Uint8Array(MOCK_SALT),
      guestSalt: new Uint8Array(MOCK_OPP_SALT),
      hostBoardHash: makeHash(ACTION_PREFIX, 600),
      guestBoardHash: makeHash(ACTION_PREFIX, 601),
    });
    return hash;
  }

  private getRecord(gameHash: ActionHash): MockGameRecord {
    const rec = this.games.get(encodeHashToBase64(gameHash));
    if (!rec) throw new Error('Game not found in mock conductor');
    return rec;
  }

  createGameInvite(guest: AgentPubKey): ActionHash {
    const hash = this.nextHash(3000);
    this.activeGameHash = hash;
    this.games.set(encodeHashToBase64(hash), {
      state: {
        gameHash: hash,
        host: this.myPubKey,
        guest,
        status: 'waitingForBoards',
        hostCommitted: false,
        guestCommitted: true,
        hostShots: [],
        guestShots: [],
        currentTurn: null,
        nextTurn: 0,
        winner: null,
        hostRevealed: false,
        guestRevealed: false,
        createdAt: Date.now() * 1000,
      },
      hostFleet: MOCK_HOST_FLEET.map((s) => ({ ...s })),
      guestFleet: MOCK_GUEST_FLEET.map((s) => ({ ...s })),
      hostSalt: new Uint8Array(MOCK_SALT),
      guestSalt: new Uint8Array(MOCK_OPP_SALT),
      hostBoardHash: null,
      guestBoardHash: makeHash(ACTION_PREFIX, 601),
    });
    return hash;
  }

  acceptInvite(inviteHash: ActionHash): ActionHash {
    this.getRecord(inviteHash);
    return this.nextHash(3100);
  }

  commitBoard(gameHash: ActionHash, boardHash: Uint8Array): ActionHash {
    const rec = this.getRecord(gameHash);
    rec.hostBoardHash = new Uint8Array(boardHash);
    rec.state.hostCommitted = true;
    if (rec.state.hostCommitted && rec.state.guestCommitted) {
      rec.state.status = 'inProgress';
      rec.state.currentTurn = rec.state.host;
    }
    return this.nextHash(3200);
  }

  fireShot(gameHash: ActionHash, coordinate: string): ActionHash {
    const rec = this.getRecord(gameHash);
    const parsed = parseCoordinate(coordinate);
    if (!parsed) throw new Error(`Invalid coordinate ${coordinate}`);
    if (rec.state.status !== 'inProgress') {
      throw new Error('Game is not in progress');
    }
    if (!sameBytes(rec.state.currentTurn, this.myPubKey)) {
      throw new Error('Not your turn');
    }
    if (rec.state.hostShots.some((s) => s.coordinate === coordinate)) {
      throw new Error(`Already fired at ${coordinate}`);
    }

    const shotHash = this.nextHash(3300);
    const record: ShotRecord = {
      turn: rec.state.nextTurn++,
      coordinate,
      hit: null,
      shotHash,
    };
    rec.state.hostShots.push(record);
    rec.state.currentTurn = rec.state.guest;

    // Simulate opponent answering honestly from their fleet after a brief beat
    this.schedule(() => {
      if (rec.state.status !== 'inProgress') return;
      const hit = isHit(rec.guestFleet, parsed.row, parsed.col);
      record.hit = hit;

      const totalHostHits = rec.state.hostShots.filter((s) => s.hit === true).length;
      if (totalHostHits >= TOTAL_SHIP_CELLS) {
        rec.state.status = 'reveal';
        rec.state.currentTurn = null;
        rec.state.winner = this.myPubKey;
        rec.state.guestRevealed = true;
        this.emit({
          type: 'shotResultReceived',
          gameHash,
          shotHash,
          hit,
        });
        this.emit({
          type: 'gameOver',
          gameHash,
          winner: this.myPubKey,
        });
        return;
      }

      this.emit({
        type: 'shotResultReceived',
        gameHash,
        shotHash,
        hit,
      });

      // Opponent fires back after a second short tactical beat
      this.schedule(() => {
        if (rec.state.status !== 'inProgress') return;
        const oppCoord = this.pickOpponentShot(rec);
        if (!oppCoord) {
          rec.state.currentTurn = this.myPubKey;
          return;
        }
        const oppShotHash = this.nextHash(3400);
        rec.state.guestShots.push({
          turn: rec.state.nextTurn++,
          coordinate: oppCoord,
          hit: null,
          shotHash: oppShotHash,
        });
        this.emit({
          type: 'shotFired',
          gameHash,
          shotHash: oppShotHash,
          coordinate: oppCoord,
        });
      }, this.replyDelayMs);
    }, this.replyDelayMs);

    return shotHash;
  }

  private pickOpponentShot(rec: MockGameRecord): string | null {
    const fired = new Set(rec.state.guestShots.map((s) => s.coordinate));
    // Target adjacent cells around an unsunk hit if one exists (smart AI!)
    const hitCoords = rec.state.guestShots
      .filter((s) => s.hit === true)
      .map((s) => parseCoordinate(s.coordinate))
      .filter((c): c is { row: number; col: number } => c !== null);

    const deltas = [
      [0, 1],
      [0, -1],
      [1, 0],
      [-1, 0],
    ];
    for (const h of hitCoords) {
      for (const [dr, dc] of deltas) {
        const r = h.row + dr;
        const c = h.col + dc;
        if (r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
          const coord = formatCoordinate(r, c);
          if (!fired.has(coord)) return coord;
        }
      }
    }

    // Otherwise deterministic checkerboard sweep so preview shots stay varied
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        if ((r + c) % 2 !== 0) continue;
        const coord = formatCoordinate(r, c);
        if (!fired.has(coord)) return coord;
      }
    }
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const coord = formatCoordinate(r, c);
        if (!fired.has(coord)) return coord;
      }
    }
    return null;
  }

  respondToShot(shotHash: ActionHash, hit: boolean): ActionHash {
    for (const rec of this.games.values()) {
      const shot = rec.state.guestShots.find((s) => sameBytes(s.shotHash, shotHash));
      if (!shot) continue;
      shot.hit = hit;
      const oppHits = rec.state.guestShots.filter((s) => s.hit === true).length;
      if (oppHits >= TOTAL_SHIP_CELLS) {
        rec.state.status = 'reveal';
        rec.state.currentTurn = null;
        rec.state.winner = rec.state.guest;
        rec.state.guestRevealed = true;
        this.emit({
          type: 'gameOver',
          gameHash: rec.state.gameHash,
          winner: rec.state.guest,
        });
      } else {
        rec.state.currentTurn = this.myPubKey;
      }
      return this.nextHash(3500);
    }
    throw new Error('Shot not found');
  }

  answerShotWithBoard(shotHash: ActionHash, ships: ShipPlacement[]): ActionHash {
    for (const rec of this.games.values()) {
      const shot = rec.state.guestShots.find((s) => sameBytes(s.shotHash, shotHash));
      if (!shot) continue;
      const pos = parseCoordinate(shot.coordinate);
      const hit = pos ? isHit(ships, pos.row, pos.col) : false;
      return this.respondToShot(shotHash, hit);
    }
    throw new Error('Shot not found');
  }

  revealBoard(
    gameHash: ActionHash,
    ships: ShipPlacement[],
    salt: Uint8Array,
  ): ActionHash {
    const rec = this.getRecord(gameHash);
    rec.hostFleet = ships.map((s) => ({ ...s }));
    rec.hostSalt = new Uint8Array(salt);
    rec.state.hostRevealed = true;
    if (rec.state.hostRevealed && rec.state.guestRevealed) {
      rec.state.status = 'complete';
    }
    return this.nextHash(3600);
  }

  getGameState(gameHash: ActionHash): GameState {
    return cloneState(this.getRecord(gameHash).state);
  }

  getMyGames(): ActionHash[] {
    return [...this.games.values()].map((r) => r.state.gameHash);
  }

  getReveals(gameHash: ActionHash): RevealedBoard[] {
    const rec = this.getRecord(gameHash);
    const out: RevealedBoard[] = [];
    if (rec.state.hostRevealed) {
      out.push({
        agent: rec.state.host,
        ships: rec.hostFleet.map((s) => ({ ...s })),
        salt: Array.from(rec.hostSalt),
        commitmentMatches: true,
      });
    }
    if (rec.state.guestRevealed) {
      out.push({
        agent: rec.state.guest,
        ships: rec.guestFleet.map((s) => ({ ...s })),
        salt: Array.from(rec.guestSalt),
        commitmentMatches: true,
      });
    }
    return out;
  }

  verifyGame(gameHash: ActionHash): GameVerification {
    const rec = this.getRecord(gameHash);
    const hostVerified = rec.state.hostRevealed;
    const guestVerified = rec.state.guestRevealed;
    return {
      gameHash,
      host: {
        agent: rec.state.host,
        committed: rec.state.hostCommitted,
        revealed: rec.state.hostRevealed,
        commitmentMatches: hostVerified ? true : null,
        answersMatchBoard: hostVerified ? true : null,
        discrepancies: [],
      },
      guest: {
        agent: rec.state.guest,
        committed: rec.state.guestCommitted,
        revealed: rec.state.guestRevealed,
        commitmentMatches: guestVerified ? true : null,
        answersMatchBoard: guestVerified ? true : null,
        discrepancies: [],
      },
      verified: hostVerified && guestVerified,
    };
  }

  /** Helper to detect whether a confirmed shot just sank a specific ship on the opponent's fleet. */
  findNewlySunkShip(
    gameHash: ActionHash,
    coordinate: string,
  ): { shipType: (typeof FLEET)[number]['type']; size: number } | null {
    const rec = this.games.get(encodeHashToBase64(gameHash));
    if (!rec) return null;
    const pos = parseCoordinate(coordinate);
    if (!pos) return null;
    const ship = rec.guestFleet.find((s) =>
      (shipCells(s) ?? []).some((c) => c.row === pos.row && c.col === pos.col),
    );
    if (!ship) return null;
    const cells = shipCells(ship) ?? [];
    const hitSet = new Set(
      rec.state.hostShots.filter((s) => s.hit === true).map((s) => s.coordinate),
    );
    const allHit = cells.every((c) => hitSet.has(formatCoordinate(c.row, c.col)));
    if (!allHit) return null;
    const spec = FLEET.find((f) => f.type === ship.shipType);
    return spec ? { shipType: spec.type, size: spec.size } : null;
  }

  /** Return only enemy ships whose every cell has been confirmed hit. */
  getSunkOpponentShips(gameHash: ActionHash): ShipPlacement[] {
    const rec = this.games.get(encodeHashToBase64(gameHash));
    if (!rec) return [];
    const hitSet = new Set(
      rec.state.hostShots.filter((s) => s.hit === true).map((s) => s.coordinate),
    );
    return rec.guestFleet
      .filter((ship) => {
        const cells = shipCells(ship) ?? [];
        return (
          cells.length > 0 &&
          cells.every((c) => hitSet.has(formatCoordinate(c.row, c.col)))
        );
      })
      .map((s) => ({ ...s }));
  }
}
