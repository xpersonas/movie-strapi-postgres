'use strict';

/**
 * goat controller
 *
 * One GOAT entry per user per movie, owned by the logged-in user, appended
 * to the end of their list server-side. See src/utils/owned-movie-entry.js.
 */

const { createCoreController } = require('@strapi/strapi').factories;
const { ownedMovieEntryActions } = require('../../../utils/owned-movie-entry');

module.exports = createCoreController(
  'api::goat.goat',
  ownedMovieEntryActions('api::goat.goat', { ordered: true })
);
