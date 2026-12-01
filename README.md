# Pi t-tools

在 Pi 里用 `/t-tool` 调用本地 t-tools 仓库的工作流。扩展把 skill 路径、源码根目录和原始参数交给当前 Pi 会话，阶段规则与状态由 t-tools 管理。

## 启动

在本项目根目录运行以下命令。需要 Node.js 22.19 或更高版本，开发依赖锁定 Pi 1.7.0。

```powershell
npm ci --ignore-scripts
npm exec -- pi --approve
```

`--approve` 让 Pi 在本次启动中加载项目的 `.pi/settings.json` 和 `.pi/mcp.json`。项目以 `codemode.mode: "only"` 运行，模型通过内置 Codemode 调用工具。Pi 的模型登录使用 `/login`，MCP 授权使用 `/mcp`。

扩展按 `CLAUDE_PLUGIN_ROOT`、`T_TOOLS_ROOT`、目标项目根目录的 `.agents/t-tools-source.json` 顺序查找源码。新机器可把 `T_TOOLS_ROOT` 设为本机 t-tools checkout 的绝对路径，也可以用 `t-init` 记录本机路径。请从目标项目的根目录启动 Pi。

在另一个项目中使用时，从目标项目根目录运行 `pi install <本扩展包的绝对路径> --local`，再按需合并本项目的 Codemode 设置和 MCP 配置，并配置 t-tools 源。

## MCP 接入

服务器按 [t-tools README](https://github.com/timzaak/web-dev-skills) 的工具要求配置在 [`.pi/mcp.json`](.pi/mcp.json)。进入 Pi 后打开 `/mcp` 查看连接状态并授权。

| MCP | 启用和验证 |
| --- | --- |
| Context7 | 使用标准远程端点。让 Codemode 先调用 `resolve_library_id`，再用返回的库 ID 调用 `query_docs`。如果需要使用账号额度，可以按官方文档切换到 OAuth 端点或用环境变量配置 API key。 |
| Figma | 在 `/mcp` 里选择 `figma` 并授权。用一个你有权限的节点验证 `get_metadata`。素材工作流还依赖远程工具 `download_assets`。Figma 对客户端和账号有接入限制，以实际授权结果为准。 |
| Chrome DevTools | 默认关闭。需要浏览器检查时，在 `/mcp` 中启用 `chrome-devtools`，再调用 `list_pages`。它启动独立的无头 Chrome，需要本机安装 Chrome。 |

Figma 使用官方远程 OAuth 端点，授权信息由 Pi 保存在本机。服务器连接后，可在 Codemode 用 `describeNamespace("mcp__context7")`、`describeNamespace("mcp__figma")` 或 `searchTools()` 查到工具和参数。Codemode 的 JavaScript 调用名会把连字符转换为下划线，例如 `tools.mcp__context7__resolve_library_id(...)`。

Figma 素材转换所需的 `ffmpeg`、`ffprobe`、`svgo` 和 `kyz` 由 t-tools 的素材指南配置。详见 [Pi MCP 文档](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/mcp.md)、[Context7 接入文档](https://context7.com/docs/resources/all-clients) 和 [Figma 远程接入文档](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/)。

## 运行工作流

在启用了 Codemode 的 Pi 会话里给出任务 ID 和开发目标。运行此命令会在实现验收后自动提交，并推送到当前分支已经配置的上游。推送使用目标项目的本地 CI。

```text
/workflow csv-export 给报表列表增加 CSV 导出，沿用当前筛选条件
```

Pi 为立项、按需预研、PRD、技术设计、实现等各阶段创建独立上下文，通过 `.ai/` 中的产物交接。需要人工裁决时，在原 Pi 会话的选择菜单或文本框里回答。模块设计、验收和代码审查可以派发给另外的只读子会话。

实现、测试和独立验收完成后，依次运行 `t-simplify`、`t-review --fix` 和 `t-push`。如果验收后代码有变动，补跑受影响的验证并重新独立验收。远端确认提交后，按设计继续下一适用阶段，例如 Web Demo。目标项目应在 Git 中忽略本地 `.ai/` 草稿和证据。正式 PRD 发布通过下方入口单独触发。

运行 `/workflow csv-export --pause` 可暂停。取消、退出或遇到阻塞后，重新打开原 Pi 会话运行 `/workflow csv-export`，恢复待答问题或当前阶段。推送失败时保留 t-push 的恢复记录，重试使用同一次推送会话。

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

本地检查入口见 [scripts/index.md](scripts/index.md) 。
