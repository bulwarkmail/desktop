// What the installers take back at an uninstall: the MSI through the app's own cleanup, the
// NSIS uninstaller by itself. No Electron and no registry here.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { MSI_MARKER_FILE } from '../src/main/features/os-rules';
import type { NativeFilesModule } from '../src/main/native-loader';
import { asksForUninstallCleanup, uninstallCleanup } from '../src/main/uninstall-cleanup';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

test.describe('the uninstall cleanup switch', () => {
  test('is read before a bare -- only, where a file of that name could come', () => {
    expect(asksForUninstallCleanup(['Bulwark.exe', '--uninstall-cleanup'])).toBe(true);
    expect(asksForUninstallCleanup(['Bulwark.exe', '--', '--uninstall-cleanup'])).toBe(false);
    expect(asksForUninstallCleanup(['Bulwark.exe', 'mailto:a@example.org'])).toBe(false);
  });
});

test.describe('the MSI project', () => {
  const { buildProject } = require('../scripts/msi-project.cjs') as { buildProject: (project: string) => string };
  const project = [
    '<Wix><Product Id="*">',
    '<Directory Id="TARGETDIR" Name="SourceDir"><Directory Id="ProgramFiles64Folder"><Directory Id="APPLICATIONFOLDER" Name="Bulwark"/></Directory></Directory>',
    '<Feature Id="ProductFeature" Absent="disallow">\n<ComponentGroupRef Id="ProductComponents"/></Feature>',
    '<ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER"><Component><File Name="Bulwark.exe" Source="x" ReadOnly="yes" KeyPath="yes" Id="mainExecutable"/></Component></ComponentGroup>',
    '  </Product></Wix>',
  ].join('\n');

  test('runs the app\'s cleanup as the user at a real uninstall, before the files go, never at an upgrade', () => {
    const out = buildProject(project);
    const action = /<CustomAction Id="BwUninstallCleanup"[^>]*\/>/.exec(out)?.[0] ?? '';
    expect(action).toContain('FileKey="mainExecutable"');
    expect(action).toContain('ExeCommand="--uninstall-cleanup"');
    expect(action).toContain('Execute="deferred"');
    expect(action).toContain('Impersonate="yes"');
    expect(action).toContain('Return="ignore"');
    expect(out).toContain('<Custom Action="BwUninstallCleanup" Before="RemoveFiles"><![CDATA[REMOVE~="ALL" AND NOT UPGRADINGPRODUCTCODE]]></Custom>');
  });

  test('marks the folder as installed, and takes the mark away again', () => {
    const out = buildProject(project);
    expect(out).toContain('<ComponentRef Id="BwInstallMarker"/>');
    // WiX refuses a component without an explicit key path: the folder is it.
    expect(out).toMatch(/<Component Id="BwInstallMarker" [^>]*KeyPath="yes">\s*<CreateFolder\/>/);
    expect(out).toMatch(new RegExp(`<IniFile [^>]*Directory="APPLICATIONFOLDER" Name="${MSI_MARKER_FILE.replace('.', '\\.')}"`));
    expect(out).toContain(`<RemoveFile Id="BwInstallMarkerFile" Name="${MSI_MARKER_FILE}" On="uninstall"/>`);
  });

  test('keeps the policy switches', () => {
    expect(buildProject(project)).toContain('<Property Id="BW_PREV_FORCED_URL">');
  });

  test('a recovered channel keeps its own policy scope through both installer sequences', () => {
    const out = buildProject(project);
    const evalCond = (expr: string, props: Record<string, string>): boolean => {
      const tokens = expr.match(/\(|\)|=|"(?:[^"]*)"|\b(?:AND|OR|NOT)\b|[A-Za-z0-9_]+/g) ?? [];
      let at = 0;
      const parseOr = (): boolean => {
        let left = parseAnd();
        while (tokens[at] === 'OR') {
          at++;
          const right = parseAnd();
          left = left || right;
        }
        return left;
      };
      const parseAnd = (): boolean => {
        let left = parseNot();
        while (tokens[at] === 'AND') {
          at++;
          const right = parseNot();
          left = left && right;
        }
        return left;
      };
      const parseNot = (): boolean => (tokens[at] === 'NOT' ? (at++, !parseNot()) : parseAtom());
      const parseAtom = (): boolean => {
        if (tokens[at] === '(') {
          at++;
          const value = parseOr();
          at++;
          return value;
        }
        const token = tokens[at++];
        if (token === '1') return true;
        if (tokens[at] === '=') {
          at++;
          const rhs = tokens[at++].slice(1, -1);
          return (props[token] ?? '') === rhs;
        }
        return Boolean(props[token]);
      };
      return parseOr();
    };

    const actions = new Map<string, { prop: string; value: string }>();
    const bySeq: Record<'ui' | 'exec', { id: string; after: string; cond: string }[]> = { ui: [], exec: [] };
    for (const m of out.matchAll(/<SetProperty Id="([^"]+)" Value="([^"]*)" After="([^"]+)" Sequence="([^"]+)"><!\[CDATA\[([^\]]+)\]\]><\/SetProperty>/g)) {
      const [, prop, value, after, seq, cond] = m;
      const id = `Set${prop}`;
      actions.set(id, { prop, value });
      if (seq === 'both' || seq === 'ui') bySeq.ui.push({ id, after, cond });
      if (seq === 'both' || seq === 'execute') bySeq.exec.push({ id, after, cond });
    }
    for (const m of out.matchAll(/<CustomAction Id="([^"]+)" Property="([^"]+)" Value="([^"]*)"\/>/g)) {
      actions.set(m[1], { prop: m[2], value: m[3] });
    }
    for (const [tag, key] of [['InstallUISequence', 'ui'], ['InstallExecuteSequence', 'exec']] as const) {
      const block = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(out)?.[1] ?? '';
      for (const m of block.matchAll(/<Custom Action="([^"]+)" After="([^"]+)"><!\[CDATA\[([^\]]+)\]\]><\/Custom>/g)) {
        bySeq[key].push({ id: m[1], after: m[2], cond: m[3] });
      }
    }
    const components = [...out.matchAll(/<Component Id="(Policy[^"]+)"[^>]*>\s*<Condition><!\[CDATA\[([^\]]+)\]\]><\/Condition>\s*<RegistryValue[^>]*Key="([^"]+)" Name="([^"]+)"[^>]*Value="([^"]+)"/g)]
      .map(([, id, cond, key, name, value]) => ({ id, cond, key, name, value }));

    const runSeq = (seq: 'ui' | 'exec', props: Record<string, string>) => {
      let anchor = 'AppSearch';
      while (true) {
        const next = bySeq[seq].find((step) => step.after === anchor);
        if (!next) break;
        const action = actions.get(next.id)!;
        if (evalCond(next.cond, props)) {
          props[action.prop] = action.value.replace(/\[([A-Za-z0-9_]+)\]/g, (_, k: string) => props[k] ?? '');
        }
        anchor = next.id;
      }
    };

    const install = (prev: Record<string, string>, cli: Record<string, string>, mode: 'silent' | 'interactive-elevated' | 'interactive-uac') => {
      const props: Record<string, string> = { ...cli };
      if (mode !== 'silent') {
        Object.assign(props, prev);
        runSeq('ui', props);
      }
      const execProps = mode === 'interactive-uac' ? { ...cli, ...prev } : { ...props, ...prev };
      runSeq('exec', execProps);
      const written: Record<string, string> = {};
      for (const comp of components) {
        if (evalCond(comp.cond, execProps)) {
          written[`${comp.key}\\${comp.name}`] = comp.value.replace(/\[([A-Za-z0-9_]+)\]/g, (_, k: string) => execProps[k] ?? '');
        }
      }
      return written;
    };

    const FORCED = 'SOFTWARE\\Policies\\Bulwark\\Desktop';
    const REC = `${FORCED}\\Recommended`;
    for (const mode of ['silent', 'interactive-elevated', 'interactive-uac'] as const) {
      expect(install({ BW_PREV_FORCED_URL: 'https://a.example/', BW_PREV_RECOMMENDED_CHANNEL: 'beta' }, {}, mode), `forced url + rec channel (${mode})`).toEqual({
        [`${FORCED}\\InstanceUrl`]: 'https://a.example/',
        [`${REC}\\UpdateChannel`]: 'beta',
      });
      expect(install({ BW_PREV_RECOMMENDED_URL: 'https://a.example/', BW_PREV_FORCED_CHANNEL: 'stable' }, {}, mode), `rec url + forced channel (${mode})`).toEqual({
        [`${REC}\\InstanceUrl`]: 'https://a.example/',
        [`${FORCED}\\UpdateChannel`]: 'stable',
      });
      expect(install({ BW_PREV_FORCED_URL: 'https://a.example/', BW_PREV_FORCED_CHANNEL: 'stable' }, { UPDATE_CHANNEL: 'beta' }, mode), `override channel to rec (${mode})`).toEqual({
        [`${FORCED}\\InstanceUrl`]: 'https://a.example/',
        [`${REC}\\UpdateChannel`]: 'beta',
      });
      expect(install({}, { INSTANCE_URL: 'https://a.example/', FORCE_INSTANCE: '1', UPDATE_CHANNEL: 'stable' }, mode), `fresh forced install (${mode})`).toEqual({
        [`${FORCED}\\InstanceUrl`]: 'https://a.example/',
        [`${FORCED}\\UpdateChannel`]: 'stable',
      });
    }
  });

  test('electron-builder runs it', () => {
    expect(readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8')).toMatch(/^msiProjectCreated: scripts\/msi-project\.cjs\r?$/m);
  });
});

