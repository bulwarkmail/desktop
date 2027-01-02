/**
 * The tray can keep the app alive with nothing behind it: a main window whose page never
 * loaded, or whose renderer died. Nobody would notice, and no mail would come. So a failed
 * load is tried again, sooner on wake, and a crashed page is reloaded, up to a limit. Past
 * that the user is told.
 */

import { powerMonitor, type BrowserWindow } from 'electron';
import { strings } from '../strings';
import { isGatewayFailure, retryTarget, showsLoadErrorPage } from '../load-error';
import { replacingRenderer } from '../windows';
import type { OsHub } from './os-hub';
import { isRetryableLoadError, reloadDelayMs } from './os-rules';

/** Crashes within this window count together. A crash once a week starts afresh. */
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const MAX_CRASH_RELOADS = 3;

export function setupResilience(hub: OsHub, notice: (title: string, body: string) => void): void {
  const { windows } = hub.ctx;

  const watch = (window: BrowserWindow, startUrl: string) => {
    const { webContents } = window;
    let timer: NodeJS.Timeout | null = null;
    let attempts = 0;
    let failedUrl: string | null = null;
    let crashes: number[] = [];

    const stopTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const retry = () => {
      stopTimer();
      if (window.isDestroyed() || !failedUrl) return;
      void window.loadURL(failedUrl).catch(() => {
        // did-fail-load comes as well, and schedules the next one.
      });
    };

    const onWake = () => {
      if (failedUrl) retry();
    };

    const schedule = (url: string) => {
      failedUrl = retryTarget(url, hub.ctx.origin, startUrl);
      stopTimer();
      timer = setTimeout(retry, reloadDelayMs(attempts));
      timer.unref?.();
      attempts += 1;
    };

    let gateway = false;
    webContents.on('did-navigate', (_event, url, status) => {
      gateway = hub.ctx.mode === 'instance' && isGatewayFailure(url, status, hub.ctx.origin);
      if (gateway) schedule(url);
    });

    webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      // A certificate failure's page says what to do. Trying again would only replace it.
      if (!isRetryableLoadError(code)) {
        gateway = false;
        failedUrl = null;
        stopTimer();
        return;
      }
      schedule(url);
    });

    webContents.on('did-finish-load', () => {
      // Chromium's error page finishes loading too, and keeps the address it failed on. So does
      // the app's own (load-error.ts), and trying again goes on behind it.
      const url = webContents.getURL();
      if (gateway || url.startsWith('chrome-error:') || showsLoadErrorPage(webContents, url)) return;
      failedUrl = null;
      attempts = 0;
      stopTimer();
    });

    webContents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit' || window.isDestroyed() || replacingRenderer.has(webContents)) return;
      const now = Date.now();
      crashes = crashes.filter((at) => now - at < CRASH_WINDOW_MS);
      crashes.push(now);
      if (crashes.length > MAX_CRASH_RELOADS) {
        const text = strings();
        notice(text.pageCrashedTitle, text.pageCrashedBody);
        return;
      }
      webContents.reload();
    });

    powerMonitor.on('resume', onWake);
    window.once('closed', () => {
      stopTimer();
      powerMonitor.removeListener('resume', onWake);
    });
  };

  windows.on('created', (managed) => {
    if (managed.type === 'main') watch(managed.window, managed.url);
  });
}
