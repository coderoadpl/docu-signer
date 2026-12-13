import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { err, internal, ok } from '#core/domain/index.js';
import type { BackupBlobInventoryItem, BackupStoragePort, StoragePort } from '#core/server/index.js';

import { runMigration } from './migrate-blobs-to-s3.js';

const factories = vi.hoisted(() => ({
  createS3BackupStorage: vi.fn(),
  createS3Storage: vi.fn(),
  createVercelBlobBackupStorage: vi.fn(),
  createVercelBlobStorage: vi.fn(),
}));
vi.mock('#adapters/storage/s3.js', () => ({
  createS3BackupStorage: factories.createS3BackupStorage, createS3Storage: factories.createS3Storage,
}));
vi.mock('#adapters/storage/vercel-blob.js', () => ({
  createVercelBlobBackupStorage: factories.createVercelBlobBackupStorage,
  createVercelBlobStorage: factories.createVercelBlobStorage,
}));

const s3Env = {
  S3_BUCKET: 'test-bucket', S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: 'test-key', S3_SECRET_ACCESS_KEY: 'test-secret',
};
const env = { ...s3Env, BLOB_READ_WRITE_TOKEN: 'blob-test' };
const pathname = 'tenant/files/Dokument ze spacją.pdf';
const contentType = 'application/pdf';
const bytes = Uint8Array.of(3, 5, 6);
const item = { pathname, sizeBytes: bytes.length, etag: 'etag' };
const asStream = (body: Uint8Array) => new Blob([Buffer.from(body)]).stream();
const storedObject = (listed: BackupBlobInventoryItem = item, body: Uint8Array = bytes) => ({
  ...listed, contentType, stream: asStream(body),
});
const archiveItem = { ...item, contentType, sha256: createHash('sha256').update(bytes).digest('hex') };

const makeTarget = () => ({
  head: vi.fn<StoragePort['head']>().mockResolvedValue(ok(null)),
  put: vi.fn<StoragePort['put']>().mockResolvedValue(ok(undefined)),
  get: vi.fn<StoragePort['get']>().mockResolvedValue(ok(bytes)),
});
const makeSource = () => ({
  listPage: vi.fn<BackupStoragePort['listPage']>().mockResolvedValue(ok({ items: [item], nextCursor: null })),
  getStream: vi.fn<BackupStoragePort['getStream']>().mockImplementation(async () => ok(storedObject())),
});

beforeEach(() => { vi.resetAllMocks(); });

