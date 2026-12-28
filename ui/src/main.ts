/**
 * Battleship UI.
 *
 * The flow the screens follow is the commit-reveal scheme itself:
 *
 *   lobby -> setup (publish SHA-256 of the fleet) -> play (fire and answer)
 *         -> reveal (publish the fleet and salt) -> verify (replay and audit)
 *
 * Two rules shape the code:
 *
 * 1. The DHT is the record. `GameState` is re-read after every action and
 *    after every signal; nothing is inferred from what we just did.
 * 2. Incoming shots are answered automatically from the local board. A prompt
 *    asking the player "was that a hit?" would be a prompt asking whether to
 *    cheat.
 *
 * When no Holochain conductor is reachable (or when Preview Mode is toggled on),
 * the client transparently uses the lightweight in-memory MockBattleshipConductor
 * so every turn state, shot marker, ship silhouette, and reveal flow can be
 * previewed interactively.
 */

import '@fontsource-variable/inter';
import './kit.css';
import './app.css';

import {
  decodeHashFromBase64,
  encodeHashToBase64,
  type ActionHash,
  type AgentPubKey,
} from '@holochain/client';

import {
  BattleshipClient,
  computeBoardHash,
  randomFleet,
  randomSalt,
} from './holochain-client';
import { LocalGame, sameAgent, type SecretBoard } from './game-state';
import { cellAt, drawBoard } from './board-canvas';
import { initTheme, toggleTheme, getTheme } from './theme';
import { toast, cleanError } from './toast';
import {
  agentBadge,
  copyChip,
  friendStar,
  pill,
  relativeTime,
  shortHash,
} from './ui-helpers';
import {
  friendName,
  isFriend,
  listFriends,
  removeFriend,
  setFriend,
} from './friends';
import { identiconSvg } from './identicon';
import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  shipSize,
  validateFleet,
  type BattleshipSignal,
  type GameVerification,
  type ShipPlacement,
  type ShipType,
} from './types';
import {
  SHIP_LABELS,
  classifyLogMessage,
  computeEnemyFleetTracker,
  computeFleetStatus,
  findSunkShipAt,
  formatTurnLabel,
  shipSilhouetteSvg,
  summarizeShots,
  upsertCombatLog,
  type CombatLogEntry,
  type CombatLogKind,
} from './fleet-status';
import { type MockScenario } from './mock-conductor';

initTheme();

/** Bound dependencies for the friendStar factory. */
const friendDeps = { isFriend, setFriend, removeFriend, friendName };

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const el = {
  liveDot: $<HTMLSpanElement>('live-dot'),
  rolePills: $<HTMLSpanElement>('role-pills'),
  peer: $<HTMLSpanElement>('peer'),
  peerText: $<HTMLSpanElement>('peer-text'),
  mockToggle: $<HTMLButtonElement>('mock-toggle'),
  previewBar: $<HTMLDivElement>('preview-bar'),
  themeToggle: $<HTMLButtonElement>('theme-toggle'),
  selfBadge: $<HTMLSpanElement>('self-badge'),
  lobby: $<HTMLElement>('lobby'),
  lobbySplit: $<HTMLDivElement>('lobby-split'),
  lobbyHero: $<HTMLElement>('lobby-hero'),
  guestKey: $<HTMLInputElement>('guest-key'),
  guestPreview: $<HTMLSpanElement>('guest-preview'),
  invite: $<HTMLButtonElement>('invite'),
  inviteHash: $<HTMLInputElement>('invite-hash'),
  join: $<HTMLButtonElement>('join'),
  myGames: $<HTMLDivElement>('my-games'),
  friendsPanel: $<HTMLElement>('friends-panel'),
  friendsList: $<HTMLDivElement>('friends-list'),
  friendKey: $<HTMLInputElement>('friend-key'),
  friendNameInput: $<HTMLInputElement>('friend-name'),
  friendAdd: $<HTMLButtonElement>('friend-add'),
  historyPanel: $<HTMLElement>('history-panel'),
  historyList: $<HTMLDivElement>('history-list'),
  setup: $<HTMLElement>('setup'),
  setupStatus: $<HTMLSpanElement>('setup-status'),
  setupBoard: $<HTMLCanvasElement>('setup-board'),
  rotate: $<HTMLButtonElement>('rotate'),
  shuffle: $<HTMLButtonElement>('shuffle'),
  commit: $<HTMLButtonElement>('commit'),
  setupHint: $<HTMLSpanElement>('setup-hint'),
  play: $<HTMLElement>('play'),
  playTitle: $<HTMLHeadingElement>('play-title'),
  opponentLine: $<HTMLDivElement>('opponent-line'),
  targetHint: $<HTMLDivElement>('target-hint'),
  targetMeta: $<HTMLDivElement>('target-meta'),
  fleetMeta: $<HTMLDivElement>('fleet-meta'),
  targetFrame: $<HTMLDivElement>('target-frame'),
  enemyFleetTracker: $<HTMLDivElement>('enemy-fleet-tracker'),
  fleetStatus: $<HTMLDivElement>('fleet-status'),
  myBoard: $<HTMLCanvasElement>('my-board'),
  targetBoard: $<HTMLCanvasElement>('target-board'),
  reveal: $<HTMLButtonElement>('reveal'),
  verify: $<HTMLButtonElement>('verify'),
  newGame: $<HTMLButtonElement>('new-game'),
  verification: $<HTMLElement>('verification'),
  activity: $<HTMLElement>('activity'),
  activityToggle: $<HTMLButtonElement>('activity-toggle'),
  logCount: $<HTMLSpanElement>('log-count'),
  log: $<HTMLDivElement>('log'),
};

let logEntries: CombatLogEntry[] = [];

function log(
  message: string,
  kind?: CombatLogKind,
  opts: { turn?: number | null; key?: string } = {},
): void {
  const classified = classifyLogMessage(message, kind);
  logEntries = upsertCombatLog(logEntries, {
    turnLabel: formatTurnLabel(opts.turn),
    message,
    kind: classified.kind,
    coordinate: classified.coordinate,
    key: opts.key,
  });
  renderLog();
}

const LOG_TAG_LABELS: Record<CombatLogKind, string> = {
  hit: 'HIT',
  sunk: 'SUNK',
  miss: 'MISS',
  fire: 'SALVO',
  incoming: 'INCOMING',
  system: 'SYS',
};

