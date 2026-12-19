import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CANCELS_TO_DENY, KeystoreConsent, RATE_CAP_PER_MINUTE, UNWRAP_GRANT_IDLE_MS, type ConsentAnswer, type ConsentOptions, type ConsentQuestion } from '../src/main/keystore-consent';
import { savedUnwrapGrants } from '../src/main/keystore-grants';
import { wipeCovers } from '../src/main/wipe-scope';
import { StateFile } from '../src/main/state';

const SITE = 'https://mail.example.org';
const OTHER = SITE + ':8443';
const CERT = { id: 'a'.repeat(64), subject: 'CN=Alice', issuer: 'CN=CA', notAfter: 1_900_000_000_000, askEachUse: false };
const quiet = { quiet: true };
let dir: string;
test.beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'bw-grants-')); });
test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

function start(answer: ConsentAnswer = 'always', options: Partial<ConsentOptions> = {}) {
  const state = new StateFile(path.join(dir, 'shell-state.json'));
  const asked: ConsentQuestion[] = [];
  let time = 0;
  const consent = new KeystoreConsent({
    ask: async (question) => { asked.push(question); return answer; },
    instance: { allowedByPolicy: () => true, isStored: () => false, store: () => {}, forget: () => {} },
    saved: savedUnwrapGrants(state),
    rememberUnwrap: () => true,
    now: () => time,
    ...options,
  });
  return { state, asked, consent, idle: () => { time += UNWRAP_GRANT_IDLE_MS + 1; } };
}

