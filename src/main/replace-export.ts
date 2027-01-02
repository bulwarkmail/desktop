import { randomBytes } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** Only for a destination the user confirmed. A failed write must leave the previous copy intact. */
export async function replaceExport(target: string, data: Uint8Array | AsyncIterable<Uint8Array>, mark?: (file: string) => Promise<void>): Promise<void> {
  const temp = path.join(path.dirname(target), `.bw-${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await mark?.(temp);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
