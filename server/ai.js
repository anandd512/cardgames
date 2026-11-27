'use strict';

/**
 * Card-playing AI for Judgement and Dehla Pakad.
 *
 * Plays fair: it only uses what a person at the table could know (its own hand, every
 * card played so far, the bids, the trump, and which suits each player has shown
 * they're out of). It never looks at other players' cards.
 *
 * How it decides (Monte Carlo, "perfect-information sampling"):
 *   1. Deal the unseen cards to the other three players many times, in ways that fit
 *      everything known (hand sizes, revealed voids, a little weight toward big
 *      bidders holding big cards and the trump caller holding trumps).
 *   2. For each card it could play, play every sampled deal out to the end of the
 *      round, with all four seats following sensible game-specific heuristics.
 *   3. Pick the card whose playouts win the round most often.
 * Bids and trump choice use the same playouts.
 */

const SUITS = ['clubs', 'diamonds', 'hearts', 'spades'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const VALUE = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13, A: 14 };
const DECK = SUITS.flatMap((suit) => RANKS.map((rank) => ({ rank, suit, value: VALUE[rank] })));
const RANK_BY_VALUE = Object.fromEntries(RANKS.map((r) => [VALUE[r], r]));

const cardId = (c) => `${c.rank}_${c.suit}`;
const teamOf = (seat) => seat % 2;
const isTen = (c) => c.rank === '10';

// ─── Randomness (seedable, so decisions can be reproduced in tests) ──────────
function makeRng(seed = Math.floor(Math.random() * 2 ** 32)) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(list, rng) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// ─── What this seat can legitimately know ────────────────────────────────────
function observe(game, seat) {
  const voids = [new Set(), new Set(), new Set(), new Set()];
  const played = new Set();
  const tricks = [...(game.trickHistory || []).map((h) => h.trick)];
  if (game.currentTrick && game.currentTrick.length) tricks.push(game.currentTrick);
  for (const trick of tricks) {
    const led = trick[0].card.suit;
    for (const { seat: s, card } of trick) {
      played.add(cardId(card));
      if (card.suit !== led) voids[s].add(led);
    }
  }
  return {
    gameType: game.gameType,
    seat,
    hand: game.hands[seat].map((c) => ({ ...c })),
    counts: game.hands.map((h) => h.length), // hand sizes are public
    played,
    voids,
    trick: (game.currentTrick || []).map((t) => ({ seat: t.seat, card: { ...t.card } })),
    trump: game.trumpSuit || null,
    potential: game.potentialTrumpSuit || null,
    tricks: [...(game.tricks || [0, 0, 0, 0])],
    tens: [...(game.teamTensCaptured || [0, 0])],
    bids: [...(game.bids || [null, null, null, null])],
    contractTeam: game.contractTeam ?? null,
    contractTarget: game.contractTarget ?? null,
    defenderTarget: game.defenderTarget ?? null,
    trumpChooserSeat: game.trumpChooserSeat ?? null,
    dealerSeat: game.dealerSeat ?? 0,
  };
}

/** Deals the unseen cards to the other seats, consistent with what `k` knows. */
function sampleHidden(k, rng) {
  const mine = new Set(k.hand.map(cardId));
  const unknown = DECK.filter((c) => !k.played.has(cardId(c)) && !mine.has(cardId(c)));
  const others = [0, 1, 2, 3].filter((s) => s !== k.seat);

  // Soft beliefs: big bidders likely hold high cards; the trump caller likely holds trumps.
  const weight = (s, card) => {
    let w = 1;
    const bid = k.bids[s];
    if (k.gameType === 'judgement' && typeof bid === 'number' && card.value >= 12) w *= 1 + (bid - 6) * 0.12;
    if (k.trump && card.suit === k.trump && s === k.trumpChooserSeat) w *= 2;
    return w;
  };

  for (let attempt = 0; attempt < 30; attempt++) {
    const respectVoids = attempt < 24;
    const need = {};
    const hands = {};
    for (const s of others) {
      need[s] = k.counts[s];
      hands[s] = [];
    }
    const eligibleFor = (card) => others.filter((s) => need[s] > 0 && !(respectVoids && k.voids[s].has(card.suit)));
    // Most-constrained cards first, random order within that.
    const order = shuffleInPlace(unknown.slice(), rng)
      .map((c) => ({ c, n: others.filter((s) => !(respectVoids && k.voids[s].has(c.suit))).length }))
      .sort((a, b) => a.n - b.n)
      .map((x) => x.c);
    let ok = true;
    for (const card of order) {
      const eligible = eligibleFor(card);
      if (!eligible.length) { ok = false; break; }
      const ws = eligible.map((s) => weight(s, card) * need[s]);
      let r = rng() * ws.reduce((a, b) => a + b, 0);
      let pick = eligible[eligible.length - 1];
      for (let i = 0; i < eligible.length; i++) {
        r -= ws[i];
        if (r <= 0) { pick = eligible[i]; break; }
      }
      hands[pick].push(card);
      need[pick]--;
    }
    if (ok) return hands;
  }
  // Practically unreachable; fall back to an unconstrained deal.
  const pool = shuffleInPlace(unknown.slice(), rng);
  const hands = {};
  for (const s of others) hands[s] = pool.splice(0, k.counts[s]);
  return hands;
}

