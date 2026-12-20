import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "album" ADD COLUMN IF NOT EXISTS "isLocked" boolean NOT NULL DEFAULT false;`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DELETE FROM "album" WHERE "isLocked" = true;`.execute(db);
  await sql`ALTER TABLE "album" DROP COLUMN IF EXISTS "isLocked";`.execute(db);
}
