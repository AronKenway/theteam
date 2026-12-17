import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  HardDrive,
  KeyRound,
  Loader2,
  Palette,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Type,
  Upload,
  User,
  Wand2,
  X,
} from 'lucide-react';
import type {
  McpProbeResult,
  McpServerConfig,
  ProviderHealth,
  ProviderId,
  SkillItem,
  SkillSource,
  UserProfile,
  VpsProfile,
  WorkspaceConfig,
} from '@theteam/shared';
import { daemonApi, exitDesktopApp, openExternalPath, type AppUpdateInfo, type AppUpdateProgress } from '../lib/api';
import { ConnectorsSettingsPanel } from './ConnectorsSettingsPanel';
import { useCompactViewport } from '../lib/useCompactViewport';
import {
  clampEffortForModel,
  EFFORT_META,
  formatEffortRange,
  getGroupedModels,
  getSupportedEfforts,
} from '../lib/modelCatalog';
import { AgentAvatar, GROUP_MEMBERS, USER_AVATAR_PRESETS, type MemberConfig } from './MemberAvatars';
import { LiteratureSettingsPanel } from './LiteratureSettingsPanel';
import { RemoteAccessPanel } from './RemoteAccessPanel';
import { VpsSetupPanel } from './VpsSetupPanel';

export type PrismThemeId = 'obsidian' | 'warm-dark' | 'daylight' | 'alabaster';
export type SettingsTabId = 'appearance' | 'profile' | 'models' | 'mcp' | 'skills' | 'literature' | 'remote';

export const PRISM_THEMES: Array<{
  id: PrismThemeId;
  name: string;
  sub: string;
  swatch: [string, string, string];
}> = [
  { id: 'obsidian', name: '深空黑曜', sub: 'Obsidian Dark', swatch: ['#0B0B0E', '#14161E', '#5CC6FC'] },
  { id: 'warm-dark', name: '暖炭玄岩', sub: 'Warm Charcoal', swatch: ['#141413', '#1D1C1A', '#E08D68'] },
  { id: 'daylight', name: '白昼冷晶', sub: 'Daylight Crystal', swatch: ['#F4F7FB', '#FFFFFF', '#2563EB'] },
  { id: 'alabaster', name: '暖白画册', sub: 'Alabaster Light', swatch: ['#F6F4EE', '#FFFFFF', '#C96442'] },
];

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  profiles: VpsProfile[];
  health: ProviderHealth[];
  activeWorkspace?: WorkspaceConfig | null;
  memberConfigs: Record<ProviderId, MemberConfig>;
  onUpdateMemberConfig: (pid: ProviderId, patch: Partial<MemberConfig>) => void;
  skills: SkillItem[];
  onRefreshSkills: () => Promise<void>;
  onMcpServersChanged?: () => Promise<void>;
  theme: PrismThemeId;
  chatFontSize: number;
  chatLineHeight: number;
  chatFontFamily: string;
  showMascots: boolean;
  showAura: boolean;
  smoothCaret: boolean;
  userProfile: UserProfile;
  onChangeTheme: (t: PrismThemeId) => void;
  onChangeChatFontSize: (px: number) => void;
  onChangeChatLineHeight: (lh: number) => void;
  onChangeChatFontFamily: (family: string) => void;
  onToggleMascots: () => void;
  onToggleAura: () => void;
  onToggleSmoothCaret: () => void;
  onSaveUserProfile: (patch: Partial<UserProfile>) => Promise<UserProfile>;
  onToggleStorageMode?: () => Promise<void>;
  onBindVps?: (vpsProfileId: string) => Promise<void>;
  onOpenVpsBrowser?: (profile: VpsProfile) => Promise<void>;
  onStartClaudeLogin?: (profile: VpsProfile) => Promise<void>;
  onRefresh: () => Promise<void>;
  remoteMode?: 'local' | 'remote';
  remoteDeviceLabel?: string;
  onLogoutRemote?: () => Promise<void>;
}

const FONT_SIZE_PRESETS: Array<{ label: string; px: number }> = [
  { label: '小', px: 13 },
  { label: '标准', px: 15 },
  { label: '大', px: 17 },
  { label: '特大', px: 19 },
];

const LINE_HEIGHT_PRESETS: Array<{ label: string; value: number }> = [
  { label: '紧凑', value: 1.45 },
  { label: '标准', value: 1.72 },
  { label: '宽松', value: 1.95 },
  { label: '超宽', value: 2.2 },
];

export const CHAT_FONT_PRESETS: Array<{ id: string; label: string; css: string }> = [
  { id: 'system', label: '系统默认', css: 'inherit' },
  { id: 'yahei', label: '微软雅黑', css: "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', sans-serif" },
  { id: 'serif', label: '书卷宋体', css: "'Source Serif 4', 'Noto Serif SC', 'Songti SC', 'SimSun', Georgia, serif" },
  { id: 'kaiti', label: '雅致楷体', css: "'LXGW WenKai', 'Kaiti SC', 'KaiTi', 'STKaiti', serif" },
  { id: 'fangsong', label: '公文仿宋', css: "'FangSong', 'STFangsong', 'Noto Serif SC', serif" },
  { id: 'mono', label: '等宽极客', css: "'JetBrains Mono', 'Cascadia Code', 'Consolas', 'Microsoft YaHei UI', monospace" },
];

