import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { fromBase64 } from '../src/main/pqc/bytes';
import { manifestRefused } from '../src/main/update-rules';
import { guardUpdateRequests, newSigningKey, signManifest, type UpdateExecutor } from '../src/main/update-signature';

/**
 * Redirects and the download cache with electron-updater's own code: its ElectronHttpExecutor
 * (download, downloadToBuffer, the manual redirects of Electron's net) and DownloadedUpdateHelper.
 * Only the transport is replaced: Electron's `net.request` by Node's http to a local server
 * that answers for github.com and GitHub's download host, and turns a 3xx into the `redirect`
 * event Electron's net gives with `redirect: "manual"`.
 */

const require = createRequire(import.meta.url);
const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor.js') as { ElectronHttpExecutor: new (login: () => void) => UpdateExecutor & Record<string, unknown> };
const { CancellationToken } = require('builder-util-runtime') as { CancellationToken: new () => unknown };
const { DownloadedUpdateHelper } = require('electron-updater/out/DownloadedUpdateHelper.js') as {
  DownloadedUpdateHelper: new (cacheDir: string) => { cacheDirForPendingUpdate: string; validateDownloadedPath(file: string, info: unknown, fileInfo: unknown, logger: unknown): Promise<string | null> };
};
const { GenericProvider } = require('electron-updater/out/providers/GenericProvider.js') as {
  GenericProvider: new (configuration: unknown, updater: unknown, runtimeOptions: unknown) => { getLatestVersion(): Promise<{ version: string }>; resolveFiles(info: unknown): { url: URL; info: { sha512: string; url: string } }[] };
};

const RELEASE = '/bulwarkmail/desktop/releases/download/v1.2.0';
const INSTALLER = 'Bulwark-Setup-1.2.0-x64.exe';
const ASSETS = 'release-assets.githubusercontent.com';
const bytes = Buffer.from('the installer the manifest names');
const sha512 = createHash('sha512').update(bytes).digest('base64');
/** The differential download: the running version's installer, and the new one, which differs in its second block. */
const oldBytes = Buffer.from('AAAABBBB');
const newBytes = Buffer.from('AAAACCCC');
const manifest = `version: 1.2.0\nfiles:\n  - url: ${INSTALLER}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${INSTALLER}\nsha512: ${sha512}\n`;

let server: Server;
let port: number;
let work: string;
let key: Awaited<ReturnType<typeof newSigningKey>>;
/** Where the installer's first hop goes, per test. */
let firstHop = `https://${ASSETS}/asset/1`;
const hits: string[] = [];
/** Requests the code under test aborted, by place. */
const aborted: string[] = [];

