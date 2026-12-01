# 任务书：科研 DAG 探索树 · 第 1 期前端

> 执行者：Codex（本地，可写）　验收：Claude　日期：2026-11-30
> 方案来源：首场全员圆桌的终局结论，用户已拍板全部采用主持人建议。

## 0. 背景（一段话）

MyHarness 要支持科研探索的进度树：节点 = 一个研究方向/方案，可以**分叉**、**汇合**、**验证**、**淘汰**（置灰 + 沉淀"淘汰墓碑"）。
对话挂到节点后，模型自动收到「祖先已发布结论 + 路径上被淘汰分支的避坑摘要」。**后端已全部完成并有测试**，你只需要做前端。

## 1. 已完成，可直接使用（不要改语义）

| 位置 | 内容 |
|---|---|
| `packages/shared/src/types.ts` | `ResearchStage` / `ResearchNode` / `ResearchEdge` / `ResearchGraph`（含 `nodeTasks: nodeId → taskId[]`）、`TaskState.nodeId`、`WorkspaceConfig.researchEnabled`、`ContextPack.researchSummary` |
| `packages/shared/src/rpc.ts` | `CreateResearchNodeInput` / `UpdateResearchNodeInput` |
| `packages/core/src/research/research-graph.ts` | 判环、祖先拓扑序、避坑范围、确定性渲染（前端算法请对照它） |
| `packages/core/src/server/index.ts` | 下列 HTTP 接口 + WebSocket 广播 `{type:'research.updated', workspaceId?, nodeId?}` |
| `apps/desktop/src/lib/api.ts` | **已写好**全部客户端方法：`getResearchGraph` `setResearchEnabled` `createResearchStage` `updateResearchStage` `deleteResearchStage` `createResearchNode` `updateResearchNode` `deleteResearchNode` `publishResearchCard` `openResearchNodeTask` `draftResearchNode` `addResearchEdge` `removeResearchEdge` `setTaskNode` |
| `packages/core/tests/research.test.ts` | 10 个后端用例 |

接口语义要点：
- `PATCH /api/workspaces/:id/research {enabled:true}`：首次开启会自动建 4 个默认阶段（数据获取 / 正问题模型 / 反问题重建 / 数据输出与验证）。
- `POST /api/research/nodes/:id/open-task`：节点懒绑定，返回节点的第一个对话；如果还没有，就新建一个并挂上。
- `PATCH /api/research/nodes/:id`：状态改为 `verified` 或 `rejected` 时，**后端会自动发布卡片**。
- `POST /api/research/nodes/:id/draft {kind:'card'|'tombstone', provider}`：异步 AI 起草，完成后后端写回节点，并广播 `research.updated`。节点没有对话时返回 400。
- `DELETE` 有子节点的节点返回 409；`POST /api/research/edges` 成环时返回 400。错误信息是中文，可以直接展示。
- 节点状态只有 4 种：`exploring`（探索中 #FBBC04）/ `active`（主推进 #4285F4）/ `verified`（已验证 #34A853）/ `rejected`（已淘汰 #666E80，灰色加删除线）。

## 2. 要做的事

### 2.1 新建 `apps/desktop/src/components/ResearchTree.tsx`（**零新依赖**，不要引入 React Flow / elkjs / d3）

导出以下组件：

1. **`ResearchSidebarTree`**：放在左侧栏，宽约 240px。
   - 按阶段分组：标题可折叠，hover 时出现 `+`，用于在该阶段新建起点节点；没有阶段的节点归到「未分阶段」组，这一组只在有节点时显示。
   - 组内按"主父节点"（同阶段内最早的、未被淘汰的父节点）做 DFS 缩进。每行左侧画一列 SVG 地铁线：竖线 rails 加弯折连接，节点圆点用状态色。深度超过 4 时不再继续缩进，改为显示 `+N`。
   - 汇合节点（入度 > 1）只出现一次，行尾显示 `GitMerge` 图标和父节点数。
   - 每组的已淘汰节点默认收进「已淘汰 (n)」，展开后显示为灰色加删除线。
   - 还没有对话的节点，标题显示为斜体，并降低不透明度。
   - 单击节点进入对话；右键弹出节点菜单；顶部有「流程图」按钮，用于打开画布。
