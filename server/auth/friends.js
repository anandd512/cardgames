'use strict';

/**
 * Friends and the friends-only leaderboard.
 *
 * Friendships are mutual: you send a request (by friend code, or from "Played with
 * recently"), the other player accepts. Only friends can see each other's match
 * records, and the leaderboard is you plus your friends: no public rankings, so a
 * player's name and record are never shown to strangers.
 *
 * Stored on each user doc (ids are internal; the browser only ever sees friend codes):
 *   friendCode        — short public handle, e.g. "K7QM2D" (created on first use)
 *   friends           — [userId], kept symmetric on both docs
 *   friendRequestsIn  — [userId] who asked to be friends with this user
 *   friendRequestsOut — [userId] this user asked
 *   recentPlayers     — [{ userId, at }] signed-in players from recent tables (users.js)
 *
 * Presence (online / in a lobby / playing) comes from the game server and is only
 * ever included for accepted friends.
 *
 *   GET    /api/friends                        everything the Friends screen shows
 *   POST   /api/friends/requests {code}        send a request (accepts one they sent you)
 *   POST   /api/friends/requests/:code/accept
 *   POST   /api/friends/requests/:code/decline
 *   DELETE /api/friends/:code                  unfriend, or cancel a request either way
 */

const crypto = require('crypto');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const CODE_LENGTH = 6;
const MAX_FRIENDS = 200;
const MAX_PENDING = 100;

class FriendError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === CODE_LENGTH ? code : null;
}

function randomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Gives the user a friend code if they don't have one yet; returns the updated doc. */
async function ensureFriendCode(store, user) {
  if (user.friendCode) return user;
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = randomCode();
    if (await store.findUserByFriendCode(code)) continue;
    const updated = await store.updateUser(user.id, (u) => (u.friendCode ? u : { ...u, friendCode: code }));
    return updated || user;
  }
  throw new Error('Could not allocate a friend code');
}

const without = (list, id) => (list || []).filter((x) => x !== id);
const withId = (list, id, cap) => {
  const next = without(list, id);
  next.push(id);
  return next.slice(-cap);
};

function card(user) {
  return { code: user.friendCode || null, name: user.displayName || 'Player', avatar: user.avatar || null };
}