test.describe('the NSIS uninstaller', () => {
  const nsis = readFileSync(path.join(ROOT, 'build', 'installer.nsh'), 'utf8');

  test('leaves startup entries to the helper that checks which copy owns them', () => {
    expect(nsis).not.toMatch(/DeleteRegValue HKCU "[^"]+\\Run" "Bulwark"/i);
  });

  test('takes the app\'s empty folders under LOCALAPPDATA, and never their contents', () => {
    const removed = [...nsis.matchAll(/^\s*RMDir (\/r )?"\$LOCALAPPDATA\\Bulwark([^"]*)"/gm)].map((match) => `${match[1] ? 'all ' : ''}${match[2] || '\\'}`);
    expect(removed).toEqual(['all \\os-files', '\\edit-files', '\\files-sync\\state', '\\files-sync', '\\']);
  });

  test("runs the app's own cleanup, which takes the Files drive, at a real uninstall and before the files go, never at an update", () => {
    const realUninstall = /\$\{ifNot\} \$\{isUpdated\}([\s\S]*?)\$\{endIf\}\s*; electron-builder removes the files right after this\./.exec(nsis)?.[1] ?? '';
    expect(realUninstall).toContain(`ExecWait '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" --uninstall-cleanup'`);
    expect(nsis.match(/--uninstall-cleanup/g)).toHaveLength(1);
  });
});

