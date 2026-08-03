import {
  DeleteObjectsCommand,
  GetObjectCommand,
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
  /** Public bucket URL or custom domain, no trailing slash. */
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
