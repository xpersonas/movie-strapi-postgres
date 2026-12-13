'use strict';

/**
 * Helpers for reading relation values out of a rating payload.
 *
 * Strapi accepts relations in several shapes (a documentId string, a numeric
 * id, `{ documentId }`, `{ id }`, `{ set: [...] }`, `{ connect: [...],
 * disconnect: [...] }`, or an array), and the shape changes again between the
 * REST payload and what reaches the database lifecycles. These helpers
 * normalise all of them.
 */

const RATING_TARGETS = {
  movie: 'api::movie.movie',
  season: 'api::season.season',
  book: 'api::book.book'
};

/**
 * Describe what a payload value does to a relation.
 *
 * @returns {'set'|'clear'|'unchanged'}
 *   set:       the relation will point at something
 *   clear:     the relation will be emptied
 *   unchanged: the payload does not touch the relation
 */
function relationIntent(value) {
  if (value === undefined) return 'unchanged';
  if (value === null || value === '') return 'clear';
  if (typeof value === 'string' || typeof value === 'number') return 'set';
  if (Array.isArray(value)) return value.length > 0 ? 'set' : 'clear';

  if (typeof value === 'object') {
    if (Array.isArray(value.set)) return value.set.length > 0 ? 'set' : 'clear';
    if (Array.isArray(value.connect) && value.connect.length > 0) return 'set';
    if (Array.isArray(value.disconnect) && value.disconnect.length > 0) return 'clear';
    if (value.id != null || value.documentId != null) return 'set';
    return 'unchanged';
  }

  return 'unchanged';
}

/**
 * Pull a single id/documentId out of a relation payload value.
 *
 * @returns {{ id: number } | { documentId: string } | null}
 */
function extractRelationRef(value) {
  let ref = value;

  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    if (Array.isArray(ref.set)) ref = ref.set;
    else if (Array.isArray(ref.connect)) ref = ref.connect;
  }

  if (Array.isArray(ref)) {
    if (ref.length !== 1) return null;
    ref = ref[0];
  }

  if (ref && typeof ref === 'object') {
    if (ref.documentId) return { documentId: String(ref.documentId) };
    ref = ref.id;
  }

  if (ref === null || ref === undefined || ref === '') return null;

  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
    return { id: Number(ref) };
  }

  return { documentId: String(ref) };
}

/**
 * Return the names of the target relations (movie/season/book) a payload sets.
 */
function targetsSetIn(data = {}) {
  return Object.keys(RATING_TARGETS).filter((field) => relationIntent(data[field]) === 'set');
}

module.exports = {
  RATING_TARGETS,
  relationIntent,
  extractRelationRef,
  targetsSetIn
};
