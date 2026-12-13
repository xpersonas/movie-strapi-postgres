'use strict';

/**
 * POST /api/goats/reorder  { "documentIds": [...] }
 * Saves the order of the user's whole GOAT list in one request.
 */
module.exports = {
  routes: [
    {
      method: 'POST',
      path: '/goats/reorder',
      handler: 'goat.reorder'
    }
  ]
};