test.beforeAll(async () => {
  key = await newSigningKey();
  const sig = await signManifest(fromBase64(key.secretKey), 'latest.yml', Buffer.from(manifest));
  work = mkdtempSync(path.join(tmpdir(), 'bulwark-redirect-'));
  server = createServer((req, res) => {
    const place = `${req.headers.host}${req.url}`;
    hits.push(place);
    const redirect = (to: string) => {
      res.writeHead(302, { location: to });
      res.end();
    };
    if (place === `github.com${RELEASE}/latest.yml`) res.end(manifest);
    else if (place === `github.com${RELEASE}/latest.yml.sig`) res.end(sig);
    else if (place === `github.com${RELEASE}/${INSTALLER}` || place === `github.com${RELEASE}/${INSTALLER}.blockmap`) redirect(firstHop);
    else if (place === `${ASSETS}/asset/1`) res.end(bytes);
    else if (place === `${ASSETS}/asset/new` && req.headers.range) {
      const [start, end] = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range))!.slice(1).map(Number);
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${newBytes.length}` });
      res.end(newBytes.subarray(start, end + 1));
    }
    else if (place === `${ASSETS}/asset/hop`) redirect(`https://${ASSETS}/asset/1`);
    else if (place === `${ASSETS}/asset/away`) redirect(`https://github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER}`);
    else if (place === 'evilgithubusercontent.com/asset/1') res.end(bytes);
    else if (place.startsWith('github.com/neworg/')) res.end(bytes);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(work, { recursive: true, force: true });
});

/** electron-updater's executor, sending through Node's http to the local server. */
function executor(): UpdateExecutor & Record<string, unknown> {
  const instance = new ElectronHttpExecutor(() => {});
  instance.createRequest = (options: Record<string, unknown>, callback: (response: IncomingMessage) => void) => {
    const send = (host: string, requestPath: string) => httpRequest({ host: '127.0.0.1', port, method: String(options.method ?? 'GET'), path: requestPath, headers: { ...(options.headers as object), host } });
    const request = send(String(options.hostname), String(options.path));
    // Electron's net: `followRedirect()`, one method on the request, goes on to the place the last
    // `redirect` event named.
    let pending: URL | null = null;
    const answered = (response: IncomingMessage, from: string) => {
      const location = response.headers.location;
      if (options.redirect === 'manual' && response.statusCode! >= 300 && response.statusCode! < 400 && location) {
        response.resume();
        pending = new URL(location, `https://${from}`);
        request.emit('redirect', response.statusCode, 'GET', pending.href);
        return;
      }
      callback(response);
    };
    (request as unknown as { followRedirect: () => void }).followRedirect = () => {
      const to = pending;
      if (!to) throw new Error('followRedirect before a redirect');
      pending = null;
      const next = send(to.host, `${to.pathname}${to.search}`);
      next.on('response', (again) => answered(again, to.host));
      next.on('error', (error) => request.emit('error', error));
      next.end();
    };
    request.on('response', (response) => answered(response, String(options.hostname)));
    // ElectronHttpExecutor aborts the request it was redirected from: close it quietly.
    (request as unknown as { abort: () => void }).abort = () => {
      aborted.push(`${String(options.hostname)}${String(options.path)}`);
      request.destroy();
    };
    return request;
  };
  return instance;
}

/** An executor with the guard on and the release's latest.yml verified, as after a good check. */
async function checked(log: string[] = []) {
  const ex = executor();
  guardUpdateRequests(ex, { mode: 'require', keys: [{ name: 'k', alg: key.alg, publicKey: key.publicKey }], log: (level, line) => log.push(`${level} ${line}`), owner: 'bulwarkmail', repo: 'desktop', platform: 'win32', arch: 'x64', currentVersion: '1.1.0' });
  const provider = new GenericProvider({ provider: 'generic', url: `https://github.com${RELEASE}/` }, { channel: null, isAddNoCacheQuery: false }, { executor: ex, platform: 'win32', isUseMultipleRangeRequest: false });
  const info = await provider.getLatestVersion();
  const [file] = provider.resolveFiles(info);
  return { ex, info, file };
}

/** A download's end within two seconds: what it resolved to, what it failed with, or that it hangs. */
async function settle(run: Promise<unknown>): Promise<{ ok?: unknown; error?: unknown; pending?: true }> {
  return Promise.race([run.then((ok) => ({ ok }), (error: unknown) => ({ error })), new Promise<{ pending: true }>((resolve) => setTimeout(() => resolve({ pending: true }), 2000))]);
}

function download(ex: UpdateExecutor, url: URL, name: string) {
  return ex.download!(url, path.join(work, name), { sha512, cancellationToken: new CancellationToken() });
}

test.describe("redirects through electron-updater's executor, with the guard on (M1)", () => {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  test.beforeEach(() => {
    uncaught.length = 0;
    hits.length = 0;
    process.on('uncaughtException', record);
  });
  test.afterEach(() => {
    process.off('uncaughtException', record);
  });

  test('a hop to GitHub\'s download host comes down, checked against the manifest', async () => {
    firstHop = `https://${ASSETS}/asset/1`;
    const { ex, file } = await checked();
    const result = await settle(download(ex, file.url, 'one'));
    expect(result.error).toBeUndefined();
    expect(readFileSync(path.join(work, 'one'))).toEqual(bytes);
    expect(hits).toContain(`${ASSETS}/asset/1`);
  });

  test('a chain of allowed hops comes down', async () => {
    firstHop = `https://${ASSETS}/asset/hop`;
    const { ex, file } = await checked();
    expect((await settle(download(ex, file.url, 'chain'))).error).toBeUndefined();
    expect(readFileSync(path.join(work, 'chain'))).toEqual(bytes);
  });

  test('a hop elsewhere is refused: the download fails with the refusal, nothing throws, nothing is fetched there', async () => {
    firstHop = `https://github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER}`;
    const log: string[] = [];
    const { ex, file } = await checked(log);
    const result = await settle(download(ex, file.url, 'away'));
    expect(result.pending).toBeUndefined();
    expect(manifestRefused(result.error), String(result.error)).toBe(true);
    expect(log.join('\n')).toContain(`https://github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER} is not a request the updater makes`);
    expect(hits.some((hit) => hit.startsWith('github.com/neworg/'))).toBe(false);
    expect(existsSync(path.join(work, 'away'))).toBe(false);
    expect(uncaught).toEqual([]);
    // The same executor still downloads once the release points somewhere it may.
    firstHop = `https://${ASSETS}/asset/1`;
    expect((await settle(download(ex, file.url, 'after'))).error).toBeUndefined();
  });

  test('a refused hop deeper in a chain, and a host that only ends like GitHub\'s, are refused too', async () => {
    for (const hop of [`https://${ASSETS}/asset/away`, 'https://evilgithubusercontent.com/asset/1']) {
      firstHop = hop;
      const { ex, file } = await checked();
      const result = await settle(download(ex, file.url, 'deep'));
      expect(manifestRefused(result.error), `${hop}: ${String(result.error ?? result.pending)}`).toBe(true);
    }
    expect(hits.some((hit) => hit.startsWith('github.com/neworg/') || hit.startsWith('evilgithubusercontent.com'))).toBe(false);
    expect(uncaught).toEqual([]);
  });

  test('a blockmap whose redirect is refused fails, does not hang, and the log does not say nothing came down', async () => {
    firstHop = `https://github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER}.blockmap`;
    const log: string[] = [];
    const { ex, file } = await checked(log);
    const result = await settle(ex.downloadToBuffer!(new URL(`${file.url.href}.blockmap`), { cancellationToken: new CancellationToken() }));
    expect(manifestRefused(result.error), String(result.error ?? result.pending)).toBe(true);
    // electron-updater falls back to the whole installer then, which can still come down.
    const line = log.find((entry) => entry.includes('neworg'))!;
    expect(line).toContain('may download the whole installer instead');
    expect(line).not.toContain('Nothing was downloaded');
    expect(String((result.error as Error).message)).not.toContain('Nothing was downloaded');
    expect(uncaught).toEqual([]);
  });
});

test.describe("electron-updater's differential download, with the guard on", () => {
  const { GenericDifferentialDownloader } = require('electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js') as {
    GenericDifferentialDownloader: new (info: unknown, executor: unknown, options: unknown) => { download(oldMap: unknown, newMap: unknown): Promise<void> };
  };
  const blockmap = (checksums: string[]) => ({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes: [4, 4] }] });
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  test.beforeEach(() => {
    uncaught.length = 0;
    hits.length = 0;
    process.on('uncaughtException', record);
  });
  test.afterEach(() => {
    process.off('uncaughtException', record);
  });

  /** The second block comes down by a range request to the verified installer's address, which redirects. */
  async function differential(name: string) {
    const { ex, file } = await checked();
    writeFileSync(path.join(work, `${name}.old`), oldBytes);
    const downloader = new GenericDifferentialDownloader({ sha512: createHash('sha512').update(newBytes).digest('base64'), size: newBytes.length }, ex, {
      newUrl: file.url,
      oldFile: path.join(work, `${name}.old`),
      newFile: path.join(work, `${name}.new`),
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      isUseMultipleRangeRequest: false,
      requestHeaders: {},
      cancellationToken: new CancellationToken(),
    });
    return settle(downloader.download(blockmap(['a', 'b']), blockmap(['a', 'c'])));
  }

  test('a range request redirected to GitHub\'s download host ends with the verified file', async () => {
    firstHop = `https://${ASSETS}/asset/new`;
    const result = await differential('allowed');
    expect(result.error, String(result.error)).toBeUndefined();
    expect(result.pending).toBeUndefined();
    expect(readFileSync(path.join(work, 'allowed.new'))).toEqual(newBytes);
    expect(hits).toContain(`${ASSETS}/asset/new`);
  });

  test('a range request redirected anywhere else ends with the refusal, and nothing is fetched there', async () => {
    firstHop = `https://github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER}`;
    aborted.length = 0;
    const result = await differential('away');
    // The range request whose redirect was refused is aborted, not left open (the downloader has
    // already pointed its options at the redirect's target, so that is the place it shows).
    expect(aborted).toEqual([`github.com/neworg/desktop/releases/download/v1.2.0/${INSTALLER}`]);
    expect(result.pending).toBeUndefined();
    expect(manifestRefused(result.error), String(result.error)).toBe(true);
    expect(hits.some((hit) => hit.startsWith('github.com/neworg/'))).toBe(false);
    expect(uncaught).toEqual([]);
  });
});

