# 索引维护验收记录

## 独立后台执行取消时长上限（2026-12-13）

独立 Agent 原先在 120 秒后被终止；恢复入口也只保护未超过 150 秒的存活 worker。现在移除独立 Agent 的时间参数和终止定时器，已登记且存活的 worker 不再按任务年龄失效。已退出 worker 的恢复、原任务幂等核对和没有 PID 的旧宿主 150 秒宽限继续保留。旧宿主适配器的超时策略不属于此次改动。

| 验证层级 | 实测结果 |
|---|---|
| 恢复回归，修改前 | 将存活 worker 的任务时间设为一小时前，复现被错误标为 failed |
| 执行边界回归，修改前 | 在隔离 worker 中把原 120 秒定时器加速为 50 毫秒，模拟 CLI 保持 1.5 秒工作，复现 limited／Agent time limit exceeded |
| 上述两项，修改后 | 存活旧任务保持 running；独立 worker 等待模拟 CLI 返回，受控写入后 complete |
| 恢复边界 | 已退出的登记 PID 释放任务；无 PID 的新任务保留宽限，过期任务失败；原提交的幂等恢复通过 |
| 定向回归 | 7 项通过，包含原有四种 MCP 清单路径及无固定截止时间场景 |
| 类型检查与完整测试 | typecheck 通过；单元／集成 103、生命周期 8、Hook 24、stdio MCP 10，共 145 项通过 |

本次执行边界测试使用真实独立进程和模拟 CLI，不调用真实模型，也不等同于桌面自然 Stop 或票据项目待办完成验收。

## 独立 CLI 启动环境修复（2026-12-08）

桌面环境的 `CODEX_WINDOWS_REGISTERED_CORE=1` 被传给 PATH 中的独立 CLI，导致其沙箱命令要求不存在的桌面应用包身份。启动器现在只在子进程环境副本中清理对应运行时的标记：Codex 清理父线程与 Registered Core 标记，Claude 清理嵌套会话标记。保留认证、代理、PATH、模型参数和只读权限，不增加 CLI 版本门槛或重试机制。

| 验证层级 | 实测结果 |
|---|---|
| 本地沙箱对照 | 同一独立 CLI 0.170.0，继承桌面标记时复现 installed app 错误；仅移除子进程标记后命令成功 |
| 进程边界回归 | 四种 MCP 清单路径均带入桌面标记；旧代码四条路径全部失败，修复后全部完成 |
| 环境边界 | 覆盖大小写、空值、父环境不变、认证与代理保留，以及 Codex／Claude 分别清理自己的标记 |
| 类型检查与工程测试 | typecheck 通过；单元／集成 103、Hook 23、生命周期 8、stdio MCP 10，共 144 项通过 |
| 修复前真实 CLI | 由桌面工具环境启动已安装插件的标准 Stop；Agent 返回空数组，任务 deferred，三项说明均未推进；worker 与 Agent 均退出 |
| 修复后真实 CLI | 相同桌面环境、已安装 Hook、detached worker、PATH 中同一独立 CLI；约 35 秒完成 pending → running → complete |
| 实际阅读与提交 | Agent 从 Python 源码读取工作单未提供的随机费用值，更新 Cluster、文件及节点三项说明；真实写入器提交后待办为 0，语义版本由 1 推进至 2 |
| 进程结束与副作用 | worker 与 Agent 的登记 PID 均已退出；样例源码、来源日志及父环境标记均保持不变 |

真实验证使用桌面工具进程实际继承的环境，未在测试入口移除 Registered Core 标记，未替换 CLI 或模型响应。标准 Stop 事件和来源日志为隔离样例，模型、provider、effort 取自故障项目的已捕获来源参数，认证仍由运行时管理。测试从已安装插件入口执行相同启动链路；这不是桌面自然产生 Stop 的验收，也未重跑业务项目的历史失败任务。修复前的验收脚本原先只预期 failed，实际得到 deferred；记录保留这一差异，不将空操作视为完成。

## 标准 Stop 后台来源识别修复（2026-12-08）

版本 v0.6.0 本地修复；Node.js 24.15.0，Windows x64。旧入口在读取日志前要求自定义 `maintenance_runtime.kind` 或匹配的 `CODEX_THREAD_ID`，导致标准 Codex Stop 无法创建 worker。测试原先手工提供运行时字段，未覆盖真实输入边界。

现在先读取显式日志或按事件 `session_id` 定位日志，再校验 `session_meta.id` 和指定回合。Stop 保留标准 `model`、`hook_event_name`，允许 `transcript_path: null`。显式运行时覆盖、有效模型参数、上下文上限及 Claude 的显式接入要求继续生效。无效来源仍为 pending，并记录具体原因。

