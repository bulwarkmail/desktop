/**
 * Whether policy has the keystore off. On its own so windows.ts can leave the bridge's
 * member out, and features/policies.ts can say so, without those two importing each other.
 * Main refuses at each call as well (keystore-consent.ts): a policy can change while a
 * page that already has the member stays open.
 */

interface KeystorePolicy {
  off: boolean;
  origins: readonly unknown[];
  rememberUnwrap: boolean;
}

// Until the first successful read there is no policy decision, even about the default.
let policy: KeystorePolicy | undefined;
const listeners = new Set<() => void>();

/** Publish all three settings together so a listener never sees a partial update. */
export function setKeystorePolicies(next: KeystorePolicy | undefined): void {
  if (JSON.stringify(next) === JSON.stringify(policy)) return;
  policy = next;
  for (const listener of listeners) listener();
}

export function keystoreOffByPolicy(): boolean {
  return policy?.off ?? true;
}

export function keystoreAllowedOrigins(): readonly unknown[] {
  return policy?.origins ?? [];
}

export function rememberUnwrap(): boolean | undefined {
  return policy?.rememberUnwrap;
}

export function onKeystorePolicyChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
