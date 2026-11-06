# remotion-mcp

运行在 **Mac** 上的 Remotion MCP 服务，供 **Linux Agent** 通过 MCP（Streamable HTTP，`/mcp`）远程准备、预览和渲染共享目录中的 Remotion 工程。

```text
Linux Agent ──MCP over HTTP + Bearer Token──▶ Mac: remotion-mcp
     │                                            │
     └──────── 同一共享目录：~/work/project/<工程> ──┘
```

- 两端以 **Home 相对路径** 指定工程：`~/work/project/<name>`。两端 Home 可以不同，只要共享目录都挂载在各自的 `~/work/project` 下。
- Mac 端为每个工程建立私有工作副本，用工程自己的 `package-lock.json` 执行 `npm ci`，并使用**工程本地**的 `@remotion/cli` 渲染。**不需要全局安装 Remotion**；Linux 端也不需要安装 Remotion。
- 共享工程中只会写入你指定的 `out/` 成品文件；不会写入 `node_modules`，也不会修改源文件。

## 1. 运行要求

| 项 | 要求 |
| --- | --- |
| Mac | macOS（Apple Silicon 或 Intel），服务进程以普通用户运行 |
| Node.js | **≥ 22**（已用 Node 24 验证），附带 npm（已用 npm 11 验证） |
| 网络 | 首次准备工程需访问 npm registry；托管浏览器（Chrome Headless Shell）首次需从 Remotion 下载，也可配置本机 Chrome |
| 工程 | 根目录有 `package.json` **和 `package-lock.json`**；声明 `remotion`、`@remotion/cli`、`react`、`react-dom`；所有 `@remotion/*` 版本与 `remotion` 一致（已用 4.0.541 验证）；只支持 npm |
| Linux | 任意 MCP Client（支持 Streamable HTTP 和自定义请求头），能读写同一共享目录 |

## 2. 安装

服务打包成一个**独立安装目录**，与源码分开：启动器、代码、配置、令牌和运行数据都在这个目录里，不再使用 `~/Library` 下的工作目录。在 Mac 上用任意源码目录打包（下文源码在 `~/src/remotion-mcp`，安装目录为 `~/work/tools/remotion-mcp`）：

```bash
git clone <本仓库地址> ~/src/remotion-mcp
cd ~/src/remotion-mcp
npm ci
npm run package -- --out=~/work/tools/remotion-mcp
~/work/tools/remotion-mcp/remotion-mcp --version
```

`npm run package` 会先编译，再把 `dist/`、`helpers/` 和仅生产依赖（`npm ci --omit=dev`）放进 `<安装目录>/app/`，并写入启动器 `remotion-mcp` 和参考配置 `config.example.json`。

**升级**：拉取新源码后再执行同一条 `npm run package -- --out=~/work/tools/remotion-mcp`，然后重启服务。这条命令只替换 `app/`、启动器和 `config.example.json`；`config.json`、`token` 和 `.remotion-mcp/` 保持不变。

启动器用 `PATH` 上的 `node`（≥ 22）运行服务，也可以用环境变量 `REMOTION_MCP_NODE` 指定 Node 的绝对路径。服务也用这个 Node 和它旁边的 npm 运行 `npm ci`、工程自带的 Remotion CLI 和辅助脚本，所以没有做成单个二进制文件。Node 升级后，Mac 端环境键会变化，各工程需要重新执行 `prepare_project`。

## 3. 安装目录

```text
~/work/tools/remotion-mcp/
├── remotion-mcp                启动器（launchd 指向它）
├── config.json                 配置（你创建，chmod 600）
├── token                       Bearer 令牌（你创建，chmod 600）
├── config.example.json         参考配置（升级时更新）
├── service.log                 launchd 日志（见 5.2）
├── app/                        服务代码与生产依赖（升级时整体替换）
└── .remotion-mcp/              运行数据，由服务创建
    ├── cache/                      可再生成，可整体删除（服务停止时）
    │   ├── projects/<project-id>/  每个工程：workspaces/<环境键>/（Mac node_modules）、tmp/
    │   └── browsers/<平台-架构>/     所有工程共用的托管浏览器
    └── data/                       需要保留
        ├── endpoint.json           实际监听地址
        ├── server.lock             单实例锁
        ├── state/                  任务记录、工程登记、浏览器状态
        └── logs/                   每个任务的日志（已脱敏）
```

