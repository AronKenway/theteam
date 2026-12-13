import { describe, expect, it } from 'vitest';
import { compareSemver, selectReleaseAsset, validateReleaseDownloadUrl } from '../src/runtime/updater.js';

describe('App Updater Helpers', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('0.1.2', '0.1.0')).toBe(1);
    expect(compareSemver('v0.1.10', '0.1.2')).toBe(1);
    expect(compareSemver('0.1.2', 'v0.1.2')).toBe(0);
    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
    expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
  });

  it('selects the exact installer asset for desktop vs compute-client when both exist', () => {
    const dualAssets = [
      {
        name: 'The.Team.Compute_0.1.30_x64-setup.exe',
        browser_download_url: 'https://github.com/AronKenway/theteam/releases/download/v0.1.30/The.Team.Compute_0.1.30_x64-setup.exe',
      },
      {
        name: 'The.Team_0.1.30_x64-setup.exe',
        browser_download_url: 'https://github.com/AronKenway/theteam/releases/download/v0.1.30/The.Team_0.1.30_x64-setup.exe',
      },
    ];
    expect(selectReleaseAsset(dualAssets, 'desktop')?.name).toBe('The.Team_0.1.30_x64-setup.exe');
    expect(selectReleaseAsset(dualAssets, 'compute-client')?.name).toBe('The.Team.Compute_0.1.30_x64-setup.exe');
  });

  it('strictly allows only official AronKenway/theteam .exe release URLs', () => {
    expect(
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/v0.1.2/The.Team_0.1.2_x64-setup.exe',
        'The Team_0.1.2_x64-setup.exe',
      ),
    ).toEqual({ safeName: 'The Team_0.1.2_x64-setup.exe' });

    expect(() =>
      validateReleaseDownloadUrl('https://evil.example.com/payload.exe', 'payload.exe'),
    ).toThrow();

    expect(() =>
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/v0.1.2/archive.zip',
        'archive.zip',
      ),
    ).toThrow();
  });
});