test('a refused redirect with nobody listening for errors throws nothing, and is aborted, not followed', async () => {
  const { EventEmitter } = await import('node:events');
  let followed = 0;
  let aborts = 0;
  const executor: UpdateExecutor = {
    request: async () => '',
    createRequest: () => {
      const request = new EventEmitter() as InstanceType<typeof EventEmitter> & { followRedirect: () => void; abort: () => void };
      request.followRedirect = () => {
        followed += 1;
      };
      request.abort = () => {
        aborts += 1;
      };
      return request;
    },
  };
  guardUpdateRequests(executor, { mode: 'require', keys: [{ name: 'k', alg: key.alg, publicKey: key.publicKey }], log: () => {}, owner: 'bulwarkmail', repo: 'desktop', platform: 'win32', arch: 'x64', currentVersion: '1.1.0' });
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  process.on('uncaughtException', record);
  try {
    const request = executor.createRequest!({ protocol: 'https:', hostname: ASSETS, path: '/asset/1' }, () => {}) as InstanceType<typeof import('node:events').EventEmitter> & { followRedirect: () => void };
    request.emit('redirect', 302, 'GET', 'https://github.com/neworg/desktop/x');
    request.followRedirect();
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(followed).toBe(0);
    expect(aborts).toBe(1);
    expect(uncaught).toEqual([]);
    // An allowed hop is followed.
    request.emit('redirect', 302, 'GET', `https://${ASSETS}/asset/2`);
    request.followRedirect();
    expect(followed).toBe(1);
  } finally {
    process.off('uncaughtException', record);
  }
});

