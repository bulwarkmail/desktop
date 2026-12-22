import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SavedUnwrapGrants } from './keystore-consent';
import type { ShellState, StateFile } from './state';
import { wipeCovers } from './wipe-scope';

function validate(data: ShellState): void {
  const saved = data.keystoreUnwrapGrants;
  if (saved !== undefined && (!Array.isArray(saved) || !saved.every((entry) => typeof entry?.origin === 'string' && typeof entry.id === 'string' && typeof entry.mac === 'string'))) {
    delete data.keystoreUnwrapGrants;
  }
}

/** May run before the keystore starts. The wipe saves all shell records together. */
export function wipeUnwrapGrants(data: ShellState, origin: string | null): void {
  validate(data);
  if (data.keystoreUnwrapGrants) data.keystoreUnwrapGrants = data.keystoreUnwrapGrants.filter((grant) => !wipeCovers(origin, grant.origin));
}

/**
 * The profile is a plain file any program of this user can write, so each grant carries a MAC
 * under a key safeStorage keeps (features/keystore.ts). One written from outside counts for nothing.
 */
function macOf(key: string, origin: string, id: string): string {
  return createHmac('sha256', key).update(JSON.stringify([origin, id])).digest('hex');
}

/**
 * The dialog's explicit Always allow. Save synchronously, including a revocation before quit.
 * `sealingKey` is null until it's read, and no grant counts before that.
 */
export function savedUnwrapGrants(state: StateFile, sealingKey: () => string | null): SavedUnwrapGrants {
  validate(state.data);
  const grants = () => state.data.keystoreUnwrapGrants ?? [];
  // A failed revocation must still be retryable in Settings, but never usable for decryption.
  let failed: { revision: number; origins: Set<string> } | undefined;
  const pending = () => {
    if (failed && failed.revision !== state.revision) failed = undefined;
    return failed?.origins;
  };
  const genuine = (entry: { origin: string; id: string; mac: string }) => {
    const key = sealingKey();
    if (key === null) return false;
    const expected = Buffer.from(macOf(key, entry.origin, entry.id));
    const found = Buffer.from(entry.mac);
    return found.length === expected.length && timingSafeEqual(found, expected);
  };
  const has = (origin: string, id: string) => grants().some((entry) => entry.origin === origin && entry.id === id && genuine(entry));
  return {
    has,
    hasOrigin: (origin) => !!pending()?.has(origin) || grants().some((entry) => entry.origin === origin && genuine(entry)),
    store(origin, id) {
      if (has(origin, id)) return;
      const key = sealingKey();
      if (key === null) throw new Error('keystore:failed');
      const previous = grants();
      const others = previous.filter((entry) => entry.origin !== origin || entry.id !== id);
      state.data.keystoreUnwrapGrants = [...others, { origin, id, mac: macOf(key, origin, id) }];
      try {
        state.save();
      } catch {
        state.data.keystoreUnwrapGrants = previous;
        throw new Error('keystore:failed');
      }
    },
    remove(matches) {
      const unsaved = pending() ?? new Set<string>();
      const remaining = grants().filter(({ origin, id }) => {
        if (!matches(origin, id)) return true;
        unsaved.add(origin);
        return false;
      });
      if (!unsaved.size) return true;
      state.data.keystoreUnwrapGrants = remaining;
      try {
        state.save();
        return true;
      } catch {
        // Keep the removal in memory. Refusing a request must still finish on a full disk.
        failed = { revision: state.revision, origins: unsaved };
        return false;
      }
    },
  };
}
