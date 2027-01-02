import { expect, test } from '@playwright/test';
import { isAppSignIn } from '../src/main/navigation-rules';

const ORIGIN = 'https://bulwark.example.org';
const APP = 'https://chat.example.org';

test('an app the page frames, at any address of its origin, can be signed in to', () => {
  expect(isAppSignIn(new URL(`${APP}/`), ORIGIN, [APP])).toBe(true);
  expect(isAppSignIn(new URL(`${APP}/login?redirect_to=%2F`), ORIGIN, ['https://wiki.example.org', APP])).toBe(true);
});

test('anything else can not', () => {
  // Framed nowhere: a link in a message, a page elsewhere.
  expect(isAppSignIn(new URL(`${APP}/`), ORIGIN, [])).toBe(false);
  expect(isAppSignIn(new URL('https://evil.example.org/'), ORIGIN, [APP])).toBe(false);
  // The instance itself, plain http, credentials in the address.
  expect(isAppSignIn(new URL(`${ORIGIN}/`), ORIGIN, [ORIGIN])).toBe(false);
  expect(isAppSignIn(new URL('http://chat.example.org/'), ORIGIN, ['http://chat.example.org'])).toBe(false);
  expect(isAppSignIn(new URL('https://user:pw@chat.example.org/'), ORIGIN, [APP])).toBe(false);
});
