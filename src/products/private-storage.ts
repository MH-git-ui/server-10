import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { Binary } from "mongodb";
import type { Db } from "mongodb";

export const storageKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type PrivateFile = { size: number; stream(): Readable; close(): Promise<void> };
export type PrivateProductStorage = {
  write(contents: Buffer): Promise<string>;
  remove(key: string): Promise<void>;
  open(key: string, size: number): Promise<PrivateFile | null>;
};

export function createDiskProductStorage(directory: string): PrivateProductStorage {
  return {
    async write(contents) {
      const key = randomUUID();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, key);
      try {
        await writeFile(path, contents, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(path, { force: true }).catch(() => undefined);
        throw error;
      }
      return key;
    },
    async remove(key) {
      if (storageKeyPattern.test(key)) await rm(join(directory, key), { force: true });
    },
    async open(key, size) {
      if (!storageKeyPattern.test(key)) return null;
      try {
        const root = await realpath(directory);
        const path = join(root, key);
        const entry = await lstat(path);
        if (!entry.isFile() || dirname(await realpath(path)) !== root) return null;
        const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const info = await file.stat();
          if (info.isFile() && info.ino === entry.ino && info.dev === entry.dev && info.size === size) {
            return { size, stream: () => file.createReadStream({ autoClose: false }), close: () => file.close() };
          }
        } catch (error) {
          await file.close();
          throw error;
        }
        await file.close();
        return null;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
        throw error;
      }
    },
  };
}

export function createMongoProductStorage(database: Db): PrivateProductStorage {
  const files = database.collection<{ _id: string; contents: Binary }>("private_product_files");
  return {
    async write(contents) {
      const key = randomUUID();
      // Validated uploads are limited to 10 MB, below MongoDB's 16 MiB document limit.
      await files.insertOne({ _id: key, contents: new Binary(contents) });
      return key;
    },
    async remove(key) {
      if (storageKeyPattern.test(key)) await files.deleteOne({ _id: key });
    },
    async open(key, size) {
      if (!storageKeyPattern.test(key)) return null;
      const record = await files.findOne({ _id: key }, { projection: { contents: 1 }, maxTimeMS: 4_000 });
      const bytes = record?.contents.value();
      if (!bytes || bytes.byteLength !== size) return null;
      return { size, stream: () => Readable.from([bytes]), close: async () => {} };
    },
  };
}
