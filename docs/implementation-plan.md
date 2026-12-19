# 实现与验收

适用版本：0.5.0。本文说明当前实现、功能编号和验收边界；使用方法见 [README](../README.md)，文件数据流见 [当前架构](architecture.md)。

## 1. 当前范围与状态

服务以 TypeScript、Node.js 和官方 MCP SDK 实现，通过无会话 Streamable HTTP 暴露 12 个工具。客户端上传工程并拉取成品，服务端（macOS 或 Linux）安装工程锁定的依赖，在私有工作副本查询、预览和渲染；正常流程不依赖共享目录。

已交付局部帧范围、按次编码、ProRes、批量静帧拼图、摘要状态与有界等待、分阶段计时及实际浏览器 GPU 信息。源码和产物不可变保存；同名输出不覆盖历史任务文件。上传、下载免认证，MCP 和源码删除继续认证。

当前支持单个自包含 npm 工程及 package-lock.json，不提供任意远程终端、分布式渲染或 Studio 交互。渲染使用工程本地 Remotion，缺失时不会自动替换为全局版本。依赖、浏览器和原生模块由服务端自行安装，不与客户端共用。

服务升级与 Linux HTTP 工作流已有实际证据；严格干净主机首装清单仍未执行，不能用升级或已有浏览器缓存的成功记录代替。

## 2. 输入、存储与生命周期

| 项 | 当前约定 |
| --- | --- |
| 工程输入 | HTTP tar.gz 上传返回的 upload:<project-id>/<revision>；源码、配置和素材自包含 |
| 包根文件 | package.json、package-lock.json 及工程实际需要的源码和素材；拒绝链接、越界和冲突路径 |
| 工程内路径 | entry 相对工程根；output 是 out/ 内的逻辑名称，默认不写回输入工程 |
| 源码 | 安装目录下 .remotion-mcp/data/projects/；指定版本通过认证 DELETE 删除 |
| 工作副本 | .remotion-mcp/cache/projects/；同工程操作串行，环境键不变时复用依赖 |
| 成品 | artifacts/<project-id>/<job-id>/<output>；校验、持久化后才报告成功 |
| 状态与日志 | .remotion-mcp/data/；摘要不返回日志文本，details 按游标有界读取 |
| 工程清理 | cleanup_project 仅清工程缓存，不删源码、成品、历史记录或共用浏览器 |
| 兼容输入输出 | 允许根内的 Home 相对输入仍受支持；仅 shared 交付模式写共享输出，上传工程不允许 shared；旧配置默认 shared 时须为上传工程指定 download |

安装目录及运行数据必须为服务端私有。生产启动器固定配置与存储位置；直接从源码运行时以启动工作目录为基准。完整目录、配额、过期、下载保护及恢复规则见 [当前架构](architecture.md)。

## 3. MCP 与 HTTP 契约

| 工具 | 主要输入或结果 |
| --- | --- |
| get_server_info | 版本、环境、存储、队列；fileTransfer 返回完整 HTTP 接口说明及实际限制 |
| prepare_project | project、entry；异步返回 jobId，准备工程本地依赖和浏览器 |
| list_compositions | project、entry、inputProps、gl；返回实际合成、尺寸、帧率和时长 |
| render_still | frame、scale、gl、delivery、overwrite、output 等；异步 PNG |
| render_contact_sheet | frames、columns、scale、gl、delivery、overwrite、output 等；异步完整 PNG 拼图 |
| submit_render | frameRange、codec、crf、scale、pixelFormat、colorSpace、imageFormat、profile/preset/码率/硬件编码及 delivery 等；异步 MP4/MOV |
| get_render_job | jobId、view、waitMs、sinceRevision、logCursor、maxLogBytes；状态、进度、计时、成品及诊断 |
| cancel_render_job | jobId；取消排队或运行任务及其受管子进程 |
| cleanup_project | project；清理结果、失败项及释放字节，工程忙碌时拒绝 |

参数名称、类型、范围和逐项说明以真实 tools/list 为准；概要也列出参数。get_server_info.fileTransfer 包括独立 HTTP 上传、下载、源码删除、包要求、认证、错误、校验与调用示例。

- POST /projects 和 GET/HEAD /artifacts/... 免认证；POST /mcp 与 DELETE /projects/... 要求 Bearer。工程路由继续检查携带的 Origin。
- prepare、still、render、contact 立即返回 jobId；list_compositions 是受工程锁保护的同步操作。未准备或被占用时明确失败。
- 任务状态为 queued → running → succeeded / failed / cancelled / interrupted。客户端断线不取消后台任务；服务重启不续跑未完成渲染。
- get_render_job 默认 summary，details 默认日志块 8 KiB；waitMs 上限 20000。日志游标只复用同一任务返回值，帧 ETA 不代表安装、验证和发布的剩余时间。
- frameRange 为含两端的零基帧范围，按原动画位置渲染。编码参数组合必须兼容：H.264 使用 MP4，ProRes 使用 MOV；不接受任意 FFmpeg 参数。
- 所有成品经 PNG 解码或 ffprobe 与全片解码检查。客户端通过 downloadPath 下载后再核对大小与 SHA-256，本地覆盖由客户端选择。
- 浏览器 GL 和视频编码器是两种证据；无法确认的编码器保持 unknown，不从渲染速度推断硬件使用。

