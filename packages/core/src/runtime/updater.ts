import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GITHUB_REPO = 'AronKenway/theteam';
const ALLOWED_DOWNLOAD_PREFIX = `https://github.com/${GITHUB_REPO}/releases/download/`;

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt?: string;
  downloadUrl?: string;
  assetName?: string;
  assetSize?: number;
  checkedAt: string;
}

export interface AppUpdateProgress {
  state: 'idle' | 'downloading' | 'launching' | 'launched' | 'error';
  percent: number;
  bytesDownloaded: number;
  totalBytes: number;
  assetName?: string;
  installerPath?: string;
  error?: string;
}

let currentProgress: AppUpdateProgress = {
  state: 'idle',
  percent: 0,
  bytesDownloaded: 0,
  totalBytes: 0,
};

export function getAppUpdateProgress(): AppUpdateProgress {
  return { ...currentProgress };
}

export type AppUpdateProduct = 'desktop' | 'compute-client';

export interface ReleaseAssetCandidate {
  name?: string;
  size?: number;
  browser_download_url?: string;
}

export function selectReleaseAsset(
  assets: ReleaseAssetCandidate[],
  product: AppUpdateProduct = 'desktop',
): ReleaseAssetCandidate | undefined {
  if (product === 'compute-client') {
    return (
      assets.find((a) => a.name && /the[.\s_-]*team[.\s_-]*compute.*_x64-setup\.exe$/i.test(a.name)) ??
      assets.find((a) => a.name && /compute.*_x64-setup\.exe$/i.test(a.name)) ??
      assets.find((a) => a.name && /compute.*\.exe$/i.test(a.name))
    );
  }
  return (
    assets.find((a) => a.name && /_x64-setup\.exe$/i.test(a.name) && !/compute/i.test(a.name)) ??
    assets.find((a) => a.name && /\.exe$/i.test(a.name) && !/compute/i.test(a.name))
  );
}

export function getCurrentAppVersion(product: AppUpdateProduct = 'desktop'): string {
  const fromEnv =
    product === 'compute-client'
      ? process.env.THETEAM_COMPUTE_VERSION?.trim() || process.env.THETEAM_APP_VERSION?.trim()
      : process.env.THETEAM_APP_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/i, '');

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(dir, '..', '..', 'package.json'),
    path.resolve(dir, '..', 'package.json'),
    path.resolve(process.cwd(), 'package.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf8')) as { version?: string };
        if (pkg.version?.trim()) return pkg.version.trim().replace(/^v/i, '');
      }
    } catch {
      // try next candidate
    }
  }
  return '0.1.0';
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function validateReleaseDownloadUrl(url: string, assetName: string): { safeName: string } {
  const raw = url.trim();
  // Reject raw path-traversal segments (plain or percent-encoded) BEFORE URL normalization
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(raw)) {
    throw new Error('非法的更新下载地址：禁止包含路径穿越段');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('非法的更新下载地址');
  }
  const expectedPrefix = `/AronKenway/theteam/releases/download/`;
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== 'https://github.com' ||
    !parsed.pathname.startsWith(expectedPrefix) ||
    parsed.pathname.includes('..') ||
    !raw.startsWith(ALLOWED_DOWNLOAD_PREFIX)
  ) {
    throw new Error('仅允许从官方 GitHub Releases (AronKenway/theteam) 下载安装包');
  }
  const safeName = path.basename(assetName || 'TheTeam-setup.exe').replace(/[<>:"/\\|?*]/g, '_');
  if (!/\.exe$/i.test(safeName)) {
    throw new Error('仅支持下载 Windows .exe 安装程序');
  }
  return { safeName };
}

export async function checkForAppUpdate(options?: {
  product?: AppUpdateProduct;
  currentVersion?: string;
}): Promise<AppUpdateInfo> {
  const product: AppUpdateProduct = options?.product ?? 'desktop';
  const currentVersion = (options?.currentVersion?.trim() || getCurrentAppVersion(product)).replace(/^v/i, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `${product === 'compute-client' ? 'TheTeam-Compute' : 'TheTeam-Desktop'}/${currentVersion}`,
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`GitHub Releases 查询失败 (HTTP ${res.status})`);
    }

    const data = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: ReleaseAssetCandidate[];
    };

    const latestVersion = (data.tag_name || currentVersion).trim().replace(/^v/i, '');
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const setupAsset = selectReleaseAsset(assets, product);

    return {
      currentVersion,
      latestVersion,
      hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
      releaseName: data.name?.trim() || `v${latestVersion}`,
      releaseNotes: (data.body || '').trim(),
      releaseUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases`,
      publishedAt: data.published_at,
      downloadUrl: setupAsset?.browser_download_url,
      assetName: setupAsset?.name,
      assetSize: setupAsset?.size,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('连接 GitHub 检查更新超时（12s），请检查网络或代理设置');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function startDownloadAndInstallUpdate(downloadUrl: string, assetName: string): AppUpdateProgress {
  if (currentProgress.state === 'downloading' || currentProgress.state === 'launching') {
    return getAppUpdateProgress();
  }

  const { safeName } = validateReleaseDownloadUrl(downloadUrl, assetName);

  currentProgress = {
    state: 'downloading',
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
    assetName: safeName,
  };

  void (async () => {
    const updateDir = path.join(os.tmpdir(), 'theteam-updates');
    fs.mkdirSync(updateDir, { recursive: true });
    const targetPath = path.join(updateDir, safeName);
    const partPath = `${targetPath}.part`;

    try {
      const res = await fetch(downloadUrl, {
        headers: { 'User-Agent': `TheTeam-Desktop/${getCurrentAppVersion()}` },
        redirect: 'follow',
      });
      if (!res.ok || !res.body) {
        throw new Error(`下载安装包失败 (HTTP ${res.status})`);
      }

      const totalBytes = Number.parseInt(res.headers.get('content-length') || '0', 10) || 0;
      currentProgress = {
        ...currentProgress,
        totalBytes,
      };

      const out = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      let downloaded = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (!out.write(Buffer.from(value))) {
              await new Promise<void>((resolve) => out.once('drain', resolve));
            }
            downloaded += value.byteLength;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0;
            currentProgress = {
              ...currentProgress,
              bytesDownloaded: downloaded,
              totalBytes,
              percent,
            };
          }
        }
        await new Promise<void>((resolve, reject) => {
          out.on('error', reject);
          out.end(() => resolve());
        });
      } catch (err) {
        out.destroy();
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup
        }
        throw err;
      }

      if (fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
        } catch {
          // ignore if locked, rename may still overwrite or fail clearly
        }
      }
      fs.renameSync(partPath, targetPath);

      currentProgress = {
        state: 'launching',
        percent: 100,
        bytesDownloaded: downloaded,
        totalBytes: totalBytes || downloaded,
        assetName: safeName,
        installerPath: targetPath,
      };

      const child = spawn(targetPath, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();

      currentProgress = {
        ...currentProgress,
        state: 'launched',
      };
    } catch (err) {
      currentProgress = {
        ...currentProgress,
        state: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  return getAppUpdateProgress();
}