/** Highlight grid coordinates like A6 / C7 cleanly inside combat log text. */
function buildLogBody(message: string): HTMLSpanElement {
  const body = document.createElement('span');
  body.className = 'log-body';
  const parts = message.split(/\b([A-J][0-9])\b/g);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const token = document.createElement('span');
      token.className = 'log-coord';
      token.textContent = part;
      body.appendChild(token);
    } else {
      body.appendChild(document.createTextNode(part));
    }
  }
  return body;
}

function renderLog(): void {
  el.logCount.textContent =
    logEntries.length === 0
      ? '0 events'
      : `${logEntries.length} event${logEntries.length === 1 ? '' : 's'}`;

  if (logEntries.length === 0) {
    el.log.innerHTML = '<div class="empty">No combat events recorded yet.</div>';
    return;
  }
  el.log.replaceChildren(
    ...logEntries.map((e) => {
      const row = document.createElement('div');
      row.className = `log-row kind-${e.kind}`;
      const turn = document.createElement('span');
      turn.className = 'log-turn';
      turn.textContent = e.turnLabel;
      const tag = document.createElement('span');
      tag.className = `log-tag ${e.kind}`;
      tag.textContent = LOG_TAG_LABELS[e.kind];
      row.append(turn, tag, buildLogBody(e.message));
      return row;
    }),
  );
}

