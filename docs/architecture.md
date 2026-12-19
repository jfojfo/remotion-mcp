# 当前架构与文件生命周期

适用版本：0.6.0。部署与使用见 [README](../README.md)，功能、验收范围及已知限制见 [实现与验收](implementation-plan.md)。

## 数据流与职责

```text
客户端本地工程 ──HTTP POST /projects──▶ 服务端私有、不可变源码版本
客户端 ──认证 MCP /mcp──▶ 准备、查询、渲染、状态、取消及缓存清理
客户端本地成品 ◀──HTTP GET /artifacts/...── 服务端已验证的不可变产物
```

源码、素材和成品均通过独立 HTTP 接口传输，与 MCP 共用服务和端口。MCP 返回句柄、任务状态、产物元数据与接口说明，文件字节不进入 MCP 响应。客户端不需要共享目录，也不需要与服务端使用相同的 Home 路径。

1. 客户端将自包含工程打包成 tar.gz，根目录包含 package.json、package-lock.json、源码、配置和素材。打包前排除 node_modules、版本库、缓存和根目录 out/build/dist；只接受普通文件与目录，拒绝链接、越界及冲突路径。
2. `POST /projects?name=<名称>` 校验并保存源码，返回 `upload:<project-id>/<revision>`。相同名称及内容复用同一版本；修改内容得到新 revision。上传本身不安装依赖或运行渲染。
3. MCP 工具接收该句柄。`prepare_project` 在服务端私有工作副本安装工程锁定的依赖；依赖与运行环境不变时可复用。渲染使用工程本地 Remotion CLI，同一工程串行操作。
4. PNG 解码检查、视频 ffprobe 与完整解码通过后，成品持久化到 `artifacts/<project-id>/<job-id>/<output>`。`out/final.mp4` 是逻辑名称；不同任务使用独立路径，不互相覆盖。
5. `get_render_job` 返回 `succeeded` 后，客户端根据 `artifact.downloadPath` 下载，核对 `bytes` 和 SHA-256 后保存。客户端已有文件是否覆盖，由客户端决定。

## 接口与认证

| 接口 | 认证 | 内容 |
| --- | --- | --- |
| `POST /mcp` | Bearer | 工具发现、渲染控制、状态与元数据 |
| `POST /projects?name=...` | 无 | `Content-Type: application/gzip`，原始 tar.gz 请求体 |
| `GET /artifacts/...` | 无 | 流式下载，支持单段 Range 与 If-Range |
| `HEAD /artifacts/...` | 无 | 文件类型、大小、ETag，不返回文件字节 |
| `DELETE /projects/<project-id>/<revision>` | Bearer | 删除指定上传源码版本 |

工程路由与 MCP 对携带的 Origin 继续检查允许来源，成品 GET/HEAD 不检查 Origin。上传、下载客户端不应发送 MCP 凭据。服务仍需配置令牌，用于 MCP 和源码删除。

完整参数、包结构及排除项、当前配置限制、响应字段、错误码、续传和调用示例，由 `get_server_info.fileTransfer` 返回。实际工具参数以 `tools/list` 为准，每项均提供类型及说明。

HTTP 地址由客户端连接的 MCP 地址去除末尾 `/mcp` 后拼接，保留反向代理前缀；使用返回的 downloadPath，不自行猜测产物路径。代理须同时转发 MCP、工程与产物路由。

## 存储与清理

所有位置均相对于安装目录；启动器固定服务目录，子进程工作目录变化不会改变它们。

| 内容 | 位置 | 生命周期 |
| --- | --- | --- |
| 上传源码与素材 | `.remotion-mcp/data/projects/<project-id>/<revision>` | 默认容量 20 GiB；单个版本闲置 168 小时自动删除；也可通过 DELETE 指定版本删除 |
| 工作副本与服务端依赖 | `.remotion-mcp/cache/projects/<project-id>/` | 可再生成；闲置 72 小时或总量超过 20 GiB（按最久未用淘汰）自动删除；`cleanup_project` 仅清此工程缓存 |
| 共用浏览器 | `.remotion-mcp/cache/browsers/` | 跨工程复用；不随工程缓存清理删除 |
| 成品 | `artifacts/<project-id>/<job-id>/<output>` | 默认保存 168 小时，总容量 20 GiB，最多 4 个并发下载 |
| 任务及产物清单 | `.remotion-mcp/data/state/` | 持久保存，用于历史查询及重启恢复 |
| 任务日志 | `.remotion-mcp/data/logs/` | 按配置限制数量和单任务大小 |

