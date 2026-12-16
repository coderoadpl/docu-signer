import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runNodePostgresMigrations } from './migration-runner.js';

const databaseName = 'agentproofarch_mig_runner_test';
const baseDatabaseUrl =
  process.env['DATABASE_URL'] ??
  'postgresql://agentproofarch:agentproofarch@localhost:47542/agentproofarch';
const urlForDatabase = (name: string): string => {
  const url = new URL(baseDatabaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const adminUrl = urlForDatabase('postgres');
const databaseUrl = urlForDatabase(databaseName);
const roleName = `mig_runner_${randomUUID().replaceAll('-', '')}`;
const realMigrations = readMigrationFiles({ migrationsFolder: 'drizzle' });
const journalSchema = z.array(z.object({ id: z.number(), hash: z.string(), created_at: z.string() }));
const admin = new pg.Client({ connectionString: adminUrl });

let fixtureDir = '';
let fixtureMigrations: ReturnType<typeof readMigrationFiles> = [];

const withClient = async <T>(connectionString: string, operation: (client: pg.Client) => Promise<T>): Promise<T> => {
  const client = new pg.Client({ connectionString });
  client.on('error', () => undefined);
  try {
    await client.connect();
    return await operation(client);
  } finally {
    await client.end();
  }
};

const readJournal = async () => withClient(databaseUrl, async (client) =>
  journalSchema.parse((await client.query('SELECT id, hash, created_at FROM public.__drizzle_migrations ORDER BY id')).rows),
);

const runMigrations = async (migrationsFolder = fixtureDir, connectionString = databaseUrl) =>
  runNodePostgresMigrations({ connectionString, migrationsFolder });

const createFixtureFolder = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'docu-signer-mig-fixture-'));
  mkdirSync(join(root, 'meta'), { recursive: true });
  writeFileSync(
    join(root, '0000_init.sql'),
    'CREATE TABLE IF NOT EXISTS "sample_items" ("id" serial PRIMARY KEY, "label" text NOT NULL);\n',
  );
  writeFileSync(
    join(root, '0001_add_note.sql'),
    'ALTER TABLE "sample_items" ADD COLUMN IF NOT EXISTS "note" text;\n',
  );
  writeFileSync(
    join(root, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: [
        { idx: 0, version: '7', when: 1700000001000, tag: '0000_init', breakpoints: true },
        { idx: 1, version: '7', when: 1700000002000, tag: '0001_add_note', breakpoints: true },
      ],
    }),
  );
  return root;
};

beforeAll(async () => {
  fixtureDir = createFixtureFolder();
  fixtureMigrations = readMigrationFiles({ migrationsFolder: fixtureDir });
  admin.on('error', () => undefined);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${databaseName}`);
});

beforeEach(async () => {
  await withClient(databaseUrl, async (client) => {
    await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  });
});

afterAll(async () => {
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${pg.escapeIdentifier(roleName)}`);
  } finally {
    await admin.end();
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  }
});

describe('public migration journal on real Postgres', () => {
  it('applies all real migrations to a fresh database without creating any extra schema', async () => {
    await runMigrations('drizzle');
    expect((await readJournal()).map(({ hash, created_at }) => ({ hash, created_at }))).toEqual(
      realMigrations.map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) })),
    );
    await withClient(databaseUrl, async (client) => {
      expect(
        (
          await client.query(
            "SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%'",
          )
        ).rows,
      ).toEqual([]);
      expect((await client.query("SELECT to_regclass('public.documents') AS name")).rows).toEqual([{ name: 'documents' }]);
    });
  });

  it('leaves the journal unchanged when rerun', async () => {
    await runMigrations();
    const before = await readJournal();
    expect(before).toHaveLength(fixtureMigrations.length);
    await runMigrations();
    expect(await readJournal()).toEqual(before);
  });

  it('applies and reruns migrations as a restricted role that cannot create schemas', async () => {
    const password = randomUUID();
    await admin.query(`DROP ROLE IF EXISTS ${pg.escapeIdentifier(roleName)}`);
    await admin.query(`CREATE ROLE ${pg.escapeIdentifier(roleName)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${pg.escapeLiteral(password)}`);
    await admin.query(`REVOKE CREATE ON DATABASE ${databaseName} FROM PUBLIC`);
    await admin.query(`REVOKE CREATE ON DATABASE ${databaseName} FROM ${pg.escapeIdentifier(roleName)}`);
    await admin.query(`GRANT CONNECT ON DATABASE ${databaseName} TO ${pg.escapeIdentifier(roleName)}`);
    await withClient(databaseUrl, async (client) => {
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${pg.escapeIdentifier(roleName)}`);
    });
    const restrictedUrl = new URL(databaseUrl);
    restrictedUrl.username = roleName;
    restrictedUrl.password = password;
    await withClient(restrictedUrl.toString(), async (client) => {
      expect((await client.query("SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS allowed")).rows).toEqual([{ allowed: false }]);
      await expect(client.query('CREATE SCHEMA migration_forbidden')).rejects.toMatchObject({ code: '42501' });
    });
    await runMigrations(fixtureDir, restrictedUrl.toString());
    const before = await readJournal();
    expect(before).toHaveLength(fixtureMigrations.length);
    await runMigrations(fixtureDir, restrictedUrl.toString());
    expect(await readJournal()).toEqual(before);
    await withClient(databaseUrl, async (client) => {
      expect((await client.query("SELECT nspname FROM pg_namespace WHERE nspname = 'drizzle'")).rows).toEqual([]);
    });
  });

  it('copies a legacy Drizzle journal without duplicate migrations and synchronizes its sequence', async () => {
    await withClient(databaseUrl, async (client) => {
      await migrate(drizzle(client), { migrationsFolder: fixtureDir });
      const legacy = journalSchema.parse((await client.query('SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows);
      expect(legacy).toHaveLength(fixtureMigrations.length);
      await runMigrations();
      expect(await readJournal()).toEqual(legacy);
      const maximumId = Math.max(...legacy.map(({ id }) => id));
      expect((await client.query("SELECT nextval(pg_get_serial_sequence('public.__drizzle_migrations', 'id')) AS next")).rows).toEqual([{ next: String(maximumId + 1) }]);
      await runMigrations();
      expect(await readJournal()).toEqual(legacy);
    });
  });

  it('refuses an untracked non-empty database and rolls back journal creation without changing data', async () => {
    await withClient(databaseUrl, async (client) => {
      await client.query('CREATE TABLE public.existing_data (value text)');
      await client.query("INSERT INTO public.existing_data VALUES ('preserved')");
    });
    await expect(runMigrations()).rejects.toThrow('Refusing to run migration 0000 against an untracked non-empty database');
    await withClient(databaseUrl, async (client) => {
      expect((await client.query('SELECT value FROM public.existing_data')).rows).toEqual([{ value: 'preserved' }]);
      expect((await client.query("SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')")).rows).toEqual([{ relname: 'existing_data' }]);
    });
  });

  it('serializes concurrent fresh runs so migrations are applied exactly once', async () => {
    await Promise.all([runMigrations(), runMigrations()]);
    expect(await readJournal()).toHaveLength(fixtureMigrations.length);
  });
});
