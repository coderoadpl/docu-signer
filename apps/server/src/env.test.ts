import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_DATABASE_URL,
  databaseEnvSchema,
  deploySeedEnvSchema,
  observabilityEnvSchema,
  seedEnvSchema,
} from '#core/server/config.js';

import { DEV_ONLY_SECRET, loadEnv, parseEnv } from './env.js';

beforeEach(() => {
  vi.stubEnv('AUTH_RATE_LIMIT', undefined);
  vi.stubEnv('APP_BASE_URL', undefined);
  vi.stubEnv('NODE_ENV', undefined);
  vi.stubEnv('SECURE_COOKIES', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('loadEnv', () => {
  it('keeps the auth rate limiter on by default', () => {
    expect(loadEnv().AUTH_RATE_LIMIT).toBe(true);
  });

  it('turns the limiter off only on the explicit harness knob', () => {
    vi.stubEnv('AUTH_RATE_LIMIT', 'off');
    expect(loadEnv().AUTH_RATE_LIMIT).toBe(false);
  });

  it('defaults to the local base URL', () => {
    expect(loadEnv().APP_BASE_URL).toBe('http://localhost:47100');
  });

  it('uses an explicit APP_BASE_URL', () => {
    vi.stubEnv('APP_BASE_URL', 'https://docu-signer.example.test');
    expect(loadEnv().APP_BASE_URL).toBe('https://docu-signer.example.test');
  });

  it('parses SECURE_COOKIES as a boolean flag', () => {
    vi.stubEnv('SECURE_COOKIES', 'true');
    vi.stubEnv('BETTER_AUTH_SECRET', 'a-real-production-secret-value');
    expect(loadEnv().SECURE_COOKIES).toBe(true);
  });

  it('exposes the commit SHA when set, undefined otherwise', () => {
    expect(loadEnv().APP_COMMIT_SHA).toBeUndefined();
    vi.stubEnv('APP_COMMIT_SHA', 'deadbeef');
    expect(loadEnv().APP_COMMIT_SHA).toBe('deadbeef');
  });

  it('keeps sign-up enabled by default and parses the production switch', () => {
    expect(loadEnv().AUTH_DISABLE_SIGNUP).toBe(false);
    expect(
      parseEnv({ ...localDev(), AUTH_DISABLE_SIGNUP: 'true' }).success,
    ).toBe(true);
  });

  it('requires an absolute local storage path', () => {
    expect(parseEnv({ ...localDev(), STORAGE_DRIVER: 'local-fs' }).success).toBe(true);
    expect(
      parseEnv({
        ...localDev(),
        STORAGE_DRIVER: 'local-fs',
        STORAGE_LOCAL_PATH: 'relative/storage',
      }).success,
    ).toBe(false);
  });
});

const localDev = (): NodeJS.ProcessEnv => ({
  DB_DRIVER: 'node-postgres',
  BETTER_AUTH_SECRET: DEV_ONLY_SECRET,
});

const deployed = (): NodeJS.ProcessEnv => ({
  DB_DRIVER: 'node-postgres',
  SECURE_COOKIES: 'true',
  BETTER_AUTH_SECRET: 'a-real-production-secret-value',
});

describe('S3 runtime configuration', () => {
  const s3 = {
    STORAGE_DRIVER: 's3', S3_BUCKET: 'private-test', S3_REGION: 'us-east-1',
    S3_ACCESS_KEY_ID: 'test-key', S3_SECRET_ACCESS_KEY: 'test-secret',
  };

  it('requires all four S3 connection settings when selected', () => {
    const result = parseEnv({ ...localDev(), STORAGE_DRIVER: 's3' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0])).toEqual([
      'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY',
    ]);
  });

  it('defaults to virtual-hosted addressing and accepts a custom path-style endpoint', () => {
    expect(parseEnv({ ...localDev(), ...s3 })).toMatchObject({ success: true, data: { S3_FORCE_PATH_STYLE: false } });
    expect(parseEnv({ ...localDev(), ...s3, S3_ENDPOINT: 'https://storage.example.test', S3_FORCE_PATH_STYLE: 'true' }))
      .toMatchObject({ success: true, data: { S3_ENDPOINT: 'https://storage.example.test', S3_FORCE_PATH_STYLE: true } });
  });

  it('rejects invalid endpoints and non-boolean path-style flags', () => {
    expect(parseEnv({ ...localDev(), ...s3, S3_ENDPOINT: 's3://bucket' }).success).toBe(false);
    expect(parseEnv({ ...localDev(), ...s3, S3_FORCE_PATH_STYLE: 'yes' }).success).toBe(false);
  });

  it('treats empty optional S3 env strings as unset', () => {
    expect(
      parseEnv({
        ...localDev(),
        STORAGE_DRIVER: 'local-fs',
        S3_ENDPOINT: '',
        S3_FORCE_PATH_STYLE: '',
      }),
    ).toMatchObject({ success: true, data: { S3_ENDPOINT: undefined, S3_FORCE_PATH_STYLE: false } });
    expect(
      parseEnv({ ...localDev(), ...s3, S3_ENDPOINT: '', S3_FORCE_PATH_STYLE: '' }),
    ).toMatchObject({ success: true, data: { S3_ENDPOINT: undefined, S3_FORCE_PATH_STYLE: false } });
  });
});

describe('production env hardening (B2)', () => {
  it('accepts the dev-only defaults in local dev', () => {
    expect(parseEnv(localDev()).success).toBe(true);
  });

  it('accepts a fully hardened self-hosted deployment', () => {
    expect(parseEnv(deployed()).success).toBe(true);
  });

  describe('the dev-only BETTER_AUTH_SECRET sentinel', () => {
    it('is allowed in local dev', () => {
      expect(parseEnv({ ...localDev(), BETTER_AUTH_SECRET: DEV_ONLY_SECRET }).success).toBe(true);
    });

    it('is refused whenever SECURE_COOKIES is on (self-host prod)', () => {
      const result = parseEnv({
        DB_DRIVER: 'node-postgres',
        SECURE_COOKIES: 'true',
        BETTER_AUTH_SECRET: DEV_ONLY_SECRET,
      });
      expect(result.success).toBe(false);
    });

    it('is refused in a production container targeting a real domain even when SECURE_COOKIES is omitted', () => {
      const result = parseEnv({
        NODE_ENV: 'production',
        APP_BASE_DOMAIN: 'docu-signer.example.test',
        BETTER_AUTH_SECRET: DEV_ONLY_SECRET,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('SECURE_COOKIES=false', () => {
    it('is allowed in local dev', () => {
      expect(parseEnv({ ...localDev(), SECURE_COOKIES: 'false' }).success).toBe(true);
    });

    it('is allowed in a local container smoke targeting localhost over HTTP', () => {
      expect(
        parseEnv({
          NODE_ENV: 'production',
          APP_BASE_DOMAIN: 'localhost',
          APP_BASE_URL: 'http://127.0.0.1:47100',
          BETTER_AUTH_SECRET: 'ci-container-verify-secret-0123456789',
        }).success,
      ).toBe(true);
    });

    it('is refused in a production container targeting a non-local domain', () => {
      const result = parseEnv({
        NODE_ENV: 'production',
        APP_BASE_DOMAIN: 'docu-signer.example.test',
        SECURE_COOKIES: 'false',
        BETTER_AUTH_SECRET: 'a-real-production-secret-value',
      });
      expect(result.success).toBe(false);
    });

    it('is refused in a production container with an HTTPS APP_BASE_URL', () => {
      const result = parseEnv({
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://docu-signer.example.test',
        SECURE_COOKIES: 'false',
        BETTER_AUTH_SECRET: 'a-real-production-secret-value',
      });
      expect(result.success).toBe(false);
    });
  });

  it('accepts either supported database driver on self-hosted deployments', () => {
    expect(parseEnv({ ...deployed(), DB_DRIVER: 'neon-http' }).success).toBe(true);
    expect(parseEnv({ ...deployed(), DB_DRIVER: 'node-postgres' }).success).toBe(true);
  });
});

// The command-specific subsets (DECIDE F4): each entry point parses only the
// keys it needs, off the one shared config module, with the shared defaults.
describe('config subsets', () => {
  it('the database subset defaults the connection string and the driver', () => {
    const parsed = databaseEnvSchema.parse({});
    expect(parsed.DATABASE_URL).toBe(DEFAULT_DATABASE_URL);
    expect(parsed.DB_DRIVER).toBe('node-postgres');
  });

  it('the database subset takes an explicit driver', () => {
    expect(databaseEnvSchema.parse({ DB_DRIVER: 'neon-http' }).DB_DRIVER).toBe('neon-http');
  });

  it('the seed subset defaults the URL and the dev secret', () => {
    const parsed = seedEnvSchema.parse({});
    expect(parsed.DATABASE_URL).toBe(DEFAULT_DATABASE_URL);
    expect(parsed.BETTER_AUTH_SECRET).toBe(DEV_ONLY_SECRET);
  });

  it('the deploy seed subset accepts one complete bootstrap pair and refuses a partial pair', () => {
    expect(
      deploySeedEnvSchema.safeParse({
        SEED_ADMIN1_EMAIL: 'admin@example.com',
        SEED_ADMIN1_PASSWORD: 'password-1',
      }).success,
    ).toBe(true);
    expect(
      deploySeedEnvSchema.safeParse({ SEED_ADMIN1_EMAIL: 'admin@example.com' }).success,
    ).toBe(false);
  });

  it('rejects a seed admin password longer than sign-in accepts', () => {
    const parse = (length: number) =>
      deploySeedEnvSchema.safeParse({
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        SEED_ADMIN1_EMAIL: 'admin@example.com',
        SEED_ADMIN1_PASSWORD: 'x'.repeat(length),
      }).success;
    expect(parse(128)).toBe(true);
    expect(parse(129)).toBe(false);
  });

  it('the observability subset defaults the service name and leaves endpoints unset', () => {
    const parsed = observabilityEnvSchema.parse({});
    expect(parsed.OTEL_SERVICE_NAME).toBe('agentproofarch-server');
    expect(parsed.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(parsed.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
  });
});
