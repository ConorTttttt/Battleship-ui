import test from 'node:test';
import assert from 'node:assert/strict';
import { MockBattleshipConductor, MOCK_HOST_FLEET, MOCK_SALT } from './mock-conductor';
import { LocalGame } from './game-state';
import type { BattleshipSignal } from './types';

test('MockBattleshipConductor seeds active scenario with hits, misses, and turn state', () => {
  const mock = new MockBattleshipConductor({ replyDelayMs: 0 });
  const hash = mock.getActiveGameHash();
  const state = mock.getGameState(hash);
  const game = new LocalGame(hash, mock.myPubKey);
  game.state = state;

  assert.equal(game.phase, 'myTurn');
  assert.ok(game.firedAt.get('C7') === true);
  assert.ok(game.firedAt.get('B1') === false);
  assert.ok(game.incoming.get('I5') === true);
  assert.ok(game.incoming.get('I6') === true);

  const sunkEnemy = mock.getSunkOpponentShips(hash);
  assert.deepEqual(
    sunkEnemy.map((s) => s.shipType),
    ['destroyer'],
  );
});

test('firing a shot in mock mode resolves hit/miss, triggers opponent shot, and returns turn', () => {
  const mock = new MockBattleshipConductor({ replyDelayMs: 0 });
  const hash = mock.getActiveGameHash();
  const signals: BattleshipSignal[] = [];
  mock.onSignal((sig) => signals.push(sig));

  // A4 is part of MOCK_GUEST_FLEET carrier (A4..A8)
  mock.fireShot(hash, 'A4');

  const afterFire = mock.getGameState(hash);
  const myShot = afterFire.hostShots.find((s) => s.coordinate === 'A4');
  assert.equal(myShot?.hit, true);

  // Opponent fired an unanswered shot at us
  const incoming = afterFire.guestShots.find((s) => s.hit === null);
  assert.ok(incoming, 'expected opponent to fire back');

  // Auto-answer from local board
  mock.answerShotWithBoard(incoming.shotHash, MOCK_HOST_FLEET);
  const afterAnswer = mock.getGameState(hash);
  assert.equal(
    afterAnswer.guestShots.find((s) => s.coordinate === incoming.coordinate)?.hit !== null,
    true,
  );
  assert.ok(signals.some((s) => s.type === 'shotResultReceived' && s.hit === true));
  assert.ok(signals.some((s) => s.type === 'shotFired'));
});

test('mock scenarios switch cleanly across setup, waiting, pending, and reveal', () => {
  const mock = new MockBattleshipConductor({ replyDelayMs: 0 });

  const setupHash = mock.loadScenario('setup')!;
  assert.equal(mock.getGameState(setupHash).status, 'waitingForBoards');

  const waitHash = mock.loadScenario('waiting')!;
  const waitGame = new LocalGame(waitHash, mock.myPubKey);
  waitGame.state = mock.getGameState(waitHash);
  assert.equal(waitGame.phase, 'theirTurn');

  const pendingHash = mock.loadScenario('pending')!;
  const pendingState = mock.getGameState(pendingHash);
  assert.ok(pendingState.hostShots.some((s) => s.hit === null));

  const revealHash = mock.loadScenario('reveal')!;
  assert.equal(mock.getGameState(revealHash).status, 'reveal');
  mock.revealBoard(revealHash, MOCK_HOST_FLEET, MOCK_SALT);
  assert.equal(mock.getGameState(revealHash).status, 'complete');
  assert.equal(mock.verifyGame(revealHash).verified, true);
});