test.describe("electron-updater's download cache", () => {
  /** A pending folder as an earlier run left it: a file and the update-info.json naming it. */
  function pending(cacheDir: string, content: Buffer, claimed: string) {
    const helper = new DownloadedUpdateHelper(cacheDir);
    mkdirSync(helper.cacheDirForPendingUpdate, { recursive: true });
    writeFileSync(path.join(helper.cacheDirForPendingUpdate, INSTALLER), content);
    writeFileSync(path.join(helper.cacheDirForPendingUpdate, 'update-info.json'), JSON.stringify({ fileName: INSTALLER, sha512: claimed, isAdminRightsRequired: false }));
    return helper;
  }
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  test('a file left from before the pin, or from a refused check, is taken only if it is what the verified manifest names', async () => {
    const { info, file } = await checked();
    const target = (helper: { cacheDirForPendingUpdate: string }) => path.join(helper.cacheDirForPendingUpdate, INSTALLER);
    // Other bytes, honestly described: thrown away.
    const other = Buffer.from('an installer from an unsigned manifest');
    let helper = pending(mkdtempSync(path.join(work, 'cache-')), other, createHash('sha512').update(other).digest('base64'));
    expect(await helper.validateDownloadedPath(target(helper), info, file, logger)).toBeNull();
    expect(existsSync(target(helper))).toBe(false);
    // Other bytes claiming the verified checksum: hashed from disk, thrown away.
    helper = pending(mkdtempSync(path.join(work, 'cache-')), other, sha512);
    expect(await helper.validateDownloadedPath(target(helper), info, file, logger)).toBeNull();
    // Exactly the bytes the verified manifest names: those may be reused.
    helper = pending(mkdtempSync(path.join(work, 'cache-')), bytes, sha512);
    expect(await helper.validateDownloadedPath(target(helper), info, file, logger)).toBe(target(helper));
  });
});