test('Always allow survives idle, lock and restart, only for this site and certificate', async () => {
  let locked = false;
  const first = start('always', { locked: () => locked });
  await first.consent.forUse(SITE, CERT, 'unwrap', null);
  expect(first.asked).toMatchObject([{ kind: 'unwrap', always: true }]);
  first.idle();
  first.consent.clearGrants();
  locked = true;
  await expect(first.consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:locked');
  locked = false;
  await first.consent.forUse(SITE, CERT, 'unwrap', null, quiet);

  const { consent, state, asked } = start('once');
  expect(state.data.keystoreUnwrapGrants).toEqual([{ origin: SITE, id: CERT.id }]);
  await consent.forUse(SITE, CERT, 'unwrap', null, quiet);
  await expect(consent.forUse(OTHER, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await expect(consent.forUse(SITE, { ...CERT, id: 'b'.repeat(64) }, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await expect(consent.forList(SITE, null, quiet)).rejects.toThrow('keystore:ask-first');
  for (let i = 0; i < 2; i++) {
    await consent.forUse(SITE, CERT, 'sign', null);
    await consent.forUse(SITE, { ...CERT, askEachUse: true }, 'unwrap', null);
  }
  expect(asked.map((q) => q.kind)).toEqual(['sign', 'unwrap', 'sign', 'unwrap']);
});

test('Take back clears this site on disk and leaves policy access and other sites alone', async () => {
  const { consent } = start();
  expect(consent.accessState(SITE)).toBe('policy');
  for (const site of [SITE, OTHER]) await consent.forUse(site, CERT, 'unwrap', null);
  expect(consent.accessState(SITE)).toBe('stored');
  consent.revoke(SITE);
  expect(consent.accessState(SITE)).toBe('policy');
  const next = start().consent;
  await expect(next.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await next.forUse(OTHER, CERT, 'unwrap', null, quiet);
});

test('a saved grant never enables an instance and Allow once never persists', async () => {
  const { consent } = start('once');
  await consent.forUse(SITE, CERT, 'unwrap', null);
  await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  const { consent: disabled } = start('deny', {
    instance: { allowedByPolicy: () => false, isStored: () => false, store: () => {}, forget: () => {} },
  });
  expect(disabled.accessState(SITE)).toBe('off');
  await expect(disabled.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});

test('returning to 15m clears stored choices and invalidates a pending Always allow', async () => {
  let remember = true;
  let answer!: (answer: ConsentAnswer) => void;
  const { consent } = start('always', { rememberUnwrap: () => remember, ask: () => new Promise((resolve) => { answer = resolve; }) });
  const pending = consent.forUse(SITE, CERT, 'unwrap', null);
  await expect.poll(() => !!answer).toBe(true);
  remember = false;
  consent.policyChanged();
  answer('always');
  await expect(pending).rejects.toThrow('keystore:cancelled');
  await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  for (const policy of [{ rememberUnwrap: () => false }, { off: () => true }]) {
    await start().consent.forUse(SITE, CERT, 'unwrap', null);
    start('session', policy);
    await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  }
});

test('the rate cap still asks and repeated OS cancellations take back the grant', async () => {
  const { consent, asked } = start();
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await consent.forUse(SITE, CERT, 'unwrap', null);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await consent.forUse(SITE, CERT, 'unwrap', null);
  expect(asked).toMatchObject([{ overRate: false }, { overRate: true }]);
  for (let i = 0; i < CANCELS_TO_DENY; i++) consent.noteOutcome(SITE, CERT.id, 'unwrap', 'cancelled', 'message');
  await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});

test('removing a managed origin invalidates its dialog and its saved grants', async () => {
  let allowed = true;
  const canKeep = (origin: string) => origin !== SITE || allowed;
  let answer!: (answer: ConsentAnswer) => void;
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  await start().consent.forUse(OTHER, CERT, 'unwrap', null);
  const { consent } = start('always', { canKeep, ask: () => new Promise((resolve) => { answer = resolve; }) });
  const pending = consent.forUse(SITE, { ...CERT, id: 'b'.repeat(64) }, 'unwrap', null);
  await expect.poll(() => !!answer).toBe(true);
  allowed = false;
  consent.policyChanged();
  answer('always');
  await expect(pending).rejects.toThrow('keystore:cancelled');
  expect(start().state.data.keystoreUnwrapGrants).toEqual([{ origin: OTHER, id: CERT.id }]);
});

test('Deny at the rate limit takes back Always allow, even for a different message after restart', async () => {
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  const next = start('deny');
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await next.consent.forUse(SITE, CERT, 'unwrap', null, quiet);
  await expect(next.consent.forUse(SITE, CERT, 'unwrap', null, { message: 'one' })).rejects.toThrow('keystore:cancelled');
  await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, { message: 'two', quiet: true })).rejects.toThrow('keystore:ask-first');
});

test('a failed save grants nothing, a failed revocation blocks use and can be retried', async () => {
  const { state, consent } = start();
  const save = state.save.bind(state);
  const fail = () => { throw new Error('disk full'); };
  state.save = fail;
  await expect(consent.forUse(SITE, CERT, 'unwrap', null)).rejects.toThrow('disk full');
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  state.save = save;
  await consent.forUse(SITE, CERT, 'unwrap', null);
  state.save = fail;
  expect(() => consent.revoke(SITE)).toThrow('disk full');
  expect(consent.accessState(SITE)).toBe('stored');
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  state.save = save;
  consent.revoke(SITE);
  expect(start().consent.accessState(SITE)).toBe('policy');
});

test('a site wipe removes just its own grants and a profile wipe removes the rest', async () => {
  const { state, consent } = start();
  for (const site of [SITE, OTHER]) await consent.forUse(site, CERT, 'unwrap', null);
  savedUnwrapGrants(state).remove((owner) => wipeCovers(SITE, owner));
  expect(start().state.data.keystoreUnwrapGrants).toEqual([{ origin: OTHER, id: CERT.id }]);
  savedUnwrapGrants(state).remove((owner) => wipeCovers(null, owner));
  expect(start().state.data.keystoreUnwrapGrants).toEqual([]);
});

test('queued messages share one Always allow without acquiring a separate timed grant', async () => {
  const { consent, state, asked } = start();
  await Promise.all(['one', 'two'].map((message) => consent.forUse(SITE, CERT, 'unwrap', null, { message })));
  expect(asked).toHaveLength(1);
  expect(state.data.keystoreUnwrapGrants).toEqual([{ origin: SITE, id: CERT.id }]);
  savedUnwrapGrants(state).remove(() => true);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});