/** Short base64 label for a hash, monospace-ready. */
function short(hash: Uint8Array): string {
  return shortHash(hash, 8);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let client: BattleshipClient;
let game: LocalGame | null = null;
/** Fleet being arranged during setup, before it is locked in. */
let draftFleet: ShipPlacement[] = randomFleet();
/** The ship currently picked up and following the pointer, if any. */
let carrying: ShipType | null = null;
let carryHorizontal = true;
let hover: { row: number; col: number } | null = null;
/** Opponent's fleet, known only after they reveal. */
let opponentFleet: ShipPlacement[] = [];
let lastVerification: GameVerification | null = null;
/** Guard against two refreshes racing each other. */
let refreshing = false;
/** Active preview scenario when running in Mock Preview Mode. */
let activeScenario: MockScenario = 'active';
/** Track our last fired coordinate so shotResultReceived logs exact coordinate. */
let lastFiredCoordinate: string | null = null;

/**
 * Where the secret board lives between reloads.
 *
 * Only this browser ever sees it. Losing it means being unable to reveal,
 * which reads to the opponent exactly like refusing to.
 */
function storageKey(gameHash: ActionHash): string {
  return `battleship:board:${encodeHashToBase64(gameHash)}`;
}

function saveBoard(gameHash: ActionHash, board: SecretBoard): void {
  try {
    localStorage.setItem(
      storageKey(gameHash),
      JSON.stringify({ ships: board.ships, salt: Array.from(board.salt) }),
    );
  } catch {
    log('Warning: could not save your board locally; do not reload this tab', 'system');
  }
}

function loadBoard(gameHash: ActionHash): SecretBoard | null {
  try {
    const raw = localStorage.getItem(storageKey(gameHash));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ships: ShipPlacement[]; salt: number[] };
    return { ships: parsed.ships, salt: new Uint8Array(parsed.salt) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fleet placement (setup screen)
// ---------------------------------------------------------------------------

/** Does `ship` fit on the grid without touching any ship in `others`? */
function fits(ship: ShipPlacement, others: ShipPlacement[]): boolean {
  const cells = shipCells(ship);
  if (!cells) return false;
  const taken = new Set<string>();
  for (const o of others) {
    for (const c of shipCells(o) ?? []) taken.add(`${c.row},${c.col}`);
  }
  return cells.every((c) => !taken.has(`${c.row},${c.col}`));
}

/** The ship being carried, positioned at the current hover cell. */
function carriedGhost(): ShipPlacement | null {
  if (!carrying || !hover) return null;
  return {
    shipType: carrying,
    row: hover.row,
    col: hover.col,
    horizontal: carryHorizontal,
  };
}

function pickUpAt(row: number, col: number): void {
  const idx = draftFleet.findIndex((ship) =>
    (shipCells(ship) ?? []).some((c) => c.row === row && c.col === col),
  );
  if (idx === -1) return;
  const [ship] = draftFleet.splice(idx, 1);
  carrying = ship.shipType;
  carryHorizontal = ship.horizontal;
}

function dropAt(row: number, col: number): void {
  if (!carrying) return;
  const ship: ShipPlacement = {
    shipType: carrying,
    row,
    col,
    horizontal: carryHorizontal,
  };
  if (!fits(ship, draftFleet)) return; // illegal drop: keep carrying
  draftFleet = [...draftFleet, ship];
  carrying = null;
}

function rotateCarried(): void {
  if (!carrying) return;
  // Keep the bow on-grid when flipping near an edge.
  const len = shipSize(carrying);
  if (hover) {
    if (!carryHorizontal && hover.col + len > GRID_SIZE) {
      hover = { row: hover.row, col: GRID_SIZE - len };
    }
    if (carryHorizontal && hover.row + len > GRID_SIZE) {
      hover = { row: GRID_SIZE - len, col: hover.col };
    }
  }
  carryHorizontal = !carryHorizontal;
  render();
}

/** Reset the draft to a fresh random legal fleet. */
function shuffleDraft(): void {
  draftFleet = randomFleet();
  carrying = null;
  render();
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function finishedPhase(): boolean {
  return game?.phase === 'reveal' || game?.phase === 'complete';
}

const reducedMotion =
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches;

let pulseStart = 0;
let pulseRaf = 0;

/** Current 0..1 pulse phase (~1.4s period), or undefined under reduced motion. */
function pulsePhase(): number | undefined {
  if (reducedMotion) return undefined;
  if (!pulseStart) pulseStart = performance.now();
  return ((performance.now() - pulseStart) / 1400) % 1;
}

/** Keep a light rAF loop going only while a shot is awaiting its answer. */
function runPulse(active: boolean): void {
  if (reducedMotion) return;
  if (active && !pulseRaf) {
    const tick = () => {
      pulseRaf = 0;
      if (game && !refreshing) render();
    };
    pulseRaf = requestAnimationFrame(() => setTimeout(tick, 66));
  } else if (!active && pulseRaf) {
    cancelAnimationFrame(pulseRaf);
    pulseRaf = 0;
  }
}

const CONDITION_LABEL = {
  intact: 'Intact',
  damaged: 'Damaged',
  sunk: 'Sunk',
} as const;

/** Render the visual Ship Status Roster below Your Fleet. */
function renderFleetRoster(ships: ShipPlacement[], shots: Map<string, boolean | null>): void {
  const summary = computeFleetStatus(ships, shots);

  // Header inline readout ("4 of 5 afloat")
  el.fleetMeta.textContent =
    summary.afloatCount === 0
      ? 'All vessels sunk'
      : `${summary.afloatCount} of ${summary.totalCount} afloat`;

  const rows = summary.ships.map((item) => {
    const row = document.createElement('div');
    row.className = `roster-row ${item.condition}`;
    row.dataset.ship = item.shipType;
    row.dataset.condition = item.condition;

    const art = document.createElement('span');
    art.className = 'roster-ship-art';
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size);

    const name = document.createElement('span');
    name.className = 'roster-name';
    name.textContent = item.label;

    const pips = document.createElement('span');
    pips.className = 'roster-pips';
    pips.setAttribute(
      'aria-label',
      `${item.label}: ${item.size - item.hits} of ${item.size} hull segments intact`,
    );
    for (const isSegmentHit of item.segments) {
      const pip = document.createElement('span');
      pip.className = isSegmentHit ? 'roster-pip hit' : 'roster-pip';
      pips.appendChild(pip);
    }

    const state = document.createElement('span');
    state.className = 'roster-state';
    state.textContent = CONDITION_LABEL[item.condition];

    row.append(art, name, pips, state);
    return row;
  });

  el.fleetStatus.replaceChildren(...rows);
}

/** Confirmed sunk enemy vessels (from full reveal or mock preview engine). */
function confirmedSunkEnemyShips(): ShipPlacement[] {
  if (!game) return [];
  if (opponentFleet.length > 0) {
    const fired = game.firedAt;
    return opponentFleet.filter((ship) => {
      const cells = shipCells(ship) ?? [];
      return (
        cells.length > 0 &&
        cells.every((c) => fired.get(formatCoordinate(c.row, c.col)) === true)
      );
    });
  }
  if (client.mock) {
    return client.mock.getSunkOpponentShips(game.gameHash);
  }
  return [];
}

/** Render the compact single-row Enemy Fleet indicator inside the Target Grid card. */
function renderEnemyFleetTracker(sunkEnemyShips: ShipPlacement[]): void {
  const items = computeEnemyFleetTracker(sunkEnemyShips);
  const remaining = items.filter((s) => !s.sunk).length;

  const label = document.createElement('span');
  label.className = 'enemy-tracker-label';
  label.textContent = `Enemy Fleet · ${remaining}/${items.length}`;

  const list = document.createElement('div');
  list.className = 'enemy-tracker-ships';

  for (const item of items) {
    const chip = document.createElement('span');
    chip.className = item.sunk ? 'enemy-ship-item sunk' : 'enemy-ship-item';
    chip.dataset.ship = item.shipType;
    chip.dataset.sunk = String(item.sunk);
    chip.title = `${item.label} (${item.size}) — ${item.sunk ? 'Sunk' : 'Afloat'}`;
    chip.setAttribute(
      'aria-label',
      `Enemy ${item.label} (${item.size} cells): ${item.sunk ? 'sunk' : 'afloat'}`,
    );

    const art = document.createElement('span');
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size, { compact: true });

    const pips = document.createElement('span');
    pips.className = 'enemy-ship-pips';
    for (let i = 0; i < item.size; i++) {
      const p = document.createElement('span');
      p.className = 'enemy-ship-pip';
      pips.appendChild(p);
    }

    chip.append(art, pips);
    list.appendChild(chip);
  }

  el.enemyFleetTracker.replaceChildren(label, list);
}

/** Render the prominent centered Turn Status Bar above both boards. */
function renderTurnBanner(): void {
  if (!game) {
    el.targetHint.className = 'turn-banner';
    el.targetHint.replaceChildren();
    return;
  }

  let variant = '';
  let title = '';
  let subtitle = '';

  const pendingCoord = game.myShots.find((s) => s.hit === null)?.coordinate;

  if (game.phase === 'myTurn') {
    variant = 'you';
    title = 'Your turn to fire';
    subtitle = 'Select an untargeted coordinate on the Target Grid';
  } else if (game.phase === 'theirTurn') {
    variant = 'wait';
    if (pendingCoord) {
      title = `Awaiting confirmation at ${pendingCoord}…`;
      subtitle = 'Waiting for opponent to report impact';
    } else {
      title = 'Waiting for opponent…';
      subtitle = 'Incoming salvo pending';
    }
  } else if (finishedPhase()) {
    variant = game.iWon ? 'win' : 'loss';
    if (game.phase === 'complete') {
      title = game.iWon ? 'Victory — engagement complete' : 'Defeat — engagement complete';
      subtitle = opponentFleet.length
        ? 'Both fleets revealed and ready for verification'
        : 'Verification ready';
    } else {
      title = game.iWon ? 'Victory — reveal your board to finish' : 'Opponent won — reveal your board to finish';
      subtitle = opponentFleet.length
        ? 'Opponent fleet revealed on Target Grid'
        : 'Awaiting opponent reveal';
    }
  }

  el.targetHint.className = variant ? `turn-banner ${variant}` : 'turn-banner';
  if (!title) {
    el.targetHint.replaceChildren();
    return;
  }

  const main = document.createElement('div');
  main.className = 'turn-banner-main';

  const indicator = document.createElement('span');
  indicator.className = 'turn-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  const core = document.createElement('span');
  core.className = 'turn-indicator-core';
  indicator.appendChild(core);

  const titleEl = document.createElement('span');
  titleEl.className = 'turn-banner-title';
  titleEl.textContent = title;

  main.append(indicator, titleEl);

  if (subtitle) {
    const sep = document.createElement('span');
    sep.className = 'turn-banner-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';

    const subEl = document.createElement('span');
    subEl.className = 'turn-banner-sub';
    subEl.textContent = subtitle;
    main.append(sep, subEl);
  }

  el.targetHint.replaceChildren(main);
}

/** Render Target Grid header inline readout (hover coordinate + hit/miss counts). */
function renderTargetMeta(
  shots: Map<string, boolean | null>,
  interactive: boolean,
): void {
  const stats = summarizeShots(shots);
  const parts: (HTMLElement | string)[] = [];

  if (interactive && hover) {
    const coord = document.createElement('span');
    coord.className = 'coord-readout';
    coord.textContent = formatCoordinate(hover.row, hover.col);
    parts.push(coord, ' · ');
  }

  parts.push(`${stats.hits} hit${stats.hits === 1 ? '' : 's'} · ${stats.misses} miss${stats.misses === 1 ? '' : 'es'}`);
  el.targetMeta.replaceChildren(...parts);
}

const ACTIVITY_KEY = 'battleship:activityOpen';

function activityUserPref(): boolean | null {
  try {
    const v = localStorage.getItem(ACTIVITY_KEY);
    return v === '1' ? true : v === '0' ? false : null;
  } catch {
    return null;
  }
}

/** Open by default when previewing or in lobby; user's explicit choice wins. */
function syncActivityCollapse(): void {
  const pref = activityUserPref();
  const open = pref ?? (client?.isMock ? true : !game);
  el.activity.classList.toggle('collapsed', !open);
  el.activityToggle.setAttribute('aria-expanded', String(open));
}

const CELL_TARGET = 42; // Primary interactive surface
const CELL_FLEET = 28;  // Secondary compact surface balanced with visual roster
const CELL_SETUP = 38;

function render(): void {
  const inLobby = !game;
  const inSetup = !!game && game.phase === 'setup';
  const inPlay = !!game && game.phase !== 'setup';

  el.lobby.classList.toggle('hidden', !inLobby);
  el.lobbySplit.classList.toggle('hidden', !inLobby);
  el.setup.classList.toggle('hidden', !inSetup);
  el.play.classList.toggle('hidden', !inPlay);

  document.body.dataset.state = game ? game.phase : 'lobby';

  renderHeaderContext();
  syncPreviewBar();

  if (!game) {
    drawBoard(el.myBoard, { ships: draftFleet, shots: new Map(), cell: CELL_FLEET });
    drawBoard(el.targetBoard, { ships: [], shots: new Map(), cell: CELL_TARGET });
    el.verification.classList.add('hidden');
    syncActivityCollapse();
    return;
  }

  const state = game.state;
  const { text: sText, tone: sTone } = statusPill();
  if (inSetup) {
    const chip = copyChip(encodeHashToBase64(game.gameHash), `game ${short(game.gameHash)}`);
    chip.classList.add('tiny');
    el.setupStatus.replaceChildren(pill(sText, sTone), chip);
  } else {
    el.setupStatus.replaceChildren();
  }

  renderOpponentLine();
  el.playTitle.textContent =
    game.phase === 'reveal' || game.phase === 'complete'
      ? 'Reveal & Verification'
      : 'Combat Sector';

  if (inSetup) {
    const locked = game.iCommitted;
    const ships = locked ? game.board?.ships ?? draftFleet : draftFleet;
    const ghost = locked ? null : carriedGhost();
    el.setupBoard.classList.toggle('interactive', !locked);
    drawBoard(el.setupBoard, {
      ships,
      shots: new Map(),
      hover: locked ? null : hover,
      preview: ghost,
      previewLegal: ghost ? fits(ghost, draftFleet) : undefined,
      cell: CELL_SETUP,
    });
    const problem = validateFleet(draftFleet);
    el.rotate.disabled = locked || !carrying;
    el.shuffle.disabled = locked;
    el.commit.disabled = locked || !!carrying || problem !== null;
    el.setupHint.textContent = locked
      ? 'Commitment published — awaiting opponent layout'
      : carrying
        ? `Placing ${SHIP_LABELS[carrying]} — click to drop, press R to rotate`
        : problem ?? 'Arrange vessels, then lock in your board commitment';
  }

  const targetInteractive = game.phase === 'myTurn';
  const pending =
    [...game.incoming.values()].some((v) => v === null) ||
    [...game.firedAt.values()].some((v) => v === null);
  const p = pending ? pulsePhase() : undefined;

  const myShips = game.board?.ships ?? draftFleet;

  // Your Fleet — compact board + visual ship roster
  drawBoard(el.myBoard, {
    ships: myShips,
    shots: game.incoming,
    cell: CELL_FLEET,
    pulse: p,
  });
  renderFleetRoster(myShips, game.incoming);

  const sunkEnemy = confirmedSunkEnemyShips();

  // Target Grid — primary interactive surface
  el.targetBoard.classList.toggle('interactive', targetInteractive);
  el.targetFrame.classList.toggle('your-turn', targetInteractive);
  el.targetFrame.classList.toggle('waiting', game.phase === 'theirTurn');
  drawBoard(el.targetBoard, {
    ships: opponentFleet,
    sunkShips: sunkEnemy,
    ghostShips: true,
    shots: game.firedAt,
    hover: targetInteractive ? hover : null,
    interactive: targetInteractive,
    cell: CELL_TARGET,
    pulse: p,
  });

  renderEnemyFleetTracker(sunkEnemy);
  renderTargetMeta(game.firedAt, targetInteractive);
  renderTurnBanner();
  runPulse(pending);

  const canReveal =
    !!state &&
    (state.status === 'reveal' || state.status === 'complete') &&
    !game.iRevealed &&
    !!game.board;
  const finished =
    !!state && (state.status === 'reveal' || state.status === 'complete');
  el.reveal.classList.toggle('hidden', !canReveal);
  el.verify.classList.toggle('hidden', !finished);
  el.newGame.classList.toggle('hidden', !finished);

  renderVerification();
  syncActivityCollapse();
}

type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'cyan' | undefined;

function statusPill(): { text: string; tone: Tone } {
  if (!game?.state) return { text: 'loading', tone: 'warn' };
  switch (game.phase) {
    case 'setup':
      return game.iCommitted
        ? { text: 'waiting for opponent', tone: 'warn' }
        : { text: 'positioning fleet', tone: 'accent' };
    case 'myTurn':
      return { text: 'your turn', tone: 'ok' };
    case 'theirTurn':
      return { text: "opponent's turn", tone: 'warn' };
    case 'reveal':
      return game.iWon
        ? { text: 'you win — reveal to finish', tone: 'ok' }
        : { text: 'opponent won — reveal to finish', tone: 'danger' };
    case 'complete':
      return game.iWon
        ? { text: 'you win', tone: 'ok' }
        : { text: 'opponent won', tone: 'danger' };
    default:
      return { text: '', tone: undefined };
  }
}

/** Header left-zone: clean inline text role context. */
function renderHeaderContext(): void {
  if (!game) {
    el.rolePills.textContent = 'Lobby';
  } else if (game.state) {
    el.rolePills.textContent = game.amHost ? 'Host' : 'Guest';
  } else {
    el.rolePills.textContent = 'Loading';
  }
}

function syncPreviewBar(): void {
  const mockOn = !!client?.isMock;
  el.previewBar.classList.toggle('hidden', !mockOn);
  el.mockToggle.classList.toggle('active', mockOn);
  el.mockToggle.textContent = mockOn ? 'Preview: On' : 'Preview';

  const buttons = Array.from(
    el.previewBar.querySelectorAll<HTMLButtonElement>('.preview-tab'),
  );
  for (const btn of buttons) {
    btn.classList.toggle('active', btn.dataset.scenario === activeScenario);
  }
}

/** The "vs Opponent" line beside the play sector title. */
function renderOpponentLine(): void {
  if (!game || !game.state) {
    el.opponentLine.replaceChildren();
    return;
  }
  const opp = game.opponent;
  const parts: (HTMLElement | string)[] = ['vs'];
  if (opp) {
    const defaultLabel = client.isMock ? 'Adm. Vance' : 'Opponent';
    parts.push(agentBadge(opp, { size: 18, name: friendName(opp) ?? defaultLabel }));
    parts.push(friendStar(opp, friendDeps, () => render()));
  }
  el.opponentLine.replaceChildren(...parts);
}

function flagRow(label: string, value: boolean | null): HTMLLIElement {
  const li = document.createElement('li');
  const v = document.createElement('span');
  if (value === null) {
    v.className = 'muted';
    v.textContent = 'not yet revealed';
  } else {
    v.className = value ? 'ok' : 'error';
    v.textContent = value ? 'verified' : 'mismatch';
  }
  li.append(`${label}: `, v);
  return li;
}

function renderVerification(): void {
  const v = lastVerification;
  el.verification.classList.toggle('hidden', !v);
  if (!v || !game) return;

  const headline = document.createElement('div');
  headline.className = v.verified ? 'ok' : 'error';
  headline.style.fontWeight = '600';
  headline.textContent = v.verified
    ? 'Verified — both boards open to their SHA-256 commitments and every answer checks out.'
    : 'Verification pending or incomplete — see player details below.';

  const makeCard = (label: string, pv: GameVerification['host']): HTMLElement => {
    const card = document.createElement('div');
    card.className = 'verify-card';
    const h = document.createElement('h4');
    h.append(`${label} `);
    const isSelf = sameAgent(pv.agent, client.myPubKey);
    h.appendChild(
      agentBadge(pv.agent, {
        self: isSelf,
        size: 16,
        name: friendName(pv.agent) ?? (client.isMock && !isSelf ? 'Adm. Vance' : null),
      }),
    );
    if (!isSelf) h.appendChild(friendStar(pv.agent, friendDeps, () => render()));
    const ul = document.createElement('ul');
    ul.append(
      flagRow('Commitment opens', pv.commitmentMatches),
      flagRow('Answers match revealed board', pv.answersMatchBoard),
    );
    for (const d of pv.discrepancies) {
      const li = document.createElement('li');
      li.className = 'bad';
      li.textContent = d;
      ul.appendChild(li);
    }
    card.append(h, ul);
    return card;
  };

  const grid = document.createElement('div');
  grid.className = 'verify-grid';
  grid.append(makeCard('Host', v.host), makeCard('Guest', v.guest));

  el.verification.replaceChildren(headline, grid);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Re-read the game from the DHT, answer anything owed to the opponent, and
 * redraw. Every action funnels through here rather than patching state
 * locally, so the screen always reflects what the network actually holds.
 */
async function refresh(): Promise<void> {
  if (!game || refreshing) return;
  refreshing = true;
  try {
    game.state = await client.getGameState(game.gameHash);

    // Answer any shot fired at us, honestly, from the local board.
    const pending = game.unansweredIncoming();
    if (pending && game.board) {
      await client.answerShotWithBoard(pending.shotHash, game.board.ships);
      game.state = await client.getGameState(game.gameHash);
      const answered = game.theirShots.find(
        (s) => s.coordinate === pending.coordinate,
      );
      const turnNum = (answered?.turn ?? pending.turn) + 1;
      const key = `shot:opp:${pending.coordinate}`;
      if (answered?.hit === true) {
        const sunkMine = findSunkShipAt(
          game.board.ships,
          game.incoming,
          pending.coordinate,
        );
        if (sunkMine) {
          log(
            `Opponent fired at ${pending.coordinate} — HIT! Your ${SHIP_LABELS[sunkMine.shipType]} sunk`,
            'sunk',
            { turn: turnNum, key },
          );
        } else {
          log(`Opponent fired at ${pending.coordinate} — HIT!`, 'hit', {
            turn: turnNum,
            key,
          });
        }
      } else if (answered?.hit === false) {
        log(`Opponent fired at ${pending.coordinate} — MISS`, 'miss', {
          turn: turnNum,
          key,
        });
      } else {
        log(`Answered incoming shot at ${pending.coordinate}`, 'incoming', {
          turn: turnNum,
          key,
        });
      }
    }

    // Once boards are open, fetch the opponent's fleet so it can be drawn,
    // and run the audit. Before the reveal there is nothing to fetch.
    if (game.state.status === 'reveal' || game.state.status === 'complete') {
      const opponent = game.opponent;
      if (opponent && opponentFleet.length === 0) {
        const reveals = await client.getReveals(game.gameHash);
        const theirs = reveals.find((r) => sameAgent(r.agent, opponent));
        if (theirs) {
          opponentFleet = theirs.ships;
          if (theirs.commitmentMatches) {
            log("Opponent's revealed board matches their SHA-256 commitment", 'system');
          } else {
            log("Opponent's revealed board does NOT match their commitment", 'sunk');
            toast("Opponent's board does not match their commitment", 'error');
          }
        }
      }
      lastVerification = await client.verifyGame(game.gameHash);
    }
  } catch (e) {
    // Eventual consistency: a read can briefly 404 before gossip catches up.
    log(`Re-read pending: ${cleanError(e)}`, 'system');
  } finally {
    refreshing = false;
    render();
  }
}

async function enterGame(gameHash: ActionHash): Promise<void> {
  game = new LocalGame(gameHash, client.myPubKey);
  game.board = loadBoard(gameHash);
  if (!game.board && client.mock) {
    // In mock preview mode, load the seeded host fleet so incoming shots auto-answer
    game.board = client.mock.getHostSecretBoard();
  }
  if (game.board) draftFleet = game.board.ships;
  opponentFleet = [];
  lastVerification = null;
  el.inviteHash.value = encodeHashToBase64(gameHash);
  await refresh();
}

/** Seed realistic turn-numbered tactical combat log entries for preview scenarios. */
function seedScenarioLog(scenario: MockScenario): void {
  logEntries = [];
  if (scenario === 'lobby') {
    log('Preview mode active — 3 simulated peers online', 'system');
    return;
  }
  if (scenario === 'setup') {
    log('Opponent locked in board commitment — position your fleet', 'system');
    return;
  }
  if (scenario === 'reveal') {
    log('All 17 enemy hull cells destroyed — victory confirmed', 'sunk', { turn: 41 });
    log("Opponent's fleet revealed on Target Grid", 'system');
    return;
  }

  // Consolidated turn-numbered tactical history matching the seeded shots
  const entries: Array<[number | null, string, CombatLogKind, string?]> = [
    [null, 'Board commitments locked by both players', 'system'],
    [3, 'You fired at C7 — HIT!', 'hit', 'shot:self:C7'],
    [4, 'Opponent fired at I5 — HIT!', 'hit', 'shot:opp:I5'],
    [5, 'You fired at C8 — HIT! Enemy Destroyer sunk', 'sunk', 'shot:self:C8'],
    [6, 'Opponent fired at I6 — HIT! Your Destroyer sunk', 'sunk', 'shot:opp:I6'],
    [11, 'You fired at A6 — HIT!', 'hit', 'shot:self:A6'],
    [16, 'Opponent fired at D7 — HIT!', 'hit', 'shot:opp:D7'],
    [21, 'You fired at I4 — MISS', 'miss', 'shot:self:I4'],
    [22, 'Opponent fired at J4 — MISS', 'miss', 'shot:opp:J4'],
  ];
  if (scenario === 'waiting') {
    entries.push([23, 'You fired at E2 — HIT!', 'hit', 'shot:self:E2']);
  } else if (scenario === 'pending') {
    entries.push([23, 'You fired at E6 — awaiting answer', 'fire', 'shot:self:E6']);
  }

  for (const [turn, msg, kind, key] of entries) {
    const classified = classifyLogMessage(msg, kind);
    logEntries = upsertCombatLog(logEntries, {
      turnLabel: formatTurnLabel(turn),
      message: msg,
      kind: classified.kind,
      coordinate: classified.coordinate,
      key,
    });
  }
  renderLog();
}

async function applyMockScenario(scenario: MockScenario): Promise<void> {
  if (!client.mock) return;
  activeScenario = scenario;
  hover = null;
  carrying = null;
  lastFiredCoordinate = null;
  const hash = client.mock.loadScenario(scenario);
  seedScenarioLog(scenario);

  if (!hash) {
    game = null;
    opponentFleet = [];
    lastVerification = null;
    renderFriends();
    await renderHistory();
    render();
    return;
  }

  game = new LocalGame(hash, client.myPubKey);
  if (scenario === 'setup') {
    game.board = null;
    draftFleet = client.mock.getHostSecretBoard().ships;
  } else {
    game.board = client.mock.getHostSecretBoard();
    draftFleet = game.board.ships;
  }
  opponentFleet = [];
  lastVerification = null;
  await refresh();
}

/** Create a game invite for `guest` and open it. */
async function inviteAgent(guest: AgentPubKey): Promise<void> {
  try {
    const gameHash = await client.createGameInvite(guest);
    const b64 = encodeHashToBase64(gameHash);
    const who = friendName(guest) ?? short(guest);
    log(`Invited ${who} — game ${short(gameHash)}`, 'system');
    toast(`Invited ${who} — copy the hash as backup`, 'success', {
      label: 'copy hash',
      run: () => void navigator.clipboard?.writeText(b64),
    });
    await enterGame(gameHash);
  } catch (e) {
    log(`Invite failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
}

el.invite.addEventListener('click', () => {
  let guest: AgentPubKey;
  try {
    guest = decodeHashFromBase64(el.guestKey.value.trim());
  } catch {
    toast('That is not a valid agent key', 'error');
    return;
  }
  void inviteAgent(guest);
});

el.newGame.addEventListener('click', () => {
  if (client.mock) {
    activeScenario = 'lobby';
  }
  game = null;
  opponentFleet = [];
  lastVerification = null;
  el.inviteHash.value = '';
  el.verification.classList.add('hidden');
  renderFriends();
  void renderHistory();
  render();
});

el.friendAdd.addEventListener('click', () => {
  const raw = el.friendKey.value.trim();
  let key: AgentPubKey;
  try {
    key = decodeHashFromBase64(raw);
  } catch {
    toast('That is not a valid agent key', 'error');
    return;
  }
  setFriend(key, el.friendNameInput.value.trim() || short(key));
  el.friendKey.value = '';
  el.friendNameInput.value = '';
  renderFriends();
  toast('Friend saved', 'success');
});

async function joinByHash(hash: ActionHash | string): Promise<void> {
  let gameHash: ActionHash;
  try {
    gameHash =
      typeof hash === 'string' ? decodeHashFromBase64(hash.trim()) : hash;
  } catch {
    toast('That is not a valid game hash', 'error');
    return;
  }
  try {
    await client.acceptInvite(gameHash);
    log('Invite accepted', 'system');
  } catch (e) {
    const msg = cleanError(e);
    if (msg.includes('addressed to a different agent')) {
      toast('This invite names a different opponent', 'error');
      return;
    }
    try {
      await client.getGameState(gameHash);
      log('Opened game — acceptance will retry once invite syncs', 'system');
    } catch {
      toast(
        'That game has not reached this peer yet — try again in a few seconds',
        'error',
      );
      return;
    }
  }
  await enterGame(gameHash);
}

el.join.addEventListener('click', () => {
  void joinByHash(el.inviteHash.value);
});

el.shuffle.addEventListener('click', shuffleDraft);
el.rotate.addEventListener('click', rotateCarried);

el.setupBoard.addEventListener('mousemove', (event) => {
  const cell = cellAt(el.setupBoard, event);
  if (cell?.row !== hover?.row || cell?.col !== hover?.col) {
    hover = cell;
    render();
  }
});

el.setupBoard.addEventListener('mouseleave', () => {
  hover = null;
  render();
});

el.setupBoard.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  rotateCarried();
});

el.setupBoard.addEventListener('click', (event) => {
  if (!game || game.iCommitted) return;
  const cell = cellAt(el.setupBoard, event);
  if (!cell) return;
  if (carrying) dropAt(cell.row, cell.col);
  else pickUpAt(cell.row, cell.col);
  render();
});

window.addEventListener('keydown', (event) => {
  if (
    document.activeElement instanceof HTMLInputElement ||
    document.activeElement instanceof HTMLTextAreaElement
  ) {
    return;
  }
  if (event.key === 'r' || event.key === 'R') rotateCarried();
});

el.commit.addEventListener('click', async () => {
  if (!game || game.iCommitted || carrying) return;
  const problem = validateFleet(draftFleet);
  if (problem) {
    el.setupHint.textContent = problem;
    return;
  }
  try {
    const salt = randomSalt();
    const boardHash = await computeBoardHash(draftFleet, salt);
    await client.commitBoard(game.gameHash, boardHash);

    game.board = { ships: draftFleet, salt };
    saveBoard(game.gameHash, game.board);
    el.setupHint.textContent = '';
    log('Board commitment locked — publishing SHA-256 digest', 'system');
    toast('Board locked in', 'success');
    if (client.mock) activeScenario = 'active';
    await refresh();
  } catch (e) {
    el.setupHint.textContent = cleanError(e);
    toast(cleanError(e), 'error');
  }
});

el.reveal.addEventListener('click', async () => {
  if (!game?.board) return;
  try {
    await client.revealBoard(
      game.gameHash,
      game.board.ships,
      game.board.salt,
    );
    log('Your board revealed — publishing fleet and salt for audit', 'system');
    toast('Board revealed', 'success');
    await refresh();
  } catch (e) {
    log(`Reveal failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
});

el.verify.addEventListener('click', async () => {
  if (!game) return;
  try {
    lastVerification = await client.verifyGame(game.gameHash);
    const ok = lastVerification.verified;
    log(
      ok ? 'Cryptographic verification passed' : 'Verification failed — see report',
      'system',
    );
    toast(
      ok ? 'Game verified fair' : 'Verification failed — see report',
      ok ? 'success' : 'error',
    );
    render();
  } catch (e) {
    log(`Verify failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
});

el.targetBoard.addEventListener('mousemove', (event) => {
  const cell = cellAt(el.targetBoard, event);
  const changed = cell?.row !== hover?.row || cell?.col !== hover?.col;
  hover = cell;
  if (changed) render();
});

el.targetBoard.addEventListener('mouseleave', () => {
  hover = null;
  render();
});

el.targetBoard.addEventListener('click', async (event) => {
  if (!game) return;
  const cell = cellAt(el.targetBoard, event);
  if (!cell || !game.canFireAt(cell.row, cell.col)) return;

  const coordinate = formatCoordinate(cell.row, cell.col);
  const shotTurn = (game.state?.nextTurn ?? 0) + 1;
  lastFiredCoordinate = coordinate;
  try {
    await client.fireShot(game.gameHash, coordinate);
    log(`You fired at ${coordinate} — awaiting answer`, 'fire', {
      turn: shotTurn,
      key: `shot:self:${coordinate}`,
    });
    await refresh();
  } catch (e) {
    log(`Shot rejected at ${coordinate}: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
});

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

function onSignal(signal: BattleshipSignal): void {
  switch (signal.type) {
    case 'invited': {
      const who = friendName(signal.host) ?? shortHash(signal.host, 6);
      const b64 = encodeHashToBase64(signal.gameHash);
      log(`${who} invited you to a match`, 'system');
      toast(`${who} invited you`, 'info', {
        label: 'join',
        run: () => {
          el.inviteHash.value = b64;
          void joinByHash(signal.gameHash);
        },
      });
      return;
    }
    case 'shotFired': {
      const incomingTurn = (game?.state?.nextTurn ?? 0) + 1;
      log(`Opponent fired at ${signal.coordinate} — incoming…`, 'incoming', {
        turn: incomingTurn,
        key: `shot:opp:${signal.coordinate}`,
      });
      break;
    }
    case 'shotResultReceived': {
      const coord = lastFiredCoordinate;
      const key = coord ? `shot:self:${coord}` : undefined;
      const sunkShip =
        signal.hit && coord && client.mock
          ? client.mock.findNewlySunkShip(signal.gameHash, coord)
          : null;

      if (sunkShip && coord) {
        log(
          `You fired at ${coord} — HIT! Enemy ${SHIP_LABELS[sunkShip.shipType]} sunk`,
          'sunk',
          { key },
        );
        toast(`Direct hit! Enemy ${SHIP_LABELS[sunkShip.shipType]} sunk`, 'success');
      } else if (coord) {
        log(
          `You fired at ${coord} — ${signal.hit ? 'HIT!' : 'MISS'}`,
          signal.hit ? 'hit' : 'miss',
          { key },
        );
        toast(
          signal.hit ? `Hit at ${coord}!` : `Miss at ${coord}`,
          signal.hit ? 'success' : 'info',
        );
      } else {
        log(
          `Your shot was a ${signal.hit ? 'HIT!' : 'MISS'}`,
          signal.hit ? 'hit' : 'miss',
        );
        toast(signal.hit ? 'Hit!' : 'Miss', signal.hit ? 'success' : 'info');
      }
      lastFiredCoordinate = null;
      break;
    }
    case 'gameOver': {
      const won = sameAgent(signal.winner, client.myPubKey);
      log(won ? 'Engagement over — victory confirmed' : 'Engagement over — fleet lost', 'sunk');
      toast(
        won ? 'Game over — you win' : 'Game over — opponent wins',
        won ? 'success' : 'info',
      );
      break;
    }
    case 'boardRevealed':
      log(`${short(signal.revealer)} revealed their fleet`, 'system');
      break;
  }
  void refresh();
}

// ---------------------------------------------------------------------------
// Boot & Mode Switching
// ---------------------------------------------------------------------------

async function pollPeers(): Promise<void> {
  try {
    const n = await client.peerCount();
    el.peer.classList.toggle('syncing', n === 0);
    el.peerText.textContent = client.isMock
      ? `${n} peers (mock)`
      : n === 0
        ? 'syncing…'
        : `${n} peer${n === 1 ? '' : 's'}`;
    el.liveDot.classList.toggle('online', n > 0);
  } catch {
    el.peer.classList.add('syncing');
    el.peerText.textContent = 'syncing…';
    el.liveDot.classList.remove('online');
  }
}

function renderFriends(): void {
  const friends = listFriends();
  if (friends.length === 0) {
    el.friendsList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent:
          'No saved friends yet — click ★ during a game or add an agent key below.',
      }),
    );
    return;
  }
  el.friendsList.replaceChildren(
    ...friends.flatMap(([b64, name]) => {
      let key: AgentPubKey;
      try {
        key = decodeHashFromBase64(b64);
      } catch {
        return [];
      }
      const row = document.createElement('div');
      row.className = 'friend-card';
      row.appendChild(agentBadge(key, { size: 18, name }));
      const invite = document.createElement('button');
      invite.className = 'primary tiny';
      invite.type = 'button';
      invite.textContent = 'Invite';
      invite.addEventListener('click', () => void inviteAgent(key));
      const rm = document.createElement('button');
      rm.className = 'ghost tiny';
      rm.type = 'button';
      rm.textContent = '✕';
      rm.setAttribute('aria-label', `Remove ${name}`);
      rm.title = `Remove ${name}`;
      rm.addEventListener('click', () => {
        removeFriend(key);
        renderFriends();
      });
      row.append(invite, rm);
      return [row];
    }),
  );
}

async function renderHistory(): Promise<void> {
  let hashes: ActionHash[] = [];
  try {
    hashes = await client.getMyGames();
  } catch {
    /* offline / not synced */
  }
  el.lobbyHero.classList.toggle('hidden', hashes.length > 0);
  el.myGames.replaceChildren();

  const states = (
    await Promise.all(
      hashes.map((h) =>
        client
          .getGameState(h)
          .then((s) => ({ h, s }))
          .catch(() => null),
      ),
    )
  ).filter(
    (x): x is { h: ActionHash; s: Awaited<ReturnType<typeof client.getGameState>> } =>
      x !== null,
  );

  states.sort((a, b) => b.s.createdAt - a.s.createdAt);

  if (states.length === 0) {
    el.historyList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent: 'No previous matches recorded yet.',
      }),
    );
    return;
  }

  const me = client.myPubKey;
  el.historyList.replaceChildren(
    ...states.map(({ h, s }) => {
      const opp = sameAgent(s.host, me) ? s.guest : s.host;
      const decided = s.status === 'complete' || s.status === 'reveal';
      const iWon = !!s.winner && sameAgent(s.winner, me);

      let result: HTMLElement;
      let resumable = false;
      if (decided) {
        result = pill(iWon ? 'Won' : 'Lost', iWon ? 'ok' : 'danger');
        if (s.status === 'reveal') result.title = 'Decided — reveals still pending';
      } else if (s.status === 'inProgress') {
        result = pill('In progress', 'warn');
        resumable = true;
      } else {
        result = pill('Setup');
        resumable = true;
      }

      const row = document.createElement('div');
      row.className = 'history-row';

      const left = document.createElement('div');
      left.className = 'history-row-left';
      left.appendChild(
        agentBadge(opp, {
          size: 18,
          name: friendName(opp) ?? (client.isMock ? 'Adm. Vance' : null),
        }),
      );
      left.appendChild(friendStar(opp, friendDeps, () => void renderHistory()));
      left.appendChild(result);

      const right = document.createElement('div');
      right.className = 'history-row-right';
      const when = document.createElement('span');
      when.className = 'faint small';
      when.textContent = relativeTime(s.createdAt / 1000);
      right.appendChild(when);
      if (resumable) {
        const open = document.createElement('button');
        open.className = 'secondary tiny';
        open.type = 'button';
        open.textContent = s.status === 'inProgress' ? 'Resume' : 'Open';
        open.addEventListener('click', () => void enterGame(h));
        right.appendChild(open);
      }

      row.append(left, right);
      return row;
    }),
  );
}

