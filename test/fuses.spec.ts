import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { asarFiles, MAX_WINDOWS_PACKAGE_FILES } from '../scripts/package-guard.mjs';
import { realRegistrationSnapshot, removeProfile, tempProfile } from './helpers';

/**
 * Reads the hardening back from the built binary: `npm run pack:test` first. No
 * dependency: the fuse wire is a sentinel in the executable, then a version byte,
 * a length byte, and one byte per fuse ('0' off, '1' on, 'r' removed).
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const UNPACKED = path.join(ROOT, 'release', 'win-unpacked');
const EXE = path.join(UNPACKED, 'Bulwark.exe');
const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';

const FUSES = [
  'runAsNode',
  'enableCookieEncryption',
  'enableNodeOptionsEnvironmentVariable',
  'enableNodeCliInspectArguments',
  'enableEmbeddedAsarIntegrityValidation',
  'onlyLoadAppFromAsar',
  'loadBrowserProcessSpecificV8Snapshot',
  'grantFileProtocolExtraPrivileges',
] as const;

function readFuses(file: string): Record<string, string> {
  const binary = readFileSync(file);
  const at = binary.indexOf(SENTINEL);
  if (at === -1) throw new Error('no fuse wire in this binary');
  const wire = at + SENTINEL.length;
  const version = binary[wire];
  if (version !== 1) throw new Error(`unknown fuse wire version ${version}`);
  const count = binary[wire + 1];
  const out: Record<string, string> = {};
  for (let i = 0; i < count && i < FUSES.length; i += 1) out[FUSES[i]] = String.fromCharCode(binary[wire + 2 + i]);
  return out;
}

function allFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allFiles(full, found);
    else found.push(full);
  }
  return found;
}

test.describe('the packaged app', () => {
  test.skip(!existsSync(EXE), 'run `npm run pack:test` first');

  // The runs below start the package as the user would. A test pack must never point the user's
  // mail links, Default apps or Open with at itself: the folder goes away after the tests.
  let before = '';
  test.beforeAll(() => {
    before = realRegistrationSnapshot();
  });

  test.afterAll(async () => {
    // A reg.exe a start left on its way could still write: give it the time, then look.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(realRegistrationSnapshot(), 'the user\'s Bulwark registration under HKCU').toBe(before);
  });

  test('fuses read back from the built binary', () => {
    const fuses = readFuses(EXE);
    expect(fuses.runAsNode).toBe('0');
    expect(fuses.enableNodeOptionsEnvironmentVariable).toBe('0');
    expect(fuses.enableNodeCliInspectArguments).toBe('0');
    expect(fuses.enableCookieEncryption).toBe('1');
    expect(fuses.enableEmbeddedAsarIntegrityValidation).toBe('1');
    expect(fuses.onlyLoadAppFromAsar).toBe('1');
    expect(fuses.grantFileProtocolExtraPrivileges).toBe('0');
  });

  test('the unfused Electron binary would fail this, so the check can fail', () => {
    const fuses = readFuses(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'));
    expect(fuses.runAsNode).toBe('1');
  });

  test('ELECTRON_RUN_AS_NODE does not turn it into Node', () => {
    const profile = tempProfile('fuse');
    const script = path.join(profile, 'probe.cjs');
    const marker = path.join(profile, 'ran-as-node');
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); process.exit(0);`);
    spawnSync(EXE, [script, `--user-data-dir=${path.join(profile, 'ud')}`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 8000,
    });
    expect(existsSync(marker)).toBe(false);
    removeProfile(profile);
  });

  test('nothing private is in the package', () => {
    const relative = asarFiles(path.join(UNPACKED, 'resources', 'server.asar'));
    expect(relative).toContain('server.js');
    expect(relative).toContain('node_modules/next/package.json');
    expect(relative).toContain('.next/required-server-files.json');
    const outside = relative.filter((file) => !file.startsWith('node_modules/') && !file.startsWith('.next/'));
    for (const file of outside) {
      expect(file, file).not.toMatch(/^(data|local-data|repos)\//);
      expect(file, file).not.toMatch(/(^|\/)\.env/);
      expect(file, file).not.toMatch(/plugin-signing\.key$/);
    }
    expect(relative.some((file) => file.startsWith('.next/cache/'))).toBe(false);
    expect(relative.some((file) => file.startsWith('node_modules/caniuse-lite/'))).toBe(false);
  });

  test('the server is one file plus its native modules, far fewer than it was', () => {
    // Every loose file is written and virus-scanned at each install and update.
    const count = allFiles(UNPACKED).length;
    expect(count).toBeLessThan(process.platform === 'win32' ? MAX_WINDOWS_PACKAGE_FILES : 600);
    const unpacked = allFiles(path.join(UNPACKED, 'resources', 'server.asar.unpacked')).map((file) => file.split(path.sep).join('/'));
    expect(unpacked.some((file) => file.endsWith('.node') && file.includes('@img'))).toBe(true);
    expect(unpacked.every((file) => file.includes('/server.asar.unpacked/node_modules/')), unpacked.join(', ')).toBe(true);
    // Next serves public/ and .next/static straight out of the archive.
    const packed = asarFiles(path.join(UNPACKED, 'resources', 'server.asar'));
    expect(packed).toContain('public/sw.js');
    expect(packed.some((file) => file.startsWith('.next/static/chunks/'))).toBe(true);
  });

  test('the first-run page still works with the file protocol\'s extra privileges off', async () => {
    test.skip(process.platform !== 'win32', 'reads the window title through PowerShell');
    const profile = tempProfile('packwelcome');
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(EXE, [`--user-data-dir=${path.join(profile, 'ud')}`, '--lang=en-US'], { env, stdio: 'ignore' });
    try {
      // The heading is filled in by welcome.js, so finding it means the script ran. Read the way a
      // screen reader does (UI Automation): the window's title is "Bulwark" on every step.
      const script = [
        'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
        `$p = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue`,
        'if (-not $p -or $p.MainWindowHandle -eq 0) { exit }',
        '$root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)',
        '$found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)',
        '$found | ForEach-Object { $_.Current.Name } | Where-Object { $_ }',
      ].join('; ');
      const names = () => spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).stdout;
      await expect.poll(names, { timeout: 40_000, intervals: [1000] }).toMatch(/How do you want to use Bulwark|Wie möchten Sie Bulwark nutzen/);
    } finally {
      child.kill();
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      removeProfile(profile);
    }
  });

  test('the native helper ships unpacked and loads in the process, with the fuses on', async () => {
    test.skip(process.platform !== 'win32', 'reads the loaded modules through PowerShell');
    const file = path.join(UNPACKED, 'resources', 'app.asar.unpacked', 'native', 'bulwark-native.node');
    expect(existsSync(file), 'run npm run pack:dir with cargo on the PATH').toBe(true);
    const profile = tempProfile('packnative');
    const userData = path.join(profile, 'ud');
    mkdirSync(userData, { recursive: true });
    writeFileSync(path.join(userData, 'shell-state.json'), JSON.stringify({ mode: 'standalone' }));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(EXE, [`--user-data-dir=${userData}`], { env, stdio: 'ignore' });
    try {
      const modules = () =>
        spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).Modules | Where-Object { $_.ModuleName -eq 'bulwark-native.node' } | ForEach-Object { $_.FileName }`], { encoding: 'utf8' }).stdout.trim();
      await expect.poll(modules, { timeout: 60_000, intervals: [1000] }).toContain('app.asar.unpacked');
    } finally {
      child.kill();
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      removeProfile(profile);
    }
  });

  test('it starts from the package with the fuses on, and the server listens', async () => {
    const profile = tempProfile('pack');
    const userData = path.join(profile, 'ud');
    mkdirSync(userData, { recursive: true });
    writeFileSync(path.join(userData, 'shell-state.json'), JSON.stringify({ mode: 'standalone' }));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(EXE, [`--user-data-dir=${userData}`], { env, stdio: 'ignore' });
    try {
      const log = path.join(userData, 'logs', 'server.log');
      await expect
        .poll(() => (existsSync(log) ? statSync(log).size : 0), { timeout: 90_000 })
        .toBeGreaterThan(0);
      // The server's admin password was hashed: its start-up chain ran.
      await expect
        .poll(() => existsSync(path.join(userData, 'webmail', 'admin', 'admin.json')), { timeout: 60_000 })
        .toBe(true);
      expect(existsSync(path.join(userData, 'keys', 'session-secret.bin'))).toBe(true);
    } finally {
      child.kill();
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      removeProfile(profile);
    }
  });
});
