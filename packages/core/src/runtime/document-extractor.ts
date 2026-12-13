import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

const OFFICE_EXTS = new Set(['.docx', '.pptx', '.xlsx']);
const MAX_ZIP_FILE_BYTES = 25 * 1024 * 1024; // 25 MB archive limit
const MAX_ENTRY_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 600;
const MAX_EXTRACTED_CHARS = 160_000;

export function isOfficeDocumentPath(filePath: string): boolean {
  return OFFICE_EXTS.has(path.extname(filePath).toLowerCase());
}

export function isPdfDocumentPath(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.pdf';
}

export function isExtractableDocumentPath(filePath: string): boolean {
  return isOfficeDocumentPath(filePath) || isPdfDocumentPath(filePath);
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Zero-dependency ZIP reader using End-of-Central-Directory (EOCD) + Central Directory headers,
 * so archives written with streaming data descriptors (Word, LibreOffice, python-docx) decode reliably.
 */
export function readZipEntries(
  buf: Buffer,
  filter?: (entryName: string) => boolean,
): Map<string, Buffer> {
  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive (file too small).');
  }

  // Locate EOCD signature 0x06054b50 scanning backward (max comment length = 65535)
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive (End of Central Directory not found).');
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Corrupted ZIP archive (Central Directory out of bounds).');
  }

  const out = new Map<string, Buffer>();
  let cursor = cdOffset;
  let totalOutBytes = 0;
  const limit = Math.min(entryCount, MAX_ZIP_ENTRIES);

  for (let idx = 0; idx < limit && cursor + 46 <= cdOffset + cdSize; idx++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const name = buf.toString('utf8', nameStart, nameStart + nameLen);
    cursor = nameStart + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (filter && !filter(name)) continue;
    if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(rawSlice);
    } else if (method === 8) {
      content = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES });
    } else {
      continue;
    }

    totalOutBytes += content.length;
    if (totalOutBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) break;
    out.set(name, content);
  }

  return out;
}

function extractParagraphTextFromWordXml(paragraphXml: string): { text: string; headingLevel: number } {
  let headingLevel = 0;
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(paragraphXml);
  if (styleMatch) {
    const val = styleMatch[1].trim();
    const numMatch = /(?:heading|标题|title)\s*([1-6])?/i.exec(val) || /^([1-6])$/.exec(val);
    if (numMatch) {
      headingLevel = numMatch[1] ? Math.min(6, Math.max(1, Number(numMatch[1]))) : 1;
    }
  }

  const normalized = paragraphXml
    .replace(/<w:tab\b[^>]*\/>/gi, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/gi, '\n');

  const runs: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|\n|\t/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(normalized)) !== null) {
    if (m[1] !== undefined) {
      runs.push(decodeXmlEntities(m[1]));
    } else {
      runs.push(m[0]);
    }
  }

  const text = runs
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, headingLevel };
}

function extractDocxXmlBody(xml: string): string {
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(xml);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const lines: string[] = [];
  // Walk top-level tables and paragraphs in document order
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(body)) !== null) {
    const block = m[0];
    if (block.startsWith('<w:tbl')) {
      const rowLines: string[] = [];
      const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(block)) !== null) {
        const cells: string[] = [];
        const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/gi;
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[0])) !== null) {
          const cellParts: string[] = [];
          const pRe = /<w:p\b[\s\S]*?<\/w:p>/gi;
          let pm: RegExpExecArray | null;
          while ((pm = pRe.exec(cm[0])) !== null) {
            const { text } = extractParagraphTextFromWordXml(pm[0]);
            if (text) cellParts.push(text.replace(/\s*\n\s*/g, ' '));
          }
          cells.push(cellParts.join(' ').replace(/\|/g, '\\|').trim());
        }
        if (cells.some((c) => c.length > 0)) {
          rowLines.push(`| ${cells.join(' | ')} |`);
        }
      }
      if (rowLines.length > 0) {
        const colCount = Math.max(1, (rowLines[0].match(/\|/g)?.length ?? 2) - 1);
        lines.push(rowLines[0]);
        lines.push(`| ${Array(colCount).fill('---').join(' | ')} |`);
        for (let i = 1; i < rowLines.length; i++) {
          lines.push(rowLines[i]);
        }
        lines.push('');
      }
    } else {
      const { text, headingLevel } = extractParagraphTextFromWordXml(block);
      if (text) {
        lines.push(headingLevel > 0 ? `${'#'.repeat(headingLevel)} ${text}` : text);
      }
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractDocxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) =>
      name === 'word/document.xml' ||
      /^word\/(?:header|footer)\d+\.xml$/i.test(name) ||
      name === 'word/footnotes.xml',
  );
  const docXml = entries.get('word/document.xml')?.toString('utf8');
  if (!docXml) {
    throw new Error('DOCX archive does not contain word/document.xml.');
  }
  const sections: string[] = [];
  const mainText = extractDocxXmlBody(docXml);
  if (mainText) sections.push(mainText);

  const footnotesXml = entries.get('word/footnotes.xml')?.toString('utf8');
  if (footnotesXml) {
    const fnText = extractDocxXmlBody(footnotesXml);
    if (fnText) sections.push(`---\n[Footnotes]\n${fnText}`);
  }
  return sections.join('\n\n').slice(0, MAX_EXTRACTED_CHARS);
}

