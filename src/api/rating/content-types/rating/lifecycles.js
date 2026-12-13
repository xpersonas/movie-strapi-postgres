const { errors } = require('@strapi/utils');
const { relationIntent, targetsSetIn } = require('../../utils/relations');

const aggregatingMovies = new Set();
const aggregatingSeasons = new Set();
const aggregatingBooks = new Set();

// Ratings made from the random movie generator are backdated so they sort
// behind ratings for movies that were deliberately searched out.
const RANDOM_PICK_BACKDATE_YEARS = 5;

module.exports = {
  async beforeCreate(event) {
    const data = event.params.data || {};
    validateRatingReference(data);

    if (relationIntent(data.users_permissions_user) !== 'set') {
      throw new errors.ValidationError('Rating must belong to a user');
    }

    backdateRandomPick(event.params.data);
  },

  async beforeUpdate(event) {
    const { where = {}, data = {} } = event.params;
    const { id } = where;

    if (!id) {
      throw new Error('Rating update requires an ID');
    }

    const existingRating = await strapi.db.query('api::rating.rating').findOne({
      where: { id },
      select: ['id'],
      populate: {
        movie: { select: ['id'] },
        season: { select: ['id'] },
        book: { select: ['id'] },
        users_permissions_user: { select: ['id'] }
      }
    });

    if (!existingRating) {
      throw new Error(`Rating ${id} not found`);
    }

    event.state = event.state || {};
    event.state.previousRelation = {
      movieId: existingRating.movie?.id ?? null,
      seasonId: existingRating.season?.id ?? null,
      bookId: existingRating.book?.id ?? null
    };

    // Work out what the relations will look like after this update: fields the
    // payload doesn't touch keep their current value.
    const resolve = (field) =>
      relationIntent(data[field]) === 'unchanged' ? existingRating[field] : data[field];

    validateRatingReference({
      movie: resolve('movie'),
      season: resolve('season'),
      book: resolve('book')
    });

    if (relationIntent(resolve('users_permissions_user')) !== 'set') {
      throw new errors.ValidationError('Rating must belong to a user');
    }
  },

  async afterCreate(event) {
    await processRatingEvent(event);
    await backdateMovieAddedByRandomPick(event);
  },

  async afterUpdate(event) {
    // Aggregates only depend on the score and what is being rated; skip the
    // recompute for edits like toggling guilty_pleasure. (publishedAt is not
    // a signal: Strapi stamps it on every update since ratings have
    // draft & publish off.)
    const data = event.params?.data || {};
    const affectsAggregates = ['score', 'movie', 'season', 'book'].some((field) =>
      Object.prototype.hasOwnProperty.call(data, field)
    );

    if (affectsAggregates) {
      await processRatingEvent(event);
    }
  },

  async beforeDelete(event) {
    try {
      const { id } = event.params.where;
      if (!id) {
        return;
      }

      const rating = await strapi.db.query('api::rating.rating').findOne({
        where: { id },
        populate: { movie: true, season: true, book: true }
      });

      if (!rating) {
        return;
      }

      if (rating.movie?.id) {
        await updateMovieRatings(rating.movie.id, id);
      }

      if (rating.season?.id) {
        await updateSeasonRatings(rating.season.id, id);
      }

      if (rating.book?.id) {
        await updateBookRatings(rating.book.id, id);
      }
    } catch (error) {
      strapi.log.error('Error in rating beforeDelete:', error);
    }
  }
};

/**
 * Validate that a rating references exactly one rateable entity.
 *
 * Must stay synchronous: an async version called without `await` turns the
 * throw into an unhandled promise rejection, which skips the check and
 * crashes the Node process.
 */
function validateRatingReference(data) {
  if (targetsSetIn(data).length !== 1) {
    throw new errors.ValidationError('Rating must reference exactly one of movie, season, or book');
  }
}

/**
 * Push createdAt/updatedAt back for ratings made from a random pick
 */
function backdateRandomPick(data) {
  if (!data?.random_pick) {
    return;
  }

  const backdated = new Date();
  backdated.setFullYear(backdated.getFullYear() - RANDOM_PICK_BACKDATE_YEARS);
  data.createdAt = backdated;
  data.updatedAt = backdated;
}

