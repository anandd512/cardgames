'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const ai = require('../server/ai');
const judgement = require('../server/judgement');
const dehla = require('../server/dehla');

const FAST = { samples: 12, minSamples: 12, budgetMs: Infinity, bidSamples: 8, trumpSamples: 8 };
const VALUE = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13, A: 14 };
const SUIT = { s: 'spades', h: 'hearts', d: 'diamonds', c: 'clubs' };

/** "Ah 10h 3c" → card objects */
function cards(spec) {
  return spec.trim().split(/\s+/).map((t) => {
    const rank = t.slice(0, -1);
    return { rank, suit: SUIT[t.slice(-1)], value: VALUE[rank] };
  });
}

/** Fills the other hands with unused cards so hand sizes are right. */
function fillHands(hands, sizes, used) {
  const taken = new Set(used.map((c) => `${c.rank}_${c.suit}`));
  const rest = [];
  for (const suit of Object.values(SUIT)) {
    for (const rank of Object.keys(VALUE)) if (!taken.has(`${rank}_${suit}`)) rest.push({ rank, suit, value: VALUE[rank] });
  }
  return hands.map((h, s) => h || rest.splice(0, sizes[s]));
}

function playFullRound(engine, gameType, seed) {
  const game = engine.createGame('T', { totalRounds: 9 });
  engine.dealRound(game);
  let n = 0;
  if (gameType === 'judgement') {
    while (game.phase === 'bidding') {
      const s = game.currentSeat;
      const bid = ai.chooseBid(game, s, { ...FAST, seed: seed + n++ });
      assert.ok(bid >= 6 && bid <= 13, `bid ${bid} out of range`);
      assert.ok(!engine.placeBid(game, s, bid).error);
    }
    engine.advanceAfterBiddingPause(game);
    assert.ok(!engine.chooseTrump(game, game.currentSeat, ai.chooseTrump(game, game.currentSeat, { ...FAST, seed })).error);
  }
  for (let guard = 0; guard < 80; guard++) {
    if (game.phase === 'trick_pause') {
      if (engine.advanceAfterTrickPause(game).roundEnd) return game;
      continue;
    }
    const s = game.currentSeat;
    const card = ai.chooseCard(game, s, { ...FAST, seed: seed + n++ });
    const res = engine.playCard(game, s, ai.cardId(card));
    assert.ok(!res.error, `${gameType}: ${res.error}`);
  }
  throw new Error('round did not finish');
}

test('AI plays complete rounds of both games without an illegal move', () => {
  for (let i = 0; i < 4; i++) {
    const j = playFullRound(judgement, 'judgement', 100 + i);
    assert.ok(['round_end', 'game_over'].includes(j.phase));
    const d = playFullRound(dehla, 'dehla', 200 + i);
    assert.ok(['round_end', 'game_over'].includes(d.phase));
  }
});

test('AI never peeks: shuffling unseen cards between opponents changes nothing', () => {
  let compared = 0;
  for (let trial = 0; trial < 6; trial++) {
    const engine = trial % 2 ? dehla : judgement;
    const game = engine.createGame('T', {});
    engine.dealRound(game);
    if (engine === judgement) {
      while (game.phase === 'bidding') engine.placeBid(game, game.currentSeat, 7);
      engine.advanceAfterBiddingPause(game);
      engine.chooseTrump(game, game.currentSeat, 'hearts');
    }
    // Play a couple of tricks so there's history (and maybe voids).
    for (let p = 0; p < 6 && game.phase === 'playing'; p++) {
      engine.playCard(game, game.currentSeat, ai.cardId(engine.getLegalCards(game, game.currentSeat)[0]));
      if (game.phase === 'trick_pause') engine.advanceAfterTrickPause(game);
    }
    const me = game.currentSeat;
    const [a, b] = [0, 1, 2, 3].filter((s) => s !== me);
    // Swap one same-suit card between two other players (keeps sizes and voids identical).
    const twin = structuredClone(game);
    const swap = twin.hands[a].find((c) => twin.hands[b].some((d) => d.suit === c.suit && d.rank !== c.rank));
    if (!swap) continue;
    const other = twin.hands[b].find((d) => d.suit === swap.suit && d.rank !== swap.rank);
    twin.hands[a] = twin.hands[a].map((c) => (c === swap ? other : c));
    twin.hands[b] = twin.hands[b].map((c) => (c === other ? swap : c));

    const opts = { ...FAST, seed: 4242 + trial };
    assert.equal(ai.cardId(ai.chooseCard(game, me, opts)), ai.cardId(ai.chooseCard(twin, me, opts)));
    compared++;
  }
  assert.ok(compared >= 3, 'enough positions were actually compared');
});

function dehlaState({ mine, trick, seat = 3, trump = null }) {
  const game = dehla.createGame('T', {});
  game.phase = 'playing';
  game.trumpSuit = trump;
  game.currentTrick = trick.map(([s, spec]) => ({ seat: s, card: cards(spec)[0] }));
  game.currentSeat = seat;
  const used = [...mine, ...game.currentTrick.map((t) => t.card)];
  const sizes = [0, 1, 2, 3].map((s) => (s === seat ? mine.length : mine.length - (game.currentTrick.some((t) => t.seat === s) ? 1 : 0)));
  game.hands = fillHands([0, 1, 2, 3].map((s) => (s === seat ? mine : null)), sizes, used);
  return game;
}

