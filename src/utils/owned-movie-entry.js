'use strict';

/**
 * Controller overrides for "a user's list entry for a movie" content types
 * (GOAT list, watchlist).
 *
 * - create: the entry always belongs to the logged-in user, must point at an
 *   existing movie, and if the user already has an entry for that movie the
 *   existing one is returned instead of adding a duplicate. With `ordered`,
 *   the server appends it to the end of the user's list (max order + 1), so
 *   the browser doesn't have to download the whole list first.
 * - update/delete: only the owner may change an entry; owner and movie can't
 *   be reassigned.
 * - reorder (with `ordered`): set the order of the user's whole list in one
 *   request and one transaction.
 */

const { extractRelationRef } = require('../api/rating/utils/relations');
const { createKeyedLock } = require('./keyed-lock');

const MOVIE_UID = 'api::movie.movie';
const OWNER_FIELD = 'users_permissions_user';
const MAX_REORDER = 500;

function ownedMovieEntryActions(uid, { ordered = false } = {}) {
  const withLock = createKeyedLock();

  return ({ strapi }) => {
    async function findOwnedEntry(ctx) {
      const user = ctx.state.user;
      if (!user) {
        ctx.unauthorized('You must be logged in');
        return null;
      }

      const entry = await strapi.db.query(uid).findOne({
        where: { documentId: ctx.params.id },
        select: ['id', 'documentId'],
        populate: { [OWNER_FIELD]: { select: ['id'] } }
      });

      if (!entry) {
        ctx.notFound('Entry not found');
        return null;
      }

      if (entry[OWNER_FIELD]?.id !== user.id) {
        ctx.forbidden('You can only change your own entries');
        return null;
      }

      return entry;
    }

    // Method syntax matters: Strapi sets this object's prototype to the core
    // controller, which is what `super.create()` etc. resolve against.
    const actions = {
      async create(ctx) {
        const user = ctx.state.user;
        if (!user) {
          return ctx.unauthorized('You must be logged in');
        }

        const data = ctx.request.body?.data;
        if (!data || typeof data !== 'object') {
          return ctx.badRequest('Missing "data" payload');
        }

        const ref = extractRelationRef(data.movie);
        const movie = ref
          ? await strapi.db.query(MOVIE_UID).findOne({ where: ref, select: ['id', 'documentId'] })
          : null;

        if (!movie) {
          return ctx.badRequest('The movie does not exist');
        }

        // Lock per user: covers both the duplicate check and, for ordered
        // lists, handing out the next order number.
        return withLock(String(user.id), async () => {
          const existing = await strapi.db.query(uid).findOne({
            where: {
              [OWNER_FIELD]: { id: user.id },
              movie: { documentId: movie.documentId }
            },
            select: ['id', 'documentId'],
            orderBy: { id: 'asc' }
          });

          if (existing) {
            ctx.params = { ...ctx.params, id: existing.documentId };
            return super.findOne(ctx);
          }

          const cleanData = { movie: movie.documentId, [OWNER_FIELD]: user.id };

          if (ordered) {
            const [last] = await strapi.db.query(uid).findMany({
              where: { [OWNER_FIELD]: { id: user.id } },
              select: ['id', 'order'],
              orderBy: [{ order: 'desc' }, { id: 'desc' }],
              limit: 1
            });
            cleanData.order = (last?.order ?? 0) + 1;
          }

          ctx.request.body = { ...ctx.request.body, data: cleanData };
          return super.create(ctx);
        });
      },

      async update(ctx) {
        const entry = await findOwnedEntry(ctx);
        if (!entry) return;

        const data = ctx.request.body?.data;
        if (data && typeof data === 'object') {
          const cleanData = { ...data };
          delete cleanData[OWNER_FIELD];
          delete cleanData.movie;
          ctx.request.body = { ...ctx.request.body, data: cleanData };
        }

        return super.update(ctx);
      },

      async delete(ctx) {
        const entry = await findOwnedEntry(ctx);
        if (!entry) return;

        return super.delete(ctx);
      }
    };

    if (ordered) {
      /**
       * POST /<plural>/reorder  { "documentIds": ["...", "..."] }
       * The listed entries get order 1..n. Entries the user owns but didn't
       * list keep their relative order after them; others' entries are ignored.
       */
      actions.reorder = async function reorder(ctx) {
        const user = ctx.state.user;
        if (!user) {
          return ctx.unauthorized('You must be logged in');
        }

        const documentIds = ctx.request.body?.documentIds;
        if (
          !Array.isArray(documentIds) ||
          documentIds.length > MAX_REORDER ||
          !documentIds.every((id) => typeof id === 'string' && id.length > 0)
        ) {
          return ctx.badRequest(`"documentIds" must be an array of up to ${MAX_REORDER} ids`);
        }

        return withLock(String(user.id), async () => {
          const owned = await strapi.db.query(uid).findMany({
            where: { [OWNER_FIELD]: { id: user.id } },
            select: ['id', 'documentId', 'order'],
            orderBy: [{ order: 'asc' }, { id: 'asc' }]
          });

          const byDocumentId = new Map(owned.map((entry) => [entry.documentId, entry]));
          const listed = [...new Set(documentIds)].filter((id) => byDocumentId.has(id));
          const listedSet = new Set(listed);
          const finalOrder = [
            ...listed.map((id) => byDocumentId.get(id)),
            ...owned.filter((entry) => !listedSet.has(entry.documentId))
          ];

          let updated = 0;
          await strapi.db.transaction(async () => {
            for (const [index, entry] of finalOrder.entries()) {
              const order = index + 1;
              if (entry.order !== order) {
                await strapi.db.query(uid).update({ where: { id: entry.id }, data: { order } });
                updated += 1;
              }
            }
          });

          ctx.body = { data: { total: finalOrder.length, updated } };
        });
      };
    }

    return actions;
  };
}

module.exports = { ownedMovieEntryActions };
