import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.wmv',
  '.m4v',
  '.flv',
  '.ts',
  '.mpg',
  '.mpeg',
]);

export function isVideoFilePath(filePath: string): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * Distinguishes real MPEG-TS transport stream videos from TypeScript `.ts` source files
 * by inspecting up to the first 4 KB. Non-`.ts` video extensions return true immediately;
 * `.ts` files are treated as video only when they contain binary NUL bytes or MPEG-TS
 * 0x47 sync-byte packet cadence (188-byte TS or 192-byte M2TS).
 */
export async function isActualVideoFile(filePath: string, hintName?: string): Promise<boolean> {
  const ext1 = path.extname(filePath).toLowerCase();
  const ext2 = hintName ? path.extname(hintName).toLowerCase() : '';
  const match1 = VIDEO_EXTENSIONS.has(ext1);
  const match2 = Boolean(ext2 && VIDEO_EXTENSIONS.has(ext2));
  if (!match1 && !match2) return false;
  const isNonTsVideo = (match1 && ext1 !== '.ts') || (match2 && ext2 !== '.ts');
  if (isNonTsVideo) return true;
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return false;
    const head = buf.subarray(0, bytesRead);
    if (head.includes(0)) return true;
    // MPEG-TS packets start with 0x47 every 188 bytes (or offset +4 every 192 bytes for M2TS)
    if (bytesRead >= 376 && head[0] === 0x47 && head[188] === 0x47) return true;
    if (bytesRead >= 388 && head[4] === 0x47 && head[196] === 0x47) return true;
    return false;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export interface VideoInspectOptions {
  frameCount?: number;
  startSec?: number;
  endSec?: number;
  maxWidth?: number;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  nb_frames?: string;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
  };
  streams?: FfprobeStream[];
}

function parseFps(rate?: string): number | null {
  if (!rate || rate === '0/0') return null;
  const parts = rate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return num / den;
    }
    return null;
  }
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function computeSampleTimestamps(
  durationSec: number | null,
  fps: number | null,
  frameCount: number,
  startSec?: number,
  endSec?: number,
): number[] {
  const safeCount = Math.max(1, Math.min(12, Math.round(frameCount || 6)));
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0.15) {
    return [Math.max(0, Number.isFinite(startSec) ? Number(startSec) : 0)];
  }
  const rangeStart = Math.max(0, Math.min(durationSec, Number.isFinite(startSec) ? Number(startSec) : 0));
  const rawEnd = Number.isFinite(endSec) ? Number(endSec) : durationSec;
  const rangeEnd = Math.max(rangeStart, Math.min(durationSec, rawEnd));
  const span = rangeEnd - rangeStart;
  if (span <= 0.15 || safeCount === 1) {
    return [Number((rangeStart + span / 2).toFixed(3))];
  }
  // Keep end timestamp safely before the final frame's PTS (important for low-FPS scientific cameras)
  const frameInterval = fps && fps > 0 ? 1 / fps : 0.1;
  const startPad = Math.min(0.2, span * 0.05);
  const endPad = Math.min(span * 0.2, Math.max(0.2, frameInterval * 1.5, span * 0.05));
  const lo = rangeStart + startPad;
  const hi = Math.max(lo, rangeEnd - endPad);
  const out: number[] = [];
  for (let i = 0; i < safeCount; i++) {
    const ratio = safeCount === 1 ? 0.5 : i / (safeCount - 1);
    out.push(Number((lo + (hi - lo) * ratio).toFixed(3)));
  }
  return out;
}

