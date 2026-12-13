import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type CloseCallback = (error?: Error) => void;

interface StaticContext {
  header: (name: string, value: string) => void;
}

interface StaticOptions {
  root?: string;
  path?: string;
  onFound?: (path: string, context: StaticContext) => void;
}

interface EntryEnv {
  PORT: number;
  INTERNAL_PORT: number | undefined;
  WEB_DIST_DIR: string;
}

const h = vi.hoisted(() => {
  const env: EntryEnv = {
    PORT: 47100,
    INTERNAL_PORT: undefined,
    WEB_DIST_DIR: '/web-dist',
  };
  const app = { fetch: vi.fn(), get: vi.fn(), use: vi.fn() };
  const internalApp = { fetch: vi.fn() };
  return {
    env,
    app,
    internalApp,
    buildApp: vi.fn(() => app),
    buildInternalApp: vi.fn(() => internalApp),
    createDeps: vi.fn<() => { marker: string; close?: () => Promise<void> }>(),
    closeDb: vi.fn<() => Promise<void>>(),
    flush: vi.fn<() => Promise<void>>(),
    publicClose: vi.fn<(callback: CloseCallback) => void>(),
    internalClose: vi.fn<(callback: CloseCallback) => void>(),
    on: vi.fn<(signal: NodeJS.Signals, listener: () => void) => void>(),
    exit: vi.fn(),
    loadEnv: vi.fn(() => env),
    serve: vi.fn(),
    serveStatic: vi.fn<(options: StaticOptions) => StaticOptions>((options) => options),
    startServerObservability: vi.fn<() => (() => Promise<void>) | undefined>(),
    warnIfDistStale: vi.fn(),
  };
});

vi.mock('node:process', () => ({
  default: { cwd: () => '/repo', on: h.on, exit: h.exit },
}));
vi.mock('@hono/node-server', () => ({ serve: h.serve }));
vi.mock('@hono/node-server/serve-static', () => ({ serveStatic: h.serveStatic }));
vi.mock('./app.js', () => ({ buildApp: h.buildApp }));
vi.mock('./composition.js', () => ({ createDeps: h.createDeps }));
vi.mock('./dist-freshness.js', () => ({ warnIfDistStale: h.warnIfDistStale }));
vi.mock('./env.js', () => ({ loadEnv: h.loadEnv }));
vi.mock('./internal-app.js', () => ({ buildInternalApp: h.buildInternalApp }));
vi.mock('./observability.js', () => ({
  startServerObservability: h.startServerObservability,
}));

const importEntry = () => import('./entry.node.js');

