// Stands in for dist/updater-lib.cjs (electron-updater) in test/updater-wiring-unit.spec.ts. Its
// executor works as builder-util-runtime's does: `request` goes through `createRequest`, both
// looked up on the object, so whatever updater.ts wraps them with runs. Files come from
// `globalThis.__updaterLib.files` by name; anything else is a 404.
const lib = () => globalThis.__updaterLib;

class CancellationToken {
  cancel() {}
}

const listeners = {};

const executor = {
  createRequest(options) {
    const request = {
      trackers: 0,
      once(event) {
        if (event === 'abort') request.trackers += 1;
        return request;
      },
      abort() {},
      listenerCount: () => 0,
      emit() {},
    };
    lib().made.push({ path: String(options.path).split('?')[0], request });
    return request;
  },
  async request(options) {
    executor.createRequest(options);
    const path = String(options.path).split('?')[0];
    const name = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
    if (!(name in lib().files)) throw Object.assign(new Error('HTTP error: Not found'), { statusCode: 404 });
    return lib().files[name];
  },
};

const autoUpdater = {
  httpExecutor: executor,
  netSession: { webRequest: { onBeforeRequest() {} }, fetch: async () => ({ ok: false, text: async () => '' }) },
  on(event, listener) {
    (listeners[event] ??= []).push(listener);
    return autoUpdater;
  },
  listenerCount: (event) => (listeners[event] ?? []).length,
  setFeedURL() {},
  async checkForUpdates() {
    lib().checks += 1;
    try {
      const text = await executor.request({ protocol: 'https:', hostname: 'github.com', path: `/bulwarkmail/desktop/releases/download/v9.9.9/${lib().manifestName}` });
      return { updateInfo: { version: /^version:\s*(\S+)/m.exec(text)[1] } };
    } catch (error) {
      for (const listener of listeners.error ?? []) listener(error);
      throw error;
    }
  },
  async downloadUpdate() {
    lib().downloads += 1;
    return [];
  },
  quitAndInstall() {
    lib().installs += 1;
  },
};

module.exports = { autoUpdater, CancellationToken };
