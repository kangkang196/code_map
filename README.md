# Code Map

面向 Coding Agent 的代码导航插件。按 Cluster、文件、重点节点逐级查看语义。已知路径或节点名称时直接定位，按需追踪静态路径。

支持 TypeScript／JavaScript 与 Python，优先验收 Windows。v0.6 使用 v5 协议：三类语义统一为 `instructions`，目标用 key、路径和节点名称定位。默认查询自动刷新已启用索引；`PostToolUse` 提前同步已识别的源码写入；`Stop` 登记完整语义工作单。当前默认 `main`，最多续跑一次；显式选择 `background` 时，Hook 启动一次性 worker 后结束。后台入口或源上下文不可用时保留待办，不自动切换模式。请审核并信任 Hook 定义。Hook 不可用时仍可手动维护。

首次建图从桌面 `/` 菜单选择 `code-map-init`，或显式调用 `$code-map:code-map-init`。Agent 用宿主工具读取全部纳入源码，一次提交语义 JSON；无需二次确认。

用 `use-code-map` Skill 选择所需的 CLI 查询。默认安装包只注册两个 Skill 与生命周期 Hook。

| 查询 | 粒度 |
|---|---|
| `map_overview` | Cluster 作用与成员文件，或按相对目录浏览文件结构 |
| `map_browse_files` | 批量返回文件及重点节点的 `instructions` |
| `map_inspect_node` | 单项或批量返回节点定义和直接关系 |
| `map_trace_node_paths` | 从节点出发的静态多跳路径与逐边证据 |

## 构建与测试

需要 Node.js 24.15.0 或更高版本。`main` 分支保存源码和锁文件；`release` 分支同时保存预构建插件。工作区索引只保留在本机。

```bash
npm ci --ignore-scripts        # 从锁文件安装，不运行原生 grammar 安装脚本
npm run build                  # 编译 CLI、Hook 与开发用 stdio server，复制 WASM
npm test                       # 单元 + 集成（先自动 build）
npm run test:mcp               # 真实 stdio MCP：initialize/tools.list/tools.call
npm run test:lifecycle         # 状态机、增量 sync、annotate prepare/apply
npm run test:hooks             # Hook 与宿主适配器事件重放
npm run typecheck              # 全量类型检查
npm run validate:plugin        # 清单、路径边界、Hook、Skill 与 marketplace 校验
npm run pack:plugin            # 组装 plugins/code-map/ 并生成 zip 与 SHA256SUMS
npm run bench:agent -- <目录>  # 汇总真实成对任务记录，检查发布门槛
```

## 命令行

发布入口为 `dist/cli.mjs`（打包后为 `plugins/code-map/dist/cli.mjs`）。业务 JSON 输出到 stdout，日志到 stderr。退出码：0 成功、2 参数或协议错误、3 状态不允许或发布条件未满足、4 基础设施错误、5 锁或版本冲突。

```bash
node dist/cli.mjs init     --root <path> [--dry-run]
node dist/cli.mjs sync     --root <path> [--resume|--rebuild]
node dist/cli.mjs annotate --root <path> [--prepare [--scope JSON_REFERENCE]|--apply --base BASE --input F]
node dist/cli.mjs suspend  --root <path>
node dist/cli.mjs doctor   --root <path>
node dist/cli.mjs query    <name> --root <path> [--input F]
```

## 安装

支持以下两种方式，任选其一。当前优先验收 Windows。两种方式均需要：

- Git。
- Node.js 24.15.0 或更高版本；`node` 必须在终端和 Codex 的 PATH 中可用。
- 支持 `codex plugin` 命令和插件 Hook 的 Codex 桌面环境。可先运行 `codex plugin --help` 检查命令。

```text
main 源码 → 本机构建、校验、打包 → 本地 marketplace → 安装
release 预构建插件 → GitHub marketplace → 安装
```

### 方式一：从源码构建

在 PowerShell 中依次运行：

```powershell
git clone --branch main --single-branch https://github.com/kangkang196/code_map.git
cd code_map

npm ci --ignore-scripts
npm run build
npm run validate:plugin
npm run pack:plugin

codex plugin marketplace add .
codex plugin add code-map@code-map-dev
```