服务从启动器所在目录取得这些路径，与当前工作目录无关；启动器可以通过符号链接调用。

**选择安装目录时必须满足：**

1. **Mac 私有**：不能位于共享工程根（如 `~/work/project`）之内——服务检测到会拒绝启动（字段 `workingDirectory`）。
2. **不被共享或同步**：不要放进 SMB/NFS 导出目录、iCloud Drive、Dropbox 等同步目录；`cache/` 内是 Mac 平台二进制，不能被 Linux 使用。建议把 `.remotion-mcp/cache/` 排除在备份之外（`tmutil addexclusion <路径>`）。
3. **祖先目录没有 `node_modules`**：否则工程构建可能解析到它（`get_server_info` 的 `storage.warnings` 会提示）。

开发时也可以在源码目录直接运行 `node dist/index.js`：这时以**当前工作目录**为基准，配置文件在 `./.remotion-mcp/data/config.json`，没有 `./token` 的默认值（自动化测试使用这种方式）。

## 4. 配置

### 4.1 令牌

服务永远需要 Bearer Token（≥ 16 字符），从环境变量 `REMOTION_MCP_TOKEN` 或权限为 `600` 的文件读取。令牌不会出现在日志或响应中。

Mac 端令牌放在安装目录的 `token` 中（`config.json` 未设置 `tokenFile` 时默认读取它）：

```bash
(umask 077; openssl rand -hex 32 > ~/work/tools/remotion-mcp/token)
```

Linux 端放在 `~/.config/remotion-mcp/token`（`mkdir -m 700 -p ~/.config/remotion-mcp`，`chmod 600`），用安全方式从 Mac 复制。令牌不要放进共享目录或仓库。更换令牌时覆盖两端文件并重启服务即可。

### 4.2 `config.json`

配置文件是安装目录中的 `config.json`。如果文件不存在，首次启动时会生成一个只含默认值的配置。也可以从参考配置复制，再编辑 `host` 等字段：

```bash
cd ~/work/tools/remotion-mcp
cp config.example.json config.json
chmod 600 config.json
```

```json
{
  "host": "127.0.0.1",
  "port": 9005,
  "allowedRoots": ["~/work/project"],
  "maxConcurrentJobs": 1,
  "browserExecutable": null
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 监听地址。Linux 通过 SSH 隧道或反向代理接入（见 4.3） |
| `port` | `9005` | 监听端口（0 = 随机，实际端口写入 `endpoint.json`） |
| `allowedRoots` | `["~/work/project"]` | 允许的共享工程根，只能是 `~/...` 形式 |
| `allowedOrigins` | `[]` | 允许的浏览器 Origin；带其他 Origin 的请求返回 403，不带 Origin 的请求允许 |
| `tokenFile` | `token` | 令牌文件；`~/` 相对 Home，其他相对路径相对安装目录 |
| `node` / `npm` | 服务自身的 Node 及其旁边的 npm | 渲染子进程使用的 Node/npm 绝对路径 |
| `browserExecutable` | `null` | `null` = 托管浏览器（`prepare_project` 时下载到 `cache/browsers/`）；或本机 Chrome 的绝对路径 |
| `maxConcurrentJobs` | `1` | 同时运行的任务数（同一工程永远串行） |
| `renderConcurrency` | `null` | 传给 Remotion `--concurrency`（每个视频任务并行渲染的帧数） |
| `timeouts` | 见示例 | `installMs`、`browserMs`、`bundleMs`、`compositionsMs`、`stillMs`、`renderMs`、`verifyMs`（毫秒） |
| `logs` | `1 MiB`/`200` | `maxBytesPerJob`（超出后丢弃最早内容）、`maxJobLogs`（保留的日志文件数） |
| `snapshot` | `20000`/`2 GiB` | 工程快照的文件数和字节上限 |

环境变量 `REMOTION_MCP_HOST`、`REMOTION_MCP_PORT`、`REMOTION_MCP_TOKEN`、`REMOTION_MCP_TOKEN_FILE` 优先于配置文件。配置非法时进程以退出码 2 结束并列出出错字段。

### 4.3 网络入口

服务监听 `127.0.0.1:9005`。给 Linux 访问时选择其一：

- SSH 隧道：在 Linux 上执行以下命令并保持运行，随后 Linux 客户端使用 `http://127.0.0.1:9005/mcp`：

  ```bash
  ssh -N -L 127.0.0.1:9005:127.0.0.1:9005 YOUR_USER@<mac-host>
  ```

