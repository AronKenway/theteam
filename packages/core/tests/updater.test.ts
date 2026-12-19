import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkForAppUpdate,
  compareSemver,
  createEd25519PublicKeyFromBase64,
  downloadAndVerifyInstaller,
  OFFICIAL_UPDATE_FEEDS,
  OFFICIAL_UPDATE_PUBLIC_KEY_BASE64,
  selectReleaseAsset,
  validateReleaseDownloadUrl,
  verifyUpdateFeedSignature,
} from '../src/runtime/updater.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, publicKeyBase64: rawPub.toString('base64') };
}

function signFeed(feedObj: Record<string, unknown>, privateKey: crypto.KeyObject) {
  const body = Buffer.from(JSON.stringify(feedObj, null, 2) + '\n', 'utf8');
  const sig = crypto.sign(null, body, privateKey).toString('base64') + '\n';
  return { body, sig };
}

function makeResponse(body: Buffer | string, status = 200, headers: Record<string, string> = {}): Response {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return new Response(new Uint8Array(buf), { status, headers });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('App Updater Helpers & Signed Multi-Source Verification', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('0.1.2', '0.1.0')).toBe(1);
    expect(compareSemver('v0.1.10', '0.1.2')).toBe(1);
    expect(compareSemver('0.1.2', 'v0.1.2')).toBe(0);
    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
    expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
  });

  it('embeds the official Ed25519 public key and feed source list cleanly', () => {
    expect(OFFICIAL_UPDATE_PUBLIC_KEY_BASE64).toBe('ib7SW5lr1xJOPnEVeAgJ+HsahKZeL6gqOHozFBMddFk=');
    const keyObj = createEd25519PublicKeyFromBase64(OFFICIAL_UPDATE_PUBLIC_KEY_BASE64);
    expect(keyObj.asymmetricKeyType).toBe('ed25519');
    expect(OFFICIAL_UPDATE_FEEDS[0]?.feedUrl).toBe('https://dl.aronkenway.win/stable/latest.json');
    expect(OFFICIAL_UPDATE_FEEDS[0]?.sigUrl).toBe('https://dl.aronkenway.win/stable/latest.json.sig');
  });

  it('selects the exact installer asset for desktop vs compute-client when both exist', () => {
    const dualAssets = [
      {
        name: 'The.Team.Compute_0.1.53_x64-installer.exe',
        browser_download_url:
          'https://github.com/AronKenway/theteam/releases/download/v0.1.53/The.Team.Compute_0.1.53_x64-installer.exe',
      },
      {
        name: 'The.Team_0.1.53_x64-setup.exe',
        browser_download_url:
          'https://github.com/AronKenway/theteam/releases/download/v0.1.53/The.Team_0.1.53_x64-setup.exe',
      },
    ];
    expect(selectReleaseAsset(dualAssets, 'desktop')?.name).toBe('The.Team_0.1.53_x64-setup.exe');
    expect(selectReleaseAsset(dualAssets, 'compute-client')?.name).toBe('The.Team.Compute_0.1.53_x64-installer.exe');

    // Legacy compute-client setup naming still matches
    expect(
      selectReleaseAsset([{ name: 'The.Team.Compute_0.1.30_x64-setup.exe' }], 'compute-client')?.name,
    ).toBe('The.Team.Compute_0.1.30_x64-setup.exe');
  });

  it('strictly allows only allowlisted official R2 and GitHub Releases .exe URLs', () => {
    expect(
      validateReleaseDownloadUrl(
        'https://dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe',
        'The.Team_0.1.53_x64-setup.exe',
      ),
    ).toEqual({ safeName: 'The.Team_0.1.53_x64-setup.exe' });

    expect(
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/v0.1.2/The.Team_0.1.2_x64-setup.exe',
        'The Team_0.1.2_x64-setup.exe',
      ),
    ).toEqual({ safeName: 'The Team_0.1.2_x64-setup.exe' });

    // officialOnly mode rejects GitHub URLs
    expect(() =>
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/v0.1.2/The.Team_0.1.2_x64-setup.exe',
        'The.Team_0.1.2_x64-setup.exe',
        { officialOnly: true },
      ),
    ).toThrow();

    expect(() => validateReleaseDownloadUrl('https://evil.example.com/payload.exe', 'payload.exe')).toThrow();
    expect(() =>
      validateReleaseDownloadUrl(
        'https://dl.aronkenway.win/releases/0.1.53/archive.zip',
        'archive.zip',
      ),
    ).toThrow();
  });

  it('verifies Ed25519 signed official feed for both desktop and compute-client and ignores unknown fields', async () => {
    const { privateKey, publicKeyBase64 } = makeTestKeyPair();
    const desktopHash = 'a'.repeat(64);
    const computeHash = 'b'.repeat(64);
    const { body, sig } = signFeed(
      {
        schema: 1,
        channel: 'stable',
        version: '0.1.53',
        pub_date: '2026-12-19T12:00:00Z',
        future_unknown_flag: true,
        notes: { zh: '修复若干上下文 Bug 并适配 Gemini Helium', en: 'Fix context bugs and add Gemini Helium' },
        products: {
          desktop: {
            name: 'The.Team_0.1.53_x64-setup.exe',
            url: 'https://dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe',
            size: 30350870,
            sha256: desktopHash,
          },
          compute: {
            name: 'The.Team.Compute_0.1.53_x64-installer.exe',
            url: 'https://dl.aronkenway.win/releases/0.1.53/The.Team.Compute_0.1.53_x64-installer.exe',
            size: 25360589,
            sha256: computeHash,
          },
        },
      },
      privateKey,
    );

    expect(verifyUpdateFeedSignature(body, sig, publicKeyBase64)).toBe(true);

    let githubCalled = false;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/stable/latest.json')) return makeResponse(body, 200);
      if (url.endsWith('/stable/latest.json.sig')) return makeResponse(sig, 200);
      if (url.includes('api.github.com')) {
        githubCalled = true;
        return makeResponse('{}', 500);
      }
      return makeResponse('not found', 404);
    }) as typeof fetch;

    const desktopInfo = await checkForAppUpdate({
      product: 'desktop',
      currentVersion: '0.1.52',
      publicKeyBase64,
      fetchImpl: mockFetch,
    });
    expect(githubCalled).toBe(false);
    expect(desktopInfo).toMatchObject({
      hasUpdate: true,
      latestVersion: '0.1.53',
      source: 'official',
      verified: true,
      assetName: 'The.Team_0.1.53_x64-setup.exe',
      assetSize: 30350870,
      sha256: desktopHash,
      downloadUrl: 'https://dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe',
    });
    expect(desktopInfo.releaseNotes).toContain('Gemini Helium');

    const computeInfo = await checkForAppUpdate({
      product: 'compute-client',
      currentVersion: '0.1.52',
      publicKeyBase64,
      fetchImpl: mockFetch,
    });
    expect(computeInfo).toMatchObject({
      hasUpdate: true,
      latestVersion: '0.1.53',
      source: 'official',
      verified: true,
      assetName: 'The.Team.Compute_0.1.53_x64-installer.exe',
      assetSize: 25360589,
      sha256: computeHash,
      downloadUrl: 'https://dl.aronkenway.win/releases/0.1.53/The.Team.Compute_0.1.53_x64-installer.exe',
    });
  });

  it('refuses tampered feed or invalid signature and NEVER falls back to GitHub Releases', async () => {
    const { privateKey, publicKeyBase64 } = makeTestKeyPair();
    const { body, sig } = signFeed(
      {
        schema: 1,
        channel: 'stable',
        version: '0.1.53',
        products: {
          desktop: {
            name: 'The.Team_0.1.53_x64-setup.exe',
            url: 'https://dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe',
            size: 1234,
            sha256: 'c'.repeat(64),
          },
        },
      },
      privateKey,
    );
    // Flip a single byte in latest.json (MITM tampering)
    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] = tampered[tampered.length - 2] ^ 0x01;

    let githubCalled = false;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/stable/latest.json')) return makeResponse(tampered, 200);
      if (url.endsWith('/stable/latest.json.sig')) return makeResponse(sig, 200);
      if (url.includes('api.github.com')) {
        githubCalled = true;
      }
      return makeResponse('not found', 404);
    }) as typeof fetch;

    const info = await checkForAppUpdate({
      product: 'desktop',
      currentVersion: '0.1.52',
      publicKeyBase64,
      fetchImpl: mockFetch,
    });
    expect(githubCalled).toBe(false);
    expect(info.hasUpdate).toBe(false);
    expect(info.verified).toBe(false);
    expect(info.downloadUrl).toBeUndefined();
  });

  it('falls back to GitHub Releases during transition when official feed returns 404 or is unreachable', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('dl.aronkenway.win')) {
        return makeResponse('not published yet', 404);
      }
      if (url.includes('api.github.com/repos/AronKenway/theteam/releases/latest')) {
        return makeResponse(
          JSON.stringify({
            tag_name: 'v0.1.53',
            name: 'v0.1.53',
            body: 'GitHub transition release notes',
            html_url: 'https://github.com/AronKenway/theteam/releases/tag/v0.1.53',
            assets: [
              {
                name: 'The.Team_0.1.53_x64-setup.exe',
                size: 29000000,
                browser_download_url:
                  'https://github.com/AronKenway/theteam/releases/download/v0.1.53/The.Team_0.1.53_x64-setup.exe',
              },
              {
                name: 'The.Team.Compute_0.1.53_x64-installer.exe',
                size: 25000000,
                browser_download_url:
                  'https://github.com/AronKenway/theteam/releases/download/v0.1.53/The.Team.Compute_0.1.53_x64-installer.exe',
              },
            ],
          }),
          200,
        );
      }
      return makeResponse('not found', 404);
    }) as typeof fetch;

    const info = await checkForAppUpdate({
      product: 'compute-client',
      currentVersion: '0.1.52',
      fetchImpl: mockFetch,
    });
    expect(info).toMatchObject({
      hasUpdate: true,
      latestVersion: '0.1.53',
      source: 'github',
      verified: false,
      assetName: 'The.Team.Compute_0.1.53_x64-installer.exe',
      downloadUrl:
        'https://github.com/AronKenway/theteam/releases/download/v0.1.53/The.Team.Compute_0.1.53_x64-installer.exe',
    });
  });

  it('verifies installer size and SHA-256 before executing and blocks tampered binaries', async () => {
    const updateDir = makeTempDir('theteam-upd-test-');
    const goodPayload = Buffer.from('MZ-FAKE-VALID-INSTALLER-BYTES-0153', 'utf8');
    const goodHash = crypto.createHash('sha256').update(goodPayload).digest('hex');
    const url = 'https://dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe';

    const spawned: string[] = [];
    const okResult = await downloadAndVerifyInstaller(url, 'The.Team_0.1.53_x64-setup.exe', {
      expectedSha256: goodHash,
      expectedSize: goodPayload.length,
      updateDir,
      fetchImpl: (async () => makeResponse(goodPayload, 200)) as typeof fetch,
      spawnImpl: (p) => spawned.push(p),
    });
    expect(okResult.sha256).toBe(goodHash);
    expect(okResult.bytesDownloaded).toBe(goodPayload.length);
    expect(spawned).toEqual([path.join(updateDir, 'The.Team_0.1.53_x64-setup.exe')]);

    // Tampered payload with same size -> SHA-256 mismatch MUST block execution & delete .part
    const evilSameSize = Buffer.from('MZ-EVIL-TAMPER-INSTALLER-BYTES-999', 'utf8');
    expect(evilSameSize.length).toBe(goodPayload.length);
    const badDir = makeTempDir('theteam-upd-badhash-');
    const badSpawned: string[] = [];
    await expect(
      downloadAndVerifyInstaller(url, 'The.Team_0.1.53_x64-setup.exe', {
        expectedSha256: goodHash,
        expectedSize: goodPayload.length,
        updateDir: badDir,
        fetchImpl: (async () => makeResponse(evilSameSize, 200)) as typeof fetch,
        spawnImpl: (p) => badSpawned.push(p),
      }),
    ).rejects.toThrow(/SHA-256/);
    expect(badSpawned).toHaveLength(0);
    expect(fs.readdirSync(badDir)).toHaveLength(0);

    // Wrong byte size -> MUST block execution & delete .part
    const sizeDir = makeTempDir('theteam-upd-badsize-');
    const sizeSpawned: string[] = [];
    await expect(
      downloadAndVerifyInstaller(url, 'The.Team_0.1.53_x64-setup.exe', {
        expectedSha256: goodHash,
        expectedSize: goodPayload.length + 10,
        updateDir: sizeDir,
        fetchImpl: (async () => makeResponse(goodPayload, 200)) as typeof fetch,
        spawnImpl: (p) => sizeSpawned.push(p),
      }),
    ).rejects.toThrow(/大小校验失败/);
    expect(sizeSpawned).toHaveLength(0);
    expect(fs.readdirSync(sizeDir)).toHaveLength(0);

    // Official R2 download missing SHA-256 -> MUST fail closed before downloading
    await expect(
      downloadAndVerifyInstaller(url, 'The.Team_0.1.53_x64-setup.exe', {
        expectedSize: goodPayload.length,
        updateDir: sizeDir,
        fetchImpl: (async () => makeResponse(goodPayload, 200)) as typeof fetch,
        spawnImpl: (p) => sizeSpawned.push(p),
      }),
    ).rejects.toThrow(/SHA-256/);
  });
});
