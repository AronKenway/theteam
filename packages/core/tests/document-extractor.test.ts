import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractDocxText,
  extractPptxText,
  extractXlsxText,
} from '../src/runtime/document-extractor.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { ContextEngine } from '../src/context/context-engine.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

/** Minimal ZIP builder (DEFLATE method 8 + Central Directory + EOCD) for deterministic tests. */
function buildTestZip(entries: Record<string, string>): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(8, 10); // DEFLATE
    cdHeader.writeUInt32LE(compBuf.length, 20);
    cdHeader.writeUInt32LE(rawBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);

    cdChunks.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Zero-Dependency Office Document Extractor & Read-Only MCP Integration', () => {
  it('extracts headings, Chinese paragraphs, XML entities, and tables from .docx', () => {
    const docx = buildTestZip({
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p>
              <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
              <w:r><w:t>智能感知与自主系统复习提纲</w:t></w:r>
            </w:p>
            <w:p>
              <w:r><w:t>重点掌握：SLAM &amp; 卡尔曼滤波（x &lt; 0）</w:t></w:r>
            </w:p>
            <w:tbl>
              <w:tr>
                <w:tc><w:p><w:r><w:t>章节</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>考点</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p><w:r><w:t>第3章</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>扩展卡尔曼滤波 EKF</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
    });

    const text = extractDocxText(docx);
    expect(text).toContain('# 智能感知与自主系统复习提纲');
    expect(text).toContain('重点掌握：SLAM & 卡尔曼滤波（x < 0）');
    expect(text).toContain('| 章节 | 考点 |');
    expect(text).toContain('| 第3章 | 扩展卡尔曼滤波 EKF |');
  });

  it('extracts numerically ordered slides and speaker notes from .pptx', () => {
    const pptx = buildTestZip({
      'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>第十页总结</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>第一页封面</a:t></a:r></a:p></p:sld>',
      'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>开场讲3分钟</a:t></a:r></a:p></p:notes>',
    });

    const text = extractPptxText(pptx);
    const idx1 = text.indexOf('## Slide 1');
    const idx10 = text.indexOf('## Slide 10');
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx10).toBeGreaterThan(idx1);
    expect(text).toContain('第一页封面');
    expect(text).toContain('开场讲3分钟');
    expect(text).toContain('第十页总结');
  });

  it('extracts sheet names, shared strings, and numbers from .xlsx', () => {
    const xlsx = buildTestZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="实验工况" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>工况</t></si><si><t>温度K</t></si><si><t>C01</t></si></sst>',
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1850</v></c></row>
      </sheetData></worksheet>`,
    });

    const text = extractXlsxText(xlsx);
    expect(text).toContain('## Sheet: 实验工况');
    expect(text).toContain('| 工况 | 温度K |');
    expect(text).toContain('| C01 | 1850 |');
  });

  it('extracts .docx cleanly in read-only mode via workspace_read, workspace_read_attachment, and <attached_files>', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-docx-test-'));
    tempDirs.push(tmp);
    const wsDir = path.join(tmp, 'ws');
    const attDir = path.join(tmp, 'att');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(attDir, { recursive: true });

    const docxBuf = buildTestZip({
      'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>开卷考试核心提纲：激光雷达点云配准 ICP 算法</w:t></w:r></w:p>
        </w:body>
      </w:document>`,
    });

    const wsDocx = path.join(wsDir, 'outline.docx');
    const attDocx = path.join(attDir, 'abc12345-复习.docx');
    fs.writeFileSync(wsDocx, docxBuf);
    fs.writeFileSync(attDocx, docxBuf);

    // 1. Read-only MCP bridge: both workspace_read and workspace_read_attachment decode DOCX
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-ro',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      attachmentsDir: attDir,
      attachments: [
        {
          id: 'abc12345-复习.docx',
          name: '复习.docx',
          localPath: attDocx,
          mimeType: 'application/octet-stream',
          size: docxBuf.length,
          isImage: false,
        },
      ],
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'deny',
    });

    const readRes = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: '/workspace/outline.docx' } },
    });
    const readText = (readRes?.result as { content: Array<{ text?: string }> }).content[0].text ?? '';
    expect(readText).toContain('Extracted DOCX text');
    expect(readText).toContain('开卷考试核心提纲：激光雷达点云配准 ICP 算法');
    expect(readText).not.toContain('PK\u0003\u0004');

    const attRes = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workspace_read_attachment', arguments: { filename: 'abc12345-复习.docx' } },
    });
    const attText = (attRes?.result as { content: Array<{ text?: string }> }).content[0].text ?? '';
    expect(attText).toContain('Extracted DOCX text');
    expect(attText).toContain('激光雷达点云配准 ICP 算法');

    // 2. ContextEngine renders extracted DOCX text directly in <attached_files> for Gemini/Codex/Claude
    const store = new HarnessStore(dataDir);
    try {
      const ws = store.createWorkspace({ name: 'Exam', rootPath: wsDir });
      const task = store.createTask(ws.id, 'Exam prep');
      const engine = new ContextEngine(store);
      const pack = await engine.buildPack(ws.id, task.id);
      const rendered = engine.renderDispatchPrompt({
        runId: 'r1',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: '帮我按提纲整理开卷资料',
        contextPack: pack,
        attachments: [
          {
            id: 'abc12345-复习.docx',
            name: '复习.docx',
            localPath: attDocx,
            mimeType: 'application/octet-stream',
            size: docxBuf.length,
            isImage: false,
          },
        ],
      });
      expect(rendered).toContain('Attached Document: 复习.docx (auto-extracted DOCX text');
      expect(rendered).toContain('开卷考试核心提纲：激光雷达点云配准 ICP 算法');
    } finally {
      store.close();
    }
  });
});
