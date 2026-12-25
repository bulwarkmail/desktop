import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { StateFile } from '../src/main/state';

test("a state file that can't be written for a moment is written later", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bw-state-'));
  try {
    // A folder in its place: the rename over it fails, as over a file another program holds.
    const file = path.join(folder, 'shell-state.json');
    mkdirSync(file);
    const state = new StateFile(file, 50);
    state.data.zoomLevel = 2;
    // For a caller that has to know.
    expect(() => state.save()).toThrow();
    // On its own, the save that comes soon.
    state.touch();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(statSync(file).isDirectory()).toBe(true);
    rmdirSync(file);
    await expect.poll(() => readdirSync(folder)).toEqual(['shell-state.json']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ zoomLevel: 2 });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
