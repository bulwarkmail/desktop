import { expect, test } from '@playwright/test';
import {
  chromeOptionsFor,
  MAC_TITLE_BAR_CSS,
  MAC_TITLE_BAR_HEIGHT,
  MAC_TRAFFIC_LIGHT_POSITION,
  OVERLAY_COLOUR,
  shouldInjectMacTitleBarCss,
  TITLE_BAR_HEIGHT,
} from '../src/main/window-logic';

test.describe('window chrome options', () => {
  test('macOS reserves a dedicated top strip for the traffic lights instead of overlapping the toolbar row', () => {
    const options = chromeOptionsFor({
      platform: 'darwin',
      wantsOverlay: true,
      menuBarPinned: false,
      overlayHeight: TITLE_BAR_HEIGHT,
      symbolColor: '#ffffff',
    });
    expect(options).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
      titleBarOverlay: { height: MAC_TITLE_BAR_HEIGHT },
    });
    expect(MAC_TITLE_BAR_HEIGHT).toBe(38);
    expect(MAC_TRAFFIC_LIGHT_POSITION).toEqual({ x: 14, y: 12 });
  });

  test('Windows and Linux keep the transparent overlay at the toolbar row height', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const options = chromeOptionsFor({
        platform,
        wantsOverlay: true,
        menuBarPinned: false,
        overlayHeight: 67,
        symbolColor: '#111111',
      });
      expect(options).toEqual({
        autoHideMenuBar: true,
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: OVERLAY_COLOUR, symbolColor: '#111111', height: 67 },
      });
    }
  });

  test('falls back to a native frame when the overlay is disabled', () => {
    expect(chromeOptionsFor({
      platform: 'darwin',
      wantsOverlay: false,
      menuBarPinned: false,
      overlayHeight: TITLE_BAR_HEIGHT,
      symbolColor: '#ffffff',
    })).toEqual({ autoHideMenuBar: true });

    expect(chromeOptionsFor({
      platform: 'win32',
      wantsOverlay: false,
      menuBarPinned: true,
      overlayHeight: TITLE_BAR_HEIGHT,
      symbolColor: '#ffffff',
    })).toEqual({ autoHideMenuBar: false });
  });
});

test.describe('macOS top-inset stylesheet', () => {
  const ORIGIN = 'https://mail.example.com';

  test('injects only on macOS with overlay active and on the app origin', () => {
    expect(shouldInjectMacTitleBarCss('darwin', true, `${ORIGIN}/en/mail`, ORIGIN)).toBe(true);
    expect(shouldInjectMacTitleBarCss('darwin', false, `${ORIGIN}/en/mail`, ORIGIN)).toBe(false);
    expect(shouldInjectMacTitleBarCss('win32', true, `${ORIGIN}/en/mail`, ORIGIN)).toBe(false);
    expect(shouldInjectMacTitleBarCss('linux', true, `${ORIGIN}/en/mail`, ORIGIN)).toBe(false);
    expect(shouldInjectMacTitleBarCss('darwin', true, 'https://idp.example.com/authorize', ORIGIN)).toBe(false);
    expect(shouldInjectMacTitleBarCss('darwin', true, 'data:text/html,<h1>err</h1>', ORIGIN)).toBe(false);
    expect(shouldInjectMacTitleBarCss('darwin', true, 'not-a-url', ORIGIN)).toBe(false);
  });

  test('pushes the app down under --titlebar-row-height and avoids double padding on rail and drawers', () => {
    expect(MAC_TITLE_BAR_CSS).toContain('--app-top-inset: calc(env(safe-area-inset-top, 0px) + var(--titlebar-row-height));');
    expect(MAC_TITLE_BAR_CSS).toContain('--titlebar-inset: var(--titlebar-row-height);');
    expect(MAC_TITLE_BAR_CSS).toMatch(/html\[data-window-controls-left\] \[data-window-rail\] \{\s*padding-top: 0;/);
    expect(MAC_TITLE_BAR_CSS).toMatch(/--drawer-inset: 0px;/);
    expect(MAC_TITLE_BAR_CSS).toMatch(/--drawer-band: 0px;/);
    expect(MAC_TITLE_BAR_CSS).toMatch(/\[data-window-end-column\] \{\s*padding-top: 0;/);
    expect(MAC_TITLE_BAR_CSS).toMatch(/\[data-window-only\] \{\s*display: none !important;/);
  });
});