- TLS 入口：由 Mac 上的反向代理（如 Caddy、nginx）提供 HTTPS，并转发到 `http://127.0.0.1:9005/mcp`；Linux 客户端使用代理的 HTTPS 地址。

`127.0.0.1` 指运行客户端的那台机器；Linux 使用此地址时，必须先建立隧道。不要把端口直接暴露到公网。

## 5. 启动与停止（Mac）

### 5.1 前台运行

```bash
~/work/tools/remotion-mcp/remotion-mcp          # 读取同目录的 config.json 和 token
# 健康检查（无需令牌，返回 {"ok":true}）：
curl http://127.0.0.1:9005/healthz
```

`Ctrl-C`（SIGINT）或 SIGTERM 会优雅停止：排队和运行中的任务被标记为 `interrupted`，渲染进程被终止。

### 5.2 后台服务（launchd）

模板见 [`docs/launchd/com.example.remotion-mcp.plist`](docs/launchd/com.example.remotion-mcp.plist)。launchd 不展开 `~`，请把其中的 `/Users/YOUR_USER` 替换为实际值；`PATH` 中要能找到 Node（`which node`），或设置 `REMOTION_MCP_NODE`。模板设置 `ProcessType` 为 `Interactive`，请保留：设为 `Background` 或不设置时，launchd 会限制服务及其启动的 npm、打包、Chrome 进程的 CPU 和 I/O。实测一次冷启动的合成查询从约 5 s 变成约 60 s，会超过 MCP 客户端常见的 60 s 请求超时。

```bash
mkdir -p ~/Library/LaunchAgents
cp docs/launchd/com.example.remotion-mcp.plist ~/Library/LaunchAgents/com.example.remotion-mcp.plist
# 编辑路径后：
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.remotion-mcp.plist   # 启动并开机自启
launchctl print gui/$(id -u)/com.example.remotion-mcp | head -20                       # 状态
launchctl kickstart -k gui/$(id -u)/com.example.remotion-mcp                           # 重启
launchctl bootout gui/$(id -u)/com.example.remotion-mcp                                # 停止（SIGTERM）
tail -f ~/work/tools/remotion-mcp/service.log                                                 # 服务日志
```

`bootout` 返回后，launchd 可能仍在等待渲染子进程退出。停止后再 `bootstrap` 时，先确认 `launchctl print gui/$(id -u)/com.example.remotion-mcp` 已提示找不到服务，并且安装目录中的 `.remotion-mcp/data/server.lock` 已消失；立即重新加载可能得到 `Bootstrap failed: 5`。启动也是异步的，可用 `curl --retry 10 --retry-connrefused --retry-delay 1 http://<host>:<port>/healthz` 等待就绪（将地址替换为配置值）。

**重启不会自动续跑任务**：重启前排队或运行中的任务变为 `interrupted`（错误码 `INTERRUPTED`），需要重新提交；已完成的任务及成品摘要可继续查询。