test.describe('the Files drive at an uninstall', () => {
  test('with no helper, or one that fails at every call, the rest of the cleanup still runs and no file that wasn\'t copied out goes', async () => {
    const work = mkdtempSync(path.join(tmpdir(), 'bw-uninstall-drive-'));
    try {
      const base = path.join(work, 'Bulwark Files');
      mkdirSync(path.join(base, 'a@example.org'), { recursive: true });
      writeFileSync(path.join(base, 'a@example.org', 'draft.txt'), 'not uploaded');
      const places = { profile: work, provider: 'Bulwark Test Unit', base, documents: path.join(work, 'Documents'), stored: { accounts: { a: { label: 'a@example.org', folder: 'a@example.org', rootId: 'r', createdAt: 1 } } }, supported: true, version: '1' };
      const fails = () => {
        throw new Error('the helper fails');
      };
      const broken = { filesDriveRoots: async () => fails(), filesDriveConnect: fails, filesDriveDisconnect: fails, filesDriveUnregister: async () => fails(), filesDriveInfo: fails } as unknown as NativeFilesModule;
      for (const helper of [null, broken]) {
        const local = path.join(work, 'Local');
        mkdirSync(path.join(local, 'Bulwark', 'os-files', 'drop'), { recursive: true });
        await uninstallCleanup({ root: 'HKCU\\Software\\BulwarkTest\\never-read', exe: 'C:\\x\\Bulwark.exe', sendTo: null, local }, null, { helper, places });
        expect(existsSync(path.join(local, 'Bulwark')), "the app's local folders still went").toBe(false);
        expect(readFileSync(path.join(base, 'a@example.org', 'draft.txt'), 'utf8'), 'a file that could not be copied out stays').toBe('not uploaded');
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
