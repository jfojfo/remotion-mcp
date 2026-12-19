# F22 — 启动与使用说明：文档操作验收

验收环境：**干净的服务端主机**（macOS 或 Linux；没有 `.remotion-mcp/`，没有全局 Remotion）+ 另一台客户端主机的 Agent + HTTP 工程上传和产物下载。
执行人只按 [`README.md`](../../README.md) 及其链接的 [`docs/guide.md`](../../docs/guide.md) 操作；任何需要文档之外知识的步骤都记为失败并修订文档。
完成后把结果写入 `docs/verification/<run-id>/`（`feature-results.json` 中 `featureId: "F22"`），状态只用 `not_run/passed/failed/blocked`。

## A. 文档内容检查

| # | 检查项 | 结果 |
| --- | --- | --- |
| A1 | 运行要求写明服务端系统（macOS 或 Linux）、Node ≥ 22、npm、网络需求，及工程须有 `package-lock.json` 和一致的 `@remotion/*` 版本 | |
| A2 | 明确全局 Remotion 非必需，依赖安装发生在服务端的私有工作副本 | |
| A3 | 说明安装目录布局（启动器、`config.json`、`token`、`app/`、`.remotion-mcp/` 的 `cache/`、`data/`），并要求其不在共享根、不被共享/同步、祖先无 `node_modules` | |
| A4 | 配置示例（`docs/config.example.json`）可直接使用；令牌示例为占位值，令牌文件要求 `chmod 600` | |
| A5 | 远程网络入口（私有网络或 TLS 入口）有说明，未建议公网暴露 | |
| A6 | 前台启动命令完整；macOS 的 launchd 后台启动/状态/重启/停止命令完整，Linux 写明用进程管理器运行启动器，plist 的 `ProgramArguments` 指向安装目录的启动器 | |
| A7 | Linux 端工程上传/成品下载示例不含凭据；MCP 与源码删除明确使用认证 | |
| A8 | 12 个工具及完整参数说明，含 frameRange、delivery、view、waitMs；fileTransfer 提供完整 HTTP 调用约定 | |
| A9 | 故障定位表覆盖认证、路径、锁文件、安装失败原因、版本不一致、未就绪、忙碌、浏览器、打包、素材、超时、输出冲突、中断 | |
| A10 | 清理说明：范围、结果状态、`PROJECT_BUSY`、清理后需重新准备、旧任务仍可查询 | |
| A11 | 明确服务重启不自动续跑任务 | |
| A12 | 文档中的路径不含作者 Home（只用 `~/...`、`/Users/YOUR_USER`、`<mac-host>` 等占位） | |

A12 可用 `rg -n "/Users/[a-z]" README.md README.en.md docs/guide.md docs/*.json docs/launchd` 辅助检查（应无作者 Home 路径）。

## B. 按文档部署并完成一次制作

| # | 操作（按 docs/guide.md 章节；README 的“上手”是同一流程的简版） | 预期 | 结果 |
| --- | --- | --- | --- |
| B1 | §2 安装：`npm ci && npm run package -- --out=~/work/tools/remotion-mcp`，`~/work/tools/remotion-mcp/remotion-mcp --version` | 输出版本号；安装目录包含 app/、两个启动器和 config.example.json，启动后创建私有 artifacts/ 与 .remotion-mcp/ | |
| B2 | §4 在安装目录创建 `token`、`config.json`（监听 `127.0.0.1:9005`） | 文件权限 600 | |
| B3 | §5.2 启动后台服务（macOS 用 launchd），在服务端检查健康状态 | `curl http://127.0.0.1:9005/healthz` 返回 `{"ok":true}`；`.remotion-mcp/` 只出现在安装目录 | |
| B4 | §6 Linux 从私有目录上传工程，按 §4.3 建立 SSH 隧道或使用已有安全入口，并配置 MCP Client | 隧道客户端地址 `http://127.0.0.1:9005/mcp`；工具列表含 12 个工具；MCP 错误令牌返回 401；上传无令牌也可完成，返回固定版本句柄 | |
| B5 | Linux 运行 `npm run test:e2e`（F21 HTTP），再用其记录运行 `npm run test:e2e:download`（F26 匿名下载） | F21、F26 均 `passed`；`get_server_info` 报告 `darwin` 与实际 CPU 架构 | |
| B6 | §9 调用 `cleanup_project` 后重新 `prepare_project` 并渲染 | `cleaned` → 再次成功；历史 downloadPath 仍可下载且摘要不变 | |
| B7 | §5.2 `launchctl bootout` 停止，再 `bootstrap` | 旧任务可查询；停止前运行中的任务为 `interrupted` | |
| B8 | 制造一次错误（如删除锁文件后 `prepare_project`），按 §8 定位 | 按表格能找到原因与处理方式 | |
| B9 | §7.2–7.3 局部 MP4、ProRes、拼图与同名历史产物下载；F21 HTTP 已包含这些步骤 | Linux 独立验证摘要和媒体；不同任务的同名输出均可下载原始字节，客户端校验后才替换本地文件；摘要轮询无日志，GL 证据标明实际进程 | |
| B10 | 按 get_server_info.fileTransfer 的示例完成上传、下载、续传及源码删除 | 上传/下载不传认证头；MCP/删除仍认证；大小、SHA-256、Range 及实际限制与说明一致 | |
| B11 | 核对 initialize 版本及原始 tools/list，再核对客户端展示 | 新参数类型、范围、逐项 description 和概要完整；不能仅以重连状态判断已刷新 | |

## C. 结论

- 状态：`not_run`
- 执行人 / 日期：
- 服务端主机（型号、系统版本、架构）：
- Linux 入口与网络路径：
- 文档修订：

本清单适用于 0.6.0。严格干净主机首装尚未执行，状态保持 not_run；其他未验证项见 [实现与验收](../../docs/implementation-plan.md#已知限制与未验证项)。
