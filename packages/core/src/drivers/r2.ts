import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Storage, StoredObject } from "../storage.js";

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /**
   * Where assets are addressed from, no trailing slash.
   *
   * Normally the bucket's public hostname or custom domain. With `R2_PRIVATE` it
   * is this app's own `/assets` prefix instead: the bucket still holds every
   * byte, but nothing links to it directly, so the app can check a book's
   * password before reading the object. The driver builds URLs and never fetches
   * them, so it does not need to know which of the two it was handed.
   */
  publicUrl: string;
}

/** Cloudflare R2 via its S3-compatible API. Also works against plain S3. */
export class R2Storage implements Storage {
  readonly #client: S3Client;
  readonly #config: R2Config;

  constructor(config: R2Config) {
    this.#config = config;
    this.#client = new S3Client({
      region: "auto",
      endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async put(object: StoredObject): Promise<void> {
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#config.bucket,
        Key: object.key,
        Body: object.body,
        ContentType: object.contentType,
        CacheControl: object.cacheControl,
      }),
    );
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const result = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#config.bucket, Key: key }),
      );
      const bytes = await result.Body?.transformToByteArray();
      return bytes ?? null;
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchKey") return null;
      throw error;
    }
  }

  async head(key: string): Promise<boolean> {
    try {
      await this.#client.send(new HeadObjectCommand({ Bucket: this.#config.bucket, Key: key }));
      return true;
    } catch (error) {
      // S3 answers a missing key with 404 and the SDK surfaces it under two
      // different names depending on the operation; anything else is a real
      // failure and must not be reported as "no such object".
      const name = (error as { name?: string }).name;
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (name === "NotFound" || name === "NoSuchKey" || status === 404) return false;
      throw error;
    }
  }

  url(key: string): string {
    return `${this.#config.publicUrl}/${key}`;
  }

  async delete(prefix: string): Promise<void> {
    let token: string | undefined;
    do {
      const listed = await this.#client.send(
        new ListObjectsV2Command({
          Bucket: this.#config.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      const objects = listed.Contents?.map(({ Key }) => ({ Key })) ?? [];
      if (objects.length > 0) {
        await this.#client.send(
          new DeleteObjectsCommand({
            Bucket: this.#config.bucket,
            Delete: { Objects: objects },
          }),
        );
      }
      token = listed.NextContinuationToken;
    } while (token);
  }
}