## 4. Feature map

编号与 [scripts/features.mjs](../scripts/features.mjs) 一致。表格描述功能和证据要求，不代表每项在每个环境都已通过；具体状态以某次运行记录为准。依赖列中的 / 表示满足任一项。

| 编号及入口 | 功能 | 可观察目标 | 依赖 | 验收环境 |
| --- | --- | --- | --- | --- |
| [F01](../tests/features/F01-config.test.ts) | 服务配置 | 固定配置和存储位置启动 | — | 临时工作目录 |
| [F02](../tests/features/F02-mcp-connection.test.ts) | 远程 MCP 连接 | Linux Agent 能发现和调用工具 | F01 | 真实 HTTP/MCP |
| [F03](../tests/features/F03-auth.test.ts) | 调用认证 | MCP 调用拒绝缺失或错误令牌 | F02 | 真实 HTTP/MCP |
| [F04](../tests/features/F04-paths.test.ts) | 工程路径解析 | 兼容输入按 Home 相对路径定位并限制允许根 | F01 | 临时目录及两端（跨主机证据见 F21） |
| [F05](../tests/features/F05-environment.test.ts) | 运行环境检查 | 准确报告服务端渲染条件 | F01 | 真实主机 |
| [F06](../tests/features/F06-snapshot.test.ts) | 工程快照 | 从上传版本或兼容共享工程取得稳定、自包含的输入 | F04 | 文件系统 |
| [F07](../tests/features/F07-install.test.ts) | 服务端依赖安装 | 在服务端工作副本准备项目本地依赖 | F05、F06 | 真实 npm |
| [F08](../tests/features/F08-reuse.test.ts) | 依赖复用 | 仅在环境变化时重新准备依赖 | F07 | 真实 npm |
| [F09](../tests/features/F09-browser.test.ts) | 浏览器管理 | 所有任务使用明确的服务端浏览器 | F05 | 真实浏览器 |
| [F10](../tests/features/F10-compositions.test.ts) | 合成查询 | 返回工程实际可渲染内容 | F07、F09、F13 | 真实 Remotion |
| [F11](../tests/features/F11-still.test.ts) | 单帧预览 | 指定帧和参数生成 PNG | F07、F09、F12、F13、F14 | 真实 Remotion |
| [F12](../tests/features/F12-async-submit.test.ts) | 异步任务提交 | 长操作立即返回可追踪任务 ID | F02、F04 | MCP 集成 |
| [F13](../tests/features/F13-scheduling.test.ts) | 任务调度 | 控制并发并保护工程工作副本 | F12 | 调度集成 |
| [F14](../tests/features/F14-job-status.test.ts) | 状态与错误查询 | Agent 能追踪进度和定位失败 | F12、F13 | MCP 集成 |
| [F15](../tests/features/F15-cancel.test.ts) | 任务取消 | 排队和运行中任务均可停止 | F13、F14 | 真实进程 |
| [F16](../tests/features/F16-mp4.test.ts) | 视频渲染 | 项目本地 CLI 输出有效 MP4/MOV，支持局部范围与按次编码 | F07、F09、F12、F13、F14 | 真实 Remotion |
| [F17](../tests/features/F17-publish.test.ts) | 成品验证与交付 | 只交付已验证的完整成品，支持托管下载和显式共享输出 | F04、F11 / F16 | 真实媒体工具及文件系统 |
| [F18](../tests/features/F18-recovery.test.ts) | 服务重启恢复 | 重启后仍能查询并正确识别任务 | F12、F13、F14、F15、F16、F17 | 真实进程重启 |
| [F19](../tests/features/F19-cleanup-scope.test.ts) | 工程缓存清理 | 删除指定工程的可再生成数据 | F04、F06、F07、F08 | 文件系统 |
| [F20](../tests/features/F20-cleanup-lifecycle.test.ts) | 清理协调与复用 | 清理不打断任务，重复调用结果稳定 | F13、F19 | MCP/文件系统集成 |
| [F21](../tests/e2e/F21-http-transfer.mjs) | 跨主机全流程 | 上传工程、实际跨主机制作、下载校验和清理 | F02、F03、F04、F05、F06、F07、F08、F09、F10、F11、F12、F13、F14、F15、F16、F17、F18、F19、F20 | 客户端主机 + 服务端主机 + HTTP 文件接口 |
| [F22](../tests/acceptance/F22-documentation.md) | 启动与使用说明 | 按文档可部署并完成一次制作 | F01、F02、F03、F04、F05、F06、F07、F08、F09、F10、F11、F12、F13、F14、F15、F16、F17、F18、F19、F20、F21 | 文档操作验收 |
| [F23](../tests/features/F23-contact-sheet.test.ts) | 批量静帧拼图 | 一次浏览器生成指定顺序的完整 PNG 拼图 | F11、F13、F14、F17 | 真实 Remotion/PNG |
| [F24](../tests/features/F24-http-transfer.test.ts) | 无共享目录的 HTTP 工程与产物传输 | HTTP 上传工程、私有渲染、下载及独立校验 | — | 实际服务、HTTP、文件系统与渲染工具 |
| [F25](../tests/features/F25-artifact-lifecycle.test.ts) | 托管产物生命周期 | 容量、过期、下载保护与崩溃恢复 | — | 实际文件系统与持久化记录 |
| [F26](../tests/features/F26-public-download.test.ts) | 免认证工程上传与成品下载 | 公开 POST/GET/HEAD，上传客户端不读令牌；MCP 与源码删除仍认证 | — | 实际 HTTP 与文件系统 |
| [F27](../tests/features/F27-guide.test.ts) | 自带使用说明 | 调用方只连 MCP 即可取得工程规则与流程，示例按文档路径实际渲染通过 | F24 | 真实 HTTP/MCP 与 Remotion |
| [F28](../tests/features/F28-auto-cleanup.test.ts) | 自动清理 | 闲置上传版本与工程缓存自动删除，缓存容量按最久未用淘汰，保留时长 0 关闭；忙碌工程不清理 | — | 实际 HTTP 与文件系统 |