2. **`ResearchBreadcrumb`**：放在聊天区顶部，`TimelinePanel` 上方。
   - 依次显示：`阶段 › 节点标题`、状态胶囊、`已注入 N 个祖先 · M 条避坑`（数据取自 `contextPack.researchSummary`）。
   - 按钮：流程图、从此分叉、验证、淘汰（节点已淘汰时这里改为「复活」，即改回 exploring）。点击标题打开编辑器。
3. **`ResearchCanvas`**：主区覆盖层，`absolute inset-0`，Esc 或 X 关闭。
   - 用 CSS 定位画泳道：每个阶段一列，列宽约 236。列内按全局拓扑序逐行排布；同阶段内有父节点的，每深一层右移约 14px。
   - 连线用 SVG 三次贝塞尔：跨列从卡片右侧中点连到左侧中点；同列从父节点底部连到子节点左侧。
   - **单击节点 = 预览注入范围**：祖先路径的边和卡片用 `--accent` 实线高亮，避坑节点（算法同 `pitfallSet`，见下）用灰色虚线，其余元素降到约 40% 不透明度。双击进入对话，右键打开菜单。
   - 顶部放图例、「隐藏已淘汰」开关，以及一行提示：「实线 = 注入的祖先路径，灰虚线 = 注入的避坑分支」。
4. **`ResearchNodeMenu`**：右键菜单，`fixed` 定位，点外部关闭。菜单项：
   - 进入节点对话
   - 卡片 / 指标 / 墓碑…
   - 从此分叉新方案
   - 汇合到下游节点 ▸：子列表排除自己、祖先、已有的子节点和已淘汰节点
   - 标记为 主推进 / 探索中 / 已验证（不显示当前状态；节点已淘汰时这几项标注「复活」）
   - 标记淘汰（AI 起草墓碑）
   - 发布卡片给后代节点
   - 删除节点（有子节点时禁用，并提示改为淘汰）
5. **`ResearchNodeEditor`**：模态框，有两种模式：`{type:'create', parentIds, stageId}` 和 `{type:'edit', nodeId}`。
   - 公共字段：标题、阶段下拉框。创建时按回车即提交。
   - 编辑模式额外提供：
     - 结论卡片 textarea，带两个按钮：「`<当前模型>` 提炼」（调用 draft card）、「发布 vN」（先保存再 publish）。下方说明当前发布状态：未发布 / 有未发布修改 / 与已发布版本一致。
     - 指标 textarea，每行一个 `key=value`。数字和 true/false 要转换成对应类型。
     - 只在节点已淘汰时显示墓碑区：原因、证据、重新考虑条件，以及状态徽章「已确认·完整注入 / 待确认·只注入一行」。「确认墓碑」按钮在原因和重新考虑条件都填写后才可用，点击时提交 `tombstoneConfirmed:true`；另有「重新起草」按钮。
   - AI 起草完成、图刷新后，要把服务端的新值同步进**用户没有改过的**字段。
   - 错误显示在模态框内，Esc 关闭。

前端需要的图算法（与后端保持一致）：`ancestorSet`、`pitfallSet`。`pitfallSet` = 路径（祖先 + 自己）上每个节点的被淘汰子节点，再排除路径本身。另外要有判断能否连边的逻辑：目标不能是自己或祖先。

### 2.2 修改 `apps/desktop/src/App.tsx`（尽量少改，可以把状态和处理函数封装成 `useResearchController` hook 放进 ResearchTree.tsx）