// ─── A light-weight copy of the rules, for playouts ──────────────────────────
function makeSim(k, hidden, overrides = {}) {
  const hands = [[], [], [], []];
  hands[k.seat] = k.hand.slice();
  for (const s of Object.keys(hidden)) hands[s] = hidden[s].slice();
  return {
    gameType: k.gameType,
    hands,
    trick: k.trick.slice(),
    turn: k.seat,
    trump: k.trump,
    potential: k.potential,
    tricks: k.tricks.slice(),
    tens: k.tens.slice(),
    played: new Set(k.played),
    contractTeam: k.contractTeam,
    contractTarget: k.contractTarget,
    defenderTarget: k.defenderTarget,
    done: false,
    ...overrides,
  };
}

function legalCards(hand, trick) {
  if (!trick.length) return hand;
  const led = trick[0].card.suit;
  const follow = hand.filter((c) => c.suit === led);
  return follow.length ? follow : hand;
}

function beats(challenger, current, led, trump) {
  if (trump) {
    if (challenger.suit === trump && current.suit !== trump) return true;
    if (current.suit === trump && challenger.suit !== trump) return false;
  }
  if (challenger.suit === current.suit) return challenger.value > current.value;
  return challenger.suit === led && current.suit !== led;
}

function activeTrump(sim) {
  return sim.gameType === 'dehla' ? (sim.trump || sim.potential) : sim.trump;
}

function trickWinner(trick, trump) {
  const led = trick[0].card.suit;
  let best = trick[0];
  for (let i = 1; i < trick.length; i++) if (beats(trick[i].card, best.card, led, trump)) best = trick[i];
  return best;
}

function simPlay(sim, seat, card) {
  const hand = sim.hands[seat];
  const idx = hand.findIndex((c) => c.rank === card.rank && c.suit === card.suit);
  hand.splice(idx, 1);
  if (sim.gameType === 'dehla' && sim.trick.length && !sim.trump && card.suit !== sim.trick[0].card.suit) {
    sim.potential = card.suit; // first off-suit sets trump; a later different off-suit overrules
  }
  sim.trick.push({ seat, card });
  sim.played.add(cardId(card));
  if (sim.trick.length < 4) {
    sim.turn = (seat + 1) % 4;
    return;
  }
  const win = trickWinner(sim.trick, activeTrump(sim));
  sim.tricks[win.seat]++;
  if (sim.gameType === 'dehla') {
    sim.tens[teamOf(win.seat)] += sim.trick.filter((t) => isTen(t.card)).length;
    if (!sim.trump && sim.potential) sim.trump = sim.potential;
    sim.potential = null;
  }
  sim.trick = [];
  sim.turn = win.seat;
  const empty = sim.hands.every((h) => h.length === 0);
  if (sim.gameType === 'judgement') {
    const c = sim.contractTeam;
    const ct = sim.tricks[c] + sim.tricks[c + 2];
    const dt = sim.tricks[1 - c] + sim.tricks[3 - c];
    if (ct >= sim.contractTarget || dt >= sim.defenderTarget || empty) sim.done = true;
  } else if (empty || sim.tens[0] >= 3 || sim.tens[1] >= 3) {
    sim.done = true; // three tens decides the round
  }
}

function teamTricks(sim, team) {
  return sim.tricks[team] + sim.tricks[team + 2];
}

