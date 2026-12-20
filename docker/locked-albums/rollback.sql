BEGIN;
DELETE FROM "album" WHERE "isLocked" = true;
ALTER TABLE "album" DROP COLUMN IF EXISTS "isLocked";
DELETE FROM "kysely_migrations" WHERE "name" = '1797600000000-AddAlbumIsLocked';
COMMIT;