const signal = (name: NodeJS.Signals): void => {
  const listener = h.on.mock.calls.find(([registered]) => registered === name)?.[1];
  if (!listener) throw new Error(`Missing ${name} handler`);
  listener();
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  h.createDeps.mockReturnValue({ marker: 'deps' });
  h.startServerObservability.mockReturnValue(undefined);
  h.closeDb.mockReset().mockResolvedValue(undefined);
  h.flush.mockReset().mockResolvedValue(undefined);
  h.publicClose.mockReset().mockImplementation((callback) => callback());
  h.internalClose.mockReset().mockImplementation((callback) => callback());
  h.serve.mockReset().mockImplementation(({ port }: { port: number }) => ({
    close: port === h.env.PORT ? h.publicClose : h.internalClose,
  }));
  h.env.PORT = 47100;
  h.env.INTERNAL_PORT = undefined;
  h.env.WEB_DIST_DIR = '/web-dist';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('entry.node composition', () => {
  it('registers immutable asset caching and revalidating SPA fallback', async () => {
    await importEntry();

    expect(h.serveStatic).toHaveBeenCalledTimes(2);
    expect(h.app.use).toHaveBeenCalledWith('*', h.serveStatic.mock.results[0]?.value);
    expect(h.app.get).toHaveBeenCalledWith('*', h.serveStatic.mock.results[1]?.value);

    const assetHeaders = vi.fn();
    h.serveStatic.mock.calls[0]?.[0].onFound?.('/assets/app-123.js', {
      header: assetHeaders,
    });
    expect(assetHeaders).toHaveBeenCalledWith(
      'cache-control',
      'public, max-age=31536000, immutable',
    );

    const indexHeaders = vi.fn();
    h.serveStatic.mock.calls[1]?.[0].onFound?.('/web-dist/index.html', {
      header: indexHeaders,
    });
    expect(indexHeaders).toHaveBeenCalledWith(
      'cache-control',
      'public, max-age=0, must-revalidate',
    );
    expect(h.serveStatic.mock.calls[1]?.[0].path).toBe('/web-dist/index.html');
  });

  it('starts only the public listener when INTERNAL_PORT is absent', async () => {
    await importEntry();

    expect(h.serve).toHaveBeenCalledTimes(1);
    expect(h.serve).toHaveBeenCalledWith(
      { fetch: h.app.fetch, port: 47100, hostname: '0.0.0.0' },
      expect.any(Function),
    );
    expect(h.buildInternalApp).not.toHaveBeenCalled();
  });

  it('starts the internal listener when INTERNAL_PORT is configured', async () => {
    h.env.INTERNAL_PORT = 47101;

    await importEntry();

    expect(h.serve).toHaveBeenCalledTimes(2);
    expect(h.buildInternalApp).toHaveBeenCalledWith({ marker: 'deps' });
    expect(h.serve).toHaveBeenNthCalledWith(
      2,
      { fetch: h.internalApp.fetch, port: 47101, hostname: '0.0.0.0' },
      expect.any(Function),
    );
  });

  it('propagates public-listener startup failures', async () => {
    h.serve.mockImplementationOnce(() => {
      throw new Error('port unavailable');
    });

    await expect(importEntry()).rejects.toThrow('port unavailable');
    expect(h.buildInternalApp).not.toHaveBeenCalled();
  });
});

describe('entry.node shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.createDeps.mockReturnValue({ marker: 'deps', close: h.closeDb });
    h.startServerObservability.mockReturnValue(h.flush);
  });

  it('drains both listeners before closing the database and flushing, once across signals', async () => {
    h.env.INTERNAL_PORT = 47101;
    await importEntry();
    h.publicClose.mockImplementation(() => {});
    h.internalClose.mockImplementation(() => {});

    signal('SIGTERM');
    signal('SIGINT');
    signal('SIGTERM');
    expect(h.publicClose).toHaveBeenCalledOnce();
    expect(h.internalClose).toHaveBeenCalledOnce();
    h.publicClose.mock.calls[0]?.[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.closeDb).not.toHaveBeenCalled();
    h.internalClose.mock.calls[0]?.[0]();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.closeDb).toHaveBeenCalledOnce();
    expect(h.closeDb).toHaveBeenCalledBefore(h.flush);
    expect(h.flush).toHaveBeenCalledOnce();
    expect(h.flush).toHaveBeenCalledBefore(h.exit);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles SIGINT without optional hooks or an internal listener', async () => {
    h.createDeps.mockReturnValue({ marker: 'deps' });
    h.startServerObservability.mockReturnValue(undefined);
    await importEntry();
    signal('SIGINT');
    await vi.advanceTimersByTimeAsync(0);

    expect(h.publicClose).toHaveBeenCalledOnce();
    expect(h.internalClose).not.toHaveBeenCalled();
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('attempts cleanup and exits nonzero when the HTTP drain times out', async () => {
    h.publicClose.mockImplementation(() => {});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await importEntry();
    signal('SIGTERM');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(h.closeDb).toHaveBeenCalledOnce();
    expect(h.flush).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('Graceful shutdown failed:', new Error('HTTP drain timed out'));
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('attempts remaining cleanup after listener and database close failures', async () => {
    h.publicClose.mockImplementation((callback) => callback(new Error('listener failure')));
    h.closeDb.mockRejectedValue(new Error('database close failure'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await importEntry();
    signal('SIGTERM');
    await vi.advanceTimersByTimeAsync(0);

    expect(h.closeDb).toHaveBeenCalledOnce();
    expect(h.flush).toHaveBeenCalledOnce();
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits nonzero when cleanup hangs past the shutdown deadline', async () => {
    h.flush.mockImplementation(() => new Promise(() => {}));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await importEntry();
    signal('SIGTERM');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(log).toHaveBeenCalledWith('Graceful shutdown timed out');
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
