-- Repair ratings data (December 2026)
--
-- Fixes data left behind by two bugs that are fixed in the rating controller
-- and lifecycles:
--
--   1. Ratings that lost their link to the movie/season they rate. Re-rating
--      an item re-published the movie/season (rating aggregates were written
--      with strapi.documents().update()), which on Strapi 5.8 dropped the
--      ratings' links to it.
--   2. Duplicate ratings (same user, same item). Partly caused by (1): once a
--      rating had lost its link the UI showed the item as unrated, so it got
--      rated again; partly by the client-only "already rated?" check.
--
-- Then it recomputes every movie/season/book's average_rating/total_ratings.
--
-- Works whether or not draft rows exist for movies/seasons (Strapi 5.8 keeps
-- a draft and a published row per document; newer versions keep one).
--
-- DRY RUN BY DEFAULT: the script ends with ROLLBACK. Read the output, then
-- change the last line to COMMIT and run it again.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/repair-ratings-2026-12.sql

\set ON_ERROR_STOP on
BEGIN;

-- ---------------------------------------------------------------------------
-- 1a. Re-link orphaned movie ratings, matching on imdb_id.
--     Only when exactly one movie document has that imdb_id.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE orphan_ratings ON COMMIT DROP AS
SELECT r.id AS rating_id, r.imdb_id
FROM ratings r
WHERE NOT EXISTS (SELECT 1 FROM ratings_movie_lnk  x WHERE x.rating_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM ratings_season_lnk x WHERE x.rating_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM ratings_book_lnk   x WHERE x.rating_id = r.id);

\echo '== Orphaned ratings found'
SELECT o.rating_id, o.imdb_id,
       (SELECT string_agg(DISTINCT m.title, ' / ') FROM movies m WHERE m.imdb_id = o.imdb_id) AS movie
FROM orphan_ratings o ORDER BY o.rating_id;

WITH targets AS (
  SELECT o.rating_id, m.id AS movie_id
  FROM orphan_ratings o
  JOIN movies m ON m.imdb_id = o.imdb_id
  WHERE (SELECT count(DISTINCT m2.document_id) FROM movies m2 WHERE m2.imdb_id = o.imdb_id) = 1
)
INSERT INTO ratings_movie_lnk (rating_id, movie_id, rating_ord)
SELECT t.rating_id, t.movie_id,
       coalesce((SELECT max(x.rating_ord) FROM ratings_movie_lnk x WHERE x.movie_id = t.movie_id), 0)
         + row_number() OVER (PARTITION BY t.movie_id ORDER BY t.rating_id)
FROM targets t;

-- ---------------------------------------------------------------------------
-- 1b. Rating 2200 is a TV season rating (show imdb tt1405406, TMDB 18165).
--     It was made between the user's Season 4 and Season 6 ratings, so it is
--     Season 5 (tmdb_season_key 18165-S5).
-- ---------------------------------------------------------------------------
INSERT INTO ratings_season_lnk (rating_id, season_id, rating_ord)
SELECT 2200, s.id,
       coalesce((SELECT max(x.rating_ord) FROM ratings_season_lnk x WHERE x.season_id = s.id), 0) + 1
FROM seasons s
WHERE s.tmdb_season_key = '18165-S5'
  AND EXISTS (SELECT 1 FROM orphan_ratings o WHERE o.rating_id = 2200);

\echo '== Still orphaned after re-linking (should be none)'
SELECT o.rating_id, o.imdb_id
FROM orphan_ratings o
WHERE NOT EXISTS (SELECT 1 FROM ratings_movie_lnk  x WHERE x.rating_id = o.rating_id)
  AND NOT EXISTS (SELECT 1 FROM ratings_season_lnk x WHERE x.rating_id = o.rating_id)
  AND NOT EXISTS (SELECT 1 FROM ratings_book_lnk   x WHERE x.rating_id = o.rating_id);

-- ---------------------------------------------------------------------------
-- 2. Remove duplicates: one rating per (user, item document).
--    Keep the oldest rating (preserves the original "rated on" date) but give
--    it the score / guilty_pleasure of the newest one (the latest intent).
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE rating_targets ON COMMIT DROP AS
SELECT DISTINCT r.id AS rating_id, ul.user_id, t.kind, t.document_id
FROM ratings r
JOIN ratings_users_permissions_user_lnk ul ON ul.rating_id = r.id
JOIN (
  SELECT ml.rating_id, 'movie'  AS kind, m.document_id FROM ratings_movie_lnk  ml JOIN movies  m ON m.id = ml.movie_id
  UNION ALL
  SELECT sl.rating_id, 'season' AS kind, s.document_id FROM ratings_season_lnk sl JOIN seasons s ON s.id = sl.season_id
  UNION ALL
  SELECT bl.rating_id, 'book'   AS kind, b.document_id FROM ratings_book_lnk   bl JOIN books   b ON b.id = bl.book_id
) t ON t.rating_id = r.id;

CREATE TEMP TABLE duplicate_groups ON COMMIT DROP AS
SELECT user_id, kind, document_id,
       min(rating_id) AS keep_id,
       max(rating_id) AS newest_id,
       array_agg(rating_id ORDER BY rating_id) AS rating_ids
FROM rating_targets
GROUP BY user_id, kind, document_id
HAVING count(*) > 1;

\echo '== Duplicate groups (keep_id is kept, the rest are deleted)'
SELECT g.*, (SELECT array_agg(r.score ORDER BY r.id) FROM ratings r WHERE r.id = ANY (g.rating_ids)) AS scores
FROM duplicate_groups g ORDER BY keep_id;

