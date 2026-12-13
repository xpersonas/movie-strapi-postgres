'use strict';

/**
 * watchlist-entry controller
 *
 * One watchlist entry per user per movie, owned by the logged-in user.
 * See src/utils/owned-movie-entry.js.
 */

const { createCoreController } = require('@strapi/strapi').factories;
const { ownedMovieEntryActions } = require('../../../utils/owned-movie-entry');

module.exports = createCoreController(
  'api::watchlist-entry.watchlist-entry',
  ownedMovieEntryActions('api::watchlist-entry.watchlist-entry')
);