- 状态：`researchGraphs: Record<wsId, ResearchGraph>`、每个项目的侧边栏视图（「对话 / 研究树」）、`canvasOpen`、`nodeMenu`、`nodeEditor`。
- 每个项目的 hover 快捷按钮里加一个 `GitBranch`：
  - 项目未开启研究模式时，点击后调用 `setResearchEnabled(true)`，并切换到研究树视图；
  - 已开启时，点击在「对话 / 研究树」之间切换。
  - 研究模式开启后，在该项目子列表的顶部也放一个小的分段切换控件。
- 进入节点：调用 `openResearchNodeTask` → `refreshWorkspaceData(wsId)` → 依次 `setActiveWorkspaceId`、`setActiveTaskId(task.id)`。
- 标记淘汰：调用 `updateResearchNode({status:'rejected'})`。如果该节点有对话，再用**当前选中的模型 `provider`** 调 `draftResearchNode(id,'tombstone',provider)`；draft 返回 400 时静默忽略。然后打开编辑器。注意 Gemini 目前没有额度，用户选了谁就用谁，不要写死。
- 从此分叉：打开编辑器的 create 模式，`parentIds=[node.id]`，`stageId` 默认取父节点的阶段。
- 汇合：调用 `addResearchEdge(from, to)`；出错时把服务端返回的中文信息展示出来（alert 或 toast 都可以）。
- 对话的右键菜单里加一项「挂到研究节点 ▸」，列出当前项目的节点，外加一个「取消挂载」，调用 `setTaskNode`。这一项用来把已有的长对话挂进研究树。对话行如果有 `nodeId`，图标改为 `GitBranch`。
- 在 WebSocket 回调里**最先**拦截 `research.updated`：重新拉取相关项目的研究图（没有 workspaceId 时拉当前项目）、刷新任务列表并调用 `refreshContextPack()`，然后 return，不要让它走进 `setRuns` 的映射逻辑。
- 切换项目时，如果该项目开启了研究模式，就拉取它的研究图。
- `<main>` 改成 `flex flex-col`：当前对话挂了节点、并且项目开启了研究模式时，先渲染 `ResearchBreadcrumb`，再把 `TimelinePanel` 包进 `min-h-0 flex-1` 的容器。`ResearchCanvas` 作为覆盖层放在 `main` 内，`main` 需要 `relative`。
- 主题：只用现有 CSS 变量（`--bg-*`、`--text-*`、`--border-*`、`--accent`、`--accent-solid`、`--glass-shadow`、`--specular-top`），四套主题都要能看清。

## 3. 硬性约束

- 不改后端语义。如果确实发现后端 bug，修复时必须在 `packages/core/tests/research.test.ts` 补对应用例。
- **线性项目的界面和行为零变化**：没开研究模式的项目，侧边栏、聊天区要和改动前完全一样。
- 不新增 npm 依赖。
- 运行环境是 Windows PowerShell 5.1：命令之间不要用 `&&`；打包前先停止 `myharness-desktop` 进程。

## 4. 自测与交付

1. `pnpm -r typecheck` 零错误；`pnpm -r test` 全部通过（当前为 35 个）。
2. 手动走查（`pnpm --filter @myharness/desktop dev`，或者打包后运行）：
   1. 对一个项目开启研究模式，确认出现 4 个阶段；
   2. 在「正问题模型」下建节点「方案A」「方案B」，再从「方案B」分叉出「B2」；
   3. 进入 B2 节点对话，确认面包屑显示「已注入 2 个祖先 · 0 条避坑」；
   4. 把方案A标记为淘汰（没有对话时 AI 起草应静默跳过），填写墓碑并确认，B2 的面包屑变成「1 条避坑」；
   5. 打开流程图，单击 B2，确认祖先实线高亮、方案A灰色虚线；
   6. 尝试把 B2 连回方案B，应提示会成环；
   7. 确认未开启研究模式的项目外观和行为没有任何变化。
