// The app lock's count of PIN guesses, with a clock of the test's own.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { AppLockGate } from '../src/main/app-lock-gate';

let folder: string;
test.beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'bulwark-gate-'));
});
test.afterEach(() => rmSync(folder, { recursive: true, force: true }));

test('a wait stored while the clock was ahead ends after its own length, counted once', () => {
  const file = path.join(folder, 'lock.json');
  const now = 1_000_000;
  const ahead = now + 365 * 24 * 60 * 60_000;
  const opened = () => {
    const gate = new AppLockGate();
    gate.init(file);
    return gate;
  };
  const gate = opened();
  gate.enroll(new Uint8Array(32).fill(1));
  for (let i = 0; i < 5; i += 1) expect(gate.guess(ahead)).toBe(0);
  expect(gate.guess(ahead)).toBe(ahead + 30_000);

  // The clock is right again. The wait is the one five guesses cost, from here on.
  expect(opened().guess(now)).toBe(now + 30_000);
  expect(opened().guess(now + 20_000)).toBe(now + 30_000);
  expect(opened().guess(now + 30_000)).toBe(0);
  expect(opened().guess(now + 30_000)).toBe(now + 90_000);
});