打包生成自包含的 `plugins/code-map/`、`dist/code-map-<版本>.zip` 及 SHA-256 校验文件。本地安装读取仓库根 `.agents/plugins/marketplace.json`，从 `./plugins/code-map` 安装。运行安装命令时须保持在该仓库目录。源码分支不包含此生成目录，必须先完成构建和打包。

### 方式二：从 GitHub 发行分支安装

`release` 分支包含完整的预构建插件、运行依赖、WASM、Skill 和 Hook。无需克隆源码、编译或运行 `npm install`。在任意目录运行：

```powershell
codex plugin marketplace add kangkang196/code_map --ref release
codex plugin add code-map@code-map-dev
```

第一条命令添加 GitHub 发行来源；第二条安装插件。两种安装方式的 marketplace 名均为 `code-map-dev`。如果要切换来源，先运行 `codex plugin marketplace remove code-map-dev`，再按目标方式添加来源和安装。

### 安装后检查

1. 运行 `codex plugin list --marketplace code-map-dev`，确认 Code Map 已安装。
2. 刷新或重启 Codex 桌面端，审核并信任当前 Hook 定义。仅安装插件不会自动信任 Hook。
3. 在目标代码项目中新建会话，检查 `use-code-map` 和 `code-map-init` 可用。显式调用 `$code-map:code-map-init` 或从 `/` 菜单选择 `code-map-init`，才会首次建图；安装插件不会自动扫描项目。

默认安装只注册两个 Skill 与生命周期 Hook。后台维护通过程序侧独立 Agent 执行，验证边界见 [维护验收记录](docs/index-maintenance-acceptance.md)。从 v0.1 升级时，移除另行配置的 Code Map MCP 服务器，以免重复注册。

从源码独立测试 stdio MCP 时，使用 `node dist/server.mjs`。

## 运行配置

### 维护模式

先在目标项目中显式运行 `code-map-init`，再按需编辑已有的 `.codemap/state.json` 中的 `maintenance_mode`。保留该文件的其他字段；此配置属于工作区，不属于插件安装目录。

| 值 | 行为与准备 |
|---|---|
| `main`（未设置时的默认值） | 主 Agent 在原会话最多续跑一次；使用原会话的模型、认证与网络配置 |
| `background` | Hook 启动独立 worker 后结束；源运行时的 `codex` 或 `claude` 命令须在 PATH 中可用，且已按该运行时要求完成认证 |

独立后台 Agent 不设固定执行时长。后续 Stop 检查到已登记的 worker 仍存活时，保留其 `running` 状态，不按任务年龄判定失败；worker 已退出时，核对原任务及幂等记录后恢复。没有登记 PID 的旧宿主任务仍保留 150 秒宽限。输出大小、结果格式和原 base 校验继续生效。

