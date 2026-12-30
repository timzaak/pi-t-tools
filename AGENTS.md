# Pi t-tools

本项目通过 Pi 扩展接入 t-tools，目标是把需求、设计、实现、验证和交付接成可追踪的开发流程。

## 项目入口

- 启动、命令用法和 MCP 配置见 [README.md](README.md)。
- 执行检查前读 [scripts/index.md](scripts/index.md)。测试命令、加载诊断及运行条件统一在该索引维护。
- 项目适用的交付阶段（`supported_phases`）、t-tools 工程指南与协议映射见 [.agents/t-tools.json](.agents/t-tools.json)（不复制插件正文；本机源路径与 `models` 配置在 gitignored 的 `.agents/t-tools-source.json` 或环境变量中解析）。

## 开发准则

1. 动手前核对项目代码、配置和现有证据，说明影响方案的假设。遇到会改变范围、公共接口或权限的未决问题，先取得用户裁决。
2. 选择能满足目标的最小实现。现有入口、协议或脚本能解决问题时优先复用，新增抽象须对应实际需求。
3. 把变更集中在本次目标涉及的文件，沿用现有命名和结构。注释用于说明约束或取舍。
4. 发现规则或产物冲突时，指出各自来源，并核查当前项目和选定 t-tools 源的适用契约。
5. 验证用户可观察的行为。涉及命令入口、阶段门禁、人工问答或恢复时，通过真实 Pi 入口覆盖受影响路径。记录实际执行结果和待验证项。
6. 在重要阶段记录已完成内容、验证证据和下一步。中断后先核对已有产物及状态，再从有效检查点继续。

## Pi 扩展与工作流约束

- `/t-tool` 用于执行单个 skill，`/workflow` 用于推进已授权的阶段，`/finish` 用于对当前工作树变更一次性跑无状态质量收尾链（`t-simplify` → `t-review --fix` → `t-push`，三阶段各自独立会话，阻塞/中断/未作答即终止整链，重跑从头开始，与 `/workflow` 双向互斥，评审范围 `.ai/` 除外无变更时拒绝启动）。一次工作流的 skill、阶段协议、角色规范和校验脚本都从同一份 t-tools 源解析；目标项目存在 `.agents/t-tools.json` 时按 `protocols/project-routing-contract.md` 校验并注入适用指南、协议与本地覆写/追加（`custom.protocols.overrides` 禁止）。
- 用项目已有配置和 Codemode 发现 MCP 工具。所需能力不可用时，保留阶段状态并指出缺少的能力。
- 推进阶段以 t-tools 的实际产物和证据为准。各阶段使用独立 Pi 上下文，通过磁盘产物交接。需要人工裁决时保留待答状态；运行期间输入的文本作为追加指引注入当前阶段会话（下一回合边界生效，无活跃会话时排队给下一阶段），阶段消化后重新过门禁。推进位置和问题随原 Pi 会话恢复，项目阶段状态仍由 t-tools 管理。会话内无运行记录时，`/workflow <task-id>` 依据 `.ai/` 已有产物推断阶段并接管（最深到设计，文件存在性判定，权威校验留给阶段门禁），goal 缺省从产物标题推导。
- 阶段会话与只读子会话的模型从目标项目 `.agents/t-tools-source.json` 的 `models` 段解析，引用格式为 `provider/id[:thinking]`，顺序为角色、所在阶段、`default`，均未配置时继承当前 Pi 会话的模型。`/workflow` 与 `/finish` 启动时校验键名与模型可用性，不合法则不启动。
- 实现和测试由对应阶段的会话执行，独立验收会话只读核查原始证据。项目的 `supported_phases` 必须由目标项目 `.agents/t-tools.json` 声明（无插件默认阶段集，缺失时阻断 `/workflow`），角色映射按 `protocols/task-phase-execution.md` 的阶段类别规则解析（`ux-walkthrough` 用 `ux-accept`，`web-demo` 用 `web-demo-accept`，实现阶段与其他自定义 `*-demo` 用 `project-accept`），并由设计阶段门禁确认本次适用阶段。`/workflow` 在每个实现阶段验收后各自依次运行 `t-simplify`、`t-review --fix`（读取前序 `t-simplify` 报告）和 `t-push`，远端确认推送后再进入下一个适用阶段；`ux-walkthrough` 验收后直接进入下一阶段（不改源码，跳过 `t-simplify`/`t-review`/`t-push`）；Demo 阶段验收后跳过 `t-review`，仅运行 `t-simplify` 和 `t-push`。正式文档发布仍由用户单独触发。