function extractDrawingTextXml(xml: string): string {
  const paragraphs: string[] = [];
  const pRe = /<a:p\b[\s\S]*?<\/a:p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pm[0])) !== null) {
      if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]));
      else parts.push('\n');
    }
    const text = parts.join('').trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs.join('\n');
}

export function extractPptxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  );
  const slideEntries = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0);
      return na - nb;
    });

  if (slideEntries.length === 0) {
    throw new Error('PPTX archive does not contain any slides.');
  }

  const sections: string[] = [];
  for (const slideName of slideEntries) {
    const num = Number(/slide(\d+)\.xml/i.exec(slideName)?.[1] ?? 0);
    const slideXml = entries.get(slideName)?.toString('utf8') ?? '';
    const slideText = extractDrawingTextXml(slideXml);
    const notesXml = entries.get(`ppt/notesSlides/notesSlide${num}.xml`)?.toString('utf8');
    const notesText = notesXml ? extractDrawingTextXml(notesXml) : '';
    const block: string[] = [`## Slide ${num}`];
    if (slideText) block.push(slideText);
    if (notesText) block.push(`> Notes: ${notesText.replace(/\n+/g, ' ')}`);
    sections.push(block.join('\n'));
  }
  return sections.join('\n\n').slice(0, MAX_EXTRACTED_CHARS);
}

function columnLettersToIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? '';
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

export function extractXlsxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) =>
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/workbook.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  );

  // Parse shared strings
  const sharedStrings: string[] = [];
  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  if (ssXml) {
    const siRe = /<si\b[\s\S]*?<\/si>/gi;
    let sim: RegExpExecArray | null;
    while ((sim = siRe.exec(ssXml)) !== null) {
      const parts: string[] = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(sim[0])) !== null) {
        parts.push(decodeXmlEntities(tm[1]));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  // Parse sheet names in workbook order
  const sheetNames: string[] = [];
  const wbXml = entries.get('xl/workbook.xml')?.toString('utf8');
  if (wbXml) {
    const shRe = /<sheet\b[^>]*name="([^"]+)"/gi;
    let shm: RegExpExecArray | null;
    while ((shm = shRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(shm[1]));
    }
  }

  const sheetFiles = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(/sheet(\d+)\.xml/i.exec(a)?.[1] ?? 0);
      const nb = Number(/sheet(\d+)\.xml/i.exec(b)?.[1] ?? 0);
      return na - nb;
    });

  if (sheetFiles.length === 0) {
    throw new Error('XLSX archive does not contain any worksheets.');
  }

  const maxRowsPerSheet = 400;
  const sections: string[] = [];
  for (let sIdx = 0; sIdx < sheetFiles.length; sIdx++) {
    const xml = entries.get(sheetFiles[sIdx])?.toString('utf8') ?? '';
    const title = sheetNames[sIdx] || `Sheet ${sIdx + 1}`;
    const rows: string[][] = [];
    const rowRe = /<row\b[\s\S]*?<\/row>/gi;
    let rm: RegExpExecArray | null;
    let totalRowCount = 0;
    while ((rm = rowRe.exec(xml)) !== null) {
      totalRowCount++;
      if (rows.length >= maxRowsPerSheet) continue;
      const cells: string[] = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cRe.exec(rm[0])) !== null) {
        const attrs = cm[1];
        const inner = cm[2];
        const refMatch = /\br="([A-Z]+\d+)"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
        const cellType = typeMatch?.[1] ?? '';
        let val = '';
        if (cellType === 'inlineStr') {
          const parts: string[] = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]));
          val = parts.join('');
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]).trim() : '';
          if (cellType === 's') {
            const idx = Number.parseInt(rawVal, 10);
            val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal;
          } else if (cellType === 'b') {
            val = rawVal === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = rawVal;
          }
        }
        const colIdx = refMatch ? columnLettersToIndex(refMatch[1]) : cells.length;
        if (colIdx < 80) {
          while (cells.length <= colIdx) cells.push('');
          cells[colIdx] = val.replace(/\s*\r?\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
        }
      }
      if (cells.some((c) => c.length > 0)) {
        rows.push(cells);
      }
    }

    const lines: string[] = [`## Sheet: ${title}`];
    if (rows.length > 0) {
      const maxCols = Math.min(40, Math.max(...rows.map((r) => r.length)));
      const padRow = (r: string[]) =>
        `| ${Array.from({ length: maxCols }, (_, i) => r[i] ?? '').join(' | ')} |`;
      lines.push(padRow(rows[0]));
      lines.push(`| ${Array(maxCols).fill('---').join(' | ')} |`);
      for (let i = 1; i < rows.length; i++) {
        lines.push(padRow(rows[i]));
      }
      if (totalRowCount > maxRowsPerSheet) {
        lines.push(`\n... (truncated: showing first ${maxRowsPerSheet} of ${totalRowCount} rows)`);
      }
    } else {
      lines.push('(empty sheet)');
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n').slice(0, MAX_EXTRACTED_CHARS);
}