缓存清理、源码删除和成品过期是三个不同操作。源码删除及缓存清理均不删除历史任务或托管成品；工程忙碌时拒绝清理、删除。清理工作副本后需要重新 prepare。

自动清理在启动时及每 5 分钟运行一次（缓存容量在启动时、每次 prepare 结束后立即检查，其他任务和合成查询结束后在下一轮检查），三类保留时长和缓存容量设为 0 即关闭对应规则：

- 闲置时间按最后使用计：同内容重传、提交任务、合成查询、任务结束都会刷新，上传同一工程（任意版本）也刷新其缓存；重启时被标记中断的任务也刷新一次，便于调用方重试。上传版本记录在其清单的 `lastUsedAt`，工程缓存记录在工程登记的 `lastUsedAt`；升级前的旧记录没有该字段，从首次检查时开始计时，升级不会因闲置立即删除数据（缓存总量超过 `cache.maxBytes` 时仍会按容量规则淘汰）。
- 符号链接的版本目录、工程目录不会被自动或手动删除；缓存目录不得通过链接与数据或成品目录重叠，否则启动失败。
- 每次删除都持有工程锁，并在锁内复查闲置时间；有排队、运行或其他操作的工程跳过。工程缓存的 `tmp/` 有残留时（可能属于重启后未能确认退出的进程）自动清理不删除，需在进程退出后手动 `cleanup_project`。源码先改名移入 `data/uploads/` 再删除，与上传提交串行，避免同时复用和删除同一版本；启动时清理该目录残留。
- 被删除的版本保留小清单（`deletedAt`、`deleteReason`），prepare、渲染和合成查询收到旧句柄时返回明确的 `PROJECT_EXPIRED` 或 `PROJECT_NOT_FOUND`（DELETE 已删除的版本仍幂等返回成功）；工程的版本都已不在且至少一个是过期删除时，后续每轮都会删除其缓存（中途崩溃或出错会在下一轮补做）；版本全部是手动删除的工程不会因此删缓存。单个工程清理出错只记日志，不影响其他工程。
- 成品的 `expiresAt` 在入库时确定；`retentionHours: 0` 时新成品不带 `expiresAt`，不会自动过期。

成品先写 partial，校验并同步后提交，再持久化清单；恢复时核对摘要。过期清理跳过下载中的文件，容量不足明确失败，不淘汰保留期内的成品。下载一次不会删除文件，断线后可重新拉取。常见状态为未知 404、过期 410、暂不可用 503、并发忙碌 409、容量不足 507。

## 兼容范围与执行边界

现行兼容输入仍接受允许根内的 `~/...` 路径。服务默认 `defaultDelivery:download`，仅 shared 交付模式写回共享工程 out/ 并接受 `overwrite`。可在请求中指定 `delivery:shared`，也可为旧流程显式配置 `defaultDelivery:shared`；上传句柄禁止 shared，此配置下上传工程须指定 `delivery:download`。没有自动回退。只使用上传模式时可配置 `allowedRoots: []`。

旧任务保留其原始 artifact 记录，调用方按 `kind` 和 `downloadPath` 区分，不能将旧共享路径当作下载路径。新的共享交付产物带 `kind: "shared"`；0.3.3 及更早的共享产物没有 `kind` 字段，按无 downloadPath 处理。共享兼容模式的已知问题见 [实现与验收](implementation-plan.md#已知限制与未验证项)。

服务运行可信工程代码；依赖安装和工程配置可能执行代码，工作副本不是不可信代码的沙箱。当前支持 npm、PNG、H.264 MP4、ProRes MOV 和纯音频 WAV；没有分布式渲染或远程 Studio。GPU 报告区分实际浏览器 GL 与视频编码器证据，帧 ETA 只估计余下帧计算，不表示完整交付倒计时。
