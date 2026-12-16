import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';
import { z } from 'zod';

const journalLocationsSchema = z.object({ current: z.boolean(), legacy: z.boolean() });
const databaseStateSchema = z.object({ empty: z.boolean(), populated: z.boolean() });
const latestMigrationSchema = z.object({ created_at: z.union([z.string(), z.number(), z.null()]) });

export const runNodePostgresMigrations = async ({
  connectionString,
  migrationsFolder,
}: {
  connectionString: string;
  migrationsFolder: string;
}): Promise<void> => {
  const migrations = readMigrationFiles({ migrationsFolder });
  const client = new pg.Client({ connectionString });
  client.on('error', () => undefined);

  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('docu-signer:migrations', 0))");
      const locations = journalLocationsSchema.parse((await client.query(`
        SELECT
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = '__drizzle_migrations' AND c.relkind IN ('r', 'p')
          ) AS current,
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'drizzle' AND c.relname = '__drizzle_migrations' AND c.relkind IN ('r', 'p')
          ) AS legacy
      `)).rows[0]);

      if (!locations.current) {
        await client.query('CREATE TABLE public.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)');
        if (locations.legacy) {
          await client.query(`
            INSERT INTO public.__drizzle_migrations (id, hash, created_at)
            SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id
          `);
          await client.query(`
            SELECT setval(
              pg_get_serial_sequence('public.__drizzle_migrations', 'id'),
              COALESCE((SELECT max(id) FROM public.__drizzle_migrations), 1),
              (SELECT count(*) > 0 FROM public.__drizzle_migrations)
            )
          `);
        }
      }

      const state = databaseStateSchema.parse((await client.query(`
        SELECT
          NOT EXISTS (SELECT 1 FROM public.__drizzle_migrations) AS empty,
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> '__drizzle_migrations'
          ) AS populated
      `)).rows[0]);
      if (state.empty && state.populated) {
        throw new Error('Refusing to run migration 0000 against an untracked non-empty database: public contains tables but public.__drizzle_migrations is empty. Restore the migration journal before retrying.');
      }

      const [last] = z.array(latestMigrationSchema).parse((await client.query(
        'SELECT created_at FROM public.__drizzle_migrations ORDER BY created_at DESC LIMIT 1',
      )).rows);
      for (const migration of migrations) {
        if (last === undefined || Number(last.created_at) < migration.folderMillis) {
          for (const statement of migration.sql) {
            await client.query(statement);
          }
          await client.query('INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [migration.hash, migration.folderMillis]);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
};
