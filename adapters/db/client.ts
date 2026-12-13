import { neon } from '@neondatabase/serverless';
import { drizzle as drizzleNeonHttp } from 'drizzle-orm/neon-http';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';

import * as schema from './schema.js';

export type DbDriver = 'node-postgres' | 'neon-http';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface StandaloneDb {
  readonly db: Db;
  readonly close: () => Promise<void>;
}

export const NODE_POSTGRES_POOL_OPTIONS = {
  max: 5,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 15_000,
} as const;

export const createDb = (driver: DbDriver, connectionString: string): Db =>
  createStandaloneDb(driver, connectionString).db;

export const createStandaloneDb = (
  driver: DbDriver,
  connectionString: string,
): StandaloneDb => {
  switch (driver) {
    case 'neon-http':
      return {
        db: drizzleNeonHttp(neon(connectionString), { schema }),
        close: () => Promise.resolve(),
      };
    case 'node-postgres': {
      const pool = new pg.Pool({ connectionString, ...NODE_POSTGRES_POOL_OPTIONS });
      pool.on('error', (error: Error) => {
        process.stderr.write(`Postgres pool lost an idle connection: ${error.message}\n`);
      });
      return {
        db: drizzleNodePg(pool, { schema }),
        close: () => pool.end(),
      };
    }
  }
};