3. 打包：`pnpm --filter @myharness/desktop tauri build --no-bundle`。
4. 回复末尾附上 handoff，写明改了哪些文件、上面 7 步中哪些实际验证过、哪些没验证。

## 5. 验收标准（Claude 会逐条检查）

- [ ] typecheck 和 test 全绿，没有新依赖
- [ ] 线性项目零变化
- [ ] 侧边栏能画出分叉、汇合、已淘汰折叠
- [ ] 面包屑计数与 `contextPack.researchSummary` 一致
- [ ] 流程图高亮范围与后端注入范围一致（同一套 pitfall 规则）
- [ ] 淘汰 → AI 起草 → 确认 的流程能走通；未确认的墓碑不会显示为「已确认」
- [ ] 能把已有对话挂到节点上，也能取消挂载
- [ ] `research.updated` 不会污染 runs 状态

## 6. 三方分工与文件边界（2026-11-30 圆桌商定，三方已同意）

每个文件只归一个人，别人只读。要改别人的文件，先在聊天里说一声。

| 负责人 | 独占文件 | 内容 |
|---|---|---|
| **Codex**（fresh 会话，关闭全部 MCP） | `apps/desktop/src/lib/research-layout.ts`、`apps/desktop/src/lib/research-layout.test.ts`、`apps/desktop/src/components/ResearchNodeEditor.tsx` | 布局与注入范围的纯函数及单测；节点编辑器（标题、阶段、卡片、metrics JSON 校验、发布卡片、墓碑三项 + AI 起草 + 确认） |
| **Gemini** | `apps/desktop/src/components/ResearchTree.tsx`、`apps/desktop/src/App.tsx`（只加接入代码） | 侧栏地铁线、面包屑、主区流程图、右键菜单、四套主题适配、本机 dev 截图验证、打包 |
| **Claude** | `packages/core/**`、`packages/shared/**`、`apps/desktop/src/lib/api.ts`、本任务书 | 冻结接口契约，需要补的后端接口由 Claude 加；墓碑起草提示词和文案；按第 5 节验收 |

### 6.1 `research-layout.ts` 接口（先按这个签名写，Gemini 直接 import）

```ts
import type { ResearchGraph } from '@myharness/shared';

export interface LaidOutNode { id: string; col: number; row: number; lane: number }   // col = 阶段序号（无阶段放最后一列），row = 列内行号
export interface LaidOutEdge { from: string; to: string; path: string }              // SVG path d，坐标单位用 cell，组件里再乘尺寸
export interface ResearchLayout { nodes: LaidOutNode[]; edges: LaidOutEdge[]; cols: number; rows: number }
export function layoutResearchGraph(graph: ResearchGraph): ResearchLayout;

export interface ContextScope { ancestorIds: string[]; pitfallIds: string[] }       // 与后端注入范围逐一一致
export function computeContextScope(graph: ResearchGraph, nodeId: string): ContextScope;
```

- `computeContextScope` 必须照搬 `packages/core/src/research/research-graph.ts` 里 `ancestorsTopo` + `pathPitfalls` 的规则（排序用 `byCreatedThenId`，上限 `PITFALL_FULL_LIMIT`）。前端不能 import core，所以复制逻辑，并在单测里放一个菱形汇聚 + 多层淘汰的用例，期望值和 core 的测试保持一致。
- 输出必须确定：同一张图调用两次，结果深度相等。
- 单测至少覆盖：线性链、分叉、汇聚（菱形）、孤立节点、无阶段节点、确定性。

### 6.2 顺序

1. Codex 先交 `research-layout.ts` + 单测（体量小，顺便验证 Codex 能正常跑完）。
2. Gemini 同时开工侧栏和面包屑；流程图在 layout 就绪前可以先用占位，不要在 ResearchTree.tsx 里另写一套布局。
3. Codex 再做 `ResearchNodeEditor.tsx`，Gemini 在右键菜单里接入。
4. Gemini 打包，Claude 验收。

