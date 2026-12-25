#!/usr/bin/env node
// Signs the app a build job of the release workflow packed, and makes the installers from it.
// It runs in the job that holds the signing keys (release.yml, windows-sign and macos-sign), and
// never starts anything from the app it is given.
//
//   node scripts/sign-app.mjs win     release/win-unpacked and release/win-arm64-unpacked
//   node scripts/sign-app.mjs mac     release/mac-universal/Bulwark.app
//
// This is electron-builder's own run with one step changed: where it would pack the app, it takes
// the packed one (`electron-builder --dir`) and goes on with signing. Its `--prepackaged` can't
// do this: it signs nothing inside the app, writes no app-update.yml, and takes one architecture
// a run, so the second one's latest.yml would replace the first one's.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, MacPackager, WinPackager } from 'electron-builder';

/** The name in the certificate, in app-update.yml, and what installs compare the next installer's signer with. */
export const PUBLISHER = 'Rath & Blume GbR';

const PLATFORMS = {
  win: {
    options: { win: [], x64: true, arm64: true },
    config: {
      win: {
        azureSignOptions: {
          endpoint: 'https://plc.codesigning.azure.net/',
          codeSigningAccountName: 'Bulwark',
          certificateProfileName: 'bulwark-desktop',
          publisherName: PUBLISHER,
        },
      },
    },
  },
  mac: { options: { mac: [], universal: true }, config: {} },
};

/** Links that lead out of the app. Whatever writes to or packs the app would follow them. */
export function findOutsideLinks(root) {
  const real = realpathSync(root);
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) walk(file);
      if (!stat.isSymbolicLink()) continue;
      let target;
      try {
        target = realpathSync(file);
      } catch {
        // Leads nowhere.
      }
      if (!target?.startsWith(real + path.sep)) found.push(path.relative(root, file));
    }
  };
  walk(root);
  return found;
}

/** electron-builder's packager for a platform, for an app that is packed already. */
export function signingPackager(Packager) {
  return class extends Packager {
    async doPack({ outDir, appOutDir, arch, targets, platformName, platformSpecificBuildOptions }) {
      if (!existsSync(appOutDir)) throw new Error(`no packed app in ${appOutDir}`);
      const links = findOutsideLinks(appOutDir);
      if (links.length) throw new Error(`links that lead out of ${appOutDir}: ${links.slice(0, 20).join(', ')}`);
      // electron-builder writes app-update.yml here, with the publisher on Windows. Our own
      // after-pack.cjs ran when the app was packed, and is off in this run (signingOptions).
      await this.info.emitAfterPack({ appOutDir, outDir, arch, targets, packager: this, electronPlatformName: platformName });
      const update = path.join(this.getResourcesDir(appOutDir), 'app-update.yml');
      if (!existsSync(update)) throw new Error(`no app-update.yml in ${appOutDir}`);
      if (platformName === 'win32' && !readFileSync(update, 'utf8').includes(PUBLISHER)) throw new Error(`${update} doesn't name ${PUBLISHER}`);
      // The updater asks this file whether the copy can replace itself. after-pack.cjs wrote "no":
      // the build job signs nothing.
      if (platformName === 'darwin') writeFileSync(path.join(this.getResourcesDir(appOutDir), 'bulwark-build.json'), `${JSON.stringify({ macSigned: true })}\n`);
      await this.doSignAfterPack(outDir, appOutDir, platformName, arch, platformSpecificBuildOptions, targets);
    }

    /** Windows: the icon and the version strings are in the exe since it was packed. */
    async signAndEditResources(file) {
      await this.signIf(file);
    }
  };
}

/** What electron-builder's build() gets. */
export function signingOptions(platform) {
  const { options, config } = PLATFORMS[platform];
  const Packager = signingPackager(platform === 'win' ? WinPackager : MacPackager);
  return {
    ...options,
    publish: 'never',
    config: { ...config, forceCodeSigning: true, beforePack: null, afterPack: null },
    platformPackagerFactory: (info) => new Packager(info),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const platform = process.argv[2];
  if (!Object.hasOwn(PLATFORMS, platform ?? '')) {
    console.error('usage: node scripts/sign-app.mjs win|mac');
    process.exit(1);
  }
  try {
    await build(signingOptions(platform));
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  }
}
