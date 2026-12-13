import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { createS3BackupStorage, createS3Storage } from '#adapters/storage/s3.js';
import { createVercelBlobBackupStorage, createVercelBlobStorage } from '#adapters/storage/vercel-blob.js';
import { ok, type AppError, type Result } from '#core/domain/index.js';
import { readS3StorageSettings, s3StorageEnvSchema } from '#core/server/config.js';
import type { BackupBlobPage, BackupStoragePort, StoragePort } from '#core/server/index.js';

import { manifestItemSchema, safeBlobPath } from './backup-logic.js';

const blobEnvSchema = z.object({ BLOB_READ_WRITE_TOKEN: z.string().min(1) });

const unwrap = <T>(result: Result<T, AppError>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const readBytes = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

interface MigrationObject {
  pathname: string;
  sizeBytes: number;
  read: () => Promise<{ bytes: Uint8Array; contentType: string }>;
}

const listedObjects = async function* (storage: BackupStoragePort): AsyncGenerator<MigrationObject> {
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  do {
    const page: BackupBlobPage = unwrap(await storage.listPage(cursor));
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (seenCursors.has(cursor)) throw new Error('Storage pagination cursor repeated');
      seenCursors.add(cursor);
    }
    for (const { pathname, sizeBytes, etag } of page.items) {
      yield {
        pathname,
        sizeBytes,
        read: async () => {
          const object = unwrap(await storage.getStream(pathname));
          if (!object) throw new Error(`Source object disappeared: ${JSON.stringify(pathname)}`);
          if (object.pathname !== pathname || object.sizeBytes !== sizeBytes || object.etag !== etag) {
            await object.stream.cancel();
            throw new Error(`Source object changed since listing: ${JSON.stringify(pathname)}`);
          }
          return { bytes: await readBytes(object.stream), contentType: object.contentType };
        },
      };
    }
  } while (cursor !== null);
};

const readArchiveFile = async (path: string): Promise<Buffer> => {
  if ((await realpath(path)) !== path || !(await stat(path)).isFile()) {
    throw new Error(`Not a regular archive file at ${JSON.stringify(path)}`);
  }
  return readFile(path);
};

const archivedObjects = async (dir: string): Promise<readonly MigrationObject[]> => {
  const root = await realpath(dir);
  const manifest = z.array(manifestItemSchema).parse(
    JSON.parse((await readArchiveFile(join(root, 'blobs-manifest.json'))).toString('utf8')),
  );
  const seenPaths = new Set<string>();
  return manifest.map(({ pathname, sizeBytes, sha256: expectedHash, contentType }) => {
    if (seenPaths.has(pathname)) throw new Error(`Duplicate archive pathname: ${JSON.stringify(pathname)}`);
    seenPaths.add(pathname);
    const path = join(root, 'blobs', ...safeBlobPath(pathname));
    return {
      pathname,
      sizeBytes,
      read: async () => {
        const bytes = await readArchiveFile(path);
        if (bytes.length !== sizeBytes || sha256(bytes) !== expectedHash) {
          throw new Error(`Archive object failed checksum verification: ${JSON.stringify(pathname)}`);
        }
        return { bytes, contentType };
      },
    };
  });
};

interface CopyOptions {
  dryRun: boolean;
  verifyExisting: boolean;
}

type MigrationTarget = Pick<StoragePort, 'get' | 'head' | 'put'>;

const assertReadback = async (target: MigrationTarget, pathname: string, bytes: Uint8Array) => {
  const readback = unwrap(await target.get(pathname));
  if (readback?.length !== bytes.length || sha256(readback) !== sha256(bytes)) {
    throw new Error(`Target byte length or SHA-256 mismatch: ${JSON.stringify(pathname)}`);
  }
};

const copyObjects = async (
  source: AsyncIterable<MigrationObject> | Iterable<MigrationObject>,
  target: MigrationTarget,
  { dryRun, verifyExisting }: CopyOptions,
  stats = { scanned: 0, skipped: 0, planned: 0, plannedBytes: 0, copied: 0 },
) => {
  const seenPaths = new Set<string>();
  for await (const { pathname, sizeBytes, read } of source) {
    if (seenPaths.has(pathname)) throw new Error(`Duplicate source pathname: ${JSON.stringify(pathname)}`);
    seenPaths.add(pathname);
    stats.scanned += 1;
    const existing = unwrap(await target.head(pathname));
    if (existing?.sizeBytes === sizeBytes) {
      if (verifyExisting) {
        const { bytes, contentType } = await read();
        if (bytes.length !== sizeBytes || existing.contentType !== contentType) {
          throw new Error(`Source size or target content type mismatch: ${JSON.stringify(pathname)}`);
        }
        await assertReadback(target, pathname, bytes);
      }
      stats.skipped += 1;
      continue;
    }
    stats.planned += 1;
    stats.plannedBytes += sizeBytes;
    if (dryRun) continue;
    const { bytes, contentType } = await read();
    if (bytes.length !== sizeBytes) throw new Error(`Source byte length mismatch: ${JSON.stringify(pathname)}`);
    unwrap(await target.put(pathname, bytes, contentType));
    await assertReadback(target, pathname, bytes);
    stats.copied += 1;
  }
  return stats;
};

const parseMigrationOptions = (args: readonly string[]) => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      direction: { type: 'string', default: 'blob-to-s3' },
      'from-backup-dir': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'verify-existing': { type: 'boolean', default: false },
    },
  });
  const direction = z.enum(['blob-to-s3', 's3-to-blob']).parse(values.direction);
  const backupDir = z.string().min(1).optional().parse(values['from-backup-dir']);
  if (backupDir !== undefined && direction === 's3-to-blob') {
    throw new Error('--from-backup-dir is only valid for blob-to-s3');
  }
  return { direction, backupDir, dryRun: values['dry-run'], verifyExisting: values['verify-existing'] };
};

export const runMigration = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stats = { scanned: 0, skipped: 0, planned: 0, plannedBytes: 0, copied: 0 },
) => {
  const options = parseMigrationOptions(args);
  const config = readS3StorageSettings(s3StorageEnvSchema.parse(env));
  if (options.backupDir !== undefined) {
    return copyObjects(await archivedObjects(options.backupDir), createS3Storage(config), options, stats);
  }
  const { BLOB_READ_WRITE_TOKEN: token } = blobEnvSchema.parse(env);
  const blobBackup = createVercelBlobBackupStorage(token);
  if (options.direction === 'blob-to-s3') {
    return copyObjects(listedObjects(blobBackup), createS3Storage(config), options, stats);
  }
  const blobTarget = createVercelBlobStorage(token);
  const uncachedTarget: MigrationTarget = {
    head: blobTarget.head,
    put: blobTarget.put,
    get: async (pathname) => {
      const object = unwrap(await blobBackup.getStream(pathname));
      return ok(object === null ? null : await readBytes(object.stream));
    },
  };
  return copyObjects(listedObjects(createS3BackupStorage(config)), uncachedTarget, options, stats);
};

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const progress = { scanned: 0, skipped: 0, planned: 0, plannedBytes: 0, copied: 0 };
  void runMigration(process.argv.slice(2), process.env, progress).then((stats) => {
    process.stdout.write(`${JSON.stringify(stats)}\n`);
  }).catch((cause: unknown) => {
    process.stderr.write(`Storage migration failed after ${JSON.stringify(progress)}: ${String(cause)}\n`);
    process.exitCode = 1;
  });
}