export async function inspectVideoWithFrames(
  hostPath: string,
  displayLabel: string,
  options?: VideoInspectOptions,
): Promise<{ blocks: Array<Record<string, unknown>>; summary: string }> {
  const stat = await fs.stat(hostPath);
  const frameCount = Math.max(1, Math.min(12, Math.round(options?.frameCount ?? 6)));
  const maxWidth = Math.max(320, Math.min(1440, Math.round(options?.maxWidth ?? 960)));

  let probe: FfprobeOutput | null = null;
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', hostPath],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
    probe = JSON.parse(stdout) as FfprobeOutput;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      const msg =
        `Video file ${displayLabel} (${formatBytes(stat.size)}) detected, ` +
        `but local \`ffprobe\`/\`ffmpeg\` is not installed in PATH, so keyframes could not be auto-extracted. ` +
        `Install ffmpeg locally or ask Gemini to inspect this video natively.`;
      return { blocks: [{ type: 'text', text: msg }], summary: msg };
    }
    // ffprobe failed on unusual container; still attempt ffmpeg frame extraction at t=0
  }

  const videoStream = probe?.streams?.find((s) => s.codec_type === 'video');
  const audioStream = probe?.streams?.find((s) => s.codec_type === 'audio');
  const durationNum = Number(probe?.format?.duration ?? videoStream?.duration ?? NaN);
  const durationSec = Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null;
  const fps = parseFps(videoStream?.avg_frame_rate) ?? parseFps(videoStream?.r_frame_rate);
  const width = videoStream?.width;
  const height = videoStream?.height;

  const timestamps = computeSampleTimestamps(durationSec, fps, frameCount, options?.startSec, options?.endSec);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'theteam-vframes-'));
  const frames: Array<{ timestampSec: number; base64: string; bytes: number }> = [];

  try {
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const outPath = path.join(tmpDir, `frame-${String(i + 1).padStart(2, '0')}.jpg`);
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-ss',
            ts.toFixed(3),
            '-i',
            hostPath,
            '-frames:v',
            '1',
            '-vf',
            `scale='min(${maxWidth},iw)':-2`,
            '-q:v',
            '4',
            outPath,
          ],
          { timeout: 20_000, windowsHide: true },
        );
        const jpgBuf = await fs.readFile(outPath);
        if (jpgBuf.length > 0) {
          frames.push({ timestampSec: ts, base64: jpgBuf.toString('base64'), bytes: jpgBuf.length });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          const msg =
            `Video file ${displayLabel} (${formatBytes(stat.size)}) detected, ` +
            `but local \`ffmpeg\` is not installed in PATH, so keyframes could not be extracted.`;
          return { blocks: [{ type: 'text', text: msg }], summary: msg };
        }
        // Skip single failing seek timestamp and continue with remaining frames
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const metaParts: string[] = [
    `Video: ${displayLabel}`,
    `Size: ${formatBytes(stat.size)}`,
    width && height ? `Resolution: ${width}x${height}` : '',
    fps ? `FPS: ${fps.toFixed(2)}` : '',
    durationSec !== null ? `Duration: ${durationSec.toFixed(2)}s` : '',
    videoStream?.codec_name
      ? `Video Codec: ${videoStream.codec_name}${videoStream.pix_fmt ? ` (${videoStream.pix_fmt})` : ''}`
      : '',
    audioStream?.codec_name ? `Audio Codec: ${audioStream.codec_name}` : 'Audio: none',
  ].filter(Boolean);

  if (frames.length === 0) {
    const msg = `${metaParts.join(' | ')}\nWarning: ffmpeg could not decode visual frames from this video file.`;
    return { blocks: [{ type: 'text', text: msg }], summary: msg };
  }

  const rangeHint =
    options?.startSec !== undefined || options?.endSec !== undefined
      ? ` (window ${options.startSec ?? 0}s–${options.endSec ?? (durationSec?.toFixed(2) ?? 'end')}s)`
      : '';
  const headerText =
    `${metaParts.join(' | ')}\n` +
    `Auto-extracted ${frames.length} visual keyframes${rangeHint}. ` +
    `To zoom into a specific segment with denser frames, call this tool again with startSec, endSec, and frameCount (up to 12).`;

  const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: headerText }];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    blocks.push({
      type: 'text',
      text: `[Frame ${i + 1}/${frames.length} @ t=${f.timestampSec.toFixed(2)}s]`,
    });
    blocks.push({
      type: 'image',
      data: f.base64,
      mimeType: 'image/jpeg',
    });
  }

  const summary = `Extracted ${frames.length} video keyframes from ${displayLabel}${width && height ? ` (${width}x${height}` : ' ('}${durationSec !== null ? `, ${durationSec.toFixed(1)}s` : ''})`;
  return { blocks, summary };
}
