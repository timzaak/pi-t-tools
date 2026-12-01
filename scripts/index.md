# 项目运行入口

所有命令均在仓库根目录执行。安装检查使用 Node.js 22.19 或更高版本和 npm。本地 CI 包装需要 `uv`。

| 用途 | 命令 | cwd | 前置条件 | 结果位置 | 清理边界 |
| --- | --- | --- | --- | --- | --- |
| 安装开发依赖 | `npm ci --ignore-scripts` | 仓库根目录 | Node.js、npm | `node_modules/` | 可重新安装 |
| 启动 Pi | `npm exec -- pi --approve` | 仓库根目录 | 已安装依赖，t-tools 源已配置 | Pi 终端 | 会话由 Pi 管理 |
| 类型检查 | `npm run type-check` | 仓库根目录 | 已安装依赖 | 标准输出 | 无生成文件 |
| Pi RPC 与工作流测试 | `npm test` | 仓库根目录 | 已安装依赖，Git、`uv` 和本机 Python | 标准输出 | 测试退出时清理独立配置、工作目录和临时 Git 远端 |
| 本地 CI | `uv run scripts/ci.py` | 仓库根目录 | 已安装依赖，`uv` | 标准输出与进程退出码 | 与类型检查、测试一致 |
| 检查包内容 | `npm pack --dry-run --ignore-scripts` | 仓库根目录 | Node.js、npm | 标准输出 | 无 tarball |

Pi 按包清单直接加载 TypeScript 扩展。工作流推送使用目标分支的 Git 上游和本地 CI。工作流测试使用临时本地远端。
