import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { z } from 'zod';

import { err, internal, ok, type AppError, type Result } from '#core/domain/index.js';
import type { BackupStoragePort, StoragePort } from '#core/server/index.js';

export interface S3StorageConfig {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  prefix?: string;
}

const sizeSchema = z.number().int().nonnegative();
const metadataSchema = z.object({
  ContentLength: sizeSchema,
  ContentType: z.string().min(1).default('application/octet-stream'),
});
const etagSchema = z.string().transform((value) => value.replace(/^"(.*)"$/, '$1')).pipe(z.string().min(1));
const listSchema = z.object({
  Contents: z.array(z.object({ Key: z.string().min(1), ETag: etagSchema, Size: sizeSchema })).default([]),
  IsTruncated: z.boolean().default(false),
  NextContinuationToken: z.string().min(1).optional(),
});
const missingObjectSchema = z.object({
  name: z.string().optional(),
  $metadata: z.object({ httpStatusCode: z.number().optional() }).optional(),
});
const bytesSchema = z.instanceof(Uint8Array);

const isMissingObject = (cause: unknown): boolean => {
  const parsed = missingObjectSchema.safeParse(cause);
  if (!parsed.success) return false;
  const { name, $metadata } = parsed.data;
  return name === 'NotFound' || name === 'NoSuchKey' || $metadata?.httpStatusCode === 404;
};

const storageResult = async <T>(operation: () => Promise<T>): Promise<Result<T, AppError>> => {
  try {
    return ok(await operation());
  } catch (cause) {
    return err(internal(`S3 storage operation failed: ${String(cause)}`));
  }
};

const nullIfMissing = async <T>(operation: () => Promise<T>): Promise<T | null> => {
  try {
    return await operation();
  } catch (cause) {
    if (isMissingObject(cause)) return null;
    throw cause;
  }
};

const createS3Bucket = ({ bucket, region, accessKeyId, secretAccessKey, endpoint, forcePathStyle, prefix = '' }: S3StorageConfig) => {
  const client = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(forcePathStyle === undefined ? {} : { forcePathStyle }),
  });
  const object = (key: string) => ({ Bucket: bucket, Key: prefix + key });
  return {
    put: (key: string, bytes: Uint8Array, contentType: string) =>
      client.send(new PutObjectCommand({ ...object(key), Body: bytes, ContentType: contentType })),
    get: (key: string) => client.send(new GetObjectCommand(object(key))),
    head: (key: string) => client.send(new HeadObjectCommand(object(key))),
    delete: (key: string) => client.send(new DeleteObjectCommand(object(key))),
    list: (cursor: string | null) => client.send(new ListObjectsV2Command({
      Bucket: bucket,
      MaxKeys: 1000,
      ...(prefix === '' ? {} : { Prefix: prefix }),
      ...(cursor === null ? {} : { ContinuationToken: cursor }),
    })),
    pathname: (key: string) => {
      if (!key.startsWith(prefix) || key.length === prefix.length) {
        throw new Error('S3 list response contained an invalid pathname');
      }
      return key.slice(prefix.length);
    },
  };
};

export const createS3Storage = (config: S3StorageConfig): StoragePort => {
  const bucket = createS3Bucket(config);
  return {
    put: async (key, bytes, contentType) => storageResult(async () => {
      await bucket.put(key, bytes, contentType);
    }),
    get: async (key) => storageResult(() => nullIfMissing(async () => {
      const { Body } = await bucket.get(key);
      if (!Body) throw new Error('S3 get response omitted its body');
      return bytesSchema.parse(await Body.transformToByteArray());
    })),
    head: async (key) => storageResult(() => nullIfMissing(async () => {
      const metadata = metadataSchema.parse(await bucket.head(key));
      return { sizeBytes: metadata.ContentLength, contentType: metadata.ContentType };
    })),
    delete: async (key) => storageResult(async () => {
      await bucket.delete(key);
    }),
    createUploadUrl: async () => ok(null),
  };
};

export const createS3BackupStorage = (config: S3StorageConfig): BackupStoragePort => {
  const bucket = createS3Bucket(config);
  return {
    listPage: async (cursor) => storageResult(async () => {
      const page = listSchema.parse(await bucket.list(cursor));
      if (page.IsTruncated && page.NextContinuationToken === undefined) {
        throw new Error('S3 list response omitted its pagination cursor');
      }
      return {
        items: page.Contents.map(({ Key, ETag, Size }) => ({
          pathname: bucket.pathname(Key), etag: ETag, sizeBytes: Size,
        })),
        nextCursor: page.IsTruncated ? (page.NextContinuationToken ?? null) : null,
      };
    }),
    getStream: async (key) => storageResult(() => nullIfMissing(async () => {
      const object = await bucket.get(key);
      if (!object.Body) throw new Error('S3 get response omitted its body');
      const body = object.Body.transformToWebStream();
      try {
        const metadata = metadataSchema.parse(object);
        const etag = etagSchema.parse(object.ETag);
        const stream = body.pipeThrough(new TransformStream<unknown, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(bytesSchema.parse(chunk));
          },
        }));
        return { pathname: key, etag, sizeBytes: metadata.ContentLength, contentType: metadata.ContentType, stream };
      } catch (cause) {
        await body.cancel();
        throw cause;
      }
    })),
  };
};