## 6. Linux 端接入

1. 把同一共享目录挂载为 Linux 用户的 `~/work/project`（与 Mac 端 `allowedRoots` 中的根对应）。
2. 按 §4.3 建立 SSH 隧道，再在 Linux MCP Client 中添加 HTTP 服务（使用 TLS 入口时替换为代理地址）：

```json
{
  "mcpServers": {
    "remotion": {
      "type": "http",
      "url": "http://127.0.0.1:9005/mcp",
      "headers": {"Authorization": "Bearer <TOKEN>"}
    }
  }
}
```

Claude Code：`claude mcp add --transport http remotion http://127.0.0.1:9005/mcp --header "Authorization: Bearer <TOKEN>"`

上面的命令会把令牌明文写进 `~/.claude.json`。要避免这一点，可以改用 `headersHelper`，在每次连接时从令牌文件读取：

```bash
cat > ~/.config/remotion-mcp/headers.sh <<'EOF'
#!/bin/sh
set -e
token=$(tr -d '\r\n' < "$HOME/.config/remotion-mcp/token")
printf '{"Authorization":"Bearer %s"}\n' "$token"
EOF
chmod 700 ~/.config/remotion-mcp/headers.sh
claude mcp add-json --scope user remotion "{\"type\":\"http\",\"url\":\"http://127.0.0.1:9005/mcp\",\"headersHelper\":\"$HOME/.config/remotion-mcp/headers.sh\"}"
```

## 7. 工具

| 工具 | 同步/异步 | 用途 |
| --- | --- | --- |
| `get_server_info` | 同步 | 版本、实际 OS/CPU 架构、Node/npm、浏览器状态、存储（相对安装目录）、限制、恢复问题。不下载任何东西 |
| `prepare_project` | 异步 | 快照工程 → Mac 上 `npm ci`（环境不变时复用）→ 确保浏览器可启动 |
| `list_compositions` | 同步 | 用当前源码打包并返回合成 ID、尺寸、fps、时长（支持 `inputProps`） |
| `render_still` | 异步 | 渲染单帧 PNG 到 `out/`，解码校验后交付 |
| `submit_render` | 异步 | 渲染 H.264 MP4 到 `out/`，ffprobe + 完整解码校验后交付 |
| `get_render_job` | 同步 | 状态、阶段及阶段内进度、成品或错误、增量日志 |
| `cancel_render_job` | 同步 | 取消排队任务，或停止运行中任务及其全部进程 |
| `cleanup_project` | 同步 | 只删除该工程的 `.remotion-mcp/cache/projects/<id>/` |

异步工具立即返回 `jobId`；用 `get_render_job` 轮询。任务状态：`queued → running → succeeded | failed | cancelled | interrupted`；阶段：`snapshot → install → bundle → render → verify → publish`（视具体任务）。

### 7.1 一次完整制作

```jsonc
// 1. 准备（首次会 npm ci 并准备浏览器，之后复用）
{"name": "prepare_project", "arguments": {"project": "~/work/project/demo", "entry": "src/index.ts"}}
// → {"jobId": "job_…", "status": "queued", …}
{"name": "get_render_job", "arguments": {"jobId": "job_…"}}
// → status "succeeded"，result 中有 environmentKey、dependenciesReused、versions、runtime（darwin/arm64）

// 2. 查询合成
{"name": "list_compositions", "arguments": {"project": "~/work/project/demo", "entry": "src/index.ts", "inputProps": {"title": "Hello"}}}
// → {"compositions": [{"id": "Basic", "width": 640, "height": 360, "fps": 30, "durationInFrames": 60, "durationInSeconds": 2}, …]}

// 3. 预览一帧
{"name": "render_still", "arguments": {"project": "~/work/project/demo", "entry": "src/index.ts", "compositionId": "Basic", "frame": 10, "inputProps": {"title": "Hello"}, "output": "out/preview.png"}}

// 4. 渲染视频
{"name": "submit_render", "arguments": {"project": "~/work/project/demo", "entry": "src/index.ts", "compositionId": "Basic", "inputProps": {"title": "Hello"}, "output": "out/final.mp4"}}

// 5. 轮询进度和日志（把 log.nextCursor 作为下一次的 logCursor）
{"name": "get_render_job", "arguments": {"jobId": "job_…", "logCursor": 0, "maxLogBytes": 65536}}
// → succeeded 时 artifact = {"path": "~/work/project/demo/out/final.mp4", "bytes": …, "sha256": "…", "media": {"videoCodec": "h264", "frames": 60, …}}
```

