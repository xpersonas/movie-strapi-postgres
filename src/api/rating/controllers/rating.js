'use strict';

/**
 * rating controller
 *
 * The server is the source of truth for "one rating per user per item":
 *
 * - create: the rating always belongs to the logged-in user (the payload's
 *   users_permissions_user is ignored), must reference exactly one existing
 *   movie/season/book, and if the user has already rated that item the
 *   existing rating is updated instead of a second one being created.
 * - update/delete: only the rating's owner may change it, and the owner and
 *   rated item cannot be reassigned.
 */

const { createCoreController } = require('@strapi/strapi').factories;
const { RATING_TARGETS, extractRelationRef, targetsSetIn } = require('../utils/relations');

const RATING_UID = 'api::rating.rating';
const TARGET_FIELDS = Object.keys(RATING_TARGETS);
const OWNERSHIP_FIELDS = ['users_permissions_user', ...TARGET_FIELDS];

// Serialises create requests for the same user + item so a double click or
// two open tabs cannot both pass the "already rated?" check and both insert.
const pendingCreates = new Map();

async function withLock(key, fn) {
  const previous = pendingCreates.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  pendingCreates.set(key, current);

  try {
    return await current;
  } finally {
    if (pendingCreates.get(key) === current) {
      pendingCreates.delete(key);
    }
  }
}

module.exports = createCoreController(RATING_UID, ({ strapi }) => ({
  async create(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in to rate');
    }

    const data = ctx.request.body?.data;
    if (!data || typeof data !== 'object') {
      return ctx.badRequest('Missing "data" payload');
    }

    const targets = targetsSetIn(data);
    if (targets.length !== 1) {
      return ctx.badRequest('Rating must reference exactly one of movie, season, or book');
    }

    const [targetField] = targets;
    const ref = extractRelationRef(data[targetField]);
    const target = ref
      ? await strapi.db.query(RATING_TARGETS[targetField]).findOne({
          where: ref,
          select: ['id', 'documentId']
        })
      : null;

    if (!target) {
      return ctx.badRequest(`The ${targetField} being rated does not exist`);
    }

    // Normalise the payload: one target (by documentId), owner = current user.
    const cleanData = { ...data };
    for (const field of TARGET_FIELDS) {
      delete cleanData[field];
    }
    cleanData[targetField] = target.documentId;
    cleanData.users_permissions_user = user.id;
    ctx.request.body = { ...ctx.request.body, data: cleanData };

    const lockKey = `${user.id}:${targetField}:${target.documentId}`;

    return withLock(lockKey, async () => {
      const existing = await strapi.db.query(RATING_UID).findOne({
        where: {
          users_permissions_user: { id: user.id },
          [targetField]: { documentId: target.documentId }
        },
        select: ['id', 'documentId'],
        orderBy: { id: 'asc' }
      });

      if (!existing) {
        return super.create(ctx);
      }

      // Already rated: update that rating instead of adding a duplicate.
      strapi.log.info(
        `Rating create for user ${user.id} on ${targetField} ${target.documentId} ` +
          `matched existing rating ${existing.documentId}; updating instead`
      );

      const updateData = { ...cleanData };
      for (const field of OWNERSHIP_FIELDS) {
        delete updateData[field];
      }
      // Re-rating should never move the original rating date.
      delete updateData.random_pick;
      delete updateData.publishedAt;

      ctx.params = { ...ctx.params, id: existing.documentId };
      ctx.request.body = { ...ctx.request.body, data: updateData };
      return super.update(ctx);
    });
  },

  async update(ctx) {
    const rating = await findOwnedRating(strapi, ctx);
    if (!rating) return;

    const data = ctx.request.body?.data;
    if (data && typeof data === 'object') {
      const cleanData = { ...data };
      for (const field of OWNERSHIP_FIELDS) {
        delete cleanData[field];
      }
      ctx.request.body = { ...ctx.request.body, data: cleanData };
    }

    return super.update(ctx);
  },

  async delete(ctx) {
    const rating = await findOwnedRating(strapi, ctx);
    if (!rating) return;

    return super.delete(ctx);
  }
}));

/**
 * Load the rating named by ctx.params.id and make sure the current user owns
 * it. Sets the error response and returns null when they do not.
 */
async function findOwnedRating(strapi, ctx) {
  const user = ctx.state.user;
  if (!user) {
    ctx.unauthorized('You must be logged in');
    return null;
  }

  const rating = await strapi.db.query(RATING_UID).findOne({
    where: { documentId: ctx.params.id },
    select: ['id', 'documentId'],
    populate: { users_permissions_user: { select: ['id'] } }
  });

  if (!rating) {
    ctx.notFound('Rating not found');
    return null;
  }

  if (rating.users_permissions_user?.id !== user.id) {
    ctx.forbidden('You can only change your own ratings');
    return null;
  }

  return rating;
}