/** 1 = round won, 0 = lost (0.5 for a Dehla draw), plus tiny margins as tie-breakers. */
function evaluate(sim, team) {
  if (sim.gameType === 'judgement') {
    const c = sim.contractTeam;
    const contractMade = teamTricks(sim, c) >= sim.contractTarget;
    const winner = contractMade ? c : 1 - c;
    return (winner === team ? 1 : 0) + 0.01 * teamTricks(sim, team);
  }
  const mine = sim.tens[team];
  const theirs = sim.tens[1 - team];
  const base = mine >= 3 ? 1 : theirs >= 3 ? 0 : 0.5;
  return base + 0.02 * (mine - theirs) + 0.002 * teamTricks(sim, team);
}

// ─── Heuristic play (used inside playouts, and as the instant fallback) ──────
/** True if no unplayed card outside `hand` outranks `card` in its suit. */
function isMaster(card, hand, played) {
  for (let v = card.value + 1; v <= 14; v++) {
    const id = `${RANK_BY_VALUE[v]}_${card.suit}`;
    if (!played.has(id) && !hand.some((c) => cardId(c) === id)) return false;
  }
  return true;
}

const byValue = (a, b) => a.value - b.value;
const lowest = (cards) => cards.slice().sort(byValue)[0];
const highest = (cards) => cards.slice().sort(byValue)[cards.length - 1];

function lowestAvoidingTens(cards) {
  const safe = cards.filter((c) => !isTen(c));
  return lowest(safe.length ? safe : cards);
}

function suitCount(hand, suit) {
  return hand.filter((c) => c.suit === suit).length;
}

/** Throw away the least useful card: never a master or a trump if avoidable; prefer
 * short suits (to make voids); in Dehla keep tens unless feeding partner. */
function discard(sim, seat, legal, trump) {
  const hand = sim.hands[seat];
  const score = (c) => {
    let s = c.value;
    if (trump && c.suit === trump) s += 30;
    if (isMaster(c, hand, sim.played)) s += 20;
    if (sim.gameType === 'dehla' && isTen(c)) s += 25;
    s += suitCount(hand, c.suit) * 0.8; // keep length; shed from short suits
    return s;
  };
  return legal.slice().sort((a, b) => score(a) - score(b))[0];
}

function leadCard(sim, seat, legal) {
  const hand = sim.hands[seat];
  const trump = sim.trump;
  const dehla = sim.gameType === 'dehla';
  const nonTrump = legal.filter((c) => c.suit !== trump);

  if (!dehla) {
    const trumps = legal.filter((c) => c.suit === trump);
    const trumpsOut = trump ? 13 - suitCount(hand, trump) - [...sim.played].filter((id) => id.endsWith(`_${trump}`)).length : 0;
    const declaring = teamOf(seat) === sim.contractTeam;
    // Declarers with control draw out the opponents' trumps first.
    if (declaring && trumps.length && trumpsOut > 0) {
      const top = highest(trumps);
      if (isMaster(top, hand, sim.played)) return top;
    }
    const masters = nonTrump.filter((c) => isMaster(c, hand, sim.played));
    if (masters.length) return highest(masters);
    if (nonTrump.length) {
      // Low from the longest side suit.
      const longest = SUITS.filter((s) => s !== trump).sort((a, b) => suitCount(hand, b) - suitCount(hand, a))[0];
      const pool = nonTrump.filter((c) => c.suit === longest);
      return lowest(pool.length ? pool : nonTrump);
    }
    return lowest(legal);
  }

  // Dehla: a 10 that's the top card of its suit is a safe capture; cash other masters;
  // otherwise lead low from a long suit, keeping our tens back.
  const masterTen = legal.find((c) => isTen(c) && isMaster(c, hand, sim.played) && c.suit !== trump);
  if (masterTen) return masterTen;
  const masters = nonTrump.filter((c) => !isTen(c) && isMaster(c, hand, sim.played));
  if (masters.length) return highest(masters);
  const pool = legal.filter((c) => !isTen(c) && c.suit !== trump);
  if (pool.length) {
    const longest = [...new Set(pool.map((c) => c.suit))].sort((a, b) => suitCount(hand, b) - suitCount(hand, a))[0];
    return lowest(pool.filter((c) => c.suit === longest));
  }
  return lowestAvoidingTens(legal);
}

