import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDb, createStandaloneDb, NODE_POSTGRES_POOL_OPTIONS } from './client.js';

const pools = vi.hoisted(() => ({
  created: vi.fn(),
  end: vi.fn<() => Promise<void>>(),
}));

vi.mock('pg', () => ({
  default: {
    Pool: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        pools.created(options, this);
      }

      end = pools.end;
    },
  },
}));

const url = 'postgresql://user:password@localhost/app_test';

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('Postgres client lifecycle', () => {
  it.each([createDb, createStandaloneDb])('configures a small pool and handles idle socket errors (%#)', (create) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    create('node-postgres', url);

    expect(NODE_POSTGRES_POOL_OPTIONS).toEqual({
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
    });
    expect(pools.created).toHaveBeenCalledWith({
      connectionString: url,
      ...NODE_POSTGRES_POOL_OPTIONS,
    }, expect.any(EventEmitter));
    const pool: unknown = pools.created.mock.calls[0]?.[1];
    expect(pool).toBeInstanceOf(EventEmitter);
    if (!(pool instanceof EventEmitter)) throw new Error('Pool was not created');
    expect(() => pool.emit('error', new Error('idle socket disconnected'))).not.toThrow();
    expect(stderr).toHaveBeenCalledWith(
      'Postgres pool lost an idle connection: idle socket disconnected\n',
    );
  });

  it('ends the Node pool on close', async () => {
    pools.end.mockResolvedValue(undefined);
    await createStandaloneDb('node-postgres', url).close();
    expect(pools.end).toHaveBeenCalledOnce();
  });

  it('does not open a Node pool for neon-http', async () => {
    await createStandaloneDb('neon-http', url).close();
    expect(pools.created).not.toHaveBeenCalled();
    expect(pools.end).not.toHaveBeenCalled();
  });
});