const PDF_PYTHON_SCRIPT = `
import sys
p = sys.argv[1]
text = None
try:
    import fitz
    doc = fitz.open(p)
    parts = []
    for i, page in enumerate(doc):
        if i >= 120:
            parts.append(f"\\n... (truncated at 120 of {len(doc)} pages)")
            break
        t = (page.get_text("text") or "").strip()
        if t:
            parts.append(f"--- Page {i + 1} ---\\n{t}")
    text = "\\n\\n".join(parts)
except Exception:
    pass
if text is None:
    try:
        from pypdf import PdfReader
        reader = PdfReader(p)
        parts = []
        for i, page in enumerate(reader.pages):
            if i >= 120:
                parts.append(f"\\n... (truncated at 120 of {len(reader.pages)} pages)")
                break
            t = (page.extract_text() or "").strip()
            if t:
                parts.append(f"--- Page {i + 1} ---\\n{t}")
        text = "\\n\\n".join(parts)
    except Exception:
        pass
if text is not None:
    sys.stdout.buffer.write(text.encode("utf-8", "replace"))
`;

function tryExtractPdfSync(filePath: string): string | null {
  const pyBins = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const py of pyBins) {
    try {
      const out = execFileSync(py, ['-c', PDF_PYTHON_SCRIPT, filePath], {
        timeout: 6000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const text = out.toString('utf8').trim();
      if (text) return text.slice(0, MAX_EXTRACTED_CHARS);
    } catch {
      // try next tool
    }
  }
  try {
    const out = execFileSync('pdftotext', ['-enc', 'UTF-8', filePath, '-'], {
      timeout: 6000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = out.toString('utf8').trim();
    if (text) return text.slice(0, MAX_EXTRACTED_CHARS);
  } catch {
    // unavailable
  }
  return null;
}

async function tryExtractPdfAsync(filePath: string): Promise<string | null> {
  const pyBins = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const py of pyBins) {
    try {
      const { stdout } = await execFileAsync(py, ['-c', PDF_PYTHON_SCRIPT, filePath], {
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      const text = stdout.trim();
      if (text) return text.slice(0, MAX_EXTRACTED_CHARS);
    } catch {
      // try next tool
    }
  }
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', filePath, '-'], {
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const text = stdout.trim();
    if (text) return text.slice(0, MAX_EXTRACTED_CHARS);
  } catch {
    // unavailable
  }
  return null;
}

export interface ExtractedDocumentResult {
  format: 'docx' | 'pptx' | 'xlsx' | 'pdf';
  text: string;
}

export function extractOfficeDocumentBuffer(buf: Buffer, filenameOrExt: string): ExtractedDocumentResult | null {
  const ext = filenameOrExt.startsWith('.')
    ? filenameOrExt.toLowerCase()
    : path.extname(filenameOrExt).toLowerCase();
  if (ext === '.docx') return { format: 'docx', text: extractDocxText(buf) };
  if (ext === '.pptx') return { format: 'pptx', text: extractPptxText(buf) };
  if (ext === '.xlsx') return { format: 'xlsx', text: extractXlsxText(buf) };
  return null;
}

export function extractDocumentTextSync(filePath: string, displayName?: string): ExtractedDocumentResult | null {
  const name = displayName || filePath;
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_ZIP_FILE_BYTES) return null;

  if (isOfficeDocumentPath(name) || isOfficeDocumentPath(filePath)) {
    const buf = fs.readFileSync(filePath);
    return extractOfficeDocumentBuffer(buf, isOfficeDocumentPath(name) ? name : filePath);
  }
  if (isPdfDocumentPath(name) || isPdfDocumentPath(filePath)) {
    const text = tryExtractPdfSync(filePath);
    if (text) return { format: 'pdf', text };
  }
  return null;
}

export async function extractDocumentTextAsync(
  filePath: string,
  displayName?: string,
): Promise<ExtractedDocumentResult | null> {
  const name = displayName || filePath;
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > MAX_ZIP_FILE_BYTES) return null;

  if (isOfficeDocumentPath(name) || isOfficeDocumentPath(filePath)) {
    const buf = await fs.promises.readFile(filePath);
    return extractOfficeDocumentBuffer(buf, isOfficeDocumentPath(name) ? name : filePath);
  }
  if (isPdfDocumentPath(name) || isPdfDocumentPath(filePath)) {
    const text = await tryExtractPdfAsync(filePath);
    if (text) return { format: 'pdf', text };
  }
  return null;
}
