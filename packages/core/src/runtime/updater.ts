import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GITHUB_REPO = 'AronKenway/theteam';

/**
 * Built-in 32-byte raw Ed25519 public key (base64) for verifying signed official update manifests
 * (`latest.json` + `latest.json.sig`). Private key stays offline on the release machine only.
 */
export const OFFICIAL_UPDATE_PUBLIC_KEY_BASE64 = 'ib7SW5lr1xJOPnEVeAgJ+HsahKZeL6gqOHozFBMddFk=';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface SignedUpdateFeedSource {
  id: string;
  feedUrl: string;
  sigUrl: string;
  releasePageUrl: string;
}

export interface AllowedDownloadOrigin {
  origin: string;
  pathPrefix: string;
  kind: 'official' | 'github';
}

/**
 * Prioritized signed official update feeds. Kept as an extensible list so migrating or adding
 * mirror domains later only requires appending an entry rather than rewriting updater logic.
 */
export const OFFICIAL_UPDATE_FEEDS: readonly SignedUpdateFeedSource[] = [
  {
    id: 'official-r2',
    feedUrl: 'https://dl.aronkenway.win/stable/latest.json',
    sigUrl: 'https://dl.aronkenway.win/stable/latest.json.sig',
    releasePageUrl: 'https://aronkenway.win',
  },
];

/**
 * Allowed installer download origins (list-based, never hardcoded to a single domain).
 * During the transition period, official R2 (`dl.aronkenway.win`) is primary and GitHub Releases
 * remains enabled as fallback until all desktop & compute-client installs have upgraded.
 */
export const ALLOWED_DOWNLOAD_ORIGINS: readonly AllowedDownloadOrigin[] = [
  {
    origin: 'https://dl.aronkenway.win',
    pathPrefix: '/releases/',
    kind: 'official',
  },
  {
    origin: 'https://github.com',
    pathPrefix: `/${GITHUB_REPO}/releases/download/`,
    kind: 'github',
  },
];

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
  sha256?: string;
  source?: 'official' | 'github';
  verified?: boolean;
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

interface OfficialFeedProductEntry {
  name?: string;
  url?: string;
  size?: number;
  sha256?: string;
}