test('Dehla: feeds a 10 to a partner who is sure to win the trick', () => {
  // Seat 3 plays last; partner (seat 1) is winning with the A♥.
  const game = dehlaState({
    mine: cards('10h 4h Ks 5c 6d'),
    trick: [[0, '7h'], [1, 'Ah'], [2, '9h']],
  });
  assert.equal(ai.cardId(ai.chooseCard(game, 3, { ...FAST, seed: 1 })), '10_hearts');
});

test('Dehla: never hands a 10 to the opponents', () => {
  // Opponent (seat 2) is winning with the A♥; we can't beat it.
  const game = dehlaState({
    mine: cards('10h 3h Ks 5c 6d'),
    trick: [[0, '7h'], [1, '9h'], [2, 'Ah']],
  });
  assert.equal(ai.cardId(ai.chooseCard(game, 3, { ...FAST, seed: 2 })), '3_hearts');
});

test('Dehla: grabs a trick that has a 10 in it when it can', () => {
  // Opponent's 10♦ is on the table, winning; we can take it with the J♦.
  const game = dehlaState({
    mine: cards('Jd 2d Ks 5c 6h'),
    trick: [[0, '10d'], [1, '4d'], [2, '3d']],
  });
  assert.equal(ai.cardId(ai.chooseCard(game, 3, { ...FAST, seed: 3 })), 'J_diamonds');
});

function judgementState({ mine, trick, seat = 3, trump = 'spades', contractTeam = 1, target = 7 }) {
  const game = judgement.createGame('T', {});
  game.phase = 'playing';
  game.trumpSuit = trump;
  game.contractTeam = contractTeam;
  game.defenderTeam = 1 - contractTeam;
  game.contractTarget = target;
  game.defenderTarget = 14 - target;
  game.bids = [6, 7, 6, 6];
  game.trumpChooserSeat = 1;
  game.currentTrick = trick.map(([s, spec]) => ({ seat: s, card: cards(spec)[0] }));
  game.currentSeat = seat;
  const used = [...mine, ...game.currentTrick.map((t) => t.card)];
  const sizes = [0, 1, 2, 3].map((s) => (s === seat ? mine.length : mine.length - (game.currentTrick.some((t) => t.seat === s) ? 1 : 0)));
  game.hands = fillHands([0, 1, 2, 3].map((s) => (s === seat ? mine : null)), sizes, used);
  return game;
}

test('Judgement: last to play, wins the trick as cheaply as possible', () => {
  const game = judgementState({
    mine: cards('Kc Qc 2c 5h 6d 7d'),
    trick: [[0, '9c'], [1, '4c'], [2, '3c']],
  });
  assert.equal(ai.cardId(ai.chooseCard(game, 3, { ...FAST, seed: 4 })), 'Q_clubs');
});

test('Judgement: does not waste a high card when partner already has the trick', () => {
  const game = judgementState({
    mine: cards('Kh 3h 5c 6d 7d 8d'),
    trick: [[0, '9h'], [1, 'Ah'], [2, '4h']],
  });
  assert.equal(ai.cardId(ai.chooseCard(game, 3, { ...FAST, seed: 5 })), '3_hearts');
});

test('Judgement: trumps in to take a trick the opponents are winning', () => {
  const game = judgementState({
    mine: cards('4s 9s 5d 6d 7c 8c'), // no hearts
    trick: [[0, 'Ah'], [1, '3h'], [2, '5h']],
  });
  const card = ai.chooseCard(game, 3, { ...FAST, seed: 6 });
  assert.equal(card.suit, 'spades', 'should ruff');
  assert.equal(card.rank, '4', 'with the lowest trump');
});

function biddingState(mine, seat = 1) {
  const game = judgement.createGame('T', {});
  game.phase = 'bidding';
  game.currentSeat = seat;
  game.dealerSeat = 0;
  game.hands = fillHands([0, 1, 2, 3].map((s) => (s === seat ? mine : null)), [13, 13, 13, 13], mine);
  return game;
}

test('Judgement bids: a powerhouse bids high, a weak hand bids the minimum', () => {
  const strong = biddingState(cards('As Ks Qs Js 10s 9s Ah Kh Ad Kd Ac Kc 2h'));
  const weak = biddingState(cards('2s 3s 4h 5h 6h 2d 3d 4d 5c 6c 7c 8c 2c'));
  assert.ok(ai.chooseBid(strong, 1, { seed: 7, bidSamples: 10 }) >= 10);
  assert.equal(ai.chooseBid(weak, 1, { seed: 8, bidSamples: 10 }), 6);
});

test('Judgement bids: last bidder does not chase a contract it cannot make', () => {
  // Dealer is seat 0, so bidding goes 1, 2, 3 and seat 0 bids last.
  const game = biddingState(cards('2s 3s 4h 5h 6h 2d 3d 4d 5c 6c 7c Kc 2c'), 0);
  game.dealerSeat = 0;
  game.bids = [null, 9, 6, 9]; // opponents bid 18 in total, partner 6
  assert.equal(ai.chooseBid(game, 0, { seed: 9, bidSamples: 10 }), 6);
});

test('Judgement trump: calls the long, strong suit', () => {
  const game = judgement.createGame('T', {});
  game.phase = 'trump_selection';
  game.bids = [6, 9, 6, 6];
  game.currentSeat = 1;
  game.trumpChooserSeat = 1;
  const mine = cards('Ah Kh Qh 9h 7h 5h 3h 4s 6s 2d 8d 3c 9c');
  game.hands = fillHands([null, mine, null, null], [13, 13, 13, 13], mine);
  assert.equal(ai.chooseTrump(game, 1, { seed: 10, trumpSamples: 10 }), 'hearts');
});