| 验证层级 | 结果 |
|---|---|
| 修复前复现 | 环境变量缺失／不匹配均返回 source runtime/context unavailable；同一日志显式指定 Codex 后成功 |
| 新增来源回归 | 旧代码 2/8 通过、6/8 失败；修复后 8/8 通过 |
| 类型检查、单元与集成 | 通过；单元与集成 100 项 |
| 生命周期 | 8 项通过 |
| Hook／宿主事件重放、worker 模拟 | 23 项通过，覆盖空／缺失日志路径、缺失／不匹配线程环境及四种 MCP 清单结果 |
| stdio MCP | 10 项通过；全部测试共 141 项 |
| 真实来源日志 | 清除 CODEX_THREAD_ID 后，成功提取报告故障聊天的指定回合及 gpt-6.1-sol／openai／xhigh 参数 |
| 隔离宿主、真实 CLI Agent | 标准 Stop，无自定义运行时字段及 CODEX_THREAD_ID；Hook 885 ms 返回；约 50 秒完成 pending → running → complete，语义版本 1 → 2，样例源码与来源日志未改变 |

独立进程使用实际 Codex CLI 0.170.0 和源运行时认证；来源参数取自真实日志，模型维护对象为隔离样例。此项包含真实模型调用和受控语义提交，但不代表桌面自然触发的 Stop 已完成验收。业务项目中原有待办仍须在后续真实回合观察，不以样例结果宣称已清理。

发布复核中，Hook 测试的状态轮询两次遇到 SQLite 短暂锁冲突。独立探针确认测试连接默认等待为 0 ms；设置与生产连接一致的 5000 ms 后可等待锁释放并读取。仅补齐测试辅助连接的等待设置，不修改生产锁策略。

## Stop 方案 v5 实施验证（2026-12-01）

版本 v0.6.0；Node.js 24.15.0，Windows x64。保持当前默认 main，未修改任何已启用业务工作区的模式。

```text
main：Stop① → 主 Agent 只读续跑 → 绑定的 Stop② → 受控写入
background：Stop → 一次性 worker → 独立只读 Agent → 受控写入 → 退出
```

新增 skip／partial／deferred 分类，保留异常及版本保护。无待办的 skip 使用现有 semantic_tasks 文本状态列；诊断复用 meta。不新增表、列或常驻服务。正常后台入口不依赖旧宿主桥接。补丁及任务终态同事务提交；恢复使用原提交的幂等记录。

| 验证层级 | 本次结果 |
|---|---|
| 类型检查 | 通过 |
| 单元、集成 | 隔离工作区 92 项通过 |
| 生命周期 | 8 项通过 |
| stdio MCP | 10 项通过 |
| Hook、宿主事件重放、独立 worker 模拟 | 23 项通过，含四种 MCP 启动路径 |
| 真实 Codex CLI Agent 与 worker | gpt-6.1-sol／openai／xhigh，约 63 秒完成真实工作单；任务 complete，语义版本由 1 推进至 2，样例源码未改变 |
| 真实沙箱拒写 | 显式请求一次 PowerShell 写入；实际命令退出 1，返回 Access denied，目标文件未创建 |
| 真实桌面 background Hook 闭环 | 程序侧真实模型链路与 Hook 模拟分别通过；实际桌面事件到模型的完整链路仍待验收 |
| 真实桌面 main 续跑 | 本次仅事件重放通过，实际客户端闭环待验收 |

独立进程模拟验证：Hook 先返回；worker 只领取一次；后台会话 ID 与源会话不同；最终操作经真实写入器提交；源聊天快照与业务源码保持原内容。此项使用模拟 CLI，不代表真实模型完成。

覆盖空数组暂缓、非空部分／全部完成、无差异 skip、main 中断、同回合防重入、历史 complete、模式切换保留 route、跨会话／跨路线拒绝、非法／超大／过期结果、worker 超限、能力不可用、活动／孤立任务恢复及旧幂等记录恢复。模型语义质量与真实桌面集成仍需持续验收。

审查时先复现了继承 MCP 未被空表禁用，以及成功重试被误判失败两项问题；对应测试修正前 0/2、修正后 2/2。CLI 只从项目外的绝对 PATH 目录解析，使用 `--ignore-rules` 收紧执行策略。当次真实 MCP 清单可读，复核全部禁用。代理边界测试 6 项通过，自动读取 Windows 代理后的独立模型调用成功；此前的 45 秒 limited 探针由模型请求未走系统代理引起。

后续按用户选择，MCP 隔离改为尽力执行：清单命令失败、格式不兼容或服务名称无法安全覆盖时继续启动，不单独记为 pending。新增两项回归在旧实现均失败、修正后均通过；四种后台模拟路径分别覆盖正常禁用、清单失败、格式错误和名称不兼容，均实际启动 Agent、提交合法操作并完成任务。提示词限制原生和 MCP 工具只做阅读分析；原生权限限制保留，但残留 MCP 的提示词约束不等同于强制沙箱隔离。