## 5. 验收判定

结果只用 not_run、passed、failed、blocked；所需环境缺失或依赖未通过，不能记为通过。单机测试不代替跨主机流程，静态工具说明不代替真实 tools/list，文件存在不代替摘要及媒体校验。

| 范围 | 必须有的证据 |
| --- | --- |
| 连接与参数 | initialize 版本、原始 tools/list、新参数说明、认证反例 |
| 输入输出 | 私有客户端目录上传、固定版本句柄、下载大小和 SHA-256；上传命令无需令牌文件，文件请求不发送 MCP 凭据 |
| 渲染与媒体 | 实际服务端环境、局部帧/音画、PNG/MP4/MOV/拼图及完整解码 |
| 生命周期 | 并发、取消、失败隔离、服务重启、历史产物和不完整提交恢复 |
| 缓存清理 | 不删除源码/成品、占用拒绝、重复调用、重新 prepare 后可渲染 |
| 文档 | 按 F22 清单在干净服务端主机与客户端完成操作；预装依赖或缓存的机器须明确标记 |

历史共享覆盖失败保留原结果，不因 HTTP 流程成功改记为通过。新改动只运行受影响的必要检查，已有相关检查通过后不重复扩大测试。

## 6. 测试与证据入口

- 自动化：npm run test:feature -- Fxx，或按实际改动选择多个 feature。测试文件位于 tests/features/，固定工程位于 tests/fixtures/。
- 端到端：在客户端主机上运行 npm run test:e2e（F21 HTTP，别名 test:e2e:http）；npm run test:e2e:download 用 F21 记录的产物做匿名 curl 下载复核（F26 实机部分）；兼容模式脚本为 npm run test:e2e:shared，单独保留，不作为 HTTP 默认流程的验收替代。
- 文档操作：[F22 清单](../tests/acceptance/F22-documentation.md)。
- 每次运行将命令、环境、实际结果、媒体摘要及失败边界写入 docs/verification/<run-id>/。这是本机运行记录，不纳入版本库；需要真实平台的项目不由模拟环境代替。

## 已知限制与未验证项

- **已验证的平台**：服务端在 macOS 26（Apple Silicon）上实际部署并通过跨主机流程；在 Linux（arm64）上通过单机 feature 测试。Intel Mac、Linux x64 和 Windows 未验证。Windows 未适配：取消任务和重启恢复依赖 Unix 进程组与 `ps`，启动器是 sh 脚本；WSL2 按 Linux 方式运行理论上可行，未验证。
- **共享目录兼容模式**：在跨主机共享文件系统（virtiofs）上，服务端替换文件后客户端曾持续读到旧内容或 ENOENT，属于跨端可见性问题，具体根因未确定。正常流程使用 HTTP 上传和下载，不受影响。
- **干净主机首装未执行**：升级已有安装、已有依赖或浏览器缓存的成功记录不能代替 [F22 清单](../tests/acceptance/F22-documentation.md)。
- 未验证登录或重启后的自动启动、所有 Remotion/Chrome 版本、首次联网下载浏览器及所有硬件编码选项；视频硬件编码器可能报告为 unknown。
- 大日志游标曾出现 ECONNRESET，之后未能复现，根因未查明。
- 帧 ETA 只估算剩余帧的渲染时间，不是完整交付倒计时。