function syncThemeGlyph(): void {
  const dark = getTheme() === 'dark';
  el.themeToggle.textContent = dark ? '☀' : '☾';
  el.themeToggle.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
  el.themeToggle.setAttribute(
    'aria-label',
    dark ? 'Switch to light theme' : 'Switch to dark theme',
  );
}

async function activateMockMode(initialScenario: MockScenario = 'active'): Promise<void> {
  client?.mock?.clearTimers();
  client = BattleshipClient.connectMock();
  client.onSignal(onSignal);
  BattleshipClient.setMockPreferred(true);
  el.selfBadge.replaceChildren(agentBadge(client.myPubKey, { self: true }));
  await pollPeers();
  renderFriends();
  await renderHistory();
  await applyMockScenario(initialScenario);
}

async function activateLiveMode(): Promise<void> {
  client?.mock?.clearTimers();
  const live = await BattleshipClient.connect(import.meta.env.VITE_HC_APP_URL);
  BattleshipClient.setMockPreferred(false);
  client = live;
  client.onSignal(onSignal);
  game = null;
  opponentFleet = [];
  lastVerification = null;
  logEntries.length = 0;
  el.selfBadge.replaceChildren(agentBadge(client.myPubKey, { self: true }));
  await pollPeers();
  renderFriends();
  await renderHistory();
  render();
  log('Connected — source chain is local; peers sync in the background', 'system');
}

