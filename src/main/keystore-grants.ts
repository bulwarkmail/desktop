import type { SavedUnwrapGrants } from './keystore-consent';
import type { ShellState, StateFile } from './state';
import { wipeCovers } from './wipe-scope';

function validate(data: ShellState): void {
  const saved = data.keystoreUnwrapGrants;
  if (saved !== undefined && (!Array.isArray(saved) || !saved.every((entry) => typeof entry?.origin === 'string' && typeof entry.id === 'string'))) {
    delete data.keystoreUnwrapGrants;
  }
}

/** May run before the keystore starts. The wipe saves all shell records together. */
export function wipeUnwrapGrants(data: ShellState, origin: string | null): void {
  validate(data);
  if (data.keystoreUnwrapGrants) data.keystoreUnwrapGrants = data.keystoreUnwrapGrants.filter((grant) => !wipeCovers(origin, grant.origin));
}

/** The dialog's explicit Always allow. Save synchronously, including a revocation before quit. */
export function savedUnwrapGrants(state: StateFile): SavedUnwrapGrants {
  validate(state.data);
  const grants = () => state.data.keystoreUnwrapGrants ?? [];
  // A failed revocation must still be retryable in Settings, but never usable for decryption.
  let failed: { revision: number; origins: Set<string> } | undefined;
  const pending = () => {
    if (failed && failed.revision !== state.revision) failed = undefined;
    return failed?.origins;
  };
  const has = (origin: string, id: string) => grants().some((entry) => entry.origin === origin && entry.id === id);
  return {
    has,
    hasOrigin: (origin) => !!pending()?.has(origin) || grants().some((entry) => entry.origin === origin),
    store(origin, id) {
      if (has(origin, id)) return;
      const previous = grants();
      state.data.keystoreUnwrapGrants = [...previous, { origin, id }];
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