### 6.3 Codex 卡死的临时规避

- 派发时选 **fresh 会话**，不要 resume 旧会话 `01a22bb5…`。
- 关掉聊天栏里的全部 MCP。
- 如果还是卡在 `run.started` 后无输出，停掉，把这一步转给 Gemini，Claude 再单独排查 `local-codex.ts`。

## 7. 补完清单（2026-12-01 Claude 验收中发现，交给 Gemini）

**现状**：`research-layout.ts`、单测、`ResearchNodeEditor.tsx`、`ResearchTree.tsx` 都已完成。但 `App.tsx` 只写了 state（`researchGraphs`、`researchViews`、`researchCanvasOpen`、`researchNodeEditor`）和 `handleOpenResearchNode`、`refreshResearchGraph`，**组件一个都没渲染**，所以 11-30 23:21 打的包里看不到研究功能。

Claude 已改（Gemini 拉取后在此基础上继续，不要回退）：
- `ResearchTree.tsx`：流程图选中节点后，节点本身和进入它的边现在算作路径并高亮（之前会被调暗）；`menu-row` 未定义的两个菜单项补上了样式。
- `packages/shared` 新增 `ResearchUpdatedEvent`；`subscribeEvents(onEvent, onStatus, onResearch?)` 加了第三个参数，`research.updated` 只会进 `onResearch`，不会再进 run 事件流。

Gemini 在 `App.tsx` 里要补的（行号是 12-01 的位置）：

1. **拉取研究图**：`activeWorkspaceId` 变化时（约 L422 的 effect 里）调用 `refreshResearchGraph(activeWorkspaceId)`。
2. **事件订阅**（约 L546 `subscribeEvents(`）：传第三个参数 `(ev) => { const ws = ev.workspaceId ?? activeWorkspaceId; if (ws) void refreshResearchGraph(ws); if (activeTask?.nodeId) void refreshContextPack(); }`。注意闭包里的 `activeWorkspaceId` 要用 ref 或加进依赖。
3. **研究模式开关**：在工作区右键菜单里加"开启研究模式 / 关闭研究模式"，调用 `daemonApi.setResearchEnabled(wsId, !enabled)`，然后刷新。**`graph.enabled` 为 false 时，下面 4–7 都不渲染**，保证线性项目零变化。
4. **侧栏**（约 L975 `<aside`）：研究模式下，在项目里加一个"对话 / 研究树"切换（用 `researchViews[wsId]`），研究树视图渲染 `<ResearchSidebarTree graph tasks onOpenNode={handleOpenResearchNode} onOpenCanvas onCreateNode onNodeMenu />`。
5. **面包屑**（约 L1336 `<header` 下面）：只在 `activeTask?.nodeId` 存在时渲染 `<ResearchBreadcrumb contextPack node=… />`，按钮分别接分叉、验证、淘汰、复活、编辑。
6. **流程图**（约 L1400 `<main` 内，absolute 覆盖层）：`researchCanvasOpen && <ResearchCanvas graph onClose onOpenNode onNodeMenu />`。
7. **右键菜单和编辑器**：加一个 `researchMenu` state（node, x, y）渲染 `<ResearchNodeMenu>`；菜单里的回调接 `daemonApi.*Research*`。编辑器用 `researchNodeEditor` state 渲染 `<ResearchNodeEditor workspaceId graph mode provider onClose onGraphChanged={() => Promise.all([refreshResearchGraph(ws), refreshContextPack()])} />`。
8. **移动对话**（`handleMoveTaskToWorkspace`，约 L744）：成功后两个工作区都要 `refreshResearchGraph`（后端已经清空 `node_id`）。

做完以后：
- 跑 `pnpm -r typecheck` 和 `pnpm -r test`；
- 按第 4 节 7 步手动验证，四套主题各截一张流程图；
- **先停掉 `myharness-desktop`** 再打包；
- 交接里写明 7 步中哪些实际点过。