async function main(): Promise<void> {
  syncThemeGlyph();
  el.themeToggle.addEventListener('click', () => {
    toggleTheme();
    syncThemeGlyph();
    render(); // boards re-read the theme tokens immediately
  });

  el.activityToggle.addEventListener('click', () => {
    const open = el.activity.classList.contains('collapsed');
    try {
      localStorage.setItem(ACTIVITY_KEY, open ? '1' : '0');
    } catch {
      /* ignore */
    }
    syncActivityCollapse();
  });

  // Preview scenario tabs
  el.previewBar.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.preview-tab');
    const scenario = btn?.dataset.scenario as MockScenario | undefined;
    if (!scenario) return;
    void applyMockScenario(scenario);
  });

  // Toggle between Live Holochain and Preview Mode
  el.mockToggle.addEventListener('click', async () => {
    if (client?.isMock) {
      try {
        await activateLiveMode();
        toast('Connected to Holochain conductor', 'success');
      } catch {
        toast('No live Holochain conductor detected — staying in Preview Mode', 'info');
      }
    } else {
      await activateMockMode('active');
      toast('Preview Mode enabled', 'info');
    }
  });

  // Live identicon preview for the opponent-key field.
  el.guestKey.addEventListener('input', () => {
    const val = el.guestKey.value.trim();
    try {
      const key = decodeHashFromBase64(val);
      el.guestPreview.innerHTML = identiconSvg(key, 28);
    } catch {
      el.guestPreview.replaceChildren();
    }
  });

  // Connect to live Holochain unless preview mode is explicitly preferred;
  // if no conductor is running in this environment, gracefully start in Preview Mode.
  const preferMock = BattleshipClient.isMockPreferred();
  if (preferMock) {
    await activateMockMode('active');
  } else {
    try {
      await activateLiveMode();
    } catch {
      await activateMockMode('active');
    }
  }

  setInterval(() => void pollPeers(), 6000);
  setInterval(() => void refresh(), 6000);
}

void main().catch((e) => {
  el.rolePills.textContent = 'Offline';
  toast(`Could not initialize: ${cleanError(e)}`, 'error');
});
