import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { MacPackager, WinPackager } from 'electron-builder';
import { findOutsideLinks, PUBLISHER, signingOptions, signingPackager } from '../scripts/sign-app.mjs';

/** scripts/sign-app.mjs: what happens to a packed app before the installers are made from it. */

let work: string;
test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'bulwark-sign-app-'));
});
test.afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/** A packager that writes down what it was asked to do, with `appUpdate` as electron-builder's app-update.yml. */
function fake(appUpdate: string | null) {
  const calls: string[] = [];
  const resources = path.join(work, 'resources');
  mkdirSync(resources, { recursive: true });
  class Base {
    info = {
      emitAfterPack: async () => {
        calls.push('app-update.yml');
        if (appUpdate !== null) writeFileSync(path.join(resources, 'app-update.yml'), appUpdate);
      },
    };
    getResourcesDir() {
      return resources;
    }
    async doPack() {
      calls.push('pack');
    }
    async doSignAfterPack() {
      const mark = path.join(resources, 'bulwark-build.json');
      calls.push(`sign ${existsSync(mark) ? readFileSync(mark, 'utf8').trim() : ''}`.trim());
    }
    async signIf(file: string) {
      calls.push(`signIf ${file}`);
    }
  }
  const Packager = signingPackager(Base as never) as unknown as new () => { doPack(options: object): Promise<void>; signAndEditResources(file: string): Promise<void> };
  const pack = (platformName: string) => new Packager().doPack({ outDir: work, appOutDir: work, arch: 1, targets: [], platformName, platformSpecificBuildOptions: {} });
  return { calls, pack, packager: new Packager() };
}

test('the packed app gets its app-update.yml and is then signed, and is never packed again', async () => {
  const { calls, pack, packager } = fake(`publisherName:\n  - ${PUBLISHER}\n`);
  await pack('win32');
  expect(calls).toEqual(['app-update.yml', 'sign']);
  await packager.signAndEditResources('Bulwark.exe');
  expect(calls.at(-1)).toBe('signIf Bulwark.exe');
});

test('a signed Mac app says so inside its signature, or it would never update itself', async () => {
  const { calls, pack } = fake('provider: github\n');
  await pack('darwin');
  expect(calls).toEqual(['app-update.yml', 'sign {"macSigned":true}']);
});

test('a Windows app whose app-update.yml is missing or names no publisher makes no installer', async () => {
  await expect(fake(null).pack('win32')).rejects.toThrow('no app-update.yml');
  await expect(fake('provider: github\n').pack('win32')).rejects.toThrow(`doesn't name ${PUBLISHER}`);
});

test('links may only lead to files of the app', async () => {
  test.skip(process.platform === 'win32', 'making links takes a privilege on Windows');
  const app = path.join(work, 'app');
  mkdirSync(path.join(app, 'Versions', 'A'), { recursive: true });
  writeFileSync(path.join(work, 'outside'), '');
  symlinkSync('A', path.join(app, 'Versions', 'Current'));
  expect(findOutsideLinks(app)).toEqual([]);
  symlinkSync('../outside', path.join(app, 'one'));
  symlinkSync('nowhere', path.join(app, 'two'));
  expect(findOutsideLinks(app).sort()).toEqual(['one', 'two']);
});

// sign-app.mjs replaces one step of electron-builder. An upgrade that renames what it builds on fails here.
test('electron-builder still has the steps this builds on', () => {
  for (const Packager of [WinPackager, MacPackager]) {
    const proto = Packager.prototype as unknown as Record<string, unknown>;
    for (const name of ['doPack', 'doSignAfterPack', 'getResourcesDir', 'signApp']) expect(typeof proto[name], `${Packager.name}.${name}`).toBe('function');
  }
  const win = WinPackager.prototype as unknown as Record<string, unknown>;
  for (const name of ['signIf', 'signAndEditResources']) expect(typeof win[name], name).toBe('function');
  expect(String(win.signApp)).toContain('this.signAndEditResources(');
  // Unsigned files stop the run, and the hooks that pack don't run again.
  for (const platform of ['win', 'mac'] as const) {
    expect(signingOptions(platform).config).toMatchObject({ forceCodeSigning: true, beforePack: null, afterPack: null });
  }
  expect(signingOptions('win').config).toMatchObject({ win: { azureSignOptions: { publisherName: 'Rath & Blume GbR' } } });
});