interface OfficialFeedManifest {
  schema?: number;
  channel?: string;
  version?: string;
  pub_date?: string;
  notes?: string | { zh?: string; en?: string; [k: string]: unknown };
  products?: {
    desktop?: OfficialFeedProductEntry;
    compute?: OfficialFeedProductEntry;
    'compute-client'?: OfficialFeedProductEntry;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export function createEd25519PublicKeyFromBase64(
  publicKeyBase64: string = OFFICIAL_UPDATE_PUBLIC_KEY_BASE64,
): crypto.KeyObject {
  const rawKey = Buffer.from(publicKeyBase64.trim(), 'base64');
  if (rawKey.length !== 32) {
    throw new Error(`无效的 Ed25519 公钥长度（${rawKey.length} 字节，期望 32 字节）`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Verifies the detached Ed25519 signature (`latest.json.sig`, base64) over the exact raw bytes
 * of `latest.json` using the built-in public key.
 */
export function verifyUpdateFeedSignature(
  feedBytes: Buffer | Uint8Array,
  sigText: string,
  publicKeyBase64: string = OFFICIAL_UPDATE_PUBLIC_KEY_BASE64,
): boolean {
  try {
    const trimmed = sigText.trim();
    if (!trimmed) return false;
    const sigBuf = Buffer.from(trimmed, 'base64');
    if (sigBuf.length !== 64) return false;
    const pub = createEd25519PublicKeyFromBase64(publicKeyBase64);
    return crypto.verify(null, feedBytes, pub, sigBuf);
  } catch {
    return false;
  }
}

export function selectReleaseAsset(
  assets: ReleaseAssetCandidate[],
  product: AppUpdateProduct = 'desktop',
): ReleaseAssetCandidate | undefined {
  if (product === 'compute-client') {
    return (
      assets.find((a) => a.name && /the[.\s_-]*team[.\s_-]*compute.*_x64-(?:installer|setup)\.exe$/i.test(a.name)) ??
      assets.find((a) => a.name && /compute.*_x64-(?:installer|setup)\.exe$/i.test(a.name)) ??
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

export function matchAllowedDownloadOrigin(
  url: string,
  options?: {
    allowedOrigins?: readonly AllowedDownloadOrigin[];
    officialOnly?: boolean;
  },
): AllowedDownloadOrigin | null {
  const raw = url.trim();
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(raw)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname.includes('..')) {
    return null;
  }
  const origins = (options?.allowedOrigins ?? ALLOWED_DOWNLOAD_ORIGINS).filter(
    (entry) => !options?.officialOnly || entry.kind === 'official',
  );
  for (const entry of origins) {
    const fullPrefix = `${entry.origin}${entry.pathPrefix}`;
    if (
      parsed.origin === entry.origin &&
      parsed.pathname.startsWith(entry.pathPrefix) &&
      raw.startsWith(fullPrefix)
    ) {
      return entry;
    }
  }
  return null;
}

export function validateReleaseDownloadUrl(
  url: string,
  assetName: string,
  options?: {
    allowedOrigins?: readonly AllowedDownloadOrigin[];
    officialOnly?: boolean;
  },
): { safeName: string } {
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
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname.includes('..')) {
    throw new Error('仅允许通过安全的 HTTPS 官方更新源下载安装包');
  }
  const matched = matchAllowedDownloadOrigin(raw, options);
  if (!matched) {
    throw new Error('仅允许从官方授权下载源（官网 R2 或 GitHub Releases）下载安装包');
  }
  const safeName = path.basename(assetName || 'TheTeam-setup.exe').replace(/[<>:"/\\|?*]/g, '_');
  if (!/\.exe$/i.test(safeName)) {
    throw new Error('仅支持下载 Windows .exe 安装程序');
  }
  return { safeName };
}

function extractFeedNotes(notes: OfficialFeedManifest['notes']): string {
  if (!notes) return '';
  if (typeof notes === 'string') return notes.trim();
  if (typeof notes === 'object') {
    const zh = typeof notes.zh === 'string' ? notes.zh.trim() : '';
    const en = typeof notes.en === 'string' ? notes.en.trim() : '';
    return zh || en;
  }
  return '';
}

function buildUserAgent(product: AppUpdateProduct, currentVersion: string): string {
  return `${product === 'compute-client' ? 'TheTeam-Compute' : 'TheTeam-Desktop'}/${currentVersion}`;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface CheckForAppUpdateOptions {
  product?: AppUpdateProduct;
  currentVersion?: string;
  feeds?: readonly SignedUpdateFeedSource[];
  allowedOrigins?: readonly AllowedDownloadOrigin[];
  publicKeyBase64?: string;
  disableGitHubFallback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function checkForAppUpdate(options?: CheckForAppUpdateOptions): Promise<AppUpdateInfo> {
  const product: AppUpdateProduct = options?.product ?? 'desktop';
  const currentVersion = (options?.currentVersion?.trim() || getCurrentAppVersion(product)).replace(/^v/i, '');
  const feeds = options?.feeds ?? OFFICIAL_UPDATE_FEEDS;
  const allowedOrigins = options?.allowedOrigins ?? ALLOWED_DOWNLOAD_ORIGINS;
  const publicKeyBase64 = options?.publicKeyBase64 ?? OFFICIAL_UPDATE_PUBLIC_KEY_BASE64;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 12_000;
  const ua = buildUserAgent(product, currentVersion);

  let lastOfficialErr: Error | null = null;

  // 1. Primary: Official signed update feed(s) (e.g. https://dl.aronkenway.win/stable/latest.json)
  for (const feed of feeds) {
    try {
      const feedRes = await fetchWithTimeout(
        fetchImpl,
        feed.feedUrl,
        {
          headers: {
            Accept: 'application/json',
            'Cache-Control': 'no-cache',
            'User-Agent': ua,
          },
        },
        timeoutMs,
      );

      if (!feedRes.ok) {
        // 404/5xx means feed not yet published or temporarily unavailable -> try next source / transition fallback
        lastOfficialErr = new Error(`官网更新清单不可用 (HTTP ${feedRes.status})`);
        continue;
      }

      const feedBytes = Buffer.from(await feedRes.arrayBuffer());

      // Fetch detached Ed25519 signature over exact raw bytes of latest.json
      let sigText = '';
      try {
        const sigRes = await fetchWithTimeout(
          fetchImpl,
          feed.sigUrl,
          {
            headers: {
              Accept: 'text/plain',
              'Cache-Control': 'no-cache',
              'User-Agent': ua,
            },
          },
          timeoutMs,
        );
        if (sigRes.ok) {
          sigText = await sigRes.text();
        }
      } catch {
        sigText = '';
      }

      // SECURITY RULE (docs/update-feed.md):
      // Once latest.json was received, signature verification MUST succeed.
      // On signature failure, treat as no update and NEVER fall back to another source!
      if (!verifyUpdateFeedSignature(feedBytes, sigText, publicKeyBase64)) {
        return {
          currentVersion,
          latestVersion: currentVersion,
          hasUpdate: false,
          releaseName: `v${currentVersion}`,
          releaseNotes: '',
          releaseUrl: feed.releasePageUrl,
          source: 'official',
          verified: false,
          checkedAt: new Date().toISOString(),
        };
      }

      let manifest: OfficialFeedManifest;
      try {
        manifest = JSON.parse(feedBytes.toString('utf8')) as OfficialFeedManifest;
      } catch {
        return {
          currentVersion,
          latestVersion: currentVersion,
          hasUpdate: false,
          releaseName: `v${currentVersion}`,
          releaseNotes: '',
          releaseUrl: feed.releasePageUrl,
          source: 'official',
          verified: false,
          checkedAt: new Date().toISOString(),
        };
      }

      if (manifest.schema !== 1 || typeof manifest.version !== 'string' || !manifest.version.trim()) {
        return {
          currentVersion,
          latestVersion: currentVersion,
          hasUpdate: false,
          releaseName: `v${currentVersion}`,
          releaseNotes: '',
          releaseUrl: feed.releasePageUrl,
          source: 'official',
          verified: false,
          checkedAt: new Date().toISOString(),
        };
      }

      const latestVersion = manifest.version.trim().replace(/^v/i, '');
      const prodEntry =
        product === 'compute-client'
          ? (manifest.products?.compute ?? manifest.products?.['compute-client'])
          : manifest.products?.desktop;

      let downloadUrl: string | undefined;
      let assetName: string | undefined;
      let assetSize: number | undefined;
      let sha256: string | undefined;

      if (
        prodEntry &&
        typeof prodEntry.url === 'string' &&
        typeof prodEntry.name === 'string' &&
        typeof prodEntry.size === 'number' &&
        Number.isFinite(prodEntry.size) &&
        prodEntry.size > 0 &&
        typeof prodEntry.sha256 === 'string' &&
        SHA256_HEX_RE.test(prodEntry.sha256.trim())
      ) {
        try {
          validateReleaseDownloadUrl(prodEntry.url, prodEntry.name, {
            allowedOrigins,
            officialOnly: true,
          });
          downloadUrl = prodEntry.url.trim();
          assetName = prodEntry.name.trim();
          assetSize = prodEntry.size;
          sha256 = prodEntry.sha256.trim().toLowerCase();
        } catch {
          // Disallowed download host or invalid asset name inside feed -> refuse download
          downloadUrl = undefined;
          assetName = undefined;
          assetSize = undefined;
          sha256 = undefined;
        }
      }

      return {
        currentVersion,
        latestVersion,
        hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
        releaseName: `v${latestVersion}`,
        releaseNotes: extractFeedNotes(manifest.notes),
        releaseUrl: feed.releasePageUrl,
        publishedAt: typeof manifest.pub_date === 'string' ? manifest.pub_date : undefined,
        downloadUrl,
        assetName,
        assetSize,
        sha256,
        source: 'official',
        verified: true,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastOfficialErr =
        err instanceof Error
          ? err
          : new Error(String(err));
    }
  }

  if (options?.disableGitHubFallback) {
    throw lastOfficialErr ?? new Error('无法连接到官网更新清单，请检查网络或代理设置');
  }

  // 2. Transition Fallback: GitHub Releases (only when official signed feeds are unreachable / 404)
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': ua,
        },
      },
      timeoutMs,
    );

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

    let validatedUrl: string | undefined;
    let validatedName: string | undefined;
    if (setupAsset?.browser_download_url && setupAsset?.name) {
      try {
        validateReleaseDownloadUrl(setupAsset.browser_download_url, setupAsset.name, { allowedOrigins });
        validatedUrl = setupAsset.browser_download_url;
        validatedName = setupAsset.name;
      } catch {
        validatedUrl = undefined;
        validatedName = undefined;
      }
    }

    return {
      currentVersion,
      latestVersion,
      hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
      releaseName: data.name?.trim() || `v${latestVersion}`,
      releaseNotes: (data.body || '').trim(),
      releaseUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases`,
      publishedAt: data.published_at,
      downloadUrl: validatedUrl,
      assetName: validatedName,
      assetSize: setupAsset?.size,
      source: 'github',
      verified: false,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('检查更新超时（12s），请检查网络或代理设置');
    }
    throw err;
  }
}

export interface DownloadAndInstallOptions {
  expectedSha256?: string;
  expectedSize?: number;
  product?: AppUpdateProduct;
  allowedOrigins?: readonly AllowedDownloadOrigin[];
  fetchImpl?: typeof fetch;
  spawnImpl?: (installerPath: string) => void;
  updateDir?: string;
  onProgress?: (progress: AppUpdateProgress) => void;
}

/**
 * Downloads an installer from an allowlisted URL, verifies exact byte length and SHA-256
 * (required for official signed-feed downloads), and launches the installer only after all
 * integrity checks pass. On any verification failure, the partial file is deleted and the
 * installer is never executed.
 */
export async function downloadAndVerifyInstaller(
  downloadUrl: string,
  assetName: string,
  options?: DownloadAndInstallOptions,
): Promise<{ installerPath: string; bytesDownloaded: number; sha256: string }> {
  const allowedOrigins = options?.allowedOrigins ?? ALLOWED_DOWNLOAD_ORIGINS;
  const { safeName } = validateReleaseDownloadUrl(downloadUrl, assetName, { allowedOrigins });
  const originEntry = matchAllowedDownloadOrigin(downloadUrl, { allowedOrigins });

  const expectedSha256 = options?.expectedSha256?.trim().toLowerCase();
  const expectedSize = options?.expectedSize;

  if (expectedSha256 !== undefined && !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error('非法的 SHA-256 校验值格式，已拒绝下载');
  }
  if (originEntry?.kind === 'official') {
    if (!expectedSha256) {
      throw new Error('官网更新源缺少有效的 SHA-256 校验值，已禁止执行安装包');
    }
    if (!expectedSize || !Number.isFinite(expectedSize) || expectedSize <= 0) {
      throw new Error('官网更新源缺少有效的文件大小校验值，已禁止执行安装包');
    }
  }

  const updateDir = options?.updateDir ?? path.join(os.tmpdir(), 'theteam-updates');
  fs.mkdirSync(updateDir, { recursive: true });
  const targetPath = path.join(updateDir, safeName);
  const partPath = `${targetPath}.part`;

  const cleanupPart = () => {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // ignore cleanup
    }
  };

  const fetchImpl = options?.fetchImpl ?? fetch;
  const product = options?.product ?? 'desktop';
  const res = await fetchImpl(downloadUrl, {
    headers: { 'User-Agent': buildUserAgent(product, getCurrentAppVersion(product)) },
    redirect: 'follow',
  });
  if (!res.ok || !res.body) {
    throw new Error(`下载安装包失败 (HTTP ${res.status})`);
  }

  const headerTotal = Number.parseInt(res.headers.get('content-length') || '0', 10) || 0;
  const totalBytes = expectedSize && expectedSize > 0 ? expectedSize : headerTotal;
  options?.onProgress?.({
    state: 'downloading',
    percent: 0,
    bytesDownloaded: 0,
    totalBytes,
    assetName: safeName,
  });

  const out = fs.createWriteStream(partPath);
  const hasher = crypto.createHash('sha256');
  const reader = res.body.getReader();
  let downloaded = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        hasher.update(chunk);
        if (!out.write(chunk)) {
          await new Promise<void>((resolve) => out.once('drain', resolve));
        }
        downloaded += chunk.byteLength;
        const percent = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0;
        options?.onProgress?.({
          state: 'downloading',
          percent,
          bytesDownloaded: downloaded,
          totalBytes,
          assetName: safeName,
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.on('error', reject);
      out.end(() => resolve());
    });
  } catch (err) {
    out.destroy();
    cleanupPart();
    throw err;
  }

  // Verify exact byte size before touching final target or executing anything
  if (expectedSize && expectedSize > 0 && downloaded !== expectedSize) {
    cleanupPart();
    throw new Error(`安装包大小校验失败（期望 ${expectedSize} 字节，实际 ${downloaded} 字节），已拒绝执行`);
  }

  // Verify SHA-256 digest in constant time before renaming/executing
  const actualSha256 = hasher.digest('hex');
  if (expectedSha256) {
    const actualBuf = Buffer.from(actualSha256, 'hex');
    const expectedBuf = Buffer.from(expectedSha256, 'hex');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      cleanupPart();
      throw new Error('安装包 SHA-256 完整性校验失败，已禁止执行');
    }
  }

  if (fs.existsSync(targetPath)) {
    try {
      fs.unlinkSync(targetPath);
    } catch {
      // ignore if locked, rename may still overwrite or fail clearly
    }
  }
  fs.renameSync(partPath, targetPath);

  options?.onProgress?.({
    state: 'launching',
    percent: 100,
    bytesDownloaded: downloaded,
    totalBytes: totalBytes || downloaded,
    assetName: safeName,
    installerPath: targetPath,
  });

  if (options?.spawnImpl) {
    options.spawnImpl(targetPath);
  } else {
    const child = spawn(targetPath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  }

  options?.onProgress?.({
    state: 'launched',
    percent: 100,
    bytesDownloaded: downloaded,
    totalBytes: totalBytes || downloaded,
    assetName: safeName,
    installerPath: targetPath,
  });

  return {
    installerPath: targetPath,
    bytesDownloaded: downloaded,
    sha256: actualSha256,
  };
}

export function startDownloadAndInstallUpdate(
  downloadUrl: string,
  assetName: string,
  options?: Pick<DownloadAndInstallOptions, 'expectedSha256' | 'expectedSize' | 'product' | 'allowedOrigins'>,
): AppUpdateProgress {
  if (currentProgress.state === 'downloading' || currentProgress.state === 'launching') {
    return getAppUpdateProgress();
  }

  const allowedOrigins = options?.allowedOrigins ?? ALLOWED_DOWNLOAD_ORIGINS;
  const { safeName } = validateReleaseDownloadUrl(downloadUrl, assetName, { allowedOrigins });
  const originEntry = matchAllowedDownloadOrigin(downloadUrl, { allowedOrigins });
  if (originEntry?.kind === 'official') {
    if (!options?.expectedSha256 || !SHA256_HEX_RE.test(options.expectedSha256.trim())) {
      throw new Error('官网更新源缺少有效的 SHA-256 校验值，已禁止执行安装包');
    }
    if (!options?.expectedSize || !Number.isFinite(options.expectedSize) || options.expectedSize <= 0) {
      throw new Error('官网更新源缺少有效的文件大小校验值，已禁止执行安装包');
    }
  }

  currentProgress = {
    state: 'downloading',
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: options?.expectedSize ?? 0,
    assetName: safeName,
  };

  void downloadAndVerifyInstaller(downloadUrl, assetName, {
    ...options,
    onProgress: (prog) => {
      currentProgress = { ...prog };
    },
  }).catch((err) => {
    currentProgress = {
      ...currentProgress,
      state: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  });

  return getAppUpdateProgress();
}
