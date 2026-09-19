import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Storage, StoredObject } from "../storage.js";

/**
 * Filesystem storage for local development. Assets are served by the web app
 * from `/assets/<key>`, so URLs match the shape R2 produces.
 */
export class LocalStorage implements Storage {
  readonly #root: string;
  readonly #baseUrl: string;

  constructor(root: string, baseUrl = "/assets") {
    this.#root = resolve(root);
    this.#baseUrl = baseUrl;
  }

  #path(key: string): string {
    const full = resolve(join(this.#root, key));
    // Keys are constructed internally, but this is the one place a bad key
    // would escape the storage root — cheap to rule out.
    if (full !== this.#root && !full.startsWith(this.#root + sep)) {
      throw new Error(`Refusing to write outside storage root: ${key}`);
    }
    return full;
  }

  async put(object: StoredObject): Promise<void> {
    const path = this.#path(object.key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, object.body);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.#path(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async head(key: string): Promise<boolean> {
    try {
      return (await stat(this.#path(key))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  url(key: string): string {
    return `${this.#baseUrl}/${key}`;
  }

  async delete(prefix: string): Promise<void> {
    await rm(this.#path(prefix), { recursive: true, force: true });
  }
}