function createFriends(store, presence = () => null) {
  async function loadUsers(ids) {
    const unique = [...new Set(ids)];
    const docs = await Promise.all(unique.map((id) => store.getUser(id)));
    const byId = new Map();
    for (const doc of docs) {
      if (doc) byId.set(doc.id, await ensureFriendCode(store, doc));
    }
    return byId;
  }

  /** Everything the Friends screen and leaderboard need, from `me`'s point of view. */
  async function view(meDoc) {
    const me = await ensureFriendCode(store, meDoc);
    const friends = me.friends || [];
    const incoming = me.friendRequestsIn || [];
    const outgoing = me.friendRequestsOut || [];
    const recent = (me.recentPlayers || []).filter((r) => r.userId !== me.id);
    const byId = await loadUsers([...friends, ...incoming, ...outgoing, ...recent.map((r) => r.userId)]);

    const statusOf = (id) => {
      if (friends.includes(id)) return 'friend';
      if (outgoing.includes(id)) return 'requested';
      if (incoming.includes(id)) return 'incoming';
      return 'none';
    };
    const pick = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);

    return {
      me: { ...card(me), stats: me.stats || {} },
      friends: pick(friends).map((u) => ({ ...card(u), stats: u.stats || {}, presence: presence(u.id) || { online: false, activity: 'offline' } })),
      incoming: pick(incoming).map(card),
      outgoing: pick(outgoing).map(card),
      recent: recent
        .filter((r) => byId.has(r.userId))
        .map((r) => ({ ...card(byId.get(r.userId)), lastPlayed: r.at, status: statusOf(r.userId) })),
    };
  }

  async function findByCode(rawCode, me) {
    const code = normalizeCode(rawCode);
    if (!code) throw new FriendError(400, 'Friend codes are 6 letters and numbers.');
    const target = await store.findUserByFriendCode(code);
    if (!target) throw new FriendError(404, 'No player has that friend code. Check it and try again.');
    if (target.id === me.id) throw new FriendError(400, "That's your own friend code.");
    return target;
  }

  async function befriend(aId, bId) {
    const link = (selfId, otherId) => (u) => ({
      ...u,
      friends: withId(u.friends, otherId, MAX_FRIENDS),
      friendRequestsIn: without(u.friendRequestsIn, otherId),
      friendRequestsOut: without(u.friendRequestsOut, otherId),
    });
    await store.updateUser(aId, link(aId, bId));
    await store.updateUser(bId, link(bId, aId));
  }

  async function sendRequest(me, rawCode) {
    const target = await findByCode(rawCode, me);
    if ((me.friends || []).includes(target.id)) return { status: 'friend', name: target.displayName };
    // They already asked you: sending one back means yes.
    if ((me.friendRequestsIn || []).includes(target.id)) {
      await befriend(me.id, target.id);
      return { status: 'friend', name: target.displayName };
    }
    if ((target.friendRequestsIn || []).length >= MAX_PENDING) {
      throw new FriendError(429, `${target.displayName || 'That player'} has too many pending requests right now.`);
    }
    if ((me.friends || []).length >= MAX_FRIENDS) throw new FriendError(400, `You can have up to ${MAX_FRIENDS} friends.`);
    await store.updateUser(me.id, (u) => ({ ...u, friendRequestsOut: withId(u.friendRequestsOut, target.id, MAX_PENDING) }));
    await store.updateUser(target.id, (u) => ({ ...u, friendRequestsIn: withId(u.friendRequestsIn, me.id, MAX_PENDING) }));
    return { status: 'requested', name: target.displayName };
  }

  async function respond(me, rawCode, accept) {
    const target = await findByCode(rawCode, me);
    if (!(me.friendRequestsIn || []).includes(target.id)) throw new FriendError(404, 'That request is no longer there.');
    if (accept) {
      await befriend(me.id, target.id);
    } else {
      await store.updateUser(me.id, (u) => ({ ...u, friendRequestsIn: without(u.friendRequestsIn, target.id) }));
      await store.updateUser(target.id, (u) => ({ ...u, friendRequestsOut: without(u.friendRequestsOut, me.id) }));
    }
  }

  /** Unfriend, or withdraw/decline a request — whatever links the two, it's cut. */
  async function remove(me, rawCode) {
    const target = await findByCode(rawCode, me);
    const cut = (otherId) => (u) => ({
      ...u,
      friends: without(u.friends, otherId),
      friendRequestsIn: without(u.friendRequestsIn, otherId),
      friendRequestsOut: without(u.friendRequestsOut, otherId),
    });
    await store.updateUser(me.id, cut(target.id));
    await store.updateUser(target.id, cut(me.id));
  }

  /** Before an account is deleted: take it out of everyone's friends and requests. */
  async function forget(user) {
    const others = new Set([...(user.friends || []), ...(user.friendRequestsIn || []), ...(user.friendRequestsOut || [])]);
    await Promise.all([...others].map((id) => store.updateUser(id, (u) => ({
      ...u,
      friends: without(u.friends, user.id),
      friendRequestsIn: without(u.friendRequestsIn, user.id),
      friendRequestsOut: without(u.friendRequestsOut, user.id),
      recentPlayers: (u.recentPlayers || []).filter((r) => r.userId !== user.id),
    })).catch(() => undefined)));
  }

  /** The friend with this code, if (and only if) they're on `meId`'s friends list. */
  async function findFriend(meId, rawCode) {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    const [me, target] = await Promise.all([store.getUser(meId), store.findUserByFriendCode(code)]);
    if (!me || !target || !(me.friends || []).includes(target.id)) return null;
    return target;
  }

  return { view, sendRequest, respond, remove, forget, findFriend };
}

/** Adds the /api/friends routes to the auth router. */
function mountFriendRoutes(router, { store, requireUser, sameOriginJson, json, limiter, presence }) {
  const friends = createFriends(store, presence);

  const send = (res, err) => {
    if (err instanceof FriendError) return res.status(err.status).json({ error: err.message });
    throw err;
  };

  router.get('/api/friends', async (req, res) => {
    const me = await requireUser(req, res);
    if (!me) return;
    res.json(await friends.view(me));
  });

  router.post('/api/friends/requests', limiter, sameOriginJson, json, async (req, res) => {
    const me = await requireUser(req, res);
    if (!me) return;
    try {
      const result = await friends.sendRequest(me, req.body && req.body.code);
      res.json({ ...result, ...(await friends.view(await store.getUser(me.id))) });
    } catch (err) {
      send(res, err);
    }
  });

  for (const action of ['accept', 'decline']) {
    router.post(`/api/friends/requests/:code/${action}`, sameOriginJson, async (req, res) => {
      const me = await requireUser(req, res);
      if (!me) return;
      try {
        await friends.respond(me, req.params.code, action === 'accept');
        res.json(await friends.view(await store.getUser(me.id)));
      } catch (err) {
        send(res, err);
      }
    });
  }

  router.delete('/api/friends/:code', sameOriginJson, async (req, res) => {
    const me = await requireUser(req, res);
    if (!me) return;
    try {
      await friends.remove(me, req.params.code);
      res.json(await friends.view(await store.getUser(me.id)));
    } catch (err) {
      send(res, err);
    }
  });

  return friends;
}

module.exports = { mountFriendRoutes, normalizeCode, ensureFriendCode };
