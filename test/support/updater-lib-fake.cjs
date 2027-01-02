// Stands in for dist/updater-lib.cjs (electron-updater) in test/updater-wiring-unit.spec.ts. Its
// executor works as builder-util-runtime's does: `request` and `download` go through
// `createRequest`, all looked up on the object, so whatever updater.ts wraps them with runs.
// `download` follows `globalThis.__updaterLib.redirects` hop by hop, each a new request, and
// fails with the first request that fails, as ElectronHttpExecutor's manual redirects do.
// Files come from `__updaterLib.files` by name; anything else is a 404.
const lib = () => globalThis.__updaterLib;

class CancellationToken {
  cancel() {}
}

const listeners = {};
const emit = (event, ...args) => {
  for (const listener of listeners[event] ?? []) listener(...args);
};

const executor = {
  createRequest(options) {
    const handlers = {};
    const request = {
      trackers: 0,
      once(event, handler) {
        if (event === 'abort') request.trackers += 1;
        (handlers[event] ??= []).push(handler);
        return request;
      },
      on(event, handler) {
        return request.once(event, handler);
      },
      abort() {},
      listenerCount: (event) => (handlers[event] ?? []).length,
      emit() {},
    };
    lib().made.push({ host: options.hostname, path: String(options.path).split('?')[0], request });
    return request;
  },
  async request(options) {
    executor.createRequest(options);
    const path = String(options.path).split('?')[0];
    const name = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
    if (!(name in lib().files)) throw Object.assign(new Error('HTTP error: Not found'), { statusCode: 404 });
    return lib().files[name];
  },
  download(url, destination) {
    return new Promise((resolve, reject) => {
      let failed = false;
      const hop = (target, n) => {
        const request = executor.createRequest({ protocol: target.protocol, hostname: target.hostname, path: target.pathname, redirect: 'manual' }, () => {});
        request.once('error', (error) => {
          failed = true;
          reject(error);
        });
        setImmediate(() => {
          if (failed) return;
          const next = lib().redirects[n];
          if (next) hop(new URL(next), n + 1);
          else setImmediate(() => !failed && resolve(destination));
        });
      };
      hop(url, 0);
    });
  },
};

let feed = null;

const autoUpdater = {
  get httpExecutor() {
    if (lib().throwOnExecutor > 0) {
      lib().throwOnExecutor -= 1;
      throw new Error('wiring broke here');
    }
    return executor;
  },
  autoInstallOnAppQuit: false,
  netSession: {
    webRequest: { onBeforeRequest() {} },
    fetch: async () => (lib().feed == null ? { ok: false, text: async () => '' } : { ok: true, text: async () => lib().feed }),
  },
  on(event, listener) {
    (listeners[event] ??= []).push(listener);
    return autoUpdater;
  },
  listenerCount: (event) => (listeners[event] ?? []).length,
  setFeedURL(options) {
    feed = options;
    lib().feeds.push(options);
  },
  /** The manifest's address, as the provider updater.ts chose would ask for it. */
  manifestUrl() {
    const base = feed?.provider === 'generic' ? feed.url : `https://github.com/bulwarkmail/desktop/releases/download/${lib().tag}/`;
    return new URL(lib().manifestName, base);
  },
  async checkForUpdates() {
    lib().checks += 1;
    try {
      const url = autoUpdater.manifestUrl();
      const text = await executor.request({ protocol: url.protocol, hostname: url.hostname, path: url.pathname });
      await lib().hold;
      const version = /^version:\s*(\S+)/m.exec(text)[1];
      autoUpdater.info = { version, url: new URL(/url:\s*(\S+)/.exec(text)[1], url), sha512: /sha512:\s*(\S+)/.exec(text)[1] };
      return { updateInfo: { version } };
    } catch (error) {
      emit('error', error);
      throw error;
    }
  },
  async downloadUpdate() {
    lib().downloads += 1;
    const { version, url, sha512 } = autoUpdater.info;
    try {
      await executor.download(url, 'pending', { sha512 });
      // As NsisUpdater does with the file it has just downloaded.
      const refused = await autoUpdater.verifyUpdateCodeSignature?.(['Rath & Blume GbR'], 'pending');
      if (refused) throw Object.assign(new Error(`New version ${version} is not signed by the application owner: ${refused}`), { code: 'ERR_UPDATER_INVALID_SIGNATURE' });
    } catch (error) {
      emit('error', error);
      throw error;
    }
    emit('update-downloaded', { version });
    return ['pending'];
  },
  quitAndInstall(silent, runAfter) {
    lib().installs += 1;
    lib().installedWith = { silent, runAfter };
    if (lib().installFails) emit('error', new Error('spawn EACCES'));
    // electron-updater ends the app itself.
    // As AppImageUpdater does for a file with its version in its name.
    if (lib().renamed) emit('appimage-filename-updated', lib().renamed);
  },
};

module.exports = { autoUpdater, CancellationToken };