Linux 端可用 `sha256sum` 核对 `artifact.sha256`。成品只有在完整校验后才以最终文件名出现；**已存在的文件永远不会被覆盖**（`OUTPUT_EXISTS`），请换一个输出名。

### 7.2 错误

失败时返回 `{"error": {"code", "message", "details"}}`（工具调用 `isError: true`，或任务记录的 `error`）。日志与错误中的路径已转换为工程相对路径或 `.remotion-mcp/...`，不会暴露 Mac 绝对路径和令牌。

## 8. 故障定位

| 错误码 / 现象 | 原因与处理 |
| --- | --- |
| HTTP 401 | 缺少或错误的 `Authorization: Bearer <TOKEN>` |
| HTTP 403 | 请求带有未列入 `allowedOrigins` 的 Origin |
| `PROJECT_PATH_NOT_ALLOWED` / `PROJECT_PATH_INVALID` | 路径不是 `~/work/project/<name>` 形式，或经符号链接跳出了共享根 |
| `PROJECT_LOCK_REQUIRED` | 工程缺少 `package-lock.json`：在工程中执行 `npm install` 生成并提交 |
| `DEPENDENCY_INSTALL_FAILED` | 看 `details.reason`：`lock_mismatch`（锁文件与 package.json 不同步，重新 `npm install`）、`platform_unsupported`（依赖不支持 macOS/该架构）、`network`（registry 不可达/代理）、`disk_full`、`npm_failed`；`details.log` 有 npm 输出 |
| `REMOTION_VERSION_MISMATCH` | `@remotion/*` 与 `remotion` 版本不一致：统一版本后重新 `prepare_project` |
| `PROJECT_NOT_READY` | 尚未准备，或 `package.json`/锁文件/Mac 的 Node 已变化，或缓存被清理：调用 `prepare_project` |
| `PROJECT_BUSY` | 该工程有排队或运行中的操作（`details.jobIds`）；等待完成或取消后再试 |
| `BROWSER_UNAVAILABLE` | 托管浏览器下载失败或配置的浏览器无法启动；看 `details.reason`，可设置 `browserExecutable` 为本机 Chrome |
| `BUNDLE_FAILED` | 语法错误或缺失 import；`details.diagnostics` 给出 `src/xxx.tsx:行:列` |
| `ASSET_LOAD_FAILED` | 素材（`staticFile()` 等）不存在或无法加载 |
| `COMPOSITION_NOT_FOUND` / `FRAME_OUT_OF_RANGE` | 合成 ID 或帧号不对：先 `list_compositions` |
| `OPERATION_TIMEOUT` | `delayRender()` 未释放或超过 `timeouts.*`；检查工程或调大超时 |
| `OUTPUT_EXISTS` / `OUTPUT_PATH_INVALID` / `OUTPUT_WRITE_FAILED` | 目标已存在 / 不在 `out/` 内或 `out/` 是符号链接 / 共享目录不可写或空间不足 |
| `SOURCE_CHANGED` | 快照期间工程文件被修改；稍后重试 |
| `INTERRUPTED` | 服务重启或停止；重新提交 |
| `get_server_info.recoveryIssues` 非空 | 重启后有遗留进程无法确认已停止，相关工程保持忙碌直到进程退出（每 10 秒重试） |

