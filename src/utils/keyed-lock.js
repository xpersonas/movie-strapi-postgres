'use strict';

/**
 * Run async work one-at-a-time per key, within this Node process.
 *
 * Used so that a double click or two open tabs can't both pass an
 * "already exists?" check and both insert (one rating / goat / watchlist
 * entry per user per movie). Render runs a single instance, so an in-process
 * lock covers it.
 */
function createKeyedLock() {
  const pending = new Map();

  return async function withLock(key, fn) {
    const previous = pending.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    pending.set(key, current);

    try {
      return await current;
    } finally {
      if (pending.get(key) === current) {
        pending.delete(key);
      }
    }
  };
}

module.exports = { createKeyedLock };