export function resolveChatFontFamilyCss(value: string): string {
  const clean = value.trim();
  if (!clean || clean === 'system') return 'inherit';
  const preset = CHAT_FONT_PRESETS.find((p) => p.id === clean);
  if (preset) return preset.css;
  const safeName = clean.replace(/["';{}]/g, '');
  return safeName ? `"${safeName}", 'Microsoft YaHei UI', sans-serif` : 'inherit';
}

const QUICK_AVATAR_EMOJIS = ['🦊', '🚀', '🔬', '⚡', '🌌', '🐱', '🔥', '🧠'];

const TABS: Array<{ id: SettingsTabId; label: string; desc: string; icon: React.ReactNode }> = [
  { id: 'appearance', label: '外观', desc: '主题、字号与动效', icon: <Palette className="h-4 w-4" /> },
  { id: 'profile', label: '个人信息', desc: '称呼、头像与偏好', icon: <User className="h-4 w-4" /> },
  { id: 'models', label: '模型与连接', desc: '三家参数 & VPS', icon: <Cpu className="h-4 w-4" /> },
  { id: 'mcp', label: '连接器与 MCP', desc: 'GitHub / CF 与工具扩展', icon: <Plug className="h-4 w-4" /> },
  { id: 'skills', label: 'Skills 技能', desc: '/ 指令与工作流', icon: <Wand2 className="h-4 w-4" /> },
  { id: 'literature', label: '文献检索增强', desc: '官方学术 API 与权限', icon: <BookOpen className="h-4 w-4" /> },
  { id: 'remote', label: '手机 / 多端', desc: '局域网扫码远程访问', icon: <Smartphone className="h-4 w-4" /> },
];

const ORDERED_PROVIDERS: ProviderId[] = ['claude-vps', 'gemini-local', 'codex-local'];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab,
  onClose,
  profiles,
  health,
  activeWorkspace,
  memberConfigs,
  onUpdateMemberConfig,
  skills,
  onRefreshSkills,
  onMcpServersChanged,
  theme,
  chatFontSize,
  chatLineHeight,
  chatFontFamily,
  showMascots,
  showAura,
  smoothCaret,
  userProfile,
  onChangeTheme,
  onChangeChatFontSize,
  onChangeChatLineHeight,
  onChangeChatFontFamily,
  onToggleMascots,
  onToggleAura,
  onToggleSmoothCaret,
  onSaveUserProfile,
  onToggleStorageMode,
  onBindVps,
  onOpenVpsBrowser,
  onStartClaudeLogin,
  onRefresh,
  remoteMode = 'local',
  remoteDeviceLabel,
  onLogoutRemote,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTabId>('appearance');
  const { isCompact } = useCompactViewport();

  // Personal Profile draft state
  const [profileDisplayName, setProfileDisplayName] = useState(userProfile.displayName || '');
  const [profileTitle, setProfileTitle] = useState(userProfile.preferredTitle || '');
  const [profileBio, setProfileBio] = useState(userProfile.bio || '');
  const [profilePreset, setProfilePreset] = useState(userProfile.avatarPreset || 'prism-blue');
  const [profileEmoji, setProfileEmoji] = useState(userProfile.avatarEmoji || '');
  const [profileAvatarUrl, setProfileAvatarUrl] = useState<string | undefined>(userProfile.avatarDataUrl);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const avatarFileInputRef = React.useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setProfileDisplayName(userProfile.displayName || '');
      setProfileTitle(userProfile.preferredTitle || '');
      setProfileBio(userProfile.bio || '');
      setProfilePreset(userProfile.avatarPreset || 'prism-blue');
      setProfileEmoji(userProfile.avatarEmoji || '');
      setProfileAvatarUrl(userProfile.avatarDataUrl);
      setProfileNotice(null);
    }
  }, [open, userProfile]);

  const handleAvatarFilePicked = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
        setProfileAvatarUrl(dataUrl);
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  };

  const handleProfileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    setProfileNotice(null);
    try {
      await onSaveUserProfile({
        displayName: profileDisplayName.trim(),
        preferredTitle: profileTitle.trim(),
        bio: profileBio.trim(),
        avatarPreset: profilePreset,
        avatarEmoji: profileEmoji.trim(),
        avatarDataUrl: profileAvatarUrl || '',
      });
      setProfileNotice('已保存！界面头像与称呼已更新，三家模型（Claude / Gemini / Codex）新对话将自动同步。');
    } catch (err) {
      setProfileNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProfile(false);
    }
  };

  // VPS SSH form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingHasPassword, setEditingHasPassword] = useState(false);
  const [name, setName] = useState('主力 VPS');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [runAsUser, setRunAsUser] = useState('');
  const [claudeBinPath, setClaudeBinPath] = useState('claude');
  const [saving, setSaving] = useState(false);
  const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null);
  const [vpsNotice, setVpsNotice] = useState<{ tone: 'success' | 'warn'; text: string } | null>(null);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // MCP state
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpImporting, setMcpImporting] = useState(false);
  const [mcpProbeMap, setMcpProbeMap] = useState<Record<string, McpProbeResult | 'probing'>>({});
  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpDesc, setMcpDesc] = useState('');
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);

  // Skills state
  const [skillQuery, setSkillQuery] = useState('');
  const [skillSourceFilter, setSkillSourceFilter] = useState<'all' | SkillSource>('all');
  const [viewingSkill, setViewingSkill] = useState<SkillItem | null>(null);
  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [newSkillName, setNewSkillName] = useState('');
  const [newSkillDesc, setNewSkillDesc] = useState('');
  const [newSkillBody, setNewSkillBody] = useState('');
  const [savingSkill, setSavingSkill] = useState(false);

  // App Version & One-Click Updater state
  const [appVersion, setAppVersion] = useState<string>('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState<AppUpdateProgress | null>(null);

  useEffect(() => {
    if (!open) return;
    daemonApi
      .getAppVersion()
      .then((res) => setAppVersion(res.version))
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!updateProgress || (updateProgress.state !== 'downloading' && updateProgress.state !== 'launching')) {
      return;
    }
    const timer = setInterval(() => {
      daemonApi
        .getAppUpdateStatus()
        .then((st) => {
          setUpdateProgress(st);
          if (st.state === 'launched') {
            setTimeout(() => void exitDesktopApp(), 1200);
          }
        })
        .catch(() => {});
    }, 350);
    return () => clearInterval(timer);
  }, [updateProgress?.state]);

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const info = await daemonApi.checkAppUpdate();
      setUpdateInfo(info);
      setAppVersion(info.currentVersion);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleStartInstallUpdate = async () => {
    if (!updateInfo?.downloadUrl || !updateInfo?.assetName) return;
    setUpdateError(null);
    try {
      const progress = await daemonApi.installAppUpdate(updateInfo.downloadUrl, updateInfo.assetName);
      setUpdateProgress(progress);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadMcps = useCallback(async () => {
    setMcpLoading(true);
    try {
      const res = await daemonApi.listMcpServers();
      setMcpServers(res.servers);
    } finally {
      setMcpLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      if (initialTab) setActiveTab(initialTab);
      void loadMcps();
      void onRefreshSkills();
    }
  }, [open, initialTab, loadMcps, onRefreshSkills]);

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return skills.filter((s) => {
      if (skillSourceFilter !== 'all' && s.source !== skillSourceFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
      );
    });
  }, [skills, skillQuery, skillSourceFilter]);

  if (!open) return null;

  const resetVpsForm = () => {
    setEditingId(null);
    setEditingHasPassword(false);
    setName('主力 VPS');
    setHost('');
    setPort('22');
    setUsername('root');
    setPassword('');
    setShowPassword(false);
    setRunAsUser('');
    setClaudeBinPath('claude');
    setError(null);
  };

  const startEditVps = (p: VpsProfile) => {
    setEditingId(p.id);
    setEditingHasPassword(Boolean(p.hasPassword));
    setName(p.name);
    setHost(p.host);
    setPort(String(p.port || 22));
    setUsername(p.username);
    setPassword('');
    setShowPassword(false);
    setRunAsUser(p.runAsUser ?? '');
    setClaudeBinPath(p.claudeBinPath ?? 'claude');
    setError(null);
  };

  const handleSaveVps = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!host.trim() || !username.trim()) return;
    if (!editingHasPassword && !password) {
      setError('请输入 SSH 登录密码（保存后将自动升级为本机 Ed25519 免密密钥）');
      return;
    }
    setSaving(true);
    setError(null);
    setVpsNotice(null);
    try {
      const res = await daemonApi.saveVpsProfile({
        id: editingId ?? undefined,
        name: name.trim() || host.trim(),
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim(),
        // Omit authMethod when editing without a new password so an already-upgraded key profile stays on key auth
        ...(password ? { authMethod: 'password' as const, password } : {}),
        runAsUser: runAsUser.trim() || undefined,
        claudeBinPath: claudeBinPath.trim() || 'claude',
      });
      if (res.keyNotice) {
        setVpsNotice({ tone: res.keyProvisioned ? 'success' : 'warn', text: res.keyNotice });
      }
      resetVpsForm();
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRotateVpsKey = async (profileId: string) => {
    setRotatingKeyId(profileId);
    setError(null);
    setVpsNotice(null);
    try {
      const res = await daemonApi.rotateVpsKey(profileId);
      if (res.keyNotice) {
        setVpsNotice({ tone: res.keyProvisioned ? 'success' : 'warn', text: res.keyNotice });
      }
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRotatingKeyId(null);
    }
  };

  const handleSaveMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim()) return;
    await daemonApi.saveMcpServer({
      name: mcpName.trim(),
      transport: mcpTransport,
      command: mcpTransport === 'stdio' ? mcpCommand.trim() : undefined,
      args:
        mcpTransport === 'stdio' && mcpArgs.trim()
          ? mcpArgs.trim().split(/\s+/).filter(Boolean)
          : undefined,
      url: mcpTransport === 'http' ? mcpUrl.trim() : undefined,
      description: mcpDesc.trim() || undefined,
      enabled: true,
      source: 'myharness',
    });
    setMcpName('');
    setMcpCommand('');
    setMcpArgs('');
    setMcpUrl('');
    setMcpDesc('');
    setMcpFormOpen(false);
    await loadMcps();
    await onMcpServersChanged?.();
  };

  const handleImportLocalMcps = async () => {
    setMcpImporting(true);
    setMcpNotice(null);
    try {
      const res = await daemonApi.importLocalMcpServers();
      setMcpServers(res.servers);
      await onMcpServersChanged?.();
      setMcpNotice(
        res.imported.length > 0
          ? `成功从本机 Codex / Antigravity 导入 ${res.imported.length} 个 MCP 服务（默认关闭，按需开启）`
          : `已扫描本机配置（共发现 ${res.totalDiscovered} 个，均已在列表中）`,
      );
    } finally {
      setMcpImporting(false);
    }
  };

  const handleProbeMcp = async (id: string) => {
    setMcpProbeMap((prev) => ({ ...prev, [id]: 'probing' }));
    try {
      const res = await daemonApi.probeMcpServer(id);
      setMcpProbeMap((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      setMcpProbeMap((prev) => ({
        ...prev,
        [id]: { ok: false, tools: [], error: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  const handleCreateSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSkillName.trim() || !newSkillBody.trim()) return;
    setSavingSkill(true);
    try {
      await daemonApi.saveCustomSkill({
        name: newSkillName.trim(),
        description: newSkillDesc.trim() || '自定义 Skill',
        body: newSkillBody,
      });
      setNewSkillName('');
      setNewSkillDesc('');
      setNewSkillBody('');
      setNewSkillOpen(false);
      await onRefreshSkills();
    } finally {
      setSavingSkill(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur-xs sm:px-4">
      <div
        className={`prism-popover animate-prism-pop flex w-full max-w-4xl overflow-hidden rounded-2xl text-[var(--text-primary)] ${
          isCompact ? 'h-[92dvh] flex-col' : 'h-[82dvh] flex-row'
        }`}
      >
        {/* Left Tab Navigation Sidebar (horizontal strip on mobile & short landscape) */}
        <aside
          className={`flex shrink-0 flex-col bg-[var(--bg-sidebar)]/80 ${
            isCompact
              ? 'border-b border-[var(--border-subtle)] p-2'
              : 'w-[196px] border-r border-[var(--border-subtle)] p-3'
          }`}
        >
          {!isCompact && (
            <div className="mb-3 flex items-center gap-2 px-2 py-1">
              <Sparkles className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-sm font-semibold">设置</span>
            </div>
          )}

          <nav
            className={
              isCompact
                ? 'flex flex-row gap-1 overflow-x-auto'
                : 'flex flex-1 flex-col space-y-1 overflow-y-auto'
            }
          >
            {TABS.map((tab) => {
              const active = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex shrink-0 items-center rounded-xl text-left transition ${
                    isCompact ? 'gap-1.5 px-2.5 py-1.5' : 'w-full gap-2.5 px-3 py-2.5'
                  } ${
                    active
                      ? 'prism-nav-active text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className={active ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}>
                    {tab.icon}
                  </span>
                  <div className="min-w-0">
                    <div className="whitespace-nowrap text-xs font-semibold leading-tight">{tab.label}</div>
                    {!isCompact && (
                      <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">{tab.desc}</div>
                    )}
                  </div>
                </button>
              );
            })}
          </nav>

          {!isCompact && (
            <div className="border-t border-[var(--border-subtle)] px-2 pt-3 font-mono text-[10px] text-[var(--text-muted)]">
              奇迹小组 · The Team
            </div>
          )}
        </aside>

        {/* Right Tab Content Pane */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Top Bar */}
          <div
            className={`flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] ${
              isCompact ? 'px-4 py-2.5' : 'px-6 py-3.5'
            }`}
          >
            <div className="min-w-0">
              <h2 className="text-sm font-semibold">
                {TABS.find((t) => t.id === activeTab)?.label}
              </h2>
              {!isCompact && (
                <p className="text-[11px] text-[var(--text-muted)]">
                  {activeTab === 'appearance' && '自定义四套光学主题、对话字号与低耗能动效'}
                  {activeTab === 'profile' && '设置你的头像、显示名，以及同步给三家模型的统一称呼与偏好'}
                  {activeTab === 'models' && '管理三家 AI 默认模型、思考强度、VPS SSH 零入侵连接与项目存储'}
                  {activeTab === 'mcp' && '一键授权 GitHub / Cloudflare 官方连接器，并管理本地脱敏桥接与外部 MCP 服务器'}
                  {activeTab === 'skills' && '统一发现与管理 奇迹小组 / Antigravity / Codex Skills，输入框打 / 即用'}
                  {activeTab === 'remote' && '安全开启局域网 / 手机远程控制台，扫码配对即可多端同步对话与审批'}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Scrollable Body */}
          <div className={`min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain ${isCompact ? 'p-4' : 'p-6'}`}>
            {/* ==================== TAB 1: APPEARANCE ==================== */}
            {activeTab === 'appearance' && (
              <>
                <section>
                  <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Obsidian Prism 四套光学主题
                  </h3>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {PRISM_THEMES.map((t) => {
                      const active = t.id === theme;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onChangeTheme(t.id)}
                          className={`rounded-xl border p-3 text-left transition ${
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)] shadow-[var(--specular-top)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <div className="mb-2.5 flex gap-1">
                            {t.swatch.map((hex, i) => (
                              <span
                                key={i}
                                className="h-4 flex-1 rounded-sm border border-white/15"
                                style={{ background: hex }}
                              />
                            ))}
                          </div>
                          <div className="text-xs font-semibold">{t.name}</div>
                          <div className="text-[10px] text-[var(--text-muted)]">{t.sub}</div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Chat Typography: Font Size, Line Height & Font Family */}
                <section>
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      <Type className="h-3.5 w-3.5 text-[var(--accent)]" />
                      对话排版与字体
                    </h3>
                    <div className="flex items-center gap-1.5">
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
                        {chatFontSize}px
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                        行距 {chatLineHeight.toFixed(2)}
                      </span>
                    </div>
                  </div>
                  <div className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
                    {/* Font Size & Global UI Scale */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                          全局界面与字号缩放（联动侧边栏与正文）
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {Math.round((chatFontSize / 15) * 100)}% · Ctrl +/-/0
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {FONT_SIZE_PRESETS.map((p) => {
                          const active = chatFontSize === p.px;
                          const pct = Math.round((p.px / 15) * 100);
                          return (
                            <button
                              key={p.px}
                              type="button"
                              onClick={() => onChangeChatFontSize(p.px)}
                              className={`rounded-lg border px-3 py-1 text-xs font-medium transition ${
                                active
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                              }`}
                            >
                              {p.label} ({pct}%)
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-[11px] text-[var(--text-muted)]">A</span>
                        <input
                          type="range"
                          min={12}
                          max={20}
                          step={1}
                          value={chatFontSize}
                          onChange={(e) => onChangeChatFontSize(Number(e.target.value))}
                          className="h-1.5 flex-1 cursor-pointer accent-[#5CC6FC]"
                        />
                        <span className="text-base font-semibold text-[var(--text-primary)]">A</span>
                      </div>
                    </div>

                    {/* Line Height */}
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-[var(--text-secondary)]">行间距</span>
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          {chatLineHeight.toFixed(2)}×
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {LINE_HEIGHT_PRESETS.map((p) => {
                          const active = Math.abs(chatLineHeight - p.value) < 0.01;
                          return (
                            <button
                              key={p.value}
                              type="button"
                              onClick={() => onChangeChatLineHeight(p.value)}
                              className={`rounded-lg border px-3 py-1 text-xs font-medium transition ${
                                active
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                              }`}
                            >
                              {p.label} ({p.value})
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-[10px] text-[var(--text-muted)]">紧</span>
                        <input
                          type="range"
                          min={1.3}
                          max={2.4}
                          step={0.05}
                          value={chatLineHeight}
                          onChange={(e) => onChangeChatLineHeight(Number(e.target.value))}
                          className="h-1.5 flex-1 cursor-pointer accent-[#5CC6FC]"
                        />
                        <span className="text-[10px] text-[var(--text-muted)]">宽</span>
                      </div>
                    </div>

                    {/* Font Family */}
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5">
                      <div className="text-[11px] font-medium text-[var(--text-secondary)]">对话字体</div>
                      <div className="flex flex-wrap items-center gap-2">
                        {CHAT_FONT_PRESETS.map((f) => {
                          const active = chatFontFamily === f.id;
                          return (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() => onChangeChatFontFamily(f.id)}
                              style={{ fontFamily: f.css }}
                              className={`rounded-lg border px-3 py-1 text-xs font-medium transition ${
                                active
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                              }`}
                            >
                              {f.label}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2 pt-0.5">
                        <input
                          type="text"
                          value={CHAT_FONT_PRESETS.some((p) => p.id === chatFontFamily) ? '' : chatFontFamily}
                          onChange={(e) => onChangeChatFontFamily(e.target.value || 'system')}
                          placeholder="或输入本机已安装字体名（如 LXGW WenKai、思源黑体、PingFang SC）"
                          className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
                        />
                        {!CHAT_FONT_PRESETS.some((p) => p.id === chatFontFamily) && (
                          <button
                            type="button"
                            onClick={() => onChangeChatFontFamily('system')}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            恢复默认
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Live Preview */}
                    <div
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/65 px-3.5 py-2.5 text-[var(--text-primary)]"
                      style={{
                        fontSize: `${chatFontSize}px`,
                        lineHeight: chatLineHeight,
                        fontFamily: resolveChatFontFamilyCss(chatFontFamily),
                      }}
                    >
                      实时排版预览：多模型协作对话正文与{' '}
                      <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[0.85em] text-[var(--accent)]">
                        inline_code
                      </code>{' '}
                      会按当前字号、行间距与字体实时生效。长段科研讨论与多轮汇报读起来更舒适、不费眼。
                    </div>
                  </div>
                </section>

                <section>
                  <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    光学动效与桌面陪伴
                  </h3>
                  <div className="space-y-2.5">
                    {[
                      {
                        label: '流体星云光晕背景',
                        desc: '低分辨率光学高斯星云底图，窗口隐藏时自动 0fps 休眠',
                        checked: showAura,
                        onChange: onToggleAura,
                      },
                      {
                        label: '顺滑光学光标（中文输入法安全）',
                        desc: '阻尼弹簧滑动辉光光标，随当前 @ 成员变色，拼音选词时自动回退原生光标',
                        checked: smoothCaret,
                        onChange: onToggleSmoothCaret,
                      },
                      {
                        label: '输入框顶部像素三剑客',
                        desc: 'Claude 小人 + Gemini 小猫 + Codex 小火球，支持散步、贴贴、打盹与互动',
                        checked: showMascots,
                        onChange: onToggleMascots,
                      },
                    ].map((opt) => (
                      <label
                        key={opt.label}
                        className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3 transition hover:border-[var(--border-strong)]"
                      >
                        <div>
                          <div className="text-xs font-semibold text-[var(--text-primary)]">{opt.label}</div>
                          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{opt.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={opt.checked}
                          onChange={opt.onChange}
                          className="h-4 w-4 shrink-0 accent-[#5CC6FC]"
                        />
                      </label>
                    ))}
                  </div>
                </section>
              </>
            )}

            {/* ==================== TAB 1.5: PERSONAL PROFILE ==================== */}
            {activeTab === 'profile' && (
              <>
              <form onSubmit={handleProfileSubmit} className="space-y-5">
                <section>
                  <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    我的头像
                  </h3>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
                    <div className="flex flex-wrap items-center gap-4">
                      <AgentAvatar
                        who="user"
                        size={64}
                        userProfile={{
                          displayName: profileDisplayName,
                          preferredTitle: profileTitle,
                          bio: profileBio,
                          avatarPreset: profilePreset,
                          avatarEmoji: profileEmoji,
                          avatarDataUrl: profileAvatarUrl,
                        }}
                      />
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="text-sm font-semibold text-[var(--text-primary)]">
                          {profileDisplayName.trim() || '未设置名称'}
                          {profileTitle.trim() && profileTitle.trim() !== profileDisplayName.trim() && (
                            <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-normal text-[var(--accent)]">
                              AI 称呼：{profileTitle.trim()}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            ref={avatarFileInputRef}
                            type="file"
                            accept="image/*"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) handleAvatarFilePicked(file);
                              e.target.value = '';
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => avatarFileInputRef.current?.click()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)]/70 px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)]"
                          >
                            <Upload className="h-3.5 w-3.5 text-[var(--accent)]" />
                            上传本地头像
                          </button>
                          {profileAvatarUrl && (
                            <button
                              type="button"
                              onClick={() => setProfileAvatarUrl(undefined)}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300 transition hover:bg-rose-500/20"
                            >
                              <Trash2 className="h-3 w-3" />
                              移除图片
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {!profileAvatarUrl && (
                      <div className="mt-4 space-y-3 border-t border-[var(--border-subtle)] pt-3.5">
                        <div>
                          <div className="mb-1.5 text-[11px] text-[var(--text-muted)]">渐变色底纹</div>
                          <div className="flex flex-wrap gap-2">
                            {USER_AVATAR_PRESETS.map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                title={p.label}
                                onClick={() => setProfilePreset(p.id)}
                                style={{ background: p.gradient }}
                                className={`h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 ${
                                  profilePreset === p.id
                                    ? 'scale-110 border-white ring-2 ring-[var(--accent)]'
                                    : 'border-white/20 opacity-80'
                                }`}
                              />
                            ))}
                          </div>
                        </div>
                        <div>
                          <div className="mb-1.5 text-[11px] text-[var(--text-muted)]">
                            图标 / Emoji（留空则显示显示名称首字母或默认图标）
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setProfileEmoji('')}
                              className={`rounded-lg border px-2.5 py-1 text-xs transition ${
                                !profileEmoji
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              自动首字
                            </button>
                            {QUICK_AVATAR_EMOJIS.map((em) => (
                              <button
                                key={em}
                                type="button"
                                onClick={() => setProfileEmoji(em)}
                                className={`flex h-7 w-7 items-center justify-center rounded-lg border text-sm transition ${
                                  profileEmoji === em
                                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                                    : 'border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
                                }`}
                              >
                                {em}
                              </button>
                            ))}
                            <input
                              value={profileEmoji}
                              onChange={(e) => setProfileEmoji(e.target.value.slice(0, 4))}
                              placeholder="自定义"
                              className="w-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-center text-xs outline-none focus:border-[var(--accent)]"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                <section className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    称呼与三家模型通用画像
                  </h3>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3.5 text-xs">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="block">
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">显示名称</span>
                        <input
                          value={profileDisplayName}
                          onChange={(e) => setProfileDisplayName(e.target.value)}
                          placeholder="例如：Aron（显示在气泡与侧栏）"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-xs outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                          AI 对你的称呼（同步给 Claude / Gemini / Codex）
                        </span>
                        <input
                          value={profileTitle}
                          onChange={(e) => setProfileTitle(e.target.value)}
                          placeholder="留空则沿用显示名称，如：Aron"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-xs outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                        个人简介与协作偏好（选填，将注入三家模型）
                      </span>
                      <textarea
                        rows={4}
                        value={profileBio}
                        onChange={(e) => setProfileBio(e.target.value)}
                        placeholder="例如：研究方向是光场成像与非视域重建，常用 MATLAB / Python / TypeScript；回答偏好直接给结论、少客套、带明确文件路径与数据依据。"
                        className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-xs leading-relaxed outline-none focus:border-[var(--accent)]"
                      />
                    </label>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="text-[11px] text-[var(--text-muted)]">
                        仅保存在本地数据库；称呼与偏好会自动注入三家模型新会话（头像图片不会发给模型）。
                      </span>
                      <button
                        type="submit"
                        disabled={savingProfile}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                      >
                        {savingProfile && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        保存个人信息
                      </button>
                    </div>
                    {profileNotice && (
                      <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{profileNotice}</span>
                      </div>
                    )}
                  </div>
                </section>
              </form>
              <section className="mt-5">
                <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  撤回对话时的文件还原策略
                </h3>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 text-xs">
                  <div className="space-y-0.5">
                    <div className="font-medium text-[var(--text-primary)]">撤回包含文件改动的对话轮次时</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      若之前勾选过「不再提示」，可随时在这里切回每次询问或修改默认行为。
                    </div>
                  </div>
                  <select
                    defaultValue={window.localStorage.getItem('myharness.rewindFilePref') || 'ask'}
                    onChange={(e) => window.localStorage.setItem('myharness.rewindFilePref', e.target.value)}
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value="ask">每次询问（默认）</option>
                    <option value="revert">自动同时撤销代码和文件</option>
                    <option value="keep">仅撤回对话，保留文件</option>
                  </select>
                </div>
              </section>
              <section className="mt-5">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
                    软件版本与一键更新
                  </h3>
                  <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    当前版本 v{appVersion || '...'}
                  </span>
                </div>
                <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="font-medium text-[var(--text-primary)]">
                        奇迹小组 · The Team（Windows x64）
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        自动对接官方 GitHub Releases，支持一键下载并覆盖安装，本地对话与配置 100% 保留。
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={checkingUpdate || updateProgress?.state === 'downloading'}
                      onClick={() => void handleCheckUpdate()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                      {checkingUpdate ? '检查中...' : '检查更新'}
                    </button>
                  </div>

                  {updateError && (
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                      {updateError}
                    </div>
                  )}

                  {updateInfo && !updateInfo.hasUpdate && (
                    <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>当前已是最新版本（v{updateInfo.currentVersion}）</span>
                    </div>
                  )}

                  {updateInfo && updateInfo.hasUpdate && (
                    <div className="space-y-2.5 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-solid)] px-2 py-0.5 font-mono text-[10px] font-semibold text-white">
                            NEW v{updateInfo.latestVersion}
                          </span>
                          <span className="font-semibold text-[var(--text-primary)]">
                            {updateInfo.releaseName}
                          </span>
                          {updateInfo.assetSize ? (
                            <span className="font-mono text-[10px] text-[var(--text-muted)]">
                              {(updateInfo.assetSize / (1024 * 1024)).toFixed(1)} MB
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void openExternalPath(updateInfo.releaseUrl)}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            查看 Release
                          </button>
                          {updateInfo.downloadUrl && (
                            <button
                              type="button"
                              disabled={
                                updateProgress?.state === 'downloading' ||
                                updateProgress?.state === 'launching' ||
                                updateProgress?.state === 'launched'
                              }
                              onClick={() => void handleStartInstallUpdate()}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1 text-[11px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                            >
                              {updateProgress?.state === 'downloading' || updateProgress?.state === 'launching' ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                              {updateProgress?.state === 'downloading'
                                ? `下载中 ${updateProgress.percent}%`
                                : updateProgress?.state === 'launching'
                                  ? '正在启动安装程序...'
                                  : updateProgress?.state === 'launched'
                                    ? '安装程序已启动'
                                    : '一键下载并安装'}
                            </button>
                          )}
                        </div>
                      </div>

                      {updateProgress && (updateProgress.state === 'downloading' || updateProgress.state === 'launching' || updateProgress.state === 'launched') && (
                        <div className="space-y-1">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]">
                            <div
                              className="h-full rounded-full bg-[var(--accent-solid)] transition-all duration-300"
                              style={{ width: `${Math.max(4, updateProgress.percent)}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
                            <span>
                              {updateProgress.state === 'launched'
                                ? '安装向导已启动，正在退出当前窗口以便完成覆盖更新...'
                                : updateProgress.state === 'launching'
                                  ? '下载完成，正在唤起安装程序...'
                                  : `已下载 ${(updateProgress.bytesDownloaded / (1024 * 1024)).toFixed(1)} MB${updateProgress.totalBytes > 0 ? ` / ${(updateProgress.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ''}`}
                            </span>
                            <span>{updateProgress.percent}%</span>
                          </div>
                        </div>
                      )}

                      {updateProgress?.state === 'error' && updateProgress.error && (
                        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
                          下载或启动失败：{updateProgress.error}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </section>
              </>
            )}

            {/* ==================== TAB 2: MODELS & CONNECTIONS ==================== */}
            {activeTab === 'models' && (
              <>
                {/* Per-Provider Model & Effort Defaults */}
                <section>
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                        三家模型默认参数与实时连通性
                      </h3>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        作为新建对话的全局默认值；各对话内切换的模型与思考档位会按对话独立保存，互不干扰。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        setProbing(true);
                        try {
                          await onRefresh();
                        } finally {
                          setProbing(false);
                        }
                      }}
                      disabled={probing}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 text-xs font-medium hover:border-[var(--border-strong)]"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`} />
                      重新探测
                    </button>
                  </div>

                  <div className="space-y-2.5">
                    {ORDERED_PROVIDERS.map((pid) => {
                      const meta = GROUP_MEMBERS[pid];
                      const h = health.find((x) => x.provider === pid);
                      const cfg = memberConfigs[pid];
                      const efforts = getSupportedEfforts(pid, cfg.model);
                      const activeEff = clampEffortForModel(pid, cfg.model, cfg.effort);
                      return (
                        <div
                          key={pid}
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2.5">
                              <AgentAvatar who={pid} size={30} />
                              <div>
                                <div className="flex items-center gap-2 font-semibold">
                                  <span>{meta.name}</span>
                                  <span
                                    className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.2 font-mono text-[9px] ${
                                      h?.available
                                        ? 'bg-emerald-500/15 text-emerald-400'
                                        : 'bg-amber-500/15 text-amber-400'
                                    }`}
                                  >
                                    {h?.available ? 'ONLINE' : 'OFFLINE'}
                                  </span>
                                </div>
                                <div className="text-[10px] text-[var(--text-muted)]">
                                  {h?.detail || meta.role}
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                value={cfg.model}
                                onChange={(e) =>
                                  onUpdateMemberConfig(pid, {
                                    model: e.target.value,
                                    effort: clampEffortForModel(pid, e.target.value, cfg.effort),
                                  })
                                }
                                className="max-w-[210px] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                              >
                                {getGroupedModels(pid).map(({ group, items }) => (
                                  <optgroup key={group} label={group}>
                                    {items.map((m) => (
                                      <option key={m.id || '__def__'} value={m.id}>
                                        {m.label} ({formatEffortRange(m.efforts)})
                                      </option>
                                    ))}
                                  </optgroup>
                                ))}
                              </select>

                              {efforts.length > 1 ? (
                                <select
                                  value={activeEff ?? ''}
                                  onChange={(e) =>
                                    onUpdateMemberConfig(pid, {
                                      effort: e.target.value as MemberConfig['effort'],
                                    })
                                  }
                                  className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1.5 font-mono text-[11px] text-[#C084FC] outline-none focus:border-[var(--accent)]"
                                >
                                  {efforts.map((eff) => (
                                    <option key={eff} value={eff}>
                                      {EFFORT_META[eff].label}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  {efforts.length === 1 ? EFFORT_META[efforts[0]].label : '固定档位'}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Active Workspace Storage & VPS Binding */}
                {activeWorkspace && (
                  <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
                    <h3 className="mb-3 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      <HardDrive className="h-3.5 w-3.5 text-[var(--accent)]" />
                      当前项目设置 · {activeWorkspace.name}
                    </h3>
                    <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--text-primary)]">任务文档存放位置</span>
                          <button
                            type="button"
                            onClick={() => void onToggleStorageMode?.()}
                            className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)] hover:bg-[var(--bg-active)]"
                          >
                            {activeWorkspace.storageMode === 'external' ? '独立外置目录' : '项目内 .theteam'}
                          </button>
                        </div>
                        <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-muted)]">
                          {activeWorkspace.storageMode === 'external'
                            ? '当前存放在本机应用数据目录，完全不污染项目 Git 目录（推荐）。'
                            : '当前存放在项目内任务目录，可随代码一起同步。'}
                        </p>
                      </div>

                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-3">
                        <div className="mb-1.5 font-medium text-[var(--text-primary)]">绑定的 VPS SSH 节点</div>
                        <select
                          value={activeWorkspace.vpsProfileId ?? ''}
                          onChange={(e) => void onBindVps?.(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        >
                          <option value="">不绑定 VPS（仅本地模型）</option>
                          {profiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.host})
                            </option>
                          ))}
                        </select>
                        <p className="mt-1.5 truncate font-mono text-[10px] text-[var(--text-muted)]" title={activeWorkspace.rootPath}>
                          {activeWorkspace.rootPath}
                        </p>
                      </div>
                    </div>
                  </section>
                )}

                {/* Saved VPS SSH Profiles & Editor */}
                <section className="space-y-3">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    <Server className="h-3.5 w-3.5 text-[var(--accent)]" />
                    VPS SSH 连接配置（零入侵直连）
                  </h3>

                  {profiles.length > 0 && (
                    <div className="space-y-2">
                      {profiles.map((p) => (
                        <div
                          key={p.id}
                          className={`rounded-xl border px-4 py-3 text-xs transition ${
                            editingId === p.id
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold">{p.name}</span>
                                {p.authMethod === 'key' && p.privateKeyPath ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                                    <KeyRound className="h-2.5 w-2.5" />
                                    Ed25519 密钥免密
                                  </span>
                                ) : p.hasPassword ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-400">
                                    <KeyRound className="h-2.5 w-2.5" />
                                    密码认证（可一键升级密钥）
                                  </span>
                                ) : (
                                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-400">
                                    未设置凭据
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[var(--text-secondary)]">
                                {p.username}@{p.host}:{p.port}
                                {p.runAsUser ? ` · runAs: ${p.runAsUser}` : ''}
                              </div>
                            </div>
                            <div className="ml-2 flex shrink-0 items-center gap-1">
                              {p.hasPassword && (
                                <button
                                  type="button"
                                  disabled={rotatingKeyId === p.id}
                                  onClick={() => void handleRotateVpsKey(p.id)}
                                  title={
                                    p.authMethod === 'key'
                                      ? '重新生成本机 Ed25519 密钥并替换 VPS 上的旧公钥'
                                      : '自动生成本机 Ed25519 密钥并写入 VPS authorized_keys，升级为极速免密登录'
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-50"
                                >
                                  <KeyRound className="h-3 w-3" />
                                  {rotatingKeyId === p.id
                                    ? '升级中...'
                                    : p.authMethod === 'key'
                                      ? '轮换密钥'
                                      : '升级密钥'}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => startEditVps(p)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-[11px] hover:border-[var(--border-strong)]"
                              >
                                <Pencil className="h-3 w-3" />
                                编辑
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  if (editingId === p.id) resetVpsForm();
                                  await daemonApi.deleteVpsProfile(p.id);
                                  await onRefresh();
                                }}
                                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </div>

                          {onOpenVpsBrowser && onStartClaudeLogin && (
                            <VpsSetupPanel
                              profile={p}
                              onRefreshProfiles={onRefresh}
                              onOpenVpsBrowser={onOpenVpsBrowser}
                              onStartClaudeLogin={onStartClaudeLogin}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <form
                    onSubmit={handleSaveVps}
                    className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[var(--text-secondary)]">
                        {editingId ? `编辑 VPS：${name}` : '添加新的 VPS SSH 节点'}
                      </span>
                      {editingId && (
                        <button type="button" onClick={resetVpsForm} className="text-[11px] text-[var(--accent)]">
                          取消编辑
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">名称</span>
                        <input
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">Host / IP</span>
                        <input
                          value={host}
                          onChange={(e) => setHost(e.target.value)}
                          required
                          placeholder="1.2.3.4"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">SSH 用户名</span>
                        <input
                          value={username}
                          onChange={(e) => setUsername(e.target.value)}
                          required
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">SSH 端口</span>
                        <input
                          value={port}
                          onChange={(e) => setPort(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="col-span-2 block">
                        <span className="mb-1 block text-[var(--text-secondary)]">
                          SSH 密码{' '}
                          <span className="text-[var(--text-muted)]">
                            （保存时自动生成并验证本机 Ed25519 密钥免密登录，修改密码时自动轮换密钥）
                          </span>
                        </span>
                        <div className="relative flex items-center">
                          <input
                            type={showPassword ? 'text' : 'password'}
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            required={!editingHasPassword}
                            autoComplete="new-password"
                            placeholder={editingHasPassword ? '已保存（留空沿用当前密钥/密码，输入新密码将自动轮换密钥）' : '输入 SSH 登录密码'}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] py-1.5 pl-2.5 pr-9 font-mono outline-none focus:border-[var(--accent)]"
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword((v) => !v)}
                            className="absolute right-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          >
                            {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">运行用户 (runAsUser，留空自动识别)</span>
                        <input
                          value={runAsUser}
                          onChange={(e) => setRunAsUser(e.target.value)}
                          placeholder="留空自动复用或新建 theteam"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">远端 Claude 命令</span>
                        <input
                          value={claudeBinPath}
                          onChange={(e) => setClaudeBinPath(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                    </div>
                    {vpsNotice && (
                      <div
                        className={`rounded-lg px-3 py-2 text-[11px] ${
                          vpsNotice.tone === 'success'
                            ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border border-amber-500/30 bg-amber-500/10 text-amber-300'
                        }`}
                      >
                        {vpsNotice.text}
                      </div>
                    )}
                    {error && <p className="text-rose-400">{error}</p>}
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {saving ? '保存并升级免密密钥中...' : editingId ? '更新 VPS 配置' : '保存并自动升级密钥'}
                      </button>
                    </div>
                  </form>
                </section>
              </>
            )}

            {/* ==================== TAB 3: MCP SERVERS ==================== */}
            {activeTab === 'mcp' && (
              <>
                {/* Official Connectors Hub (GitHub / Cloudflare 1-Click OAuth & CLI Reuse) */}
                <ConnectorsSettingsPanel />

                {/* Built-in Sanitized Local Bridge Card */}
                <section className="rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-4 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
                      <div>
                        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                          <span>The Team 内置本地脱敏桥接</span>
                          <span className="rounded-full bg-emerald-500/20 px-2 py-0.2 font-mono text-[10px] text-emerald-300">
                            BUILT-IN · 10 TOOLS
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          通过按需 SSH 反向隧道把本机项目沙箱、图片附件视觉读取与跨模型协商（peer_consult）安全暴露给 VPS Claude，VPS 硬盘零落盘。
                        </p>
                      </div>
                    </div>
                  </div>
                </section>

                {/* On-Demand Lazy Startup Explanation */}
                <section className="rounded-xl border border-[#5CC6FC]/25 bg-[#5CC6FC]/8 px-4 py-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">按需启停机制（默认不启动重型 MCP）：</span>
                  本机 Codex <code className="font-mono text-[10px]">config.toml</code> 中配置的服务（如 <code className="font-mono text-[10px]">matlab</code>、<code className="font-mono text-[10px]">solidworks</code>、<code className="font-mono text-[10px]">node_repl</code>）在 奇迹小组 中<strong className="text-[var(--text-primary)]">默认关闭不启动</strong>，不会拖慢日常对话也不会改写原配置文件；需要用到时在下方或聊天栏 <strong className="text-[var(--text-primary)]">MCP</strong> 按钮里随手打开即可。
                </section>

                {/* External MCP Toolbar */}
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      外部 MCP 服务器（{mcpServers.length}）
                    </h3>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={mcpImporting}
                        onClick={() => void handleImportLocalMcps()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[11px] font-medium hover:border-[var(--accent)]"
                      >
                        {mcpImporting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5 text-[#5CC6FC]" />
                        )}
                        从本机 Codex / Antigravity 导入
                      </button>
                      <button
                        type="button"
                        onClick={() => setMcpFormOpen((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-[11px] font-semibold text-white hover:opacity-90"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        添加 MCP
                      </button>
                    </div>
                  </div>

                  {mcpNotice && (
                    <div className="rounded-xl border border-[#5CC6FC]/35 bg-[#5CC6FC]/10 px-3 py-2 text-[11px] text-[#5CC6FC]">
                      {mcpNotice}
                    </div>
                  )}

                  {/* Add MCP Form */}
                  {mcpFormOpen && (
                    <form
                      onSubmit={handleSaveMcp}
                      className="space-y-3 rounded-xl border border-[var(--accent)]/45 bg-[var(--bg-card)] p-4 text-xs"
                    >
                      <div className="grid grid-cols-2 gap-3">
                        <label className="block">
                          <span className="mb-1 block text-[var(--text-secondary)]">服务名称</span>
                          <input
                            required
                            value={mcpName}
                            onChange={(e) => setMcpName(e.target.value)}
                            placeholder="例如：github / matlab / docs"
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 block text-[var(--text-secondary)]">传输协议</span>
                          <select
                            value={mcpTransport}
                            onChange={(e) => setMcpTransport(e.target.value as 'stdio' | 'http')}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                          >
                            <option value="stdio">stdio（本机进程命令）</option>
                            <option value="http">HTTP / Streamable HTTP（远程 URL）</option>
                          </select>
                        </label>

                        {mcpTransport === 'stdio' ? (
                          <>
                            <label className="block">
                              <span className="mb-1 block text-[var(--text-secondary)]">启动命令</span>
                              <input
                                required
                                value={mcpCommand}
                                onChange={(e) => setMcpCommand(e.target.value)}
                                placeholder="例如：npx 或 python.exe"
                                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                              />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[var(--text-secondary)]">参数（空格分隔）</span>
                              <input
                                value={mcpArgs}
                                onChange={(e) => setMcpArgs(e.target.value)}
                                placeholder="例如：-y @modelcontextprotocol/server-github"
                                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                              />
                            </label>
                          </>
                        ) : (
                          <label className="col-span-2 block">
                            <span className="mb-1 block text-[var(--text-secondary)]">MCP Endpoint URL</span>
                            <input
                              required
                              value={mcpUrl}
                              onChange={(e) => setMcpUrl(e.target.value)}
                              placeholder="https://example.com/mcp"
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                            />
                          </label>
                        )}
                        <label className="col-span-2 block">
                          <span className="mb-1 block text-[var(--text-secondary)]">备注说明（可选）</span>
                          <input
                            value={mcpDesc}
                            onChange={(e) => setMcpDesc(e.target.value)}
                            placeholder="描述该 MCP 提供的能力"
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                          />
                        </label>
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setMcpFormOpen(false)}
                          className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[var(--text-secondary)]"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          className="rounded-lg bg-[var(--accent-solid)] px-3.5 py-1 font-semibold text-white"
                        >
                          保存 MCP
                        </button>
                      </div>
                    </form>
                  )}

                  {/* MCP List */}
                  {mcpLoading ? (
                    <div className="flex items-center justify-center py-8 text-xs text-[var(--text-muted)]">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      加载 MCP 列表...
                    </div>
                  ) : mcpServers.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-6 text-center text-xs text-[var(--text-muted)]">
                      暂无外部 MCP 服务。可点击右上角「从本机 Codex / Antigravity 导入」一键发现你电脑已装的 MATLAB / SolidWorks 等 MCP，或手动添加。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {mcpServers.map((s) => {
                        const probe = mcpProbeMap[s.id];
                        return (
                          <div
                            key={s.id}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono font-semibold text-[var(--text-primary)]">
                                    {s.name}
                                  </span>
                                  <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[9px] uppercase text-[var(--text-secondary)]">
                                    {s.transport}
                                  </span>
                                  {s.source && (
                                    <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[9px] text-[var(--accent)]">
                                      {s.source}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {s.transport === 'http'
                                    ? s.url
                                    : `${s.command ?? ''} ${(s.args ?? []).join(' ')}`}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleProbeMcp(s.id)}
                                  disabled={probe === 'probing'}
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-[10px] font-medium hover:border-[var(--accent)]"
                                >
                                  {probe === 'probing' ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3 w-3" />
                                  )}
                                  探测工具
                                </button>
                                <label className="flex cursor-pointer items-center gap-1 text-[11px]">
                                  <input
                                    type="checkbox"
                                    checked={s.enabled}
                                    onChange={async () => {
                                      await daemonApi.saveMcpServer({ ...s, enabled: !s.enabled });
                                      await loadMcps();
                                      await onMcpServersChanged?.();
                                    }}
                                    className="accent-emerald-400"
                                  />
                                  <span>{s.enabled ? '启用' : '停用'}</span>
                                </label>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await daemonApi.deleteMcpServer(s.id);
                                    await loadMcps();
                                    await onMcpServersChanged?.();
                                  }}
                                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>

                            {probe && probe !== 'probing' && (
                              <div
                                className={`mt-2.5 rounded-lg border px-2.5 py-2 text-[11px] ${
                                  probe.ok
                                    ? 'border-emerald-500/30 bg-emerald-500/8 text-emerald-300'
                                    : 'border-rose-500/30 bg-rose-500/8 text-rose-300'
                                }`}
                              >
                                {probe.ok ? (
                                  <div>
                                    <div className="flex items-center gap-1.5 font-medium">
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      <span>连通成功 · 发现 {probe.tools.length} 个工具</span>
                                    </div>
                                    {probe.tools.length > 0 && (
                                      <div className="mt-1.5 flex flex-wrap gap-1">
                                        {probe.tools.slice(0, 12).map((t) => (
                                          <span
                                            key={t.name}
                                            className="rounded bg-black/25 px-1.5 py-0.5 font-mono text-[10px]"
                                          >
                                            {t.name}
                                          </span>
                                        ))}
                                        {probe.tools.length > 12 && (
                                          <span className="font-mono text-[10px] opacity-75">
                                            +{probe.tools.length - 12} more
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span>探测失败：{probe.error}</span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}

            {/* ==================== TAB 4: SKILLS ==================== */}
            {activeTab === 'skills' && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="relative min-w-[200px] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      value={skillQuery}
                      onChange={(e) => setSkillQuery(e.target.value)}
                      placeholder="搜索 Skill 名称或用途（输入框输入 / 即可调用）..."
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] py-1.5 pl-9 pr-3 text-xs outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(['all', 'myharness', 'antigravity', 'codex'] as const).map((src) => (
                      <button
                        key={src}
                        type="button"
                        onClick={() => setSkillSourceFilter(src)}
                        className={`rounded-lg border px-2 py-1 text-[10px] font-medium transition ${
                          skillSourceFilter === src
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {src === 'all' ? '全部' : src === 'myharness' ? 'The Team' : src}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setNewSkillOpen((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      新建 Skill
                    </button>
                  </div>
                </div>

                {newSkillOpen && (
                  <form
                    onSubmit={handleCreateSkill}
                    className="space-y-3 rounded-xl border border-[var(--accent)]/45 bg-[var(--bg-card)] p-4 text-xs"
                  >
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">Skill 指令名（英文/中文短名）</span>
                        <input
                          required
                          value={newSkillName}
                          onChange={(e) => setNewSkillName(e.target.value)}
                          placeholder="例如：paper-polish"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[var(--text-secondary)]">一句话简介</span>
                        <input
                          value={newSkillDesc}
                          onChange={(e) => setNewSkillDesc(e.target.value)}
                          placeholder="例如：按顶刊标准润色学术论文段落"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-[var(--text-secondary)]">Skill 执行指令（Markdown）</span>
                      <textarea
                        required
                        rows={5}
                        value={newSkillBody}
                        onChange={(e) => setNewSkillBody(e.target.value)}
                        placeholder="写下该 Skill 激活后希望 Claude / Gemini / Codex 严格遵守的步骤与输出规范..."
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 font-mono text-[11px] outline-none focus:border-[var(--accent)]"
                      />
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setNewSkillOpen(false)}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[var(--text-secondary)]"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={savingSkill}
                        className="rounded-lg bg-[var(--accent-solid)] px-3.5 py-1 font-semibold text-white"
                      >
                        {savingSkill ? '保存中...' : '保存 Skill'}
                      </button>
                    </div>
                  </form>
                )}

                {viewingSkill && (
                  <div className="rounded-xl border border-[var(--accent)]/40 bg-[var(--bg-card)] p-4 text-xs">
                    <div className="mb-2 flex items-center justify-between">
                      <div className="flex items-center gap-2 font-mono font-semibold text-[var(--accent)]">
                        <FileCode2 className="h-4 w-4" />
                        <span>/{viewingSkill.name}</span>
                        <span className="text-[10px] text-[var(--text-muted)]">{viewingSkill.filePath}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setViewingSkill(null)}
                        className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[#D7DFEE]">
                      {viewingSkill.content || '(空文件)'}
                    </pre>
                  </div>
                )}

                <div className="space-y-2">
                  {filteredSkills.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-6 text-center text-xs text-[var(--text-muted)]">
                      未找到匹配的 Skill，点击「新建 Skill」创建你的专属指令。
                    </div>
                  ) : (
                    filteredSkills.map((sk) => (
                      <div
                        key={sk.id}
                        className="flex items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-semibold text-[var(--accent)]">/{sk.name}</span>
                            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[9px] uppercase text-[var(--text-muted)]">
                              {sk.source}
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                            {sk.description}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await daemonApi.getSkillDetail(sk.id, activeWorkspace?.id);
                              setViewingSkill(res.skill);
                            }}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-1 text-[10px] hover:border-[var(--accent)]"
                          >
                            查看
                          </button>
                          <label className="flex cursor-pointer items-center gap-1 text-[11px]">
                            <input
                              type="checkbox"
                              checked={sk.enabled}
                              onChange={async () => {
                                await daemonApi.setSkillEnabled(sk.id, !sk.enabled);
                                await onRefreshSkills();
                              }}
                              className="accent-[#5CC6FC]"
                            />
                            <span>{sk.enabled ? '开启' : '停用'}</span>
                          </label>
                          {sk.editable && (
                            <button
                              type="button"
                              onClick={async () => {
                                await daemonApi.deleteCustomSkill(sk.id);
                                if (viewingSkill?.id === sk.id) setViewingSkill(null);
                                await onRefreshSkills();
                              }}
                              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {activeTab === 'literature' && (
              <LiteratureSettingsPanel
                activeWorkspace={activeWorkspace}
                remoteMode={remoteMode}
              />
            )}

            {activeTab === 'remote' && (
              <RemoteAccessPanel
                remoteMode={remoteMode}
                remoteDeviceLabel={remoteDeviceLabel}
                profiles={profiles}
                onLogoutRemote={onLogoutRemote}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
