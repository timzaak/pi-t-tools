# Pi 扩展工程与验收基线

本项目（`pi-t-tools`）是基于 Pi Coding Agent 的 TypeScript 扩展包，交付阶段在 `.agents/t-tools.json` 中声明为 `pi`（属实现阶段，由通用 `project-dev` / `project-test` / `project-accept` 角色执行）。本文档沉淀本项目专属的 Pi 扩展开发、验证与验收约束；跨阶段契约与公共验收判定以 `${CLAUDE_PLUGIN_ROOT}/protocols/` 为准。

## 技术基线与清单

- 运行基线为 Node.js 22.19+、TypeScript 5.9 与 Pi 1.8.0（见 `package.json`）；Pi 通过 jiti 直接加载 `extensions/*.ts`，不引入独立构建产物。
- Host 包（`@earendil-works/pi-coding-agent`、`typebox` 等）仅在 `peerDependencies` 声明 `"*"`，不进入 `dependencies`；开发与测试依赖放 `devDependencies`。
- 包入口通过 `package.json` 的 `pi.extensions` 声明（当前为 `["./extensions/t-tool.ts"]`），`files` 仅发布必要运行时目录，`keywords` 含 `pi-package`。
- 安装与检查禁止触发第三方生命周期脚本（使用 `npm ci --ignore-scripts`、`npm pack --dry-run --ignore-scripts`）。

## 扩展工厂、生命周期与事件

- 默认导出 `(pi: ExtensionAPI) => void | Promise<void>`；不在工厂阶段启动后台进程、socket、watcher 或长驻定时器，延迟到实际命令/工具执行并确保幂等清理。
- `/new`、`/resume`、`/fork`、`/reload` 会销毁并重建扩展实例；不要跨会话复用旧 `ctx` 或缓存失效的 `sessionManager`。
- “会话已停止”语义以 `agent_settled` 为准（而非 `agent_end`）；拦截事件或流式输入时避免慢操作，守卫条件清晰以防死循环。
- 工作流子会话以 `noExtensions: true` 隔离创建，仅注入 Codemode、MCP 与当前阶段工具。**自举开发注意**：用 Pi 在本仓库内跑 `/workflow` 修改 `extensions/*.ts` 时，当前运行中的 `/workflow` 进程使用的是启动时加载的旧代码，改动验证必须通过子进程测试（`npm run smoke:pi`、`npm test`），体验新行为需在流程结束后 `/reload` 或重启 Pi。

## 工具、状态与 UI 边界

- 共享可变内存态或依赖严格顺序的扩展工具必须设 `executionMode: "sequential"`；涉及磁盘读改写时避免并发竞态。
- 外部命令统一通过 `pi.exec(command, args, { cwd, signal, timeout, maxBuffer })` 调用，无 shell 拼接，透传取消信号，并对输出做合理截断。
- 持久工作流状态通过 `pi.appendEntry(customType, data)` 写入会话，恢复时从 `ctx.sessionManager.getBranch()` 反向读取当前分支，不读取废弃分支历史；子会话用量通过 `pi.appendUsage(...)` 汇总到父会话。
- 对话类 UI（`select`、`input`）与状态通知前核对 `ctx.hasUI`；终端输入钩子仅在交互模式下生效，避免在无 UI / RPC 模式下依赖交互返回值。
- 不静默放宽或绕过 project trust，不改写用户级 `.pi/mcp.json` 或 `settings.json`。

## 测试、验证与验收核查

本项目测试使用 Node 内置测试运行器（`node --test`）与真实 Pi RPC/隔离加载，具体命令与清理边界见 `scripts/index.md`：

| 检查项 | 命令 | 适用场景 |
| --- | --- | --- |
| 类型检查 | `npm run type-check` | 所有 `.ts` / `tsconfig.json` / 依赖变更 |
| 隔离加载诊断 | `npm run smoke:pi` | 扩展入口、`package.json` 清单或资源加载变更 |
| 单元与 Pi RPC 测试 | `npm test` | 扩展逻辑、阶段门禁、项目配置路由或工作流行为变更 |
| 本地 CI（`t-push` 入口） | `uv run scripts/ci.py` | 提交推送前（转发至 `npm run check`） |
| 项目映射配置校验 | `uv run <t-tools-root>/scripts/resolve-project-config.py --project . --check` | `.agents/t-tools.json` 或本地文档路径变更 |

只读验收重点核对：
1. 设计与实现、公共命令/工具契约、阶段门禁和错误路径的一致性；
2. 类型检查、隔离加载诊断（无加载错误与告警）及受影响测试的真实退出码与原始输出证据；
3. 生命周期清理、顺序执行/取消信号透传、无 UI 守卫与子会话用量/状态持久化；
4. 包清单、`peerDependencies` 与注释契约符合要求。