function heuristicCard(sim, seat) {
  const hand = sim.hands[seat];
  const legal = legalCards(hand, sim.trick);
  if (legal.length === 1) return legal[0];
  if (!sim.trick.length) return leadCard(sim, seat, legal);

  const dehla = sim.gameType === 'dehla';
  const led = sim.trick[0].card.suit;
  const trump = activeTrump(sim);
  const winning = trickWinner(sim.trick, trump);
  const partnerWinning = winning.seat === (seat + 2) % 4;
  const lastToPlay = sim.trick.length === 3;
  const tensOnTable = sim.trick.filter((t) => isTen(t.card)).length;
  const canFollow = hand.some((c) => c.suit === led);
  // A partner's card is "safe" if nobody after us can take it.
  const partnerSafe = partnerWinning && (lastToPlay || (winning.card.suit === led && isMaster(winning.card, hand, sim.played) && !trump) || (trump && winning.card.suit === trump && isMaster(winning.card, hand, sim.played)));

  if (canFollow) {
    const beaters = legal.filter((c) => beats(c, winning.card, led, trump));
    if (partnerWinning) {
      if (dehla && partnerSafe) {
        const ten = legal.find(isTen);
        if (ten) return ten; // feed our partner a 10
      }
      return dehla ? lowestAvoidingTens(legal) : lowest(legal);
    }
    if (beaters.length) {
      if (lastToPlay) {
        if (dehla) {
          const winningTen = beaters.find(isTen);
          if (winningTen) return winningTen; // capture our own 10
        }
        return lowest(beaters);
      }
      const masterBeaters = beaters.filter((c) => isMaster(c, hand, sim.played));
      if (masterBeaters.length) return lowest(masterBeaters);
      if (dehla && tensOnTable) return highest(beaters);
      if (!dehla && sim.trick.length === 2) return lowest(beaters); // third hand plays to win
    }
    return dehla ? lowestAvoidingTens(legal) : lowest(legal);
  }

  // Out of the led suit.
  if (partnerSafe) {
    if (dehla) {
      const ten = legal.find(isTen);
      if (ten) return ten;
    }
    return discard(sim, seat, legal, trump);
  }
  if (dehla && !sim.trump) {
    // No trump yet: whatever we play becomes trump (overruling any earlier off-suit).
    // Make it our strongest suit, and play low from it.
    const strength = (suit) => hand.filter((c) => c.suit === suit).reduce((s, c) => s + 1 + Math.max(0, c.value - 9) * 0.5, 0);
    const suits = [...new Set(legal.map((c) => c.suit))].filter((s) => s !== led);
    const best = suits.sort((a, b) => strength(b) - strength(a))[0];
    const pool = legal.filter((c) => c.suit === best);
    return lowestAvoidingTens(pool.length ? pool : legal);
  }
  const trumps = trump ? legal.filter((c) => c.suit === trump) : [];
  const overs = trumps.filter((c) => beats(c, winning.card, led, trump));
  const worthIt = !dehla || tensOnTable > 0 || lastToPlay || legal.some(isTen);
  if (overs.length && worthIt) return lowest(overs);
  return discard(sim, seat, legal, trump);
}

function rollout(sim) {
  let guard = 60;
  while (!sim.done && guard-- > 0) {
    const seat = sim.turn;
    if (!sim.hands[seat].length) break;
    simPlay(sim, seat, heuristicCard(sim, seat));
  }
  return sim;
}

// ─── Decisions ───────────────────────────────────────────────────────────────
const DEFAULTS = { samples: 80, minSamples: 16, budgetMs: 70 };

/** Plays the card with the best average outcome over sampled deals. */
function chooseCard(game, seat, opts = {}) {
  const { samples, minSamples, budgetMs } = { ...DEFAULTS, ...opts };
  const k = observe(game, seat);
  const legal = legalCards(k.hand, k.trick);
  if (legal.length === 1) return legal[0];

  const rng = opts.rng || makeRng(opts.seed);
  const team = teamOf(seat);
  const totals = new Array(legal.length).fill(0);
  const started = Date.now();
  let n = 0;
  while (n < samples && (n < minSamples || opts.budgetMs === Infinity || Date.now() - started < budgetMs)) {
    const hidden = sampleHidden(k, rng);
    legal.forEach((card, i) => {
      const sim = makeSim(k, hidden);
      simPlay(sim, seat, card);
      rollout(sim);
      totals[i] += evaluate(sim, team);
    });
    n++;
  }
  // Best average; on a near-tie keep the cheaper card.
  let bestIdx = 0;
  for (let i = 1; i < legal.length; i++) {
    const diff = totals[i] - totals[bestIdx];
    if (diff > 1e-9 * n || (Math.abs(diff) <= 1e-9 * n && legal[i].value < legal[bestIdx].value)) bestIdx = i;
  }
  return legal[bestIdx];
}

