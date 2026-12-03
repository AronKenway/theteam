import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveCliBinary } from '../src/process-utils.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-cli-resolve-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('PATH-independent CLI Binary Discovery', () => {
  it('finds Codex Desktop bundled codex.exe and agy.exe even when PATH is completely empty', () => {
    const fakeHome = makeTempDir();
    const fakeLocal = path.join(fakeHome, 'AppData', 'Local');
    const fakeRoaming = path.join(fakeHome, 'AppData', 'Roaming');

    const codexExe = path.join(fakeLocal, 'OpenAI', 'Codex', 'bin', 'codex.exe');
    const agyExe = path.join(fakeLocal, 'agy', 'bin', 'agy.exe');
    const geminiCmd = path.join(fakeRoaming, 'npm', 'gemini.cmd');

    for (const f of [codexExe, agyExe, geminiCmd]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'stub', 'utf8');
    }

    const emptyPathEnv: NodeJS.ProcessEnv = {
      PATH: '',
      Path: '',
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      LOCALAPPDATA: fakeLocal,
      APPDATA: fakeRoaming,
    };

    expect(resolveCliBinary('codex', emptyPathEnv, 'win32')).toBe(codexExe);
    expect(resolveCliBinary('agy', emptyPathEnv, 'win32')).toBe(agyExe);
    expect(resolveCliBinary('gemini', emptyPathEnv, 'win32')).toBe(geminiCmd);
  });

  it('respects explicit THETEAM_*_BIN overrides above all other paths', () => {
    const dir = makeTempDir();
    const customCodex = path.join(dir, 'my-codex.exe');
    fs.writeFileSync(customCodex, 'stub', 'utf8');

    const env: NodeJS.ProcessEnv = {
      PATH: '',
      THETEAM_CODEX_BIN: customCodex,
    };

    expect(resolveCliBinary('codex', env, 'win32')).toBe(customCodex);
  });
});
