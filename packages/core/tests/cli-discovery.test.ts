import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPreferredCliCaches,
  collectAllCliCandidates,
  compareSemver,
  parseSemverTuple,
  resolveCliBinary,
} from '../src/process-utils.js';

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

  it('unwraps Windows npm codex.cmd directly to the native codex.exe to prevent flashing console windows', () => {
    const fakeHome = makeTempDir();
    const fakeRoaming = path.join(fakeHome, 'AppData', 'Roaming');
    const npmDir = path.join(fakeRoaming, 'npm');
    const codexCmd = path.join(npmDir, 'codex.cmd');
    const nativeExe = path.join(
      npmDir,
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-x64',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe',
    );

    fs.mkdirSync(path.dirname(nativeExe), { recursive: true });
    fs.writeFileSync(codexCmd, '@echo off', 'utf8');
    fs.writeFileSync(nativeExe, 'stub', 'utf8');

    const env: NodeJS.ProcessEnv = {
      PATH: npmDir,
      USERPROFILE: fakeHome,
      APPDATA: fakeRoaming,
    };

    expect(resolveCliBinary('codex', env, 'win32')).toBe(nativeExe);
  });

  it('parses and compares CLI semver strings accurately so newer Codex binaries beat older npm versions', () => {
    expect(parseSemverTuple('codex-cli 0.172.0')).toEqual([0, 172, 0]);
    expect(parseSemverTuple('v0.104.2-alpha.1')).toEqual([0, 104, 2]);
    expect(parseSemverTuple('unknown')).toBeNull();

    expect(compareSemver('codex-cli 0.172.0', 'codex-cli 0.104.0')).toBeGreaterThan(0);
    expect(compareSemver('0.98.0', '0.172.0')).toBeLessThan(0);
    expect(compareSemver('1.5.25', '1.5.25')).toBe(0);
    expect(compareSemver('0.172.0', undefined)).toBeGreaterThan(0);
    expect(compareSemver(undefined, '0.172.0')).toBeLessThan(0);
  });

  it('collects multiple distinct Codex installation candidates across PATH and Codex Desktop', () => {
    clearPreferredCliCaches();
    const fakeHome = makeTempDir();
    const fakeLocal = path.join(fakeHome, 'AppData', 'Local');
    const fakeRoaming = path.join(fakeHome, 'AppData', 'Roaming');
    const npmDir = path.join(fakeRoaming, 'npm');

    const desktopCodex = path.join(fakeLocal, 'OpenAI', 'Codex', 'bin', 'codex.exe');
    const npmCodex = path.join(npmDir, 'codex.cmd');
    for (const f of [desktopCodex, npmCodex]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'stub', 'utf8');
    }

    const env: NodeJS.ProcessEnv = {
      PATH: npmDir,
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      LOCALAPPDATA: fakeLocal,
      APPDATA: fakeRoaming,
    };

    const candidates = collectAllCliCandidates('codex', env, 'win32');
    expect(candidates).toContain(npmCodex);
    expect(candidates).toContain(desktopCodex);
    expect(new Set(candidates.map((p) => p.toLowerCase())).size).toBe(candidates.length);
  });
});