/**
 * A random-pick rating is backdated so it doesn't show as a recent rating.
 * If that rating is also what first added the movie to the site, backdate
 * the movie too: otherwise it would top the homepage's "Newest" movies.
 * Only touches a movie created in the last 15 minutes whose only rating is
 * this one, i.e. one this rating flow just created.
 */
async function backdateMovieAddedByRandomPick(event) {
  try {
    const result = event.result;
    if (!result?.random_pick || !result.id) {
      return;
    }

    const rating = await strapi.db.query('api::rating.rating').findOne({
      where: { id: result.id },
      select: ['id', 'createdAt'],
      populate: { movie: { select: ['id', 'documentId', 'createdAt'] } }
    });
    const movie = rating?.movie;
    if (!movie?.documentId || !rating.createdAt) {
      return;
    }

    const movieAgeMs = Date.now() - new Date(movie.createdAt).getTime();
    if (movieAgeMs > 15 * 60 * 1000) {
      return;
    }

    const ratingsOnMovie = await strapi.db.query('api::rating.rating').count({
      where: { movie: { documentId: movie.documentId } }
    });
    if (ratingsOnMovie !== 1) {
      return;
    }

    await strapi.db.query('api::movie.movie').updateMany({
      where: { documentId: movie.documentId },
      data: { createdAt: rating.createdAt, updatedAt: rating.createdAt }
    });
  } catch (error) {
    strapi.log.error('Failed to backdate movie added by a random pick', error);
  }
}

/**
 * Process a rating event and update the associated movie/season/book aggregates
 */
async function processRatingEvent(event) {
  try {
    const ratingId = event.result?.id;
    if (!ratingId) {
      return;
    }

    const rating = await strapi.db.query('api::rating.rating').findOne({
      where: { id: ratingId },
      populate: { movie: true, season: true, book: true }
    });

    if (!rating) {
      return;
    }

    const previousMovieId = event.state?.previousRelation?.movieId ?? null;
    const previousSeasonId = event.state?.previousRelation?.seasonId ?? null;
    const previousBookId = event.state?.previousRelation?.bookId ?? null;
    const currentMovieId = rating.movie?.id ?? null;
    const currentSeasonId = rating.season?.id ?? null;
    const currentBookId = rating.book?.id ?? null;

    if (currentMovieId) {
      await updateMovieRatings(currentMovieId);
    }
    if (previousMovieId && previousMovieId !== currentMovieId) {
      await updateMovieRatings(previousMovieId);
    }

    if (currentSeasonId) {
      await updateSeasonRatings(currentSeasonId);
    }
    if (previousSeasonId && previousSeasonId !== currentSeasonId) {
      await updateSeasonRatings(previousSeasonId);
    }

    if (currentBookId) {
      await updateBookRatings(currentBookId);
    }
    if (previousBookId && previousBookId !== currentBookId) {
      await updateBookRatings(previousBookId);
    }
  } catch (error) {
    strapi.log.error('Error processing rating event:', error);
  }
}

/**
 * Compute the {count, average, last review date} of a relation column's
 * ratings, optionally excluding one rating.
 *
 * last_review_date is the newest rating's createdAt, so random-pick ratings
 * (which are backdated) don't make an item look recently reviewed.
 */
async function computeAggregate(relationColumn, relationId, excludeRatingId) {
  const queryWhere = {
    publishedAt: { $notNull: true },
    [relationColumn]: relationId
  };

  if (excludeRatingId) {
    queryWhere.id = { $ne: excludeRatingId };
  }

  // Select the id as well as the score: filtering through a relation makes
  // Strapi issue SELECT DISTINCT, so selecting only `score` would collapse
  // different ratings that happen to share a score into one row.
  const ratings = await strapi.db.query('api::rating.rating').findMany({
    select: ['id', 'score', 'createdAt'],
    where: queryWhere
  });

  const count = ratings.length;
  const totalScore = ratings.reduce((sum, r) => sum + r.score, 0);
  const average_rating = count > 0 ? parseFloat((totalScore / count).toFixed(1)) : 0;
  const newest = ratings.reduce((max, r) => {
    const time = r.createdAt ? new Date(r.createdAt).getTime() : 0;
    return time > max ? time : max;
  }, 0);
  const last_review_date = newest > 0 ? new Date(newest).toISOString() : null;

  return { average_rating, count, last_review_date };
}

