'use strict';

/**
 * Persistence for accounts and pending sign-in codes.
 *
 * Production: Azure Cosmos DB (serverless), database `cardgames` with two containers,
 * both partitioned on /id:
 *   users — { id, email, identities[], displayName, avatar, stats, createdAt, lastSignInAt }
 *   codes — { id, codeHash, attempts, issuedAt, expiresAt, windowStart, sends, ttl }
 *           `codes` has defaultTtl -1, and every doc sets its own `ttl`, so Cosmos
 *           deletes stale codes by itself; no cleanup job.
 * Containers are created on first use if infra/main.bicep hasn't already made them.
 *
 * Local development (no COSMOS_CONNECTION_STRING): an in-memory store with the same
 * interface. Accounts vanish on restart, which is fine for trying things out.
 */

const MAX_UPDATE_RETRIES = 5;

function createCosmosStore(connectionString, databaseId = 'cardgames') {
  const { CosmosClient } = require('@azure/cosmos');
  const client = new CosmosClient(connectionString);
  let ready = null;

  function containers() {
    if (!ready) {
      ready = (async () => {
        const { database } = await client.databases.createIfNotExists({ id: databaseId });
        const [{ container: users }, { container: codes }] = await Promise.all([
          database.containers.createIfNotExists({ id: 'users', partitionKey: { paths: ['/id'] } }),
          database.containers.createIfNotExists({ id: 'codes', partitionKey: { paths: ['/id'] }, defaultTtl: -1 }),
        ]);
        return { users, codes };
      })().catch((err) => {
        ready = null; // retry on the next call instead of caching the failure
        throw err;
      });
    }
    return ready;
  }

  async function readItem(container, id) {
    try {
      const { resource } = await container.item(id, id).read();
      return resource || null;
    } catch (err) {
      if (err.code === 404) return null;
      throw err;
    }
  }

  async function queryOne(container, query, parameters) {
    const { resources } = await container.items.query({ query, parameters }).fetchAll();
    return resources[0] || null;
  }

  return {
    async getUser(id) {
      const { users } = await containers();
      return readItem(users, id);
    },
    async findUserByIdentity(provider, subject) {
      const { users } = await containers();
      return queryOne(
        users,
        'SELECT * FROM c WHERE ARRAY_CONTAINS(c.identities, { "provider": @provider, "subject": @subject }, true)',
        [{ name: '@provider', value: provider }, { name: '@subject', value: subject }],
      );
    },
    async findUserByEmail(email) {
      const { users } = await containers();
      return queryOne(users, 'SELECT * FROM c WHERE c.email = @email', [{ name: '@email', value: email }]);
    },
    async findUserByFriendCode(code) {
      const { users } = await containers();
      return queryOne(users, 'SELECT * FROM c WHERE c.friendCode = @code', [{ name: '@code', value: code }]);
    },
    async createUser(user) {
      const { users } = await containers();
      await users.items.create(user);
      return user;
    },
    /** Read-modify-write with optimistic concurrency, so two game results landing at
     * once can't overwrite each other's stats. `mutate` returns the new doc. */
    async updateUser(id, mutate) {
      const { users } = await containers();
      for (let attempt = 0; attempt < MAX_UPDATE_RETRIES; attempt++) {
        const current = await readItem(users, id);
        if (!current) return null;
        const next = mutate(structuredClone(current));
        try {
          const { resource } = await users.item(id, id).replace(next, {
            accessCondition: { type: 'IfMatch', condition: current._etag },
          });
          return resource;
        } catch (err) {
          if (err.code !== 412) throw err; // 412 = someone else wrote first; re-read and retry
        }
      }
      throw new Error(`Could not update user ${id}: too much contention`);
    },
    async deleteUser(id) {
      const { users } = await containers();
      try {
        await users.item(id, id).delete();
      } catch (err) {
        if (err.code !== 404) throw err;
      }
    },
    async getCode(id) {
      const { codes } = await containers();
      return readItem(codes, id);
    },
    async putCode(doc) {
      const { codes } = await containers();
      await codes.items.upsert(doc);
    },
  };
}

function createMemoryStore() {
  const users = new Map();
  const codes = new Map(); // id → { doc, expiresAtMs }
  const clone = (v) => (v ? structuredClone(v) : null);

  return {
    async getUser(id) {
      return clone(users.get(id));
    },
    async findUserByIdentity(provider, subject) {
      for (const u of users.values()) {
        if ((u.identities || []).some((i) => i.provider === provider && i.subject === subject)) return clone(u);
      }
      return null;
    },
    async findUserByEmail(email) {
      for (const u of users.values()) if (u.email === email) return clone(u);
      return null;
    },
    async findUserByFriendCode(code) {
      for (const u of users.values()) if (u.friendCode === code) return clone(u);
      return null;
    },
    async createUser(user) {
      users.set(user.id, clone(user));
      return clone(user);
    },
    async updateUser(id, mutate) {
      const current = users.get(id);
      if (!current) return null;
      const next = mutate(clone(current));
      users.set(id, clone(next));
      return clone(next);
    },
    async deleteUser(id) {
      users.delete(id);
    },
    async getCode(id) {
      const entry = codes.get(id);
      if (!entry) return null;
      if (entry.expiresAtMs <= Date.now()) {
        codes.delete(id);
        return null;
      }
      return clone(entry.doc);
    },
    async putCode(doc) {
      // Mirrors Cosmos TTL semantics: `ttl` seconds counted from this write.
      codes.set(doc.id, { doc: clone(doc), expiresAtMs: Date.now() + doc.ttl * 1000 });
    },
  };
}

function createDefaultStore() {
  const connectionString = process.env.COSMOS_CONNECTION_STRING;
  if (connectionString) return createCosmosStore(connectionString, process.env.COSMOS_DATABASE || 'cardgames');
  return createMemoryStore();
}

module.exports = { createCosmosStore, createMemoryStore, createDefaultStore };
