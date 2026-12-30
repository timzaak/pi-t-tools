# Pi t-tools

[English](README.md)

这个 Pi 扩展把 [t-tools](https://github.com/timzaak/web-dev-skills) 接入 Pi 会话。给出任务 ID 和开发目标，工作流把任务从需求一路带到交付，并推送到当前分支已配置的上游。

## 为什么用它

- **一条命令从目标到交付。** `/workflow csv-export 给报表列表增加 CSV 导出` 依次完成按需预研、PRD、技术设计、分阶段实现、独立验收和推送，全程不需要盯守。
- **每个阶段都在独立 Pi 上下文中执行。** 各阶段通过 `.ai/` 里的磁盘产物交接，长任务不会撑大单个会话，中断后进度也保留：重新打开会话，`/workflow csv-export` 恢复待答问题或当前阶段。在 Pi 之外（`/t-tool` 或其它 agent）完成的阶段按产物接管，不会重跑。
- **按阶段执行。** `/workflow` 调用 `t-run`，沿用 `.ai/super-run/` 恢复进度。交互式 Demo 须先通过 `ux-walkthrough`（AI 开浏览器 UX 验收）。单独运行可用 `/t-tool t-run csv-export --phase web-demo`。
- **验收只核查原始证据。** 实现和测试由对应阶段完成，独立只读会话核查原始证据而不是重做一遍。每个实现阶段通过验收后，工作流依次运行 `t-simplify`、`t-review --fix` 和 `t-push`，再进入下一个适用阶段；Demo 阶段跳过 `t-review`。
- **人工裁决不缺位。** 需要人拍板的问题出现在原 Pi 会话里，未作答会一直保留；运行期间输入的文本作为追加指引注入正在运行的阶段。
- **一个岗位一个模型。** 各阶段、各角色可以配置不同模型——草稿用便宜的，评审用强的，见[按阶段选择模型](#按阶段选择模型)。
- **唯一事实源。** skill、阶段协议、角色规范和校验脚本都从本机同一份 t-tools 源解析，目标项目的 `.agents/t-tools.json` 声明交付阶段和 guides/protocols 映射。
- **MCP 按需接入。** Context7、Figma、Chrome DevTools、联网搜索等 MCP 能力由 Codemode 在运行时发现。
- **代码自己写的？** `/finish` 只对当前工作树变更跑质量收尾链（`t-simplify` → `t-review --fix` → `t-push`），同样的独立会话与交互模型。
- **单个 skill 随取随用。** `/t-tool <skill> [args...]` 透传原始参数调用任意 t-tools skill，无参数时列出全部。每个 skill 的具体用法见 [t-tools README](https://github.com/timzaak/web-dev-skills)。

## 快速开始

### 使用前提

- Node.js 22.19 或更高版本。
- Pi 1.8.0 或更高版本。
- 本机一份 t-tools checkout 作为源码，见[配置 t-tools 源](#配置-t-tools-源)。
- 按需配置的 MCP 服务，见[MCP 接入](#mcp-接入)。

### 在本仓库体验

在仓库根目录运行：

```bash
npm ci --ignore-scripts
npm exec -- pi --approve
```

`--approve` 让 Pi 在本次启动中加载项目的 `.pi/settings.json` 和 `.pi/mcp.json`。项目以 `codemode.mode: "only"` 运行，模型通过内置 Codemode 调用工具。Pi 的模型登录使用 `/login`，MCP 授权使用 `/mcp`。然后直接开一个任务：

```text
/workflow sample-feature 给报表列表增加 CSV 导出，沿用当前筛选条件
```

### 在其他项目使用

从目标项目根目录运行 `pi install <本扩展包的绝对路径> --local`，按需合并本项目的 Codemode 设置和 MCP 配置，再配置 t-tools 源。

### 配置 t-tools 源

还没有 checkout 时，先把仓库克隆到一个长期稳定的路径——它是所有 skill、协议和脚本的唯一来源，并承担 `${CLAUDE_PLUGIN_ROOT}` 的角色：

```text
git clone git@github.com:timzaak/web-dev-skills.git ~/code/web-dev-skills
```

从目标项目的根目录启动 Pi。扩展按 `CLAUDE_PLUGIN_ROOT`、`T_TOOLS_ROOT`、目标项目根目录的 `.agents/t-tools-source.json` 顺序解析源码。`t-init` 负责生成两个 `.agents/` 文件：`t-tools.json`（团队共享、提交进 Git，声明 `supported_phases` 和 guides/protocols 映射，`/workflow` 必须依赖它）和 `t-tools-source.json`（本机生效、已 gitignore，存放源码根目录和可选的 `models` 段）。

### MCP 接入

服务器按 [t-tools README](https://github.com/timzaak/web-dev-skills) 的工具要求配置在 `.pi/mcp.json`（项目级）或 `~/.pi/agent/mcp.json`（全局级，所有项目共用——推荐把 `context7`、`web-search` 放这里）。该文件含密钥，已 gitignore；首次使用复制 [`.pi/mcp.json.example`](.pi/mcp.json.example) 并填入密钥。进入 Pi 后打开 `/mcp` 查看连接状态并授权。

| MCP | 启用和验证 |
| --- | --- |
| Context7 | 使用标准远程端点。让 Codemode 先调用 `resolve_library_id`，再用返回的库 ID 调用 `query_docs`。如果需要使用账号额度，可以按官方文档切换到 OAuth 端点或用环境变量配置 API key。 |
| 智谱 Web Search | 使用 Coding Plan 的联网搜索 MCP，额度走套餐积分。服务器名为 `web-search`，`Authorization` 的 `Bearer` 密钥直接写在本地 `.pi/mcp.json`（该文件不入库，从 example 复制后填入）。先 `describeNamespace("mcp__web-search")` 查工具，再调用 `web_search_prime`，可用 `search_recency_filter` 和 `search_domain_filter` 收窄范围。密钥无法解析时 Pi 会拒绝连接该服务器。 |
| Figma | 在 `/mcp` 里选择 `figma` 并授权。用一个你有权限的节点验证 `get_metadata`。素材工作流还依赖远程工具 `download_assets`。Figma 对客户端和账号有接入限制，以实际授权结果为准。 |
| Chrome DevTools | 默认启用。连接后调用 `list_pages` 验证，不需要时在 `/mcp` 中停用。它启动独立的无头 Chrome，需要本机安装 Chrome。 |

服务器连接后，Codemode 用 `describeNamespace("mcp__context7")` 或 `searchTools()` 发现工具，JavaScript 调用名中连字符会转为下划线（如 `tools.mcp__context7__resolve_library_id(...)`）。Figma 远程 OAuth 的授权信息由 Pi 保存在本机。Figma 素材转换还需要 `ffmpeg`、`ffprobe`、`svgo` 和 `kyz`，由 t-tools 的素材指南配置。延伸阅读：[Pi MCP 文档](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md)、[Context7 接入文档](https://context7.com/docs/resources/all-clients) 和 [Figma 远程接入文档](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/)。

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

模型引用使用 Pi 的 `provider/id` 格式，必须带 provider 前缀，可追加 `:thinking`（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）指定思考等级。可用模型以 Pi 中已登录或已配置凭据的为准，用 `/model` 查看列表。未写 `:thinking` 时沿用当前会话的思考等级。

- `stages` 的键：`decision`、`research`、`prd`、`design`、`simplify`、`review`、`push`，以及目标项目 `.agents/t-tools.json` 的 `supported_phases` 声明的交付阶段 id（如 `backend`、`frontend`、`implementation`、`pi`、`web-demo`）。其中 `simplify`、`review`、`push` 三个键同样配置 `/finish` 收尾链。
- `roles` 的键：`design`（模块设计起草）、`accept`（独立验收）、`scout`（`tools.scout` 只读代码库搜索）、`simplify-reviewer`、`review-finder`、`review-verifier`，对应各阶段或 `/t-tool` 派发的只读子会话。
- 解析顺序：`roles` 中该角色的配置，其次所在阶段在 `stages` 中的配置，再次 `default`，都没有时继承当前 Pi 会话的模型。

`/workflow` 与 `/finish` 启动时会校验键名和每个模型是否可用，不合法时报告具体错误且不启动任何阶段；状态栏会显示当前阶段实际使用的模型。即使 `root` 来自环境变量，`models` 仍从该文件读取。该文件按机器生效且已被 Git 忽略，由 `t-init` 写入；重跑 `t-init` 只更新 `root` 与 `revision`，保留 `models` 段。

## 开发

本节面向修改本扩展的开发者。开发依赖锁定 Pi 1.8.0。类型检查、隔离加载诊断（`npm run smoke:pi`）、Pi RPC 与工作流测试、本地 CI、项目映射校验和包内容检查的命令、前置条件和清理边界统一维护在 [scripts/index.md](scripts/index.md)，执行检查前先读该索引。