/**
 * Update rating averages for a specific movie
 * @param {number|string} movieId - The ID of the movie to update
 * @param {number|string|null} excludeRatingId - Optional ID of a rating to exclude (for beforeDelete)
 */
async function updateMovieRatings(movieId, excludeRatingId = null) {
  if (!movieId) return;

  if (aggregatingMovies.has(movieId)) {
    return;
  }
  aggregatingMovies.add(movieId);

  try {
    const { average_rating, count, last_review_date } = await computeAggregate('movie', movieId, excludeRatingId);

    const movie = await strapi.db.query('api::movie.movie').findOne({
      where: { id: movieId },
      select: ['documentId']
    });

    if (!movie?.documentId) {
      strapi.log.error(`Could not find movie or documentId for movie ${movieId}`);
      return;
    }

    // Write the aggregate straight onto every row of the document. Going
    // through strapi.documents().update() re-publishes the entry (deleting and
    // re-creating its published row), which is slower and has been dropping
    // ratings' links to the item.
    await strapi.db.query('api::movie.movie').updateMany({
      where: { documentId: movie.documentId },
      data: {
        average_rating,
        total_ratings: count,
        last_review_date
      }
    });
  } catch (error) {
    strapi.log.error(`Failed to update movie ${movieId} ratings`, error);
  } finally {
    aggregatingMovies.delete(movieId);
  }
}

/**
 * Update rating averages for a specific season
 * @param {number|string} seasonId - The ID of the season to update
 * @param {number|string|null} excludeRatingId - Optional ID of a rating to exclude (for beforeDelete)
 */
async function updateSeasonRatings(seasonId, excludeRatingId = null) {
  if (!seasonId) return;

  if (aggregatingSeasons.has(seasonId)) {
    return;
  }
  aggregatingSeasons.add(seasonId);

  try {
    const { average_rating, count, last_review_date } = await computeAggregate('season', seasonId, excludeRatingId);

    const season = await strapi.db.query('api::season.season').findOne({
      where: { id: seasonId },
      select: ['documentId']
    });

    if (!season?.documentId) {
      strapi.log.error(`Could not find season or documentId for season ${seasonId}`);
      return;
    }

    // Write the aggregate straight onto every row of the document. Going
    // through strapi.documents().update() re-publishes the entry (deleting and
    // re-creating its published row), which is slower and has been dropping
    // ratings' links to the item.
    await strapi.db.query('api::season.season').updateMany({
      where: { documentId: season.documentId },
      data: {
        average_rating,
        total_ratings: count,
        last_review_date
      }
    });
  } catch (error) {
    strapi.log.error(`Failed to update season ${seasonId} ratings`, error);
  } finally {
    aggregatingSeasons.delete(seasonId);
  }
}

/**
 * Update rating averages for a specific book
 * @param {number|string} bookId - The ID of the book to update
 * @param {number|string|null} excludeRatingId - Optional ID of a rating to exclude (for beforeDelete)
 */
async function updateBookRatings(bookId, excludeRatingId = null) {
  if (!bookId) return;

  if (aggregatingBooks.has(bookId)) {
    return;
  }
  aggregatingBooks.add(bookId);

  try {
    const { average_rating, count, last_review_date } = await computeAggregate('book', bookId, excludeRatingId);

    const book = await strapi.db.query('api::book.book').findOne({
      where: { id: bookId },
      select: ['documentId']
    });

    if (!book?.documentId) {
      strapi.log.error(`Could not find book or documentId for book ${bookId}`);
      return;
    }

    // Write the aggregate straight onto every row of the document. Going
    // through strapi.documents().update() re-publishes the entry (deleting and
    // re-creating its published row), which is slower and has been dropping
    // ratings' links to the item.
    await strapi.db.query('api::book.book').updateMany({
      where: { documentId: book.documentId },
      data: {
        average_rating,
        total_ratings: count,
        last_review_date
      }
    });
  } catch (error) {
    strapi.log.error(`Failed to update book ${bookId} ratings`, error);
  } finally {
    aggregatingBooks.delete(bookId);
  }
}
