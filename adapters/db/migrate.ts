import { neon } from '@neondatabase/serverless';
import { drizzle as drizzleNeonHttp } from 'drizzle-orm/neon-http';
import { migrate as migrateNeonHttp } from 'drizzle-orm/neon-http/migrator';

import { databaseEnvSchema } from '#core/server/config.js';

import { runNodePostgresMigrations } from './migration-runner.js';

const { DATABASE_URL: connectionString, DB_DRIVER: driver } = databaseEnvSchema.parse(process.env);

if (driver === 'neon-http') {
  await migrateNeonHttp(drizzleNeonHttp(neon(connectionString)), { migrationsFolder: 'drizzle' });
} else {
  await runNodePostgresMigrations({ connectionString, migrationsFolder: 'drizzle' });
}
console.log('Migrations applied');
