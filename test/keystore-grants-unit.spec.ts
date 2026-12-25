import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CANCELS_TO_DENY, DENIES_TO_PAUSE, KeystoreConsent, RATE_CAP_PER_MINUTE, UNWRAP_GRANT_IDLE_MS, type ConsentAnswer, type ConsentOptions, type ConsentQuestion } from '../src/main/keystore-consent';
import { savedUnwrapGrants, wipeUnwrapGrants } from '../src/main/keystore-grants';
import { keystoreAllowedOrigins, keystoreOffByPolicy, onKeystorePolicyChanged, rememberUnwrap, setKeystorePolicies } from '../src/main/keystore-policy';
import { StateFile } from '../src/main/state';

const SITE = 'https://mail.example.org';
const OTHER = SITE + ':8443';
const CERT = { id: 'a'.repeat(64), subject: 'CN=Alice', issuer: 'CN=CA', notAfter: 1_900_000_000_000, askEachUse: false };
const KEY = 'sealing-key-of-this-test';
const quiet = { quiet: true };
let dir: string;
test.beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'bw-grants-')); });
test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Fail the real atomic write without relying on what permissions the test runs with. */
function blockWrites() {
  const temp = path.join(dir, `shell-state.json.${process.pid}.tmp`);
  mkdirSync(temp);
  return () => rmSync(temp, { recursive: true });
}

