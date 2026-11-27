'use strict';

/**
 * AI players. The decisions themselves live in ./ai.js (fair-information Monte Carlo
 * playouts); this keeps the small interface the game server uses for AI seats, for
 * timed-out turns, and for practice-mode hints.
 */

const ai = require('./ai');

/** Judgement bid, 6–13. */
function botBid(game, seat) {
  return ai.chooseBid(game, seat);
}

/** Card id ("Q_hearts") to play. */
function botChooseCard(game, seat) {
  return ai.cardId(ai.chooseCard(game, seat));
}

/** Judgement trump suit. */
function botChooseTrump(game, seat) {
  return ai.chooseTrump(game, seat);
}

module.exports = { botBid, botChooseCard, botChooseTrump };
