import type { SavedUnwrapGrants } from './keystore-consent';
import type { StateFile } from './state';

/** The dialog's explicit Always allow. Save synchronously, including a revocation before quit. */
export function savedUnwrapGrants(state: StateFile): SavedUnwrapGrants {
  const saved = state.data.keystoreUnwrapGrants;
  if (saved !== undefined && (!Array.isArray(saved) || !saved.every((entry) => typeof entry?.origin === 'string' && typeof entry.id === 'string'))) {
    delete state.data.keystoreUnwrapGrants;
  }
  const grants = () => state.data.keystoreUnwrapGrants ?? [];
  // A failed revocation must still be retryable in Settings, but never usable for decryption.
  const unsaved = new Set<string>();
  const has = (origin: string, id?: string) => (id === undefined && unsaved.has(origin)) ||
    grants().some((entry) => entry.origin === origin && (id === undefined || entry.id === id));
  return {
    has,
    store(origin, id) {
      if (has(origin, id)) return;
      const previous = grants();
      state.data.keystoreUnwrapGrants = [...previous, { origin, id }];
      try {
        state.save();
        unsaved.clear();
      } catch (error) {
        state.data.keystoreUnwrapGrants = previous;
        throw error;
      }
    },
    remove(matches) {
      const remaining = grants().filter(({ origin, id }) => {
        if (!matches(origin, id)) return true;
        unsaved.add(origin);
        return false;
      });
      if (!unsaved.size) return;
      state.data.keystoreUnwrapGrants = remaining;
      state.save();
      unsaved.clear();
    },
  };
}
