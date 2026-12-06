-- -- Reclaim free space after large imports/deletes.
-- --
-- -- VACUUM rewrites the database file in place and drops the freelist pages that
-- -- deleting/updating rows leaves behind. Run by Scraper/reclaim-db-space.js
-- -- (`npm run db:reclaim`), which skips it when the freelist is already empty.
--
-- VACUUM cannot run inside a transaction, so it is the only statement here.
VACUUM;
