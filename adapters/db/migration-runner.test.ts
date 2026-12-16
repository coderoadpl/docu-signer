import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runNodePostgresMigrations } from './migration-runner.js';

const mocks = vi.hoisted(() => ({
  created: vi.fn(),
  connect: vi.fn<() => Promise<void>>(),
  end: vi.fn<() => Promise<void>>(),
  query: vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(),
  read: vi.fn(),
}));

vi.mock('pg', () => ({
  default: {
    Client: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        mocks.created(options, this);
      }

      connect = mocks.connect;
      query = mocks.query;
      end = mocks.end;
    },
  },
}));
vi.mock('drizzle-orm/migrator', () => ({ readMigrationFiles: mocks.read }));

const options = { connectionString: 'postgresql://test@localhost/test', migrationsFolder: 'drizzle' };
const migrations = [
  { sql: ['CREATE TABLE first_table (id int)', 'SELECT 1'], folderMillis: 100, hash: 'first', bps: true },
  { sql: ['ALTER TABLE first_table ADD COLUMN value text'], folderMillis: 200, hash: 'second', bps: true },
];

const configureDatabase = ({
  current = false,
  legacy = false,
  empty = true,
  populated = false,
  latest = [],
}: {
  current?: boolean;
  legacy?: boolean;
  empty?: boolean;
  populated?: boolean;
  latest?: unknown[];
} = {}): void => {
  mocks.query.mockImplementation((sql) => {
    if (sql.includes('AS current')) return Promise.resolve({ rows: [{ current, legacy }] });
    if (sql.includes('AS empty')) return Promise.resolve({ rows: [{ empty, populated }] });
    if (sql.startsWith('SELECT created_at')) return Promise.resolve({ rows: latest });
    return Promise.resolve({ rows: [] });
  });
};

const statements = (): string[] => mocks.query.mock.calls.map(([sql]) => sql);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.read.mockReturnValue(migrations);
  mocks.connect.mockResolvedValue(undefined);
  mocks.end.mockResolvedValue(undefined);
  configureDatabase();
});

afterEach(() => {
  expect(statements().join('\n')).not.toMatch(/CREATE SCHEMA/i);
});

describe('Node Postgres migration runner', () => {
  it('applies every statement and journals migrations under a transaction-scoped lock', async () => {
    await runNodePostgresMigrations(options);

    expect(mocks.read).toHaveBeenCalledWith({ migrationsFolder: 'drizzle' });
    expect(mocks.created).toHaveBeenCalledWith({ connectionString: options.connectionString }, expect.any(EventEmitter));
    const client: unknown = mocks.created.mock.calls[0]?.[1];
    if (!(client instanceof EventEmitter)) throw new Error('Client was not created');
    expect(() => client.emit('error', new Error('socket lost'))).not.toThrow();
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(statements().slice(0, 2)).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      "SELECT pg_advisory_xact_lock(hashtextextended('docu-signer:migrations', 0))",
    ]);
    expect(statements()[3]).toBe('CREATE TABLE public.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    expect(statements().slice(6)).toEqual([
      ...migrations[0]?.sql ?? [],
      'INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      ...migrations[1]?.sql ?? [],
      'INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      'COMMIT',
    ]);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('VALUES ($1, $2)'), ['first', 100]);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('VALUES ($1, $2)'), ['second', 200]);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('does not reapply migrations or recopy legacy rows when the current journal exists', async () => {
    configureDatabase({ current: true, legacy: true, empty: false, populated: true, latest: [{ created_at: '200' }] });
    await runNodePostgresMigrations(options);
    expect(statements().join('\n')).not.toMatch(/CREATE TABLE|INSERT INTO|setval/);
    expect(statements().at(-1)).toBe('COMMIT');
  });

  it('applies only migrations newer than the latest journal timestamp', async () => {
    configureDatabase({ current: true, empty: false, populated: true, latest: [{ created_at: 100 }] });
    await runNodePostgresMigrations(options);
    expect(statements()).not.toContain('CREATE TABLE first_table (id int)');
    expect(statements()).toContain('ALTER TABLE first_table ADD COLUMN value text');
  });

  it('copies a legacy journal in id order and synchronizes its serial sequence before new migrations', async () => {
    configureDatabase({ legacy: true, empty: false, populated: true, latest: [{ created_at: '100' }] });
    await runNodePostgresMigrations(options);
    expect(statements()[4]).toContain('SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id');
    expect(statements()[5]).toContain("pg_get_serial_sequence('public.__drizzle_migrations', 'id')");
    expect(statements()[5]).toContain('COALESCE((SELECT max(id) FROM public.__drizzle_migrations), 1)');
    expect(statements()[5]).toContain('(SELECT count(*) > 0 FROM public.__drizzle_migrations)');
    expect(statements()).not.toContain('CREATE TABLE first_table (id int)');
    expect(statements()).toContain('ALTER TABLE first_table ADD COLUMN value text');
  });

  it.each([false, true])('refuses an untracked populated public schema (journal exists: %s)', async (current) => {
    configureDatabase({ current, populated: true });
    await expect(runNodePostgresMigrations(options)).rejects.toThrow('Refusing to run migration 0000 against an untracked non-empty database');
    expect(statements()).not.toContain('CREATE TABLE first_table (id int)');
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(statements()).not.toContain('COMMIT');
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('rolls back and closes the client when a migration fails', async () => {
    const failure = new Error('invalid migration SQL');
    const query = mocks.query.getMockImplementation();
    mocks.query.mockImplementation((sql, values) => {
      if (sql === 'SELECT 1') return Promise.reject(failure);
      if (!query) throw new Error('Missing mock query');
      return query(sql, values);
    });
    await expect(runNodePostgresMigrations(options)).rejects.toBe(failure);
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(statements()).not.toContain('COMMIT');
    expect(statements().join('\n')).not.toContain('INSERT INTO public.__drizzle_migrations');
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('preserves the original migration error when rollback fails on a dropped connection', async () => {
    const failure = new Error('connection terminated mid-migration');
    const query = mocks.query.getMockImplementation();
    mocks.query.mockImplementation((sql, values) => {
      if (sql === 'SELECT 1') return Promise.reject(failure);
      if (sql === 'ROLLBACK') return Promise.reject(new Error('client closed'));
      if (!query) throw new Error('Missing mock query');
      return query(sql, values);
    });
    await expect(runNodePostgresMigrations(options)).rejects.toBe(failure);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes the client when connecting fails without attempting a transaction', async () => {
    mocks.connect.mockRejectedValue(new Error('connection refused'));
    await expect(runNodePostgresMigrations(options)).rejects.toThrow('connection refused');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('does not connect when migration files cannot be read', async () => {
    mocks.read.mockImplementation(() => { throw new Error('missing journal file'); });
    await expect(runNodePostgresMigrations(options)).rejects.toThrow('missing journal file');
    expect(mocks.created).not.toHaveBeenCalled();
  });
});
