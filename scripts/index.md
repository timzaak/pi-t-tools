# 项目运行入口

所有命令均在仓库根目录执行。安装与测试使用 Node.js 22.19 或更高版本和 npm（开发依赖锁定 `@earendil-works/pi-coding-agent` `1.8.0`）。本地 CI 与配置校验需要 `uv`。资源根为仓库根目录（`package.json` 的 `pi.extensions`）。

| 用途 | 命令 | cwd | 前置条件 | 结果位置 | 清理边界 |
| --- | --- | --- | --- | --- | --- |
| 安装开发依赖 | `npm ci --ignore-scripts` | 仓库根目录 | Node.js >= 22.19、npm | `node_modules/` | 可重新安装 |
| 启动 Pi | `npm exec -- pi --approve` | 仓库根目录 | 已安装依赖，t-tools 源已配置 | Pi 终端 | 会话由 Pi 管理 |
| 类型检查 | `npm run type-check` | 仓库根目录 | 已安装依赖 | 标准输出 | 无生成文件 |
| Pi 隔离加载诊断 | `npm run smoke:pi` | 仓库根目录 | 已安装依赖 | 标准输出 JSON | 退出时清理临时 cwd/agentDir；仅验证资源发现与加载，`modelCalls`/`sessionLifecycle` 为 `not_verified` |
| Pi RPC、工作流与 /finish 收尾链测试 | `npm test` | 仓库根目录 | 已安装依赖，Git、`uv` 和本机 Python | 标准输出 | 测试退出时清理独立配置、工作目录和临时 Git 远端 |
| 本地 CI | `uv run scripts/ci.py` | 仓库根目录 | 已安装依赖，`uv` | 标准输出与进程退出码 | 与类型检查、测试一致 |
| 校验项目映射配置 | `uv run <t-tools-root>/scripts/resolve-project-config.py --project . --check` | 仓库根目录 | 已配置 t-tools 源与 `.agents/t-tools.json`，`uv` | 标准输出 JSON | 只读无写入 |
| 检查包内容 | `npm pack --dry-run --ignore-scripts` | 仓库根目录 | Node.js、npm | 标准输出 | 无 tarball |

Pi 按包清单直接加载 TypeScript 扩展。`t-push` 对本仓库的代码/配置变更统一执行本地 `scripts/ci.py`（转发至 `npm run check`）；工作流推送使用目标分支的 Git 上游，工作流测试使用临时本地远端。
