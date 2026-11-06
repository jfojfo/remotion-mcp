# F22 — 启动与使用说明：文档操作验收

验收环境：**干净的 Mac**（没有 `.remotion-mcp/`，没有全局 Remotion）+ Linux Agent + 实际共享目录。
执行人只按 [`README.md`](../../README.md) 操作；任何需要文档之外知识的步骤都记为失败并修订文档。
完成后把结果写入 `docs/verification/<run-id>/`（`feature-results.json` 中 `featureId: "F22"`），状态只用 `not_run/passed/failed/blocked`。

## A. 文档内容检查

| # | 检查项 | 结果 |
| --- | --- | --- |
| A1 | 运行要求写明 macOS、Node ≥ 22、npm、网络需求，及工程须有 `package-lock.json` 和一致的 `@remotion/*` 版本 | |
| A2 | 明确全局 Remotion 非必需，依赖安装发生在 Mac 的私有工作副本 | |
| A3 | 说明安装目录布局（启动器、`config.json`、`token`、`app/`、`.remotion-mcp/` 的 `cache/`、`data/`），并要求其不在共享根、不被共享/同步、祖先无 `node_modules` | |
| A4 | 配置示例（`docs/config.example.json`）可直接使用；令牌示例为占位值，令牌文件要求 `chmod 600` | |
| A5 | 远程网络入口（私有网络或 TLS 入口）有说明，未建议公网暴露 | |
| A6 | Mac 前台启动、launchd 后台启动/状态/重启/停止命令完整，plist 的 `ProgramArguments` 指向安装目录的启动器 | |
| A7 | Linux 端挂载要求和 MCP Client 配置示例（含 Authorization 头占位值） | |
| A8 | 8 个工具的用途和一次完整制作的调用示例 | |
| A9 | 故障定位表覆盖认证、路径、锁文件、安装失败原因、版本不一致、未就绪、忙碌、浏览器、打包、素材、超时、输出冲突、中断 | |
| A10 | 清理说明：范围、结果状态、`PROJECT_BUSY`、清理后需重新准备、旧任务仍可查询 | |
| A11 | 明确服务重启不自动续跑任务 | |
| A12 | 文档中的路径不含作者 Home（只用 `~/...`、`/Users/YOUR_USER`、`<mac-host>` 等占位） | |

A12 可用 `grep -rn "/Users/[a-z]" README.md docs/*.json docs/launchd | grep -v YOUR_USER` 辅助检查（应无输出）。

## B. 按文档部署并完成一次制作

| # | 操作（按 README 章节） | 预期 | 结果 |
| --- | --- | --- | --- |
| B1 | §2 安装：`npm ci && npm run package -- --out=~/work/tools/remotion-mcp`，`~/work/tools/remotion-mcp/remotion-mcp --version` | 输出版本号；安装目录只有 `app/`、启动器和 `config.example.json` | |
| B2 | §4 在安装目录创建 `token`、`config.json`（监听 `127.0.0.1:9005`） | 文件权限 600 | |
| B3 | §5.2 用 launchd 启动，在 Mac 检查健康状态 | `curl http://127.0.0.1:9005/healthz` 返回 `{"ok":true}`；`.remotion-mcp/` 只出现在安装目录 | |
| B4 | §6 Linux 挂载共享目录，按 §4.3 建立 SSH 隧道或使用 TLS 入口，并配置 MCP Client | 隧道客户端地址 `http://127.0.0.1:9005/mcp`；工具列表含 8 个工具；错误令牌返回 401 | |
| B5 | Linux 运行 `npm run test:e2e`（F21） | F21 `passed`；`get_server_info` 报告 `darwin` 与实际 CPU 架构 | |
| B6 | §9 调用 `cleanup_project` 后重新 `prepare_project` 并渲染 | `cleaned` → 再次成功；`out/` 成品仍在且摘要不变 | |
| B7 | §5.2 `launchctl bootout` 停止，再 `bootstrap` | 旧任务可查询；停止前运行中的任务为 `interrupted` | |
| B8 | 制造一次错误（如删除锁文件后 `prepare_project`），按 §8 定位 | 按表格能找到原因与处理方式 | |

## C. 结论

- 状态：`not_run`
- 执行人 / 日期：
- Mac（型号、macOS 版本、架构）：
- 共享目录类型（两端）：
- 文档修订：