function start(answer: ConsentAnswer = 'always', options: Partial<ConsentOptions> = {}) {
  const state = new StateFile(path.join(dir, 'shell-state.json'));
  const asked: ConsentQuestion[] = [];
  let time = 0;
  const consent = new KeystoreConsent({
    ask: async (question) => { asked.push(question); return answer; },
    instance: { allowedByPolicy: () => true, isStored: () => false, store: () => {}, forget: () => {} },
    saved: savedUnwrapGrants(state, () => KEY),
    rememberUnwrap: () => true,
    now: () => time,
    ...options,
  });
  return { state, asked, consent, idle: () => { time += UNWRAP_GRANT_IDLE_MS + 1; }, pass: (ms: number) => { time += ms; } };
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
  expect(state.data.keystoreUnwrapGrants).toMatchObject([{ origin: SITE, id: CERT.id }]);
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

test('an account switch clears the list grant but another account on this origin can use the same certificate', async () => {
  const { consent } = start('always', { ask: async (q) => q.kind === 'list' ? 'session' : 'always' });
  await consent.forList(SITE, null);
  await consent.forUse(SITE, CERT, 'unwrap', null);
  consent.clearGrants();
  await expect(consent.forList(SITE, null, quiet)).rejects.toThrow('keystore:ask-first');
  await consent.forList(SITE, null);
  await consent.forUse(SITE, CERT, 'unwrap', null, quiet);
  await expect(consent.forUse(OTHER, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});

test('a sign-out clears the saved grants of that site only', async () => {
  const first = start();
  await first.consent.forUse(SITE, CERT, 'unwrap', null);
  await first.consent.forUse(OTHER, CERT, 'unwrap', null);
  first.consent.signedOut(SITE);

  const { consent } = start();
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  await consent.forUse(OTHER, CERT, 'unwrap', null, quiet);
});

test('a grant written into the profile from outside, or moved to another site, counts for nothing', async () => {
  const first = start();
  await first.consent.forUse(SITE, CERT, 'unwrap', null);
  const { mac } = first.state.data.keystoreUnwrapGrants![0];
  first.state.data.keystoreUnwrapGrants = [{ origin: OTHER, id: CERT.id, mac }, { origin: SITE, id: 'b'.repeat(64), mac }, { origin: SITE, id: CERT.id, mac: '0'.repeat(64) }];
  first.state.save();

  const { consent } = start();
  for (const [origin, id] of [[OTHER, CERT.id], [SITE, 'b'.repeat(64)], [SITE, CERT.id]]) {
    await expect(consent.forUse(origin, { ...CERT, id }, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  }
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
  expect(start().state.data.keystoreUnwrapGrants).toMatchObject([{ origin: OTHER, id: CERT.id }]);
});

test('Deny at the rate limit takes back Always allow, even for a different message after restart', async () => {
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  const next = start('deny');
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await next.consent.forUse(SITE, CERT, 'unwrap', null, quiet);
  await expect(next.consent.forUse(SITE, CERT, 'unwrap', null, { message: 'one' })).rejects.toThrow('keystore:cancelled');
  await expect(start().consent.forUse(SITE, CERT, 'unwrap', null, { message: 'two', quiet: true })).rejects.toThrow('keystore:ask-first');
});

test('Deny at the rate limit ends the 15 minutes too, also for a different message once the rate is down', async () => {
  const answers: ConsentAnswer[] = ['session', 'deny'];
  const { consent, pass } = start('deny', { rememberUnwrap: () => false, ask: async () => answers.shift()! });
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await consent.forUse(SITE, CERT, 'unwrap', null, { message: String(i) });
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, { message: 'one' })).rejects.toThrow('keystore:cancelled');
  expect(answers).toEqual([]);
  pass(61_000);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, { message: 'two', quiet: true })).rejects.toThrow('keystore:ask-first');
});

test('a failed save grants nothing, a failed revocation blocks use and can be retried', async () => {
  const { consent } = start();
  const restore = blockWrites();
  await expect(consent.forUse(SITE, CERT, 'unwrap', null)).rejects.toThrow(/^keystore:failed$/);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  restore();
  await consent.forUse(SITE, CERT, 'unwrap', null);
  const retry = blockWrites();
  expect(() => consent.revoke(SITE)).toThrow(/^keystore:failed$/);
  expect(consent.accessState(SITE)).toBe('stored');
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  retry();
  consent.revoke(SITE);
  expect(start().consent.accessState(SITE)).toBe('policy');
});

test('a wipe filters the grants without writing ahead of the other records', async () => {
  const { state, consent } = start();
  for (const site of [SITE, OTHER]) await consent.forUse(site, CERT, 'unwrap', null);
  wipeUnwrapGrants(state.data, SITE);
  expect(start().state.data.keystoreUnwrapGrants).toHaveLength(2);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  state.save();
  expect(start().state.data.keystoreUnwrapGrants).toMatchObject([{ origin: OTHER, id: CERT.id }]);
  wipeUnwrapGrants(state.data, null);
  state.save();
  expect(start().state.data.keystoreUnwrapGrants).toEqual([]);
});

test('queued messages share one Always allow without acquiring a separate timed grant', async () => {
  const { consent, state, asked } = start();
  await Promise.all(['one', 'two'].map((message) => consent.forUse(SITE, CERT, 'unwrap', null, { message })));
  expect(asked).toHaveLength(1);
  expect(state.data.keystoreUnwrapGrants).toMatchObject([{ origin: SITE, id: CERT.id }]);
  savedUnwrapGrants(state, () => KEY).remove(() => true);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});

test('Take back removes the grant even when forgetting instance access throws', async () => {
  const { consent } = start('always', {
    instance: { allowedByPolicy: () => true, isStored: () => true, store: () => {}, forget: () => { throw new Error('private path'); } },
  });
  await consent.forUse(SITE, CERT, 'unwrap', null);
  expect(() => consent.revoke(SITE)).toThrow(/^keystore:failed$/);
  for (const reader of [consent, start().consent]) {
    await expect(reader.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  }
});

test('a late or unreadable policy neither grants access nor erases a saved choice', async () => {
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  const policy = { off: false, origins: [SITE], rememberUnwrap: true };
  const options = { rememberUnwrap, off: keystoreOffByPolicy, canKeep: (site: string) => keystoreAllowedOrigins().includes(site) };
  setKeystorePolicies(undefined);
  const { consent } = start('deny', options);
  const stop = onKeystorePolicyChanged(() => consent.policyChanged());
  try {
    await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:unsupported');
    setKeystorePolicies(policy);
    await consent.forUse(SITE, CERT, 'unwrap', null, quiet);
    await start('deny', options).consent.forUse(SITE, CERT, 'unwrap', null, quiet);
    setKeystorePolicies(undefined);
    expect(consent.accessState(SITE)).toBe('off');
    setKeystorePolicies(policy);
    await consent.forUse(SITE, CERT, 'unwrap', null, quiet);
    setKeystorePolicies({ ...policy, rememberUnwrap: false });
    expect(start().state.data.keystoreUnwrapGrants).toEqual([]);
  } finally {
    stop();
    setKeystorePolicies(undefined);
  }
});

test('a full disk during startup and policy changes never overrides a refusal', async () => {
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  const restore = blockWrites();
  let off = true;
  const { consent } = start('deny', { off: () => off });
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow(/^keystore:unsupported$/);
  off = false;
  consent.policyChanged();
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  restore();
  consent.policyChanged();
  expect(start().state.data.keystoreUnwrapGrants).toEqual([]);
});

test('a later profile save finishes a failed revocation without another Take back', async () => {
  const { state, consent } = start();
  await consent.forUse(SITE, CERT, 'unwrap', null);
  const restore = blockWrites();
  expect(() => consent.revoke(SITE)).toThrow('keystore:failed');
  expect(consent.accessState(SITE)).toBe('stored');
  restore();
  state.save();
  expect(consent.accessState(SITE)).toBe('policy');
  expect(start().consent.accessState(SITE)).toBe('policy');
});

test('neither a missing certificate ID nor a pending Settings retry authorizes use', () => {
  const grants = savedUnwrapGrants(new StateFile(path.join(dir, 'shell-state.json')), () => KEY);
  grants.store(SITE, CERT.id);
  expect(grants.hasOrigin(SITE)).toBe(true);
  expect(grants.has(SITE, undefined as unknown as string)).toBe(false);
  blockWrites();
  expect(grants.remove(() => true)).toBe(false);
  expect(grants.hasOrigin(SITE)).toBe(true);
  expect(grants.has(SITE, CERT.id)).toBe(false);
});

test('new first-use consent cannot revive an earlier grant', async () => {
  await start().consent.forUse(SITE, CERT, 'unwrap', null);
  let enabled = false;
  const { consent, asked } = start('session', {
    instance: { allowedByPolicy: () => false, isStored: () => enabled, store: () => { enabled = true; }, forget: () => {} },
  });
  await consent.forList(SITE, null);
  expect(asked.map((q) => q.kind)).toEqual(['first-use']);
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
  expect(start().state.data.keystoreUnwrapGrants).toEqual([]);
});

test('a queued dialog checks the rate again before showing it and Deny revokes the grant', async () => {
  const other = { ...CERT, id: 'b'.repeat(64) };
  await start().consent.forUse(SITE, other, 'unwrap', null);
  const questions: ConsentQuestion[] = [];
  let allow!: (answer: ConsentAnswer) => void;
  const { consent } = start('deny', { ask: async (question) => {
    questions.push(question);
    if (questions.length === 1) return new Promise<ConsentAnswer>((resolve) => { allow = resolve; });
    return 'deny';
  } });
  const first = consent.forUse(SITE, CERT, 'unwrap', null, { message: 'one' });
  await expect.poll(() => !!allow).toBe(true);
  const second = consent.forUse(SITE, CERT, 'unwrap', null, { message: 'two' });
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await consent.forUse(SITE, other, 'unwrap', null, quiet);
  allow('always');
  await first;
  await expect(second).rejects.toThrow('keystore:cancelled');
  expect(questions).toMatchObject([{ overRate: false }, { overRate: true }]);
  expect(start().state.data.keystoreUnwrapGrants).toMatchObject([{ origin: SITE, id: other.id }]);
});

test('a failed Always allow does not reset the rate limit for other certificates', async () => {
  const { consent } = start();
  for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await consent.forUse(SITE, CERT, 'unwrap', null);
  blockWrites();
  await expect(consent.forUse(SITE, { ...CERT, id: 'b'.repeat(64) }, 'unwrap', null)).rejects.toThrow('keystore:failed');
  await expect(consent.forUse(SITE, CERT, 'unwrap', null, quiet)).rejects.toThrow('keystore:ask-first');
});

for (const why of ['rate warning', 'PIN cancellations']) {
  test(`a failed removal after ${why} still refuses the message and counts towards the pause`, async () => {
    await start().consent.forUse(SITE, CERT, 'unwrap', null);
    const { consent, asked } = start('deny');
    blockWrites();
    if (why === 'rate warning') {
      for (let i = 0; i < RATE_CAP_PER_MINUTE; i++) await consent.forUse(SITE, CERT, 'unwrap', null, quiet);
      await expect(consent.forUse(SITE, CERT, 'unwrap', null, { message: 'first' })).rejects.toThrow(/^keystore:cancelled$/);
    } else {
      for (let i = 0; i < CANCELS_TO_DENY; i++) consent.noteOutcome(SITE, CERT.id, 'unwrap', 'cancelled', 'first');
    }
    await expect(consent.forUse(SITE, CERT, 'unwrap', null, { quiet: true, message: 'first' })).rejects.toThrow('keystore:cancelled');
    for (let i = 1; i < DENIES_TO_PAUSE; i++) {
      await expect(consent.forUse(SITE, CERT, 'unwrap', null, { message: String(i) })).rejects.toThrow('keystore:cancelled');
    }
    const count = asked.length;
    await expect(consent.forUse(SITE, CERT, 'unwrap', null, { message: 'last' })).rejects.toThrow('keystore:cancelled');
    expect(asked).toHaveLength(count);
  });
}
