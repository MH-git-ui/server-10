import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writePrivateProductFile(storageDir: string, contents: Buffer) {
  const storageKey = randomUUID();
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const filePath = join(storageDir, storageKey);
  try {
    await writeFile(filePath, contents, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(filePath, { force: true }).catch(() => undefined);
    throw error;
  }
  return { storageKey, filePath };
}