依赖审计发现原有开发依赖 cross-spawn@7.0.6 的 critical 告警，来自测试用 MCP SDK；本次未改依赖，不包含于插件运行包。构建、包校验及 SHA-256 结果见本次交付记录。

## v2 历史记录

以下为旧版本当时的实现与验收边界，不代表当前后台入口。

日期：2026-11-21。版本：v0.3.0。Node：Windows x64 24.15.0。

## 实现范围

- CLI 与独立 stdio MCP 共用完整源码校验与一次自动同步。verify 模式只校验。
- schema 2 保存已接受基线、独立文件重要性和完整工作单。升级前保留原 SQLite 备份。
- 查询分别返回物理有效状态与语义状态。普通文件可不提供语义，也可包含重要节点。
- 手动、主 Agent 降级与后台路径共用操作数组、原 base、64 KiB 输入限制和租约事务。
- Stop 默认只做有时限的本地同步与任务登记。无宿主时保留待办，不阻塞、不自动降级。
- use-code-map 替代 navigate。包只注册 PostToolUse（apply_patch）和 Stop。

```text
源码变动 → 默认查询 / PostToolUse / Stop → 事实同步
已接受基线 + 当前事实 → 完整工作单
主回合完成 → 宿主适配器 → 只读分支 → JSON → 执行器 → annotate
```

## 本次验证

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test` | 47 项通过 |
| `npm run test:lifecycle` | 8 项通过 |
| `npm run test:hooks` | 9 项通过；包含宿主接口事件重放 |
| `npm run test:mcp` | 9 项通过；真实 stdio initialize／list／call |
| `npm run validate:plugin` | 51 项通过；兼容 LF／CRLF |
| `npm run pack:plugin` | 通过；生成本地插件目录、ZIP 和校验和 |
| 包内容与 CLI 检查 | ZIP 与本地包的 1,107 个文件校验和均通过；与当前源码及编译输出一致；打包 CLI 检查通过 |

共 73 项测试。归档为 `dist/code-map-0.3.0.zip`，归档 SHA-256 保存在同名 `.sha256` 文件；包内逐文件清单为 `SHA256SUMS.txt`。已核对 ZIP、本地插件目录和当前编译输出；旧 navigate 与 SessionStart 入口未进入包。

覆盖：自动刷新、忽略与暂停、锁冲突、过期分页、解析覆盖、普通文件发布、纯位置移动、AST 与自动分号插入、变更撤销、跨会话差异重建、删除证据、部分基线推进、UTF-8 stdin／文件重放、重要性升降级、错误工作区、版本冲突、完整工作单、重复 Stop、普通聊天、可空返回、统一执行器、只读 fork、完成事件早于 start 响应、目标能力缺失、原基线恢复、执行超限和自动范围限制。

## 宿主接入边界

`src/semantic/host.ts` 提供 MaintenanceAdapter 和 MaintenanceHost 接口。拥有源 thread 的宿主把既有 request／subscribe 连接接入适配器，并提供需禁用的写入插件 ID。Hook 本身没有该连接，也不会启动独立 Agent 服务。标准插件安装只登记任务；当前未把适配器接入真实桌面宿主。

适配器在源 turn/completed 后校验 sessionId，再 fork 指定 lastTurnId 的 ephemeral、excludeTurns 只读分支。分支禁用 Hook，清除继承目标并执行工具回合。父目标活动时，宿主必须实现 forkWithDeferredGoal 的原子延迟能力；缺少能力即保留 pending。该接口不向 App Server 发送未支持的参数。

本机 Codex 生成的 App Server schema 确认 fork 字段、完成事件、只读 sandbox 和目标接口；当前 fork schema 未提供父目标延迟字段。官方来源：[App Server](https://learn.chatgpt.com/docs/app-server)、[Hook 输入与工具覆盖](https://learn.chatgpt.com/docs/hooks)。代码核对和事件重放不等于真实桌面或实际模型验收。

PostToolUse 按官方的 `tool_input.command` 读取规范化 apply_patch 输入，提取 Add／Update／Delete／Move 路径，再以实际清单差异决定是否同步。

## 待验收

- 真实桌面：主回合先结束、下一回合可开始、后台工具循环、指定历史、源码及 Skill 可读、写入插件禁用、父目标不续跑、超限取消、退出恢复和维护记录隔离。
- 显式 main 降级：真实客户端的续跑回合标识和 last_assistant_message 绑定。当前严格按已登记会话与回合接收，不猜测普通新回合的来源。
- 真实 Agent：语义质量、跨会话任务和成对任务效果；未运行。
- v2 的 A／B 规模性能与 Token 门槛；未复测。旧 M2 数字仅代表历史版本。

上述门槛完成前，不宣称默认后台语义维护已在真实桌面可用。