describe('live object migration', () => {
  it('walks all Blob pages, preserves the exact key and MIME, and verifies the S3 readback', async () => {
    const source = makeSource();
    const target = makeTarget();
    source.listPage.mockResolvedValueOnce(ok({ items: [], nextCursor: 'page-2' }));
    factories.createVercelBlobBackupStorage.mockReturnValue(source);
    factories.createS3Storage.mockReturnValue(target);
    expect(await runMigration([], env)).toEqual({ scanned: 1, skipped: 0, planned: 1, plannedBytes: 3, copied: 1 });
    expect(source.listPage.mock.calls).toEqual([[null], ['page-2']]);
    expect(target.put).toHaveBeenCalledWith(pathname, bytes, contentType);
    expect(target.get).toHaveBeenCalledWith(pathname);
  });

  it('reverse-syncs missing or differently sized keys and checks Blob with an uncached read', async () => {
    const source = makeSource();
    const target = makeTarget();
    const blobReads = makeSource();
    target.head.mockResolvedValue(ok({ sizeBytes: 1, contentType }));
    factories.createS3BackupStorage.mockReturnValue(source);
    factories.createVercelBlobBackupStorage.mockReturnValue(blobReads);
    factories.createVercelBlobStorage.mockReturnValue(target);
    expect(await runMigration(['--direction', 's3-to-blob'], env)).toMatchObject({ copied: 1 });
    expect(target.put).toHaveBeenCalledWith(pathname, bytes, contentType);
    expect(blobReads.getStream).toHaveBeenCalledWith(pathname);
    expect(target.get).not.toHaveBeenCalled();
  });

  it('reports planned bytes without reading object bodies or writing in dry-run mode', async () => {
    const target = makeTarget();
    const source = makeSource();
    factories.createS3Storage.mockReturnValue(target);
    factories.createVercelBlobBackupStorage.mockReturnValue(source);
    expect(await runMigration(['--dry-run'], env)).toEqual({ scanned: 1, skipped: 0, planned: 1, plannedBytes: 3, copied: 0 });
    expect(source.getStream).not.toHaveBeenCalled();
    expect(target.get).not.toHaveBeenCalled();
    expect(target.put).not.toHaveBeenCalled();
  });

  it('skips matching sizes, optionally checking SHA-256 without rewriting', async () => {
    const target = makeTarget();
    const source = makeSource();
    target.head.mockResolvedValue(ok({ sizeBytes: bytes.length, contentType }));
    factories.createS3Storage.mockReturnValue(target);
    factories.createVercelBlobBackupStorage.mockReturnValue(source);
    expect(await runMigration([], env)).toMatchObject({ skipped: 1, planned: 0 });
    expect(source.getStream).not.toHaveBeenCalled();
    expect(await runMigration(['--verify-existing'], env)).toMatchObject({ skipped: 1, planned: 0 });
    expect(target.get).toHaveBeenCalledOnce();
    expect(target.put).not.toHaveBeenCalled();
    target.get.mockResolvedValue(ok(Uint8Array.of(1, 2, 3)));
    await expect(runMigration(['--verify-existing', '--dry-run'], env)).rejects.toThrow('SHA-256 mismatch');
    expect(target.put).not.toHaveBeenCalled();
    target.head.mockResolvedValue(ok({ sizeBytes: bytes.length, contentType: 'text/plain' }));
    await expect(runMigration(['--verify-existing'], env)).rejects.toThrow('content type mismatch');
  });

  it.each([null, Uint8Array.of(), Uint8Array.of(1, 2, 3)])('fails after upload when the readback differs: %j', async (readback) => {
    const target = makeTarget();
    target.get.mockResolvedValue(ok(readback));
    factories.createS3Storage.mockReturnValue(target);
    factories.createVercelBlobBackupStorage.mockReturnValue(makeSource());
    await expect(runMigration([], env)).rejects.toThrow('SHA-256 mismatch');
    expect(target.put).toHaveBeenCalledOnce();
  });

  it('rejects source drift, disappearance, and short bodies before writing', async () => {
    const target = makeTarget();
    const source = makeSource();
    factories.createS3Storage.mockReturnValue(target);
    factories.createVercelBlobBackupStorage.mockReturnValue(source);
    source.getStream.mockResolvedValueOnce(ok(storedObject({ ...item, etag: 'other' })));
    source.getStream.mockResolvedValueOnce(ok(null));
    source.getStream.mockResolvedValueOnce(ok(storedObject(item, Uint8Array.of(1))));
    await expect(runMigration([], env)).rejects.toThrow('changed since listing');
    await expect(runMigration([], env)).rejects.toThrow('disappeared');
    await expect(runMigration([], env)).rejects.toThrow('Source byte length mismatch');
    expect(target.put).not.toHaveBeenCalled();
  });

  it('fails on storage errors, repeated cursors, or duplicate keys rather than silently skipping', async () => {
    const target = makeTarget();
    const source = makeSource();
    factories.createS3Storage.mockReturnValue(target);
    factories.createVercelBlobBackupStorage.mockReturnValue(source);
    source.listPage.mockResolvedValueOnce(err(internal('Listing failed')));
    await expect(runMigration([], env)).rejects.toThrow('Listing failed');
    source.listPage.mockResolvedValue(ok({ items: [], nextCursor: 'repeat' }));
    await expect(runMigration([], env)).rejects.toThrow('pagination cursor repeated');
    source.listPage.mockResolvedValue(ok({ items: [item, item], nextCursor: null }));
    await expect(runMigration(['--dry-run'], env)).rejects.toThrow('Duplicate source pathname');
    expect(target.put).not.toHaveBeenCalled();
  });

  it('rejects invalid flags before constructing a storage adapter', async () => {
    await expect(runMigration(['--direction', 'wrong'], env)).rejects.toThrow('blob-to-s3');
    await expect(runMigration(['--direction', 's3-to-blob', '--from-backup-dir', 'archive'], env)).rejects.toThrow('only valid for blob-to-s3');
    expect(factories.createS3Storage).not.toHaveBeenCalled();
    expect(factories.createVercelBlobStorage).not.toHaveBeenCalled();
  });
});

describe('migration from a Drive backup', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'docu-signer-migration-test-'));
    await mkdir(join(root, 'blobs', 'tenant', 'files'), { recursive: true });
  });
  afterEach(async () => rm(root, { force: true, recursive: true }));

  const writeManifest = (contents: readonly unknown[]) =>
    writeFile(join(root, 'blobs-manifest.json'), JSON.stringify(contents));
  const args = () => ['--from-backup-dir', root];

  it('does not need Blob credentials and copies with the manifest MIME and verified bytes', async () => {
    const target = makeTarget();
    factories.createS3Storage.mockReturnValue(target);
    await writeManifest([archiveItem]);
    await writeFile(join(root, 'blobs', pathname), bytes);
    expect(await runMigration(args(), s3Env)).toMatchObject({ copied: 1 });
    expect(target.put).toHaveBeenCalledWith(pathname, Buffer.from(bytes), contentType);
    expect(factories.createVercelBlobBackupStorage).not.toHaveBeenCalled();
  });

  it('refuses corrupt archive bytes, symlinks, path traversal and duplicate manifest entries', async () => {
    const target = makeTarget();
    factories.createS3Storage.mockReturnValue(target);
    await writeManifest([archiveItem]);
    const file = join(root, 'blobs', pathname);
    await writeFile(file, Uint8Array.of(1, 2, 3));
    await expect(runMigration(args(), s3Env)).rejects.toThrow('failed checksum verification');
    await rm(file);
    await writeFile(join(root, 'separate-file'), bytes);
    await symlink(join(root, 'separate-file'), file);
    await expect(runMigration(args(), s3Env)).rejects.toThrow('Not a regular archive file');
    await writeManifest([archiveItem, archiveItem]);
    await expect(runMigration(args(), s3Env)).rejects.toThrow('Duplicate archive pathname');
    await writeManifest([{ ...archiveItem, pathname: '../outside' }]);
    await expect(runMigration(args(), s3Env)).rejects.toThrow('unsafe pathname');
    expect(target.put).not.toHaveBeenCalled();
  });
});
