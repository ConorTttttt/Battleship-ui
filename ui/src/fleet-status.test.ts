import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLogMessage,
  computeEnemyFleetTracker,
  computeFleetStatus,
  findSunkShipAt,
  formatTurnLabel,
  shipSilhouetteSvg,
  summarizeShots,
  upsertCombatLog,
  type CombatLogEntry,
} from './fleet-status';
import type { ShipPlacement } from './types';

const SAMPLE_FLEET: ShipPlacement[] = [
  { shipType: 'carrier', row: 0, col: 0, horizontal: true },     // A0..A4
  { shipType: 'battleship', row: 2, col: 1, horizontal: false }, // C1..F1
  { shipType: 'cruiser', row: 5, col: 4, horizontal: true },     // F4..F6
  { shipType: 'submarine', row: 7, col: 2, horizontal: true },   // H2..H4
  { shipType: 'destroyer', row: 8, col: 8, horizontal: false },  // I8..J8
];

test('computeFleetStatus distinguishes intact, damaged, and sunk vessels', () => {
  const shots = new Map<string, boolean | null>([
    ['I8', true],
    ['J8', true],
    ['C1', true],
    ['D1', true],
    ['B2', false],
    ['A0', null],
  ]);

  const status = computeFleetStatus(SAMPLE_FLEET, shots);
  assert.equal(status.totalCount, 5);
  assert.equal(status.afloatCount, 4);
  assert.equal(status.damagedCount, 1);
  assert.equal(status.sunkCount, 1);
  assert.equal(status.totalHits, 4);
  assert.equal(status.totalCells, 17);

  const byType = new Map(status.ships.map((s) => [s.shipType, s]));
  assert.equal(byType.get('carrier')?.condition, 'intact');
  assert.equal(byType.get('battleship')?.condition, 'damaged');
  assert.deepEqual(byType.get('battleship')?.segments, [true, true, false, false]);
  assert.equal(byType.get('cruiser')?.condition, 'intact');
  assert.equal(byType.get('submarine')?.condition, 'intact');
  assert.equal(byType.get('destroyer')?.condition, 'sunk');
  assert.deepEqual(byType.get('destroyer')?.segments, [true, true]);
});

test('computeEnemyFleetTracker marks only confirmed sunk vessels', () => {
  const tracker = computeEnemyFleetTracker([SAMPLE_FLEET[4]]);
  assert.equal(tracker.length, 5);
  assert.equal(tracker.find((s) => s.shipType === 'destroyer')?.sunk, true);
  assert.equal(tracker.find((s) => s.shipType === 'carrier')?.sunk, false);
});

test('findSunkShipAt detects when the final cell of a ship is hit', () => {
  const shots = new Map<string, boolean | null>([
    ['I8', true],
    ['J8', true],
  ]);
  assert.equal(findSunkShipAt(SAMPLE_FLEET, shots, 'J8')?.shipType, 'destroyer');
  assert.equal(findSunkShipAt(SAMPLE_FLEET, shots, 'A0'), null);
});

test('upsertCombatLog consolidates pending and resolved shots by key without duplicating rows', () => {
  let entries: CombatLogEntry[] = [];
  entries = upsertCombatLog(entries, {
    turnLabel: formatTurnLabel(12),
    message: 'You fired at B4 — awaiting answer',
    kind: 'fire',
    coordinate: 'B4',
    key: 'shot:self:B4',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].turnLabel, 'T12');

  entries = upsertCombatLog(entries, {
    turnLabel: '—',
    message: 'You fired at B4 — HIT!',
    kind: 'hit',
    coordinate: 'B4',
    key: 'shot:self:B4',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].turnLabel, 'T12');
  assert.equal(entries[0].kind, 'hit');
  assert.equal(entries[0].message, 'You fired at B4 — HIT!');
});

test('summarizeShots counts hits, misses, and pending shots accurately', () => {
  const shots = new Map<string, boolean | null>([
    ['A0', true],
    ['A1', true],
    ['B5', false],
    ['C7', null],
  ]);
  assert.deepEqual(summarizeShots(shots), {
    total: 4,
    hits: 2,
    misses: 1,
    pending: 1,
  });
});

test('classifyLogMessage detects hit, miss, sunk, fire, incoming, and coordinate', () => {
  assert.deepEqual(classifyLogMessage('You fired at A6 — HIT!'), {
    kind: 'hit',
    coordinate: 'A6',
  });
  assert.deepEqual(classifyLogMessage('You fired at D4 — MISS'), {
    kind: 'miss',
    coordinate: 'D4',
  });
  assert.deepEqual(classifyLogMessage('Enemy Destroyer sunk at C2!'), {
    kind: 'sunk',
    coordinate: 'C2',
  });
  assert.deepEqual(classifyLogMessage('Opponent fired at B7'), {
    kind: 'incoming',
    coordinate: 'B7',
  });
  assert.deepEqual(classifyLogMessage('Board commitment locked'), {
    kind: 'system',
    coordinate: undefined,
  });
});

test('shipSilhouetteSvg returns scaled SVG markup for standard and compact modes', () => {
  const carrier = shipSilhouetteSvg('carrier', 5);
  const destroyerCompact = shipSilhouetteSvg('destroyer', 2, { compact: true });
  assert.ok(carrier.includes('<svg') && carrier.includes('width="63"'));
  assert.ok(destroyerCompact.includes('<svg') && destroyerCompact.includes('height="12"'));
});
