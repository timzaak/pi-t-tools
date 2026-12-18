# Pi t-tools

[English](README.md)

这个 Pi 扩展把 [t-tools](https://github.com/timzaak/web-dev-skills) 接入 Pi 会话。给出任务 ID 和开发目标，工作流把任务从需求带到交付：按需预研、PRD、技术设计、分阶段实现、独立验收，最后推送到当前分支已配置的上游。skill、阶段协议、角色规范和校验脚本都从本机同一份 t-tools 源解析。扩展把 skill 路径、源码根目录和原始参数交给当前 Pi 会话，阶段规则与状态由 t-tools 管理。

## 你能做什么

日常工作从三个入口进入。

`/workflow` 端到端推进一个任务。各阶段（立项、按需预研、PRD、设计，以及设计门禁确认的交付阶段）在独立 Pi 上下文中执行，通过 `.ai/` 里的磁盘产物交接，长任务不会撑大单个会话，中断后进度也保留着：

```text
/workflow csv-export 给报表列表增加 CSV 导出，沿用当前筛选条件
```

阶段需要人工裁决时，问题出现在原 Pi 会话的选择菜单或文本框里，未作答会一直保留。运行期间直接输入的文本不会开启新对话轮次，而是作为追加指引注入正在运行的阶段会话，在下一回合边界生效，阶段消化后需重新过门禁。用 `/workflow csv-export --pause` 暂停；之后重新打开原会话，运行 `/workflow csv-export` 就能恢复待答问题或当前阶段。前置阶段在 Pi 之外（`/t-tool` 或其它 agent）完成时按产物接管而不是重跑：不带目标运行 `/workflow csv-export` 会从该任务的 `.ai/` 产物推断当前阶段继续，只有磁盘上没有任何决策、PRD 或设计产物时才必须提供目标。

实现和测试由对应阶段完成，验收交给独立的只读会话，只读核查原始证据而不是重做一遍。每个实现阶段通过验收后，工作流依次运行 `t-simplify`、`t-review --fix` 和 `t-push`，推送到已配置的上游后再进入下一个适用阶段（如下一个实现阶段或 `web-demo`）。每个 Demo 阶段跳过 `t-review`，只运行 `t-simplify` 和 `t-push`。

`/t-tool` 在当前会话调用配置源里的单个 skill 并透传原始参数，无参数时列出全部可用 skill：

```text
/t-tool t-how
/t-tool t-decision sample-feature
```

自己完成规划和编码后，`/finish` 只对当前工作树变更跑质量收尾链：依次在各自独立会话执行 `t-simplify`、`t-review --fix`（读取前序 `t-simplify` 报告）和 `t-push`（远端确认推送）。交互与工作流的质量阶段一致：人工裁决出现在原会话，运行中输入的文本注入正在运行的阶段，评审角色派发给只读子会话。收尾链按设计不保留状态：阻塞、中断或问题未作答都会终止整链并提示，下一次 `/finish` 从 `t-simplify` 重新开始。评审范围（`.ai/` 之外）没有变更时拒绝启动；`/workflow` 与 `/finish` 运行期间互相拒绝：

```text
/finish
```

各阶段可以使用不同模型，按阶段和角色配置，见[按阶段选择模型](#按阶段选择模型)。Context7、Figma、Chrome DevTools 等 MCP 能力由 Codemode 在运行时发现。

## 快速开始

### 使用前提

- Node.js 22.19 或更高版本。
- Pi 1.8.0 或更高版本。
- 本机一份 t-tools checkout 作为源码，见[配置 t-tools 源](#配置-t-tools-源)。
- 按需配置的 MCP 服务，见[MCP 接入](#mcp-接入)。

### 在本仓库体验

在仓库根目录运行：

```powershell
npm ci --ignore-scripts
npm exec -- pi --approve
```

`--approve` 让 Pi 在本次启动中加载项目的 `.pi/settings.json` 和 `.pi/mcp.json`。项目以 `codemode.mode: "only"` 运行，模型通过内置 Codemode 调用工具。Pi 的模型登录使用 `/login`，MCP 授权使用 `/mcp`。

### 在其他项目使用

从目标项目根目录运行 `pi install <本扩展包的绝对路径> --local`，按需合并本项目的 Codemode 设置和 MCP 配置，再配置 t-tools 源。

## 配置

### 配置 t-tools 源

还没有 checkout 时，先把仓库克隆到一个长期稳定的路径——它是所有 skill、协议和脚本的唯一来源：

```text
git clone git@github.com:timzaak/web-dev-skills.git ~/code/web-dev-skills
```

路径要保持稳定：它承担 `${CLAUDE_PLUGIN_ROOT}` 的角色，所有资源引用都从它解析。没有扩展机制的 agent 按 [use-in-other-agents.md](https://github.com/timzaak/web-dev-skills/blob/main/human/use-in-other-agents.md) 手工建 dispatcher 接入同一份 checkout；本 Pi 扩展原生注册 `/t-tool` 与 `/workflow` 并自行解析源码路径，不需要 dispatcher skill。

从目标项目的根目录启动 Pi。扩展按 `CLAUDE_PLUGIN_ROOT`、`T_TOOLS_ROOT`、目标项目根目录的 `.agents/t-tools-source.json` 顺序查找源码。新机器可把 `T_TOOLS_ROOT` 设为本机 t-tools checkout 的绝对路径，也可以用 `t-init` 生成 `.agents/t-tools.json`（提交进 Git 的团队共享项目映射配置，声明 `supported_phases`、guides/protocols 映射以及 `custom.guides.overrides`、`custom.guides.append` 与 `custom.protocols.append`）和 `.agents/t-tools-source.json`（本机源码路径，已 gitignore）。目标项目存在 `.agents/t-tools.json` 时，`/t-tool`、`/workflow` 与 `/finish` 会按 `protocols/project-routing-contract.md` 校验配置（拒绝禁止的 `custom.protocols.overrides` 或缺失路径）并把解析后的映射和本地覆写注入 skill、阶段和只读子会话提示词；文件不存在时，`/t-tool` 与 `/finish` 回退到 `${CLAUDE_PLUGIN_ROOT}` 默认引用，而 `/workflow` 必须读取 `.agents/t-tools.json` 的 `supported_phases`，缺失时会停止并提示先运行 `t-init`。`.agents/t-tools-source.json` 的 `models` 段可为工作流各阶段指定模型，见[按阶段选择模型](#按阶段选择模型)。

### MCP 接入

服务器按 [t-tools README](https://github.com/timzaak/web-dev-skills) 的工具要求配置在 `.pi/mcp.json`。该文件含密钥，已 gitignore；首次使用复制 [`.pi/mcp.json.example`](.pi/mcp.json.example) 并填入密钥。进入 Pi 后打开 `/mcp` 查看连接状态并授权。

| MCP | 启用和验证 |
| --- | --- |
| Context7 | 使用标准远程端点。让 Codemode 先调用 `resolve_library_id`，再用返回的库 ID 调用 `query_docs`。如果需要使用账号额度，可以按官方文档切换到 OAuth 端点或用环境变量配置 API key。 |
| 智谱 Web Search | 使用 Coding Plan 的联网搜索 MCP，额度走套餐积分。服务器名为 `web-search`，`Authorization` 的 `Bearer` 密钥直接写在本地 `.pi/mcp.json`（该文件不入库，从 example 复制后填入）。先 `describeNamespace("mcp__web-search")` 查工具，再调用 `web_search_prime`，可用 `search_recency_filter` 和 `search_domain_filter` 收窄范围。密钥无法解析时 Pi 会拒绝连接该服务器。 |
| Figma | 在 `/mcp` 里选择 `figma` 并授权。用一个你有权限的节点验证 `get_metadata`。素材工作流还依赖远程工具 `download_assets`。Figma 对客户端和账号有接入限制，以实际授权结果为准。 |
| Chrome DevTools | 默认启用。连接后调用 `list_pages` 验证，不需要时在 `/mcp` 中停用。它启动独立的无头 Chrome，需要本机安装 Chrome。 |

Figma 使用官方远程 OAuth 端点，授权信息由 Pi 保存在本机。服务器连接后，可在 Codemode 用 `describeNamespace("mcp__context7")`、`describeNamespace("mcp__figma")` 或 `searchTools()` 查到工具和参数。Codemode 的 JavaScript 调用名会把连字符转换为下划线，例如 `tools.mcp__context7__resolve_library_id(...)`。

Figma 素材转换所需的 `ffmpeg`、`ffprobe`、`svgo` 和 `kyz` 由 t-tools 的素材指南配置。详见 [Pi MCP 文档](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md)、[Context7 接入文档](https://context7.com/docs/resources/all-clients) 和 [Figma 远程接入文档](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/)。

### 按阶段选择模型

不同阶段可以使用不同的模型。在目标项目的 `.agents/t-tools-source.json` 中与 `root` 并列写入 `models` 段：

```json
{
  "root": "/Users/you/code/web-dev-skills",
  "models": {
    "default": "anthropic/claude-sonnet-4-5",
    "stages": {
      "decision": "openai/gpt-5:low",
      "design": "anthropic/claude-opus-4-6:high",
      "implementation": "anthropic/claude-sonnet-4-5:high",
      "review": "anthropic/claude-opus-4-6",
      "push": "anthropic/claude-haiku-4-5"
    },
    "roles": {
      "accept": "anthropic/claude-opus-4-6",
      "review-verifier": "anthropic/claude-opus-4-6"
    }
  }
}
```

模型引用使用 Pi 的 `provider/id` 格式，必须带 provider 前缀，可追加 `:thinking` 指定思考等级（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）。可用模型以 Pi 中已登录或已配置凭据的为准，用 `/model` 查看列表。未写 `:thinking` 时沿用当前会话的思考等级。

- `stages` 的键：`decision`、`research`、`prd`、`design`、`simplify`、`review`、`push`，以及目标项目 `.agents/t-tools.json` 的 `supported_phases` 声明的交付阶段 id（如 `backend`、`frontend`、`implementation`、`pi`、`web-demo`）。其中 `simplify`、`review`、`push` 三个键同样配置 `/finish` 收尾链。
- `roles` 的键：`design`（模块设计起草）、`accept`（独立验收）、`simplify-reviewer`、`review-finder`、`review-verifier`，对应各阶段派发的只读子会话。三个评审角色对 `/workflow` 和 `/finish` 同样适用。
- 解析顺序：`roles` 中该角色的配置，其次所在阶段在 `stages` 中的配置，再次 `default`，都没有时继承当前 Pi 会话的模型。

`/workflow` 与 `/finish` 启动时会校验键名和每个模型是否可用，不合法时报告具体错误且不启动任何阶段；状态栏会显示当前阶段实际使用的模型。即使 `root` 来自环境变量，`models` 仍从该文件读取。该文件按机器生效且已被 Git 忽略，由 `t-init` 写入；`t-init` 重跑只更新 `root` 与 `revision`，保留 `models` 段。

## 工作流细节

在启用了 Codemode 的 Pi 会话里给出任务 ID 和开发目标。目标只有全新任务才必须提供：会话内没有已保存的运行记录时，`/workflow <task-id>` 从该任务的决策、PRD 或设计产物接管，从推断出的阶段开始（decision、research、PRD 或 design，最深到设计），goal 缺省取产物标题。扩展从目标项目 `.agents/t-tools.json` 读取 `supported_phases`，按 `protocols/task-phase-execution.md` 的阶段类别规则解析验收角色，并在实现阶段与 Demo 阶段验收后自动提交并推送到当前分支已经配置的上游。推送使用目标项目的本地 CI。

Pi 为立项、按需预研、PRD、技术设计、各交付阶段创建独立上下文，通过 `.ai/` 中的产物交接。设计阶段会在门禁中确认本次适用的交付阶段顺序（如 `implementation -> web-demo`，或仅做扩展包交付时的 `pi`）。需要人工裁决时，在原 Pi 会话的选择菜单或文本框里回答；工作流运行期间输入的文本作为指引注入当前阶段会话（无活跃阶段会话时排队给下一阶段）。模块设计、验收和代码审查可以派发给另外的只读子会话。

每个实现阶段完成实现、测试和独立验收后，各自依次运行 `t-simplify`、`t-review --fix`（读取前序 `t-simplify` 报告）和 `t-push`。远端确认提交后，按设计继续下一个适用阶段（下一个实现阶段或 `web-demo` 等 Demo 阶段）。Demo 阶段完成独立验收后，跳过 `t-review`，只运行 `t-simplify` 和自动执行 `t-push`。目标项目应在 Git 中忽略本地 `.ai/` 草稿和证据。正式 PRD 发布通过下方入口单独触发。

运行期间输入文本会把指引推入正在运行的阶段，而不是开启独立对话轮次；按 Esc 或运行 `/workflow <task-id> --pause` 可暂停。取消、退出或遇到阻塞后，重新打开原 Pi 会话运行 `/workflow <task-id>`，恢复待答问题或当前阶段。推送失败时保留 t-push 的恢复记录，重试使用同一次推送会话。

## 手动调用阶段

```text
/t-tool
/t-tool t-how
/t-tool t-decision sample-feature
/t-tool t-prd sample-feature
/t-tool t-design sample-feature
/t-tool t-super-run sample-feature --phase implementation
/t-tool t-prd-publish sample-feature
```

这些命令对应同一功能的各个阶段。按阶段检查输入、处理发现的问题，并保留 `.ai/` 中的工作流状态和验证证据。需要逐项审阅计划时，可选用 `t-task` 和 `t-run`。提交推送对应 `t-push`，需要先设置目标分支的远端跟踪。

无参数的 `/t-tool` 会列出可用 skill。

## 开发

本节面向修改本扩展的开发者。开发依赖锁定 Pi 1.8.0。类型检查、隔离加载诊断（`npm run smoke:pi`）、Pi RPC 与工作流测试、本地 CI、项目映射校验和包内容检查的命令、前置条件和清理边界统一维护在 [scripts/index.md](scripts/index.md)，执行检查前先读该索引。
