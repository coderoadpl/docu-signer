import * as sdk from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createS3BackupStorage, createS3Storage } from './s3.js';

const { send, S3Client } = vi.hoisted(() => {
  const send = vi.fn<(command: unknown) => Promise<unknown>>();
  return { send, S3Client: vi.fn(() => ({ send })) };
});
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...await importOriginal<typeof sdk>(), S3Client,
}));

const { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } = sdk;

const config = { bucket: 'private-test', region: 'us-east-1', accessKeyId: 'test-key', secretAccessKey: 'test-secret' };
const bytes = Uint8Array.of(42, 17);
const contentType = 'application/pdf';
const key = 'tenant/files/report.pdf';
const internalError = { ok: false, error: { code: 'internal' } };

beforeEach(() => {
  send.mockReset();
  S3Client.mockClear();
});

describe('S3 StoragePort', () => {
  it('uses the SDK defaults if no custom endpoint or addressing mode is configured', () => {
    createS3Storage(config);
    expect(S3Client).toHaveBeenCalledWith({
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
  });

  it('sets custom endpoint and path-style addressing when configured', async () => {
    const endpoint = 'https://storage.example.test';
    const port = createS3Storage({ ...config, endpoint, forcePathStyle: true });
    send.mockResolvedValue({});
    expect(await port.put(key, bytes, contentType)).toEqual({ ok: true, value: undefined });
    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command).toMatchObject({ input: { Bucket: config.bucket, Key: key, Body: bytes, ContentType: contentType } });
    expect(S3Client).toHaveBeenCalledWith(expect.objectContaining({ endpoint, forcePathStyle: true }));
  });

  it('returns the object bytes and passes the exact key to GetObject', async () => {
    const transformToByteArray = vi.fn(async () => bytes);
    send.mockResolvedValue({ Body: { transformToByteArray } });
    expect(await createS3Storage(config).get(key)).toEqual({ ok: true, value: bytes });
    expect(transformToByteArray).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetObjectCommand);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ input: { Bucket: config.bucket, Key: key } });
  });

  it.each([
    [undefined, 'application/octet-stream'],
    [contentType, contentType],
  ])('reads head metadata with %s content type', async (ContentType, expected) => {
    send.mockResolvedValue({ ContentLength: bytes.length, ContentType });
    expect(await createS3Storage(config).head(key)).toEqual({ ok: true, value: { sizeBytes: bytes.length, contentType: expected } });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(HeadObjectCommand);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ input: { Bucket: config.bucket, Key: key } });
  });

  it('deletes an object without exposing a direct upload URL', async () => {
    const port = createS3Storage(config);
    send.mockResolvedValue({});
    expect(await port.delete(key)).toEqual({ ok: true, value: undefined });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(DeleteObjectCommand);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ input: { Bucket: config.bucket, Key: key } });
    expect(await port.createUploadUrl(key, contentType)).toEqual({ ok: true, value: null });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    Object.assign(new Error('missing'), { name: 'NoSuchKey' }),
    Object.assign(new Error('missing'), { name: 'NotFound' }),
    { $metadata: { httpStatusCode: 404 } },
  ])('returns null for missing objects (%j)', async (cause) => {
    send.mockRejectedValue(cause);
    const port = createS3Storage(config);
    expect(await port.get(key)).toEqual({ ok: true, value: null });
    expect(await port.head(key)).toEqual({ ok: true, value: null });
    expect(await createS3BackupStorage(config).getStream(key)).toEqual({ ok: true, value: null });
  });

  it('treats NoSuchBucket 404 as an internal infrastructure error rather than missing object', async () => {
    send.mockRejectedValue(Object.assign(new Error('bucket missing'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }));
    const port = createS3Storage(config);
    expect(await port.get(key)).toMatchObject(internalError);
    expect(await port.head(key)).toMatchObject(internalError);
    expect(await createS3BackupStorage(config).getStream(key)).toMatchObject(internalError);
  });

  it('wraps non-404 infrastructure failures as internal errors', async () => {
    const port = createS3Storage(config);
    const backup = createS3BackupStorage(config);
    send.mockRejectedValue(Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } }));
    for (const result of [await port.get(key), await port.head(key), await port.put(key, bytes, contentType),
      await port.delete(key), await backup.getStream(key), await backup.listPage(null)]) {
      expect(result).toMatchObject(internalError);
      expect(result).toMatchObject({ error: { message: expect.stringContaining('denied') } });
    }
  });

  it('rejects absent bodies, malformed lengths and non-object failures', async () => {
    send.mockResolvedValue({});
    expect(await createS3Storage(config).get(key)).toMatchObject(internalError);
    expect(await createS3BackupStorage(config).getStream(key)).toMatchObject(internalError);
    expect(await createS3Storage(config).head(key)).toMatchObject(internalError);
    send.mockRejectedValue(null);
    expect(await createS3Storage(config).get(key)).toMatchObject(internalError);
  });
});

describe('S3 BackupStoragePort', () => {
  it('paginates with continuation tokens and strips quoted ETags', async () => {
    const port = createS3BackupStorage(config);
    send.mockResolvedValueOnce({ Contents: [{ Key: key, ETag: '"abc"', Size: 2 }], IsTruncated: true, NextContinuationToken: 'next' });
    send.mockResolvedValueOnce({});
    expect(await port.listPage(null)).toEqual({ ok: true, value: { items: [{ pathname: key, etag: 'abc', sizeBytes: 2 }], nextCursor: 'next' } });
    expect(await port.listPage('next')).toEqual({ ok: true, value: { items: [], nextCursor: null } });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(ListObjectsV2Command);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ input: { Bucket: config.bucket, MaxKeys: 1000 } });
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty('input.ContinuationToken');
    expect(send.mock.calls[1]?.[0]).toHaveProperty('input.ContinuationToken', 'next');
  });

  it.each([undefined, ''])('rejects an invalid backup inventory key %s', async (Key) => {
    send.mockResolvedValue({ Contents: [{ Key, ETag: 'abc', Size: 2 }] });
    expect(await createS3BackupStorage(config).listPage(null)).toMatchObject(internalError);
  });

  it('rejects truncation without a next cursor', async () => {
    send.mockResolvedValue({ IsTruncated: true });
    expect(await createS3BackupStorage(config).listPage(null)).toMatchObject(internalError);
  });

  it('uses the SDK Web Stream conversion and validates streamed bytes', async () => {
    const transformToWebStream = vi.fn(() => new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }));
    send.mockResolvedValue({ Body: { transformToWebStream }, ETag: '"hash"', ContentLength: 2, ContentType: contentType });
    const result = await createS3BackupStorage(config).getStream(key);
    expect(result).toMatchObject({ ok: true, value: { pathname: key, etag: 'hash', sizeBytes: 2, contentType } });
    if (!result.ok || !result.value) throw new Error('Expected object stream');
    expect(new Uint8Array(await new Response(result.value.stream).arrayBuffer())).toEqual(bytes);
    expect(transformToWebStream).toHaveBeenCalledOnce();
  });

  it('cancels the body on malformed metadata', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    send.mockResolvedValue({ Body: { transformToWebStream: () => body }, ContentLength: 0 });
    expect(await createS3BackupStorage(config).getStream(key)).toMatchObject(internalError);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