UPDATE ratings keep
SET score = newest.score,
    guilty_pleasure = newest.guilty_pleasure,
    updated_at = greatest(keep.updated_at, newest.updated_at)
FROM duplicate_groups g
JOIN ratings newest ON newest.id = g.newest_id
WHERE keep.id = g.keep_id;

-- Link rows go with them (ON DELETE CASCADE).
DELETE FROM ratings r
USING duplicate_groups g
WHERE r.id = ANY (g.rating_ids) AND r.id <> g.keep_id;

-- ---------------------------------------------------------------------------
-- 3. Recompute aggregates over distinct (item document, rating) pairs: on
--    Strapi 5.8 a rating can link to the item's draft row, its published row,
--    or both, and must only be counted once.
--    Rows are only touched when the count or the 1-decimal average differs;
--    the report lists published rows only.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE movie_agg ON COMMIT DROP AS
SELECT d.document_id,
       round(avg(r.score)::numeric, 1) AS average_rating,
       count(*) AS total_ratings
FROM (
  SELECT DISTINCT m.document_id, ml.rating_id
  FROM movies m
  JOIN ratings_movie_lnk ml ON ml.movie_id = m.id
) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

\echo '== Movies whose aggregates change'
SELECT m.id, m.title, m.average_rating AS old_avg, m.total_ratings AS old_total,
       coalesce(a.average_rating, 0) AS new_avg, coalesce(a.total_ratings, 0) AS new_total
FROM movies m LEFT JOIN movie_agg a ON a.document_id = m.document_id
WHERE m.published_at IS NOT NULL
  AND (coalesce(m.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(m.average_rating, 0), 1) <> coalesce(a.average_rating, 0))
ORDER BY m.title;

UPDATE movies m
SET average_rating = coalesce(a.average_rating, 0),
    total_ratings  = coalesce(a.total_ratings, 0)
FROM movies m2 LEFT JOIN movie_agg a ON a.document_id = m2.document_id
WHERE m.id = m2.id
  AND (coalesce(m.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(m.average_rating, 0), 1) <> coalesce(a.average_rating, 0));

CREATE TEMP TABLE season_agg ON COMMIT DROP AS
SELECT d.document_id,
       round(avg(r.score)::numeric, 1) AS average_rating,
       count(*) AS total_ratings
FROM (
  SELECT DISTINCT s.document_id, sl.rating_id
  FROM seasons s
  JOIN ratings_season_lnk sl ON sl.season_id = s.id
) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

\echo '== Seasons whose aggregates change'
SELECT s.id, s.tmdb_season_key, s.average_rating AS old_avg, s.total_ratings AS old_total,
       coalesce(a.average_rating, 0) AS new_avg, coalesce(a.total_ratings, 0) AS new_total
FROM seasons s LEFT JOIN season_agg a ON a.document_id = s.document_id
WHERE s.published_at IS NOT NULL
  AND (coalesce(s.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(s.average_rating, 0), 1) <> coalesce(a.average_rating, 0))
ORDER BY s.tmdb_season_key;

UPDATE seasons s
SET average_rating = coalesce(a.average_rating, 0),
    total_ratings  = coalesce(a.total_ratings, 0)
FROM seasons s2 LEFT JOIN season_agg a ON a.document_id = s2.document_id
WHERE s.id = s2.id
  AND (coalesce(s.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(s.average_rating, 0), 1) <> coalesce(a.average_rating, 0));

CREATE TEMP TABLE book_agg ON COMMIT DROP AS
SELECT d.document_id,
       round(avg(r.score)::numeric, 1) AS average_rating,
       count(*) AS total_ratings
FROM (
  SELECT DISTINCT b.document_id, bl.rating_id
  FROM books b
  JOIN ratings_book_lnk bl ON bl.book_id = b.id
) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

\echo '== Books whose aggregates change'
SELECT b.id, b.title, b.average_rating AS old_avg, b.total_ratings AS old_total,
       coalesce(a.average_rating, 0) AS new_avg, coalesce(a.total_ratings, 0) AS new_total
FROM books b LEFT JOIN book_agg a ON a.document_id = b.document_id
WHERE b.published_at IS NOT NULL
  AND (coalesce(b.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(b.average_rating, 0), 1) <> coalesce(a.average_rating, 0))
ORDER BY b.title;

UPDATE books b
SET average_rating = coalesce(a.average_rating, 0),
    total_ratings  = coalesce(a.total_ratings, 0)
FROM books b2 LEFT JOIN book_agg a ON a.document_id = b2.document_id
WHERE b.id = b2.id
  AND (coalesce(b.total_ratings, 0) <> coalesce(a.total_ratings, 0)
    OR round(coalesce(b.average_rating, 0), 1) <> coalesce(a.average_rating, 0));

-- ---------------------------------------------------------------------------
-- Final checks: both should return 0.
-- ---------------------------------------------------------------------------
\echo '== Final check: ratings with no item, ratings with no user'
SELECT
  (SELECT count(*) FROM ratings r
    WHERE NOT EXISTS (SELECT 1 FROM ratings_movie_lnk  x WHERE x.rating_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM ratings_season_lnk x WHERE x.rating_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM ratings_book_lnk   x WHERE x.rating_id = r.id)) AS no_item,
  (SELECT count(*) FROM ratings r
    WHERE NOT EXISTS (SELECT 1 FROM ratings_users_permissions_user_lnk x WHERE x.rating_id = r.id)) AS no_user;

-- Change to COMMIT once the output above looks right.
ROLLBACK;
