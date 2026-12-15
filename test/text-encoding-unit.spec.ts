import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

/**
 * Every tracked text file is UTF-8. A string saved as Windows-1252 builds without a warning and
 * then shows U+FFFD in the app (esbuild reads the bytes as UTF-8).
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|md|yml|yaml|html|css|nsh|ps1|sh|txt|xml|plist|svg|toml|rs)$/i;

test('every tracked text file decodes as UTF-8', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((file) => TEXT.test(file) || file === 'LICENSE');
  expect(files.length).toBeGreaterThan(100);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const bad: string[] = [];
  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(path.join(ROOT, file));
    } catch {
      continue;
    }
    try {
      decoder.decode(bytes);
    } catch {
      bad.push(file);
    }
  }
  expect(bad, 'these files are not UTF-8: save them as UTF-8').toEqual([]);
});