/** Average tricks this seat's team takes per trump suit if this seat calls trump and leads. */
function estimateTricksBySuit(k, rng, samples) {
  const totals = Object.fromEntries(SUITS.map((s) => [s, 0]));
  for (let n = 0; n < samples; n++) {
    const hidden = sampleHidden(k, rng);
    for (const suit of SUITS) {
      const sim = makeSim(k, hidden, { trump: suit, contractTeam: teamOf(k.seat), contractTarget: 99, defenderTarget: 99 });
      rollout(sim);
      totals[suit] += teamTricks(sim, teamOf(k.seat));
    }
  }
  return Object.fromEntries(SUITS.map((s) => [s, totals[s] / samples]));
}

/**
 * Judgement bid (6–13). The team with the higher total wins the right to call trump,
 * then must take as many tricks as its higher bid; the other team needs the rest.
 * So: bid what we expect to make, support a strong partner without raising the
 * target, and don't chase a bid we can't make (defending a big bid is easy).
 */
function chooseBid(game, seat, opts = {}) {
  const k = observe(game, seat);
  const rng = opts.rng || makeRng(opts.seed);
  const bySuit = estimateTricksBySuit(k, rng, opts.bidSamples ?? 24);
  let expected = Math.max(...Object.values(bySuit));

  const partner = (seat + 2) % 4;
  const partnerBid = k.bids[partner];
  if (typeof partnerBid === 'number') expected += Math.max(0, partnerBid - 7) * 0.5; // partner showed strength

  let bid = Math.max(6, Math.min(13, Math.floor(expected - 0.3)));
  if (typeof partnerBid === 'number' && partnerBid >= bid) {
    // Add to the team total without raising the target (target = higher of the two bids).
    bid = Math.max(6, Math.min(partnerBid, Math.round(expected)));
  }

  const opp = [(seat + 1) % 4, (seat + 3) % 4].map((s) => k.bids[s]);
  if (opp.every((b) => typeof b === 'number') && typeof partnerBid === 'number') {
    // Last to bid: we know exactly what it takes to win the bid.
    const oppSum = opp[0] + opp[1];
    const firstBidderTeam = teamOf((k.dealerSeat + 1) % 4);
    const needed = oppSum - partnerBid + (firstBidderTeam === teamOf(seat) ? 0 : 1);
    if (needed > 13 || Math.max(needed, partnerBid) > expected + 0.6) return 6; // let them have it, and defend
    bid = Math.max(bid, Math.min(13, needed));
  }
  return Math.max(6, Math.min(13, bid));
}

/** Calls the trump suit that wins the round most often in playouts. */
function chooseTrump(game, seat, opts = {}) {
  const k = observe(game, seat);
  const rng = opts.rng || makeRng(opts.seed);
  const team = teamOf(seat);
  const target = Math.max(k.bids[seat] || 6, k.bids[(seat + 2) % 4] || 6);
  const samples = opts.trumpSamples ?? 36;
  const scores = Object.fromEntries(SUITS.map((s) => [s, 0]));
  for (let n = 0; n < samples; n++) {
    const hidden = sampleHidden(k, rng);
    for (const suit of SUITS) {
      const sim = makeSim(k, hidden, { trump: suit, contractTeam: team, contractTarget: target, defenderTarget: 14 - target });
      rollout(sim);
      scores[suit] += evaluate(sim, team);
    }
  }
  return SUITS.slice().sort((a, b) => scores[b] - scores[a] || suitCount(k.hand, b) - suitCount(k.hand, a))[0];
}

module.exports = {
  chooseCard,
  chooseBid,
  chooseTrump,
  // exposed for tests
  observe,
  sampleHidden,
  heuristicCard,
  makeSim,
  makeRng,
  cardId,
};
