-- Backfill last_review_date (December 2026)
--
-- last_review_date now means "createdAt of the newest rating" (so backdated
-- random-pick ratings don't count as recent), and the homepage's "Latest
-- Review" sort uses it. Older rows hold the time the aggregate last ran, or
-- nothing (34 movies and every season had none), so recompute them all.
--
-- DRY RUN BY DEFAULT: ends with ROLLBACK. Change the last line to COMMIT.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/backfill-last-review-date-2026-12.sql

\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE newest_movie ON COMMIT DROP AS
SELECT d.document_id, max(r.created_at) AS newest
FROM (SELECT DISTINCT m.document_id, ml.rating_id
      FROM movies m JOIN ratings_movie_lnk ml ON ml.movie_id = m.id) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

CREATE TEMP TABLE newest_season ON COMMIT DROP AS
SELECT d.document_id, max(r.created_at) AS newest
FROM (SELECT DISTINCT s.document_id, sl.rating_id
      FROM seasons s JOIN ratings_season_lnk sl ON sl.season_id = s.id) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

CREATE TEMP TABLE newest_book ON COMMIT DROP AS
SELECT d.document_id, max(r.created_at) AS newest
FROM (SELECT DISTINCT b.document_id, bl.rating_id
      FROM books b JOIN ratings_book_lnk bl ON bl.book_id = b.id) d
JOIN ratings r ON r.id = d.rating_id AND r.published_at IS NOT NULL
GROUP BY d.document_id;

\echo '== Rows that change (movies / seasons / books)'
SELECT
  (SELECT count(*) FROM movies  m JOIN newest_movie  n USING (document_id) WHERE m.last_review_date IS DISTINCT FROM n.newest) AS movies,
  (SELECT count(*) FROM seasons s JOIN newest_season n USING (document_id) WHERE s.last_review_date IS DISTINCT FROM n.newest) AS seasons,
  (SELECT count(*) FROM books   b JOIN newest_book   n USING (document_id) WHERE b.last_review_date IS DISTINCT FROM n.newest) AS books;

UPDATE movies m  SET last_review_date = n.newest FROM newest_movie  n WHERE n.document_id = m.document_id AND m.last_review_date IS DISTINCT FROM n.newest;
UPDATE seasons s SET last_review_date = n.newest FROM newest_season n WHERE n.document_id = s.document_id AND s.last_review_date IS DISTINCT FROM n.newest;
UPDATE books b   SET last_review_date = n.newest FROM newest_book   n WHERE n.document_id = b.document_id AND b.last_review_date IS DISTINCT FROM n.newest;

\echo '== Homepage "Latest Review" top 8 after backfill'
SELECT title, last_review_date FROM movies ORDER BY last_review_date DESC NULLS LAST LIMIT 8;

\echo '== Movies still without last_review_date (should be 0)'
SELECT count(*) FROM movies WHERE last_review_date IS NULL;

-- Change to COMMIT once the output above looks right.
ROLLBACK;