更多细节：`get_render_job` 的日志（`log`）、`.remotion-mcp/data/logs/<jobId>.log`，以及 launchd 的 `service.log`。

## 9. 清理

- `cleanup_project` 只删除该工程在 Mac 上的可再生成数据（工作副本、`node_modules`、临时文件）。**不删除**：共享工程中的任何文件（包括 `out/` 成品）、其他工程的缓存、共用浏览器、任务记录和日志。
- 结果：`cleaned`（含 `reclaimedBytes`，为删除的普通文件逻辑大小之和）、`nothing_to_clean`、`partial`（`failures` 列出无法删除的项，环境已标记为未就绪）。
- 工程有排队或运行中的任务时返回 `PROJECT_BUSY`，不做任何删除；从未使用过的工程返回 `PROJECT_NOT_FOUND`。
- **清理后需要重新 `prepare_project`** 才能查询或渲染；旧任务及其成品摘要仍可查询。
- 整体重置：停止服务后删除 `.remotion-mcp/cache/`（保留 `data/` 中的任务记录；`config.json` 和 `token` 在安装目录，不受影响）。

## 10. 测试与验收记录

```bash
node scripts/seed-test-browser.mjs        # 一次性：为测试准备共用托管浏览器
npm run test:feature -- F04               # 单个 feature；也可 F10-F14、F04,F06，或不带参数跑 F01–F20
REMOTION_MCP_TOKEN_FILE=~/.config/remotion-mcp/token npm run test:e2e   # F21：在 Linux Agent 上运行（另需 REMOTION_MCP_URL）
```

浏览器准备脚本默认联网下载。若下载因网络中断而失败，可在可用网络取得完整的 Chrome Headless Shell ZIP，传到 Mac 后导入（必须匹配 Mac 的 CPU 架构；文件名应含实际浏览器版本号）：

```bash
node scripts/seed-test-browser.mjs --zip /path/to/chrome-headless-shell-mac-arm64-VERSION.zip
```

导入只准备测试缓存；服务的浏览器仍由 `browserExecutable` 配置决定。导入缓存后的测试不验证首次联网下载；可用 `REMOTION_MCP_TEST_BROWSER_DOWNLOAD=1 npm run test:feature -- F09` 单独验证下载。服务下载失败时，也可按 §4.2 将 `browserExecutable` 设为本机 Chrome（如 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`），再重新启动服务并调用 `prepare_project`。

测试沙箱位于 `<系统临时目录>/remotion-mcp-tests`（不在仓库内，避免模块解析到仓库的 `node_modules`）。每次运行在 `docs/verification/<run-id>/` 写入 `feature-results.json`、`environment.json`、`commands-and-results.md`、`artifacts.json`。状态只有 `not_run/passed/failed/blocked`：需要真实 Mac 或跨主机环境的 feature 在其他环境下记为 `blocked`，依赖未通过的 feature 也不会记为通过。F22 的文档验收清单见 [`tests/acceptance/F22-documentation.md`](tests/acceptance/F22-documentation.md)。

## 11. 实现说明

- 合成查询：Remotion CLI 没有机器可读的合成列表输出，因此 `list_compositions` 在工作副本中用**工程本地**的 `@remotion/renderer`（随 `@remotion/cli` 安装）执行 `getCompositions`；打包和渲染仍使用工程本地 CLI（`remotion bundle/still/render`）。
- 浏览器检查：以 CDP 打开一个真实页面并执行脚本来确认浏览器可用（Chrome Headless Shell 不支持 `--dump-dom`）。
- 媒体校验使用工作副本中 Remotion 自带的 `ffprobe`/`ffmpeg`，Mac 上无需另装。
- 限制：只支持 npm；输出格式为 PNG 和 H.264 MP4；成品只能写入工程的 `out/`；不覆盖已有文件。
