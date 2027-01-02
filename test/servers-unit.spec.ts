import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import type { ServerRegistry, ServerRegistryOptions } from '../src/main/servers';
import type { ShellState } from '../src/main/state';

/**
 * The real src/main/servers.ts, bundled with Electron, the question window and its words
 * replaced: which servers are kept, and what is asked. Addresses are IP literals, so nothing
 * looks a name up.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const MAIL = 'https://203.0.113.10';
const OTHER_MAIL = 'https://203.0.113.20';
const FILES = 'https://203.0.113.30';

let work: string;
let Registry: typeof ServerRegistry;

test.beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'bw-servers-'));
  const outfile = path.join(work, 'servers.mjs');
  await build({
    entryPoints: [path.join(ROOT, 'src', 'main', 'servers.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'warning',
    plugins: [{
      name: 'stubs',
      setup(plugin) {
        plugin.onResolve({ filter: /^(electron|\.\/message-box|\.\/strings)$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `
            export const BrowserWindow = class {};
            export const strings = () => new Proxy({}, { get: (_target, name) => (...args) => [name, ...args].join(' ') });
            export const showMessageBox = async (options) => ({ response: globalThis.__serverQuestion(options.detail) ? 0 : 1 });
          `,
        }));
      },
    }],
  });
  ({ ServerRegistry: Registry } = (await import(pathToFileURL(outfile).href)) as { ServerRegistry: typeof ServerRegistry });
});

test.afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function world(options: { data?: Partial<ShellState>; allowed?: ServerRegistryOptions['isAllowedByPolicy'] } = {}) {
  const asked: string[] = [];
  (globalThis as unknown as { __serverQuestion: (detail: string) => boolean }).__serverQuestion = (detail) => {
    asked.push(detail);
    return true;
  };
  const data = { approvedServers: [], corsOrigins: [], windowBounds: {}, overlayByOrigin: {}, ...options.data } as ShellState;
  const cors = new Set<string>();
  const make = () => new Registry({
    state: { data, touch: () => {} } as unknown as ServerRegistryOptions['state'],
    cors: {
      set: (origins: string[]) => {
        cors.clear();
        for (const origin of origins) cors.add(origin);
      },
      add: (origin: string) => cors.add(origin),
      remove: (origin: string) => cors.delete(origin),
    } as unknown as ServerRegistryOptions['cors'],
    sendTrusted: () => {},
    ...(options.allowed ? { isAllowedByPolicy: options.allowed } : {}),
  });
  const servers = make();
  const signIn = async (server: string, urls: Record<string, string> = {}) => {
    await servers.prepare(server, null);
    await servers.noteSession(server, urls, null);
  };
  return { data, cors, asked, servers, signIn };
}

test('a host the policy blocks is not asked about', async () => {
  const { data, asked, signIn } = world({ allowed: (origin) => origin === MAIL });
  await signIn(MAIL, { downloadUrl: `${FILES}/{blobId}` });
  expect(asked).toEqual([]);
  expect(data.corsOrigins).toEqual([MAIL]);
});

test('signing out takes the other hosts that server named, but for one another server uses', async () => {
  const { data, cors, asked, servers, signIn } = world();
  const urls = { downloadUrl: `${FILES}/{blobId}` };
  await signIn(MAIL, urls);
  await signIn(OTHER_MAIL, urls);
  expect(asked).toHaveLength(1);
  expect([...cors].sort()).toEqual([MAIL, OTHER_MAIL, FILES].sort());

  servers.forget(MAIL, 'signed-out');
  expect(data.corsOrigins.sort()).toEqual([OTHER_MAIL, FILES].sort());
  expect([...cors].sort()).toEqual([OTHER_MAIL, FILES].sort());

  servers.forget(OTHER_MAIL, 'signed-out');
  expect(data.corsOrigins).toEqual([]);
  expect([...cors]).toEqual([]);
  expect(JSON.stringify(data)).not.toContain('203.0.113');
});

test('overlapping sign-ins share the download question and both keep the answer', async () => {
  const { data, cors, asked, servers, signIn } = world();
  await Promise.all([signIn(MAIL), signIn(OTHER_MAIL)]);
  const urls = { downloadUrl: `${FILES}/{blobId}` };
  await Promise.all([servers.noteSession(MAIL, urls, null), servers.noteSession(OTHER_MAIL, urls, null)]);
  expect(asked).toHaveLength(1);
  servers.forget(MAIL, 'signed-out');
  expect(data.originUsers?.[FILES]).toEqual([OTHER_MAIL]);
  expect(cors.has(FILES)).toBe(true);
  servers.forget(OTHER_MAIL, 'signed-out');
  expect(cors.has(FILES)).toBe(false);
});

test('signing out during the shared question leaves just the other download user', async () => {
  const { data, servers, signIn } = world();
  await Promise.all([signIn(MAIL), signIn(OTHER_MAIL)]);
  const urls = { downloadUrl: `${FILES}/{blobId}` };
  const reports = [servers.noteSession(MAIL, urls, null), servers.noteSession(OTHER_MAIL, urls, null)];
  servers.forget(MAIL, 'signed-out');
  await Promise.all(reports);
  expect(data.originUsers?.[FILES]).toEqual([OTHER_MAIL]);
});

test('a host an account signed in to stays when another server that names it is signed out', async () => {
  const { data, servers, signIn } = world();
  await signIn(MAIL, { uploadUrl: `${FILES}/upload` });
  await signIn(FILES);
  servers.forget(MAIL, 'signed-out');
  expect(data.corsOrigins).toEqual([FILES]);
});

test('a host stored by an older version stays until its own account signs out', async () => {
  const { data, servers, signIn } = world({ data: { corsOrigins: [MAIL, FILES] } });
  await signIn(MAIL, { downloadUrl: `${FILES}/{blobId}` });
  servers.forget(MAIL, 'signed-out');
  expect(data.corsOrigins).toEqual([FILES]);
  servers.forget(FILES, 'signed-out');
  expect(data.corsOrigins).toEqual([]);
});
