import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SkillItem, SkillSource } from '@theteam/shared';
import type { HarnessStore } from '../storage/workspace-store.js';

function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { body: raw.trim() };
  }
  const yaml = match[1];
  const body = match[2].trim();
  let name: string | undefined;
  let description: string | undefined;

  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = line.match(/^name:\s*(.+)$/);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }
    const descMatch = line.match(/^description:\s*(.*)$/);
    if (descMatch) {
      let val = descMatch[1].trim();
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        const blockLines: string[] = [];
        while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
          i++;
          blockLines.push(lines[i].trim());
        }
        val = blockLines.join(' ');
      }
      description = val.replace(/^["']|["']$/g, '').trim();
    }
  }
  return { name, description, body };
}

function scanSkillsInRoot(
  rootDir: string,
  source: SkillSource,
  editable: boolean,
  maxDepth = 2,
): Array<Omit<SkillItem, 'enabled'>> {
  if (!fs.existsSync(rootDir)) return [];
  const results: Array<Omit<SkillItem, 'enabled'>> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === 'SKILL.md') {
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const parsed = parseFrontmatter(raw);
          const folderName = path.basename(path.dirname(full));
          const name = (parsed.name || folderName).trim();
          if (!name) continue;
          const id = `${source}:${name}`;
          results.push({
            id,
            name,
            description: parsed.description || '自定义技能指令',
            source,
            filePath: full,
            editable,
          });
        } catch {
          // ignore unreadable SKILL.md
        }
      } else if (ent.isDirectory() && !ent.name.startsWith('.') && ent.name !== 'node_modules') {
        walk(full, depth + 1);
      }
    }
  };

  walk(rootDir, 0);
  return results;
}

export class SkillRegistry {
  constructor(private readonly store: HarnessStore) {}

  getCustomSkillsDir(): string {
    const dir = path.join(this.store.dataDir, 'skills');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private readonly skillsCache = new Map<string, { ts: number; items: SkillItem[] }>();
  private static readonly SKILLS_CACHE_TTL_MS = 30_000;

  invalidateCache(): void {
    this.skillsCache.clear();
  }

  listSkills(workspaceRoot?: string, includeContent = false): SkillItem[] {
    const cacheKey = workspaceRoot ?? '__global__';
    if (!includeContent) {
      const hit = this.skillsCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < SkillRegistry.SKILLS_CACHE_TTL_MS) {
        return hit.items;
      }
    }
    const home = os.homedir();
    const prefs = this.store.getSkillPrefs();
    const rawList: Array<Omit<SkillItem, 'enabled'>> = [];

    // 1. MyHarness custom skills (%APPDATA%/myharness/skills)
    rawList.push(...scanSkillsInRoot(this.getCustomSkillsDir(), 'myharness', true, 2));

    // 2. Workspace-local skills (<workspace>/.myharness/skills)
    if (workspaceRoot) {
      rawList.push(
        ...scanSkillsInRoot(path.join(workspaceRoot, '.myharness', 'skills'), 'workspace', true, 2),
      );
    }

    // 3. Antigravity user & plugin skills (~/.gemini/antigravity/skills & ~/.gemini/config/plugins/*/skills)
    rawList.push(
      ...scanSkillsInRoot(path.join(home, '.gemini', 'antigravity', 'skills'), 'antigravity', false, 2),
    );
    const agyPlugins = path.join(home, '.gemini', 'config', 'plugins');
    if (fs.existsSync(agyPlugins)) {
      try {
        for (const ent of fs.readdirSync(agyPlugins, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            rawList.push(
              ...scanSkillsInRoot(path.join(agyPlugins, ent.name, 'skills'), 'antigravity', false, 2),
            );
          }
        }
      } catch {
        // ignore
      }
    }

    // 4. Codex local skills (~/.codex/skills)
    rawList.push(...scanSkillsInRoot(path.join(home, '.codex', 'skills'), 'codex', false, 2));

    // Deduplicate by id (preserve first / higher priority)
    const seen = new Set<string>();
    const items: SkillItem[] = [];
    for (const s of rawList) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const enabled = prefs.has(s.id) ? Boolean(prefs.get(s.id)) : true;
      let content: string | undefined;
      if (includeContent) {
        try {
          content = fs.readFileSync(s.filePath, 'utf8');
        } catch {
          content = '';
        }
      }
      items.push({ ...s, enabled, content });
    }

    items.sort((a, b) => a.name.localeCompare(b.name));
    if (!includeContent) {
      this.skillsCache.set(cacheKey, { ts: Date.now(), items });
    }
    return items;
  }

  getSkillContent(skillId: string, workspaceRoot?: string): SkillItem | null {
    const found = this.listSkills(workspaceRoot, false).find((s) => s.id === skillId || s.name === skillId);
    if (!found) return null;
    try {
      return { ...found, content: fs.readFileSync(found.filePath, 'utf8') };
    } catch {
      return { ...found, content: '' };
    }
  }

  saveCustomSkill(input: { name: string; description: string; body: string }): SkillItem {
    const slug = input.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    if (!slug) throw new Error('Skill 名称不能为空');

    const skillDir = path.join(this.getCustomSkillsDir(), slug);
    fs.mkdirSync(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    const cleanDesc = (input.description || '自定义技能').replace(/\r?\n/g, ' ').trim();
    const md = [
      '---',
      `name: ${slug}`,
      `description: ${cleanDesc}`,
      '---',
      '',
      input.body.trim(),
      '',
    ].join('\n');
    fs.writeFileSync(filePath, md, 'utf8');

    const id = `myharness:${slug}`;
    this.store.setSkillEnabled(id, true);
    this.invalidateCache();
    return {
      id,
      name: slug,
      description: cleanDesc,
      source: 'myharness',
      filePath,
      enabled: true,
      editable: true,
      content: md,
    };
  }

  deleteCustomSkill(skillId: string): void {
    const found = this.listSkills(undefined, false).find((s) => s.id === skillId && s.editable);
    if (!found) throw new Error('只能删除 The Team 自建的 Skill');
    const dir = path.dirname(found.filePath);
    fs.rmSync(dir, { recursive: true, force: true });
    this.invalidateCache();
  }

  resolveEnabledSkills(names: string[], workspaceRoot?: string): Array<{ name: string; content: string }> {
    if (!names.length) return [];
    const all = this.listSkills(workspaceRoot, false).filter((s) => s.enabled);
    const out: Array<{ name: string; content: string }> = [];
    const seen = new Set<string>();
    for (const raw of names) {
      const clean = raw.replace(/^\//, '').trim().toLowerCase();
      if (!clean || seen.has(clean)) continue;
      const match = all.find((s) => s.name.toLowerCase() === clean || s.id.toLowerCase() === clean);
      if (!match) continue;
      seen.add(clean);
      try {
        const rawText = fs.readFileSync(match.filePath, 'utf8');
        const { body } = parseFrontmatter(rawText);
        out.push({ name: match.name, content: body.slice(0, 24000) });
      } catch {
        // skip unreadable skill
      }
    }
    return out;
  }
}