后台还需要源宿主提供会话、回合及可读取的上下文。Codex 使用标准 Stop 的 `transcript_path`；路径为空或未提供时，在 `CODEX_HOME`（默认 `~/.codex`）中按事件的 `session_id` 查找日志。插件校验日志的会话 ID 和指定回合后识别 Codex，不依赖 Hook 环境中的 `CODEX_THREAD_ID`。其他集成须传入 `maintenance_runtime`，详见[协议](skills/use-code-map/references/protocol.md#stop-maintenance)。缺少必要能力时保留 `pending` 及原因，不自动切换模式。通过 `node "<插件路径>/dist/cli.mjs" doctor --root "<项目路径>"` 查看当前待办、任务状态及原因。

后台运行时须安装在被索引项目之外，并通过绝对 PATH 目录发现；Windows 使用原生 `codex.exe`／`claude.exe`，不执行项目中的同名程序或 `.cmd` 启动脚本。Codex CLI 还须支持 `--ignore-rules`，维护进程忽略可放宽沙箱的执行规则，并尽力逐项禁用继承的 MCP。MCP 清单读取失败、格式不兼容或部分名称无法安全覆盖时仍启动 Agent，不因此保留 `pending`；提示词要求其只做阅读分析，不使用任何写入操作。

独立 Agent 继承认证、代理和运行时配置，只从子进程环境副本中移除对应运行时的启动标记：Codex 移除 `CODEX_THREAD_ID` 与桌面专用的 `CODEX_WINDOWS_REGISTERED_CORE`；Claude 移除用于检测嵌套会话的 `CLAUDECODE`。变量名按大小写不敏感匹配，不修改父进程或 Windows 用户／系统环境变量。Codex 继续使用只读沙箱，不要求与桌面端 CLI 版本一致，也不新增版本门槛或重试机制。

### 后台 Agent 的代理

后台进程按以下顺序取得代理配置：

```text
任一显式 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY → 保留整组环境配置
没有上述变量且运行于 Windows → 读取当前用户已启用的静态系统代理
其他情况 → 保留运行时原有网络行为
```

代理变量名不区分大小写；显式空值也会阻止系统代理补填。已有 `NO_PROXY` 优先保留。配置只传给子进程，不改 Windows 设置、全局环境变量或运行时认证。

**自动读取不限于 Clash。** 任何代理工具只要写入 Windows「设置 → 网络和 Internet → 代理」中的当前用户静态代理并将其启用，均可使用。支持统一地址和 `http=…;https=…` 分项地址。仅监听本地端口、但未启用系统代理时，需要显式设置环境变量。当前不执行 PAC／WPAD 自动配置脚本；复杂 Windows 绕过规则不能全部转换为 `NO_PROXY`，需要时显式指定实际域名或 IP。

**Codex 桌面端推荐通过 Windows 用户／系统环境变量配置。** 如果已经开启 Windows 静态系统代理，且没有显式代理环境变量，插件会自动读取，通常无需额外配置。

需要显式指定时，打开 Windows「系统属性 → 高级 → 环境变量」。优先在当前账户的「用户变量」中添加或编辑下列变量；只有需要对所有用户生效时才使用「系统变量」（需要管理员权限）。将示例地址和端口替换为实际 HTTP 代理地址：

| 变量 | 示例值 |
|---|---|
| `HTTP_PROXY` | `http://127.0.0.1:7890` |
| `HTTPS_PROXY` | `http://127.0.0.1:7890` |
| `NO_PROXY`（可选，保留已有绕过项） | `localhost,127.0.0.1,::1` |

保存后完全退出 Codex（含后台进程），再重新打开，使新的父进程继承环境。若仍未生效，注销并重新登录 Windows。后台 Agent 沿以下进程链取得环境，不会读取任意 PowerShell 窗口的临时变量：

```text
Windows 用户／系统环境 → 新启动的 Codex → Hook → worker → 独立 Agent
```

PowerShell 的 `$env:HTTP_PROXY = '…'` 只影响当前终端及其后启动的子进程。只有从这个终端直接启动运行时，它才会继承这些临时变量；给另一个 PowerShell 窗口设置变量，不会更新已运行的 Codex 桌面进程。

`HTTPS_PROXY` 的变量名表示目标请求使用 HTTPS；当本地提供的是 HTTP 代理时，地址仍写 `http://`。取消显式代理时，在同一用户／系统环境变量界面删除自己设置的变量，再完整重启 Codex；若仍有 `ALL_PROXY` 等显式代理变量，仍会优先采用环境配置。

## 文档

- [设计方案](docs/design.md)：初建 JSON、数据模型、查询和增量维护协议。
- [实施方案](docs/implementation-plan.md)：实施顺序、文件职责、验证命令、验收与发布。

## 首次建图与语义维护

查询返回 `physical_index: {status: "valid", physical_revision}`、`semantic_revision` 和提交引用 `base`。对象的 `semantics.status` 为 `reviewed`、`needs_review`、`missing` 或 `not_selected`。物理索引有效不代表旧语义已复核。

不知道节点位置时，`map_inspect_node` 可只用 `root` 和 `query` 按短名或限定名查找，无需路径；多个匹配返回候选及位置。已知目标时可用 `path` + `name` 检查或追踪。查询结果中的 `reference` 是可复制的定位字段，节点详情仍包含签名、语义、位置和关系。

```text
默认查询 / apply_patch Hook / Stop → sync → 当前事实
已接受语义基线 + 当前事实 → 完整工作单
维护 Agent / 手动调用者 → 操作数组 + 原 base → 共用写入器 → 逐对象推进基线
```

`init` 返回初建任务文件和原 `base`。Agent 只输出 Cluster、文件和重点节点的归属、重要性与说明，按 `clusters → files → highlights` 组织；普通文件只需路径，重点节点用名称及必要的声明位置定位。一次通过 `annotate --apply` 提交，初建结果上限 16 MiB，成功后事实和语义一并发布。未提交到 Git 的源码修改同样参与索引同步。

`annotate --prepare` 返回完整待办，可用 `--scope JSON_REFERENCE` 读取指定对象，例如 `{"object":"node","path":"orders.ts","name":"OrderService.createOrder"}`。`annotate --apply --base BASE --input -` 接收 UTF-8 操作数组；文件输入使用相同格式和 64 KiB 上限。`op` 为 `create`、`update`、`delete`、`keep`，`object` 为 `cluster`、`file`、`node`。Cluster 用 `key`，文件用 `path`，节点用 `path` + `name`。优先使用限定名；同名时用声明行／字节位置消歧，拒绝歧义写入。三类说明统一为 `instructions`，上限 240 字符。普通文件只归类时不要求说明；文件与节点的 `create`／`delete` 选择或取消重要性，保留代码事实。详见 [v5 协议](skills/use-code-map/references/protocol.md)。

数据库 schema 1／2／3／4 在启用工作区首次写入或查询时升级到 schema 5，升级前保留 SQLite 备份，无需重建。Cluster、Node 的旧 `purpose` 和 File 的旧 `content` 转入 `instructions`，后续只写新字段；文件没有旧内容时保留待补说明。schema 4 升级仅调整任务格式，保留语义列。对象 ID、归属、重要性、基线和两个版本值保留。旧协议任务失效；冲突结果不写入，下一次符合条件的 Stop 按最新事实重新生成待办。模式由 `.codemap/state.json` 的 `maintenance_mode` 选择；未设置时保持现有 `main`。`background` 入口不可用时保留 `pending` 和原因，不自动切换模式或 provider。

### Stop 的两种执行路径

```text
main：Stop① → 绑定工作单 → 主 Agent 只读续跑 → Stop② → 校验、应用、记录状态
background：Stop → 登记并启动 worker → Hook 结束
                           └→ 独立只读 Agent → 校验、应用、记录状态 → 退出
```

无待办记录 `skip`，不调用 Agent。合法非空操作应用后，按真实剩余待办记录 `complete` 或 `partial`；合法 `[]` 且仍有待办记录 `deferred`。`partial`、`deferred` 可在后续回合继续，同回合只派发一次。失败、超限和冲突保留版本保护。任务状态与当前待办数量分别展示。

后台 worker 复用源运行时的认证和配置，固定源回合的上下文快照及模型参数。Codex 从 Hook 的 `transcript_path`（或事件 `session_id` 对应日志）读取指定回合；模型按显式 `maintenance_runtime.model`、标准 Stop 的 `model`、该回合日志的顺序取值，provider 与 effort 仍须可核对。其他宿主须提供 `maintenance_runtime.kind` 和绝对 `transcript_path`。Claude 还须提供实际生效的 `model` 和 `effort`，以免丢失临时覆盖。快照与结果仅存入 `.codemap/maintenance/<工作单 ID>/`；认证信息不复制。缺少必要上下文或配置时保留 `pending`。

Codex 使用只读沙箱，禁用 Hook、插件和多 Agent，并尽力禁用 MCP；Claude 仅开放 Read/Grep/Glob，禁用 Hook 与 MCP。原生工具保留现有权限限制；仍可用的 MCP 由提示词约束其只读使用，不视为已被沙箱强制隔离。worker 使用受控写入器更新索引。旧 `MaintenanceAdapter` 仍为可选宿主接口，正常后台执行不依赖桌面内部 RPC。
