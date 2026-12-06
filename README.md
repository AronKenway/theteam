<p align="center">
  <img src="apps/desktop/public/brand-icon.png" alt="The Team (奇迹小组)" width="112" height="112" />
</p>

<h1 align="center">奇迹小组 · The Team</h1>

<p align="center">
  <strong>Local Multi-Model AI Agent Desktop Workbench</strong><br/>
  本地多模型 AI 协作桌面工作台（Tauri 2 + React 19 / TypeScript + Node Core Daemon + SQLite WAL）
</p>

<p align="center">
  Unify <strong>Claude</strong> (Remote VPS CLI via zero-invasion SSH + MCP bridge), <strong>Gemini / Antigravity</strong> (local CLI), and <strong>Codex</strong> (persistent warm <code>app-server</code>) in one native group-chat workspace.
</p>

---

## 下载安装 · Download (Windows x64)

普通用户无需克隆代码或安装 Node / Rust：

1. 前往本仓库右侧 **[Releases](https://github.com/AronKenway/theteam/releases)** 下载最新版 **`The Team_*_x64-setup.exe`**（Windows 64 位独立安装包，已内置 Node 24 运行时与 Core Daemon）。
2. 双击安装（无需管理员权限，自动在桌面与开始菜单生成「奇迹小组」披风小猫图标）。
3. 打开后自动识别你电脑上已登录的本地模型：
   - **Codex**：自动识别本机 `codex` CLI 登录态、实时 5h/7d 配额与额度重置卡。
   - **Gemini**：自动识别本机 `agy`（Antigravity CLI）或 `gemini` CLI 登录态。
   - **Claude (VPS)**：如需使用远程 VPS 上的 Claude，在左下角 **设置 → VPS** 添加 SSH 配置即可。

---

## 核心特性 · Features

- **多模型群聊与协作编排（Group Chat & Multi-Agent Orchestration）**
  - 在同一个本地工作区里通过 `@Claude`、`@Gemini`、`@Codex` 随时点名、并行评审（Parallel Review）、圆桌辩论（Roundtable），以及跨模型自动派活（`peer_dispatch` / `peer_consult`）与意图核对确认条。
  - **混合零入侵拓扑**：项目代码、`codex` CLI 与 `agy`（Antigravity / Gemini）留在本地；`claude` CLI 留在远程 VPS（保留干净 IP 与既有 OAuth 登录态），通过按需 SSH 反向隧道 + 脱敏 Local MCP Bridge 安全读写本地文件，VPS 磁盘零落盘。
- **科研进度树（Research DAG Mode）**
  - 按项目按需开启的科研分支图谱：按阶段管理方向分叉、验证卡片（Verified Card）、淘汰墓碑（Tombstone）与汇合节点，自动向模型注入当前路径上下文与避坑记录。
- **显式上下文工程（Explicit Context Engineering）**
  - 每个对话独立维护可读可编辑的 Markdown `spec.md`、`memory.md`、`handoff.md`，支持 `Resume` / `Fresh Turn` 自由切换、实时上下文容量试管（Context Vial）与发送前 Token 估算预览。
- **实时配额环与 Codex 额度重置卡（Live Quota Rings & Reset Credits）**
  - 顶部头像实时展示 5h / 7d 剩余配额进度环，点击可切换具体模型与思考强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`），并直接查看与一键核销 Codex 官方 **额度重置卡（Rate Limit Reset Credits）**。
- **高颜值光学桌面体验（Obsidian Prism UI）**
  - 四套深浅光学主题（棱镜暗夜 / 晨光宣纸 / Claude 暖夜 / 暖阳米白）、可自由拖拽宽度的左右侧边栏与自适应正文流、字号调节、全局个人信息与头像同步（三家模型共享统一称呼与背景偏好）、原生 KaTeX 数学公式、Mermaid 图表与 Artifacts 富媒体预览。

---

## 目录结构 · Architecture

```text
.
├── apps/
│   └── desktop/          # @theteam/desktop — Tauri 2 (Rust) + React 19 + Tailwind CSS v4
├── packages/
│   ├── core/             # @theteam/core    — Local HTTP + WebSocket Daemon, SQLite WAL Store, Adapters, SSH+MCP Bridge
│   └── shared/           # @theteam/shared  — Shared TypeScript contracts & helpers
└── docs/                 # Design & task specs
```

---

## 快速开始 · Quick Start

### 环境要求 · Prerequisites

- **Node.js** `>= 22`（推荐 `24.x`，内置 `node:sqlite`）
- **pnpm** `>= 10`
- **Rust toolchain**（构建 Tauri 2 桌面端所需）
- 按需安装的 CLI 工具：
  - 本地 `codex` CLI（支持 `codex app-server --stdio`）
  - 本地 `agy`（Antigravity / Gemini CLI）
  - 远程 VPS 上的 `claude` CLI（可选，通过设置面板绑定 SSH Profile）

### 开发与构建 · Development & Build

```powershell
# 1. 安装依赖
pnpm install

# 2. 编译全部工作区包
pnpm build

# 3. 运行类型检查与单元测试
pnpm typecheck
pnpm test

# 4. 启动本地桌面开发模式（自动拉起 Core Daemon）
pnpm --filter @theteam/desktop tauri dev
```

### 打包发行版 · Build Release Executable

```powershell
# 仅构建单文件 Release 可执行程序 (apps/desktop/src-tauri/target/release/theteam.exe)
pnpm build:exe

# 构建带 Windows NSIS 安装包的发行版
pnpm build:installer
```

---

## 隐私与安全 · Privacy & Security

- 所有项目配置、对话历史、研究图谱与用户偏好均存储在本地 SQLite 数据库（默认 `%APPDATA%\theteam\theteam.db` / `~/.theteam/theteam.db`，自动兼容旧版 `myharness` 数据目录）。
- VPS SSH 密码使用本机生成的随机密钥进行 **AES-256-GCM** 加密存储，不会以明文写入仓库或上传任何第三方服务器。
- 支持「只读分析 / 分级审批（Guided）/ 全自动（Full-Auto）」三档权限控制，高危命令默认拦截确认。

---

## Contributors · 贡献者

- **[@AronKenway](https://github.com/AronKenway)** — Creator, Product Designer & Lead Architect
- **Antigravity (Google DeepMind)** — AI Engineering & Architecture Partner

---

## License

[MIT](./LICENSE)
