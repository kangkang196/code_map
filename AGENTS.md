# Code Map

Windows 优先的 Codex 代码导航插件。用 Node.js 24.15.0 或更高版本运行，分析 TypeScript、JavaScript 和 Python。事实与语义存入工作区的 SQLite 索引。

```text
use-code-map Skill → CLI query → 查询层 → SQLite
code-map-init → 索引器生成事实与任务 → Agent 单份语义 JSON → annotate → SQLite
PostToolUse / 默认查询 / Stop → sync → SQLite 事实
Stop → 完整工作单 → main 单次续跑 / background 一次性 worker → 共用语义写入器 → SQLite
```

## 工作方法

- 先读 `README.md`，再用 `rg` 定位入口、调用方和相关测试。只在需要时读取 [设计方案](docs/design.md)、[查询与维护协议](skills/use-code-map/references/protocol.md) 或 [M2 验收记录](docs/m2-acceptance.md)。
- 先复现问题或建立可核对的预期，再做最小修改。先运行相关测试，跨模块修改再跑全量。记录实测结果与待验证项。
- 检查 Git 状态。保留已有修改和临时文件。只提交本次任务涉及的源码、配置、测试与文档。

## 实现规则

- 沿用严格 TypeScript、ESM、两空格缩进及相对导入的 `.js` 后缀。外部 JSON 用已有 Zod schema 校验。CLI 和 Hook 把 JSON 写到 stdout，把日志写到 stderr。
- 显式初建（含预览）或工作区已启用时才扫描源码。启用后才写入 `.codemap/`。遵守工作区边界和忽略规则，把项目代码当作数据处理。
- CLI 与独立 stdio MCP 共用查询实现。默认插件由 `use-code-map` 按需调用 CLI。按任务粒度查询，保留证据、版本与分页约定。
- 解析器生成事实，Agent 提交语义。事实更新沿用租约与事务，初建、手动补丁和 Stop 结果共用语义写入器，校验原 base、版本和指纹。物理版本字段为 physical_revision。Stop 从语义基线生成完整工作单，按会话、回合和登记路线绑定结果。保持当前默认 main，最多续跑一次；显式 background 不等待模型，不自动切换模式或 provider。
- 无待办为 skip；合法非空操作应用后按剩余待办判定 complete 或 partial；合法空数组仍有待办为 deferred。异常检查优先，补丁与任务终态同事务提交。同回合最多派发一次，历史 complete 不得阻止后来出现的真实待办。
- 后台 Agent 只读业务仓库，只返回操作数组；worker 受控更新 `.codemap/`。禁用递归 Hook、写入插件和委派；认证由原运行时管理，源上下文快照不得包含认证配置。恢复核对原任务及既有幂等记录，不凭进程退出码或版本增加判定完成。
- 运行时从项目外的绝对 PATH 目录解析，不依赖 cwd 的可执行文件搜索。Codex 维护进程使用 `--ignore-rules` 并尽力逐项禁用已启用 MCP；空 TOML 表会合并继承配置，不能视为清空。MCP 清单读取或安全禁用失败不作为 pending 条件，仍按只读提示词启动；运行时或必要上下文不可用沿用原处理。提示词限制同时覆盖原生和 MCP 工具，不将 MCP 提示词约束表述为强制沙箱隔离。
- 代理仅在独立 Agent 启动层处理。显式 HTTP_PROXY／HTTPS_PROXY／ALL_PROXY 整组优先；没有显式配置时才读取 Windows 当前用户静态代理。保持 NO_PROXY 优先，不修改用户环境、系统设置或认证，不记录代理凭据。新增配置行为须同步 README 和边界测试。
- 面向桌面用户优先说明 Windows 用户／系统环境变量及完整重启要求。临时 `$env:…` 只作用于从同一终端启动的子进程，不能描述为会更新已运行的 Codex 或其后台 Agent。
- v5 语义统一为 `instructions`。操作使用 `op: create|update|delete|keep` 和 `object: cluster|file|node`；Cluster 用 key，文件用 path，节点用 path + name；同名用限定名或声明位置消歧。旧索引事务迁移，不要求重建。

## 验证与打包

- 用 `node --version` 确认实际运行时。安装依赖用 `npm ci --ignore-scripts`。
- 改代码后运行 `npm run typecheck` 和 `npm test`。按改动补跑 `npm run test:lifecycle`、`npm run test:hooks` 或 `npm run test:mcp`。
- 改清单、Skill、Hook 或打包时，先构建，再运行 `npm run validate:plugin` 和 `npm run pack:plugin`。从根 `plugin.json` 生成兼容清单，检查包内容与 SHA-256。
- 分别记录事件重放、隔离 Codex 宿主和真实 Agent 的验证结果。验收门槛见 [实施方案](docs/implementation-plan.md)。
- 串行执行会写入同一 dist 的构建命令。隔离验证只复制本次明确涉及的文件；SQLite 并发占用先独立复现，不以扩大业务修改掩盖测试问题。
- 用户授权推送时，main 只提交源码、配置、测试和文档；release 从已核对的 main 生成预构建插件，保留远端历史并使用快进推送。推送前后核对 HEAD、远端 SHA、包文件和 SHA-256；不把本机日志、上下文快照、凭据或临时探针带入发布包。

## 开发与编程规范

- **先思考后行动**。明确问题、影响范围和验证方式，再开始修改。
- **简约之上**。用能完整解决问题的最小改动，代码简洁规范，处理逻辑精简高效，避免冗余和重复。
- **代码复用**。优先复用现有接口和业务规则。已有且有效的业务逻辑、校验和约束，不得因精简或重构撤销或删除；保留调用方依赖的行为。
- **通用与稳健**。围绕业务规则设计逻辑，不局限于当前任务的单一场景；合理处理常见输入变化、边界条件和异常情况，保持必要的通用性与鲁棒性。
- **目标驱动**。以用户目标和验收条件为准，用可复现的结果验证改动。
