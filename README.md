# remotion-mcp

远程 Remotion MCP 服务：调用方（Agent）通过 HTTP 上传 Remotion 工程，服务端准备环境、预览和渲染，调用方再通过 HTTP 下载校验过的成品。服务端可运行在 macOS 或 Linux 上，调用方不限系统。**当前版本 0.5.0，正常流程不需要共享目录或双方 Home 路径一致。**

```text
客户端本地工程 ──HTTP tar.gz 上传──▶ 服务端私有工程版本
客户端 Agent ──MCP /mcp──▶ 环境准备、合成查询、渲染、状态、清理
客户端本地成品 ◀──HTTP /artifacts/...── 服务端私有已验证产物
```

使用与部署见本文；数据流和生命周期见 [当前架构](docs/architecture.md)，功能、验收范围及已知限制见 [实现与验收](docs/implementation-plan.md)。

- 文件传输与 MCP 使用同一服务端口。工程 HTTP POST 和成品 GET/HEAD 均无需认证；MCP 和源码删除仍需 Bearer 认证。文件字节不进入 MCP JSON 或对话上下文。
- 服务端用工程自己的 `package-lock.json` 安装依赖和使用工程本地 Remotion CLI。客户端不需要安装 Remotion，双方都不需要全局 Remotion。
- 上传得到不可变的 `upload:<project-id>/<revision>` 句柄。每次渲染也保存独立产物，相同 `output` 不覆盖历史产物。
- 原 `~/work/project/...` 输入和 `delivery:"shared"` 输出保留为兼容模式；只有显式选择它们时才需要共享目录。`allowedRoots: []` 可关闭共享工程输入。

## 1. 运行要求

| 项 | 要求 |
| --- | --- |
| 服务端 | macOS（Apple Silicon 或 Intel）或 Linux（已在 arm64 上测试），服务进程以普通用户运行。Linux 需安装 Chrome Headless Shell 依赖的系统库（见 Remotion 文档 “Linux Dependencies”）。不支持 Windows |
| Node.js | **≥ 22**（已用 Node 24 验证），附带 npm（已用 npm 11 验证） |
| 网络 | 首次准备工程需访问 npm registry；托管浏览器（Chrome Headless Shell）首次需从 Remotion 下载，也可配置本机 Chrome |
| 工程 | 根目录有 `package.json` **和 `package-lock.json`**；声明 `remotion`、`@remotion/cli`、`react`、`react-dom`；所有 `@remotion/*` 版本与 `remotion` 一致（已用 4.0.541 验证）；只支持 npm |
| 客户端 | 任意系统：Node ≥22 的上传/下载客户端（或 curl + tar），以及支持 Streamable HTTP 和自定义请求头的 MCP Client |

## 2. 安装

服务打包成一个**独立安装目录**，与源码分开：启动器、代码、配置、令牌和运行数据都在这个目录里。在服务端主机上用任意源码目录打包（下文源码在 `~/src/remotion-mcp`，安装目录为 `~/work/tools/remotion-mcp`）：

```bash
git clone <本仓库地址> ~/src/remotion-mcp
cd ~/src/remotion-mcp
npm ci
npm run package -- --out=~/work/tools/remotion-mcp
~/work/tools/remotion-mcp/remotion-mcp --version
```

`npm run package` 会先编译，再把 `dist/`、`helpers/`、`guide/` 和仅生产依赖（`npm ci --omit=dev`）放进 `<安装目录>/app/`，并写入启动器 `remotion-mcp`、客户端命令 `remotion-mcp-client` 和参考配置 `config.example.json`。

**升级**：拉取新源码后再执行同一条 `npm run package -- --out=~/work/tools/remotion-mcp`，然后重启服务。这条命令只替换 `app/`、启动器和 `config.example.json`；`config.json`、`token`、`.remotion-mcp/` 和 `artifacts/` 保持不变。

启动器用 `PATH` 上的 `node`（≥ 22）运行服务，也可以用环境变量 `REMOTION_MCP_NODE` 指定 Node 的绝对路径。服务也用这个 Node 和它旁边的 npm 运行 `npm ci`、工程自带的 Remotion CLI 和辅助脚本，所以没有做成单个二进制文件。Node 升级后，服务端环境键会变化，各工程需要重新执行 `prepare_project`。

## 3. 安装目录

```text
~/work/tools/remotion-mcp/
├── remotion-mcp                启动器（后台服务指向它）
├── remotion-mcp-client         上传工程、下载成品的客户端命令
├── artifacts/<project-id>/<job-id>/out/...  已校验成品（不随 cache 清理）
├── config.json                 配置（你创建，chmod 600）
├── token                       Bearer 令牌（你创建，chmod 600）
├── config.example.json         参考配置（升级时更新）
├── service.log                 macOS launchd 日志（见 5.2）
├── app/                        服务代码与生产依赖（升级时整体替换）
└── .remotion-mcp/              运行数据，由服务创建
    ├── cache/                      可再生成，可整体删除（服务停止时）
    │   ├── projects/<project-id>/  每个工程：workspaces/<环境键>/（服务端 node_modules）、tmp/
    │   └── browsers/<平台-架构>/     所有工程共用的托管浏览器
    └── data/                       需要保留
        ├── endpoint.json           实际监听地址
        ├── server.lock             单实例锁
        ├── projects/               上传的源码/素材固定版本
        ├── uploads/                接收工程包的临时目录
        ├── state/                  任务记录、工程登记、产物清单、浏览器状态
        └── logs/                   每个任务的日志（已脱敏）
```

服务从启动器所在目录取得这些路径，与当前工作目录无关；启动器可以通过符号链接调用。

**选择安装目录时必须满足：**

1. **服务端私有**：不能位于共享工程根（如 `~/work/project`）之内——服务检测到会拒绝启动（字段 `workingDirectory`）。
2. **不被共享或同步**：不要放进 SMB/NFS 导出目录、iCloud Drive、Dropbox 等同步目录；`cache/` 内是服务端平台的二进制，不能给其他机器使用。建议把 `.remotion-mcp/cache/` 排除在备份之外（macOS 可用 `tmutil addexclusion <路径>`）。
3. **祖先目录没有 `node_modules`**：否则工程构建可能解析到它（`get_server_info` 的 `storage.warnings` 会提示）。

开发时也可以在源码目录直接运行 `node dist/index.js`：这时以**当前工作目录**为基准，配置文件在 `./.remotion-mcp/data/config.json`，没有 `./token` 的默认值（自动化测试使用这种方式）。

## 4. 配置

### 4.1 令牌

MCP 调用和源码删除需要 Bearer Token（≥ 16 字符），工程上传和成品下载不需要认证。服务启动仍须配置令牌，从环境变量 `REMOTION_MCP_TOKEN` 或权限为 `600` 的文件读取。令牌不会出现在日志或响应中。

服务端令牌放在安装目录的 `token` 中（`config.json` 未设置 `tokenFile` 时默认读取它）：

```bash
(umask 077; openssl rand -hex 32 > ~/work/tools/remotion-mcp/token)
```

客户端放在 `~/.config/remotion-mcp/token`（`mkdir -m 700 -p ~/.config/remotion-mcp`，`chmod 600`），用安全方式从服务端复制。令牌不要放进共享目录或仓库。更换令牌时覆盖两端文件并重启服务即可。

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
| `host` | `127.0.0.1` | 监听地址。其他机器通过 SSH 隧道或反向代理接入（见 4.3） |
| `port` | `9005` | 监听端口（0 = 随机，实际端口写入 `endpoint.json`） |
| `allowedRoots` | `["~/work/project"]` | 兼容模式允许的共享工程根；只用上传模式时可设 `[]` |
| `defaultDelivery` | `"download"` | 默认托管下载；`"shared"` 仅供旧流程迁移 |
| `artifacts` | 168 小时、20 GiB、4 并发 | `retentionHours`、`maxBytes`、`maxConcurrentDownloads`；过期成品在启动、提交及每 5 分钟清理，下载中不删除。`retentionHours: 0` 表示新成品不自动过期（入库时固定，已有成品仍按原到期时间） |
| `uploads` | 20 GiB、168 小时 | `maxStoredBytes`：已上传源码版本容量上限（只计源码，不计版本小清单）；`retentionHours`：某个版本连续这么久未被使用（同内容重传、prepare、合成查询、渲染）就自动删除，`0` 关闭 |
| `cache` | 72 小时、20 GiB | 工程缓存（工作副本、依赖）。`retentionHours`：工程连续这么久未使用就删除缓存；`maxBytes`：启动时、每次 prepare 后，以及其他任务和合成查询之后的下一轮检查总量，超出时从最久未用的工程开始删（软上限，单个工程超出不删）。任一项为 `0` 关闭该规则 |
| `allowedOrigins` | `[]` | MCP/工程路由允许的浏览器 Origin；未允许的来源返回 403；不带 Origin 的请求允许；成品 GET/HEAD 不检查 Origin |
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

服务监听 `127.0.0.1:9005`。给其他机器访问时选择其一：

- SSH 隧道：在客户端机器上执行以下命令并保持运行，随后客户端使用 `http://127.0.0.1:9005/mcp`：

  ```bash
  ssh -N -L 127.0.0.1:9005:127.0.0.1:9005 YOUR_USER@<server-host>
  ```

- TLS 入口：由服务端主机上的反向代理（如 Caddy、nginx）提供 HTTPS，将 `/mcp`、`/projects`、`/artifacts/...` 转发到本机 9005 端口，并保留一致的代理路径前缀；客户端使用代理的 HTTPS 地址。

`127.0.0.1` 指运行客户端的那台机器；客户端与服务端不在同一台机器时，必须先建立隧道。不要把端口直接暴露到公网。

## 5. 启动与停止

### 5.1 前台运行

```bash
~/work/tools/remotion-mcp/remotion-mcp          # 读取同目录的 config.json 和 token
# 健康检查（无需令牌，返回 {"ok":true}）：
curl http://127.0.0.1:9005/healthz
```

`Ctrl-C`（SIGINT）或 SIGTERM 会优雅停止：排队和运行中的任务被标记为 `interrupted`，渲染进程被终止。

### 5.2 后台服务

**Linux**：用 systemd（用户服务）等进程管理器直接运行启动器 `<安装目录>/remotion-mcp` 即可，启动器自行定位配置和运行数据；停止时发送 SIGTERM，本项目不提供 systemd 模板。

**macOS（launchd）**：以下配置仅用于 macOS。模板见 [`docs/launchd/com.example.remotion-mcp.plist`](docs/launchd/com.example.remotion-mcp.plist)。launchd 不展开 `~`，请把其中的 `/Users/YOUR_USER` 替换为实际值；`PATH` 中要能找到 Node（`which node`），或设置 `REMOTION_MCP_NODE`。模板设置 `ProcessType` 为 `Interactive`，请保留：设为 `Background` 或不设置时，launchd 会限制服务及其启动的 npm、打包、Chrome 进程的 CPU 和 I/O。实测一次冷启动的合成查询从约 5 s 变成约 60 s，会超过 MCP 客户端常见的 60 s 请求超时。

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

## 6. 客户端接入

无需挂载共享目录。按 §4.3 建立 SSH 隧道或使用已有安全入口，再在 MCP Client 中添加 HTTP 服务（使用代理时替换地址）。代理须同时转发 `/mcp`、`/projects` 和 `/artifacts/`，支持大文件上传、下载及 Range 请求：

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
| `get_guide` | 同步 | 返回给调用方看的使用说明（Markdown）：`contract` 工程规则与最小示例，`workflow` 调用顺序与错误处理 |
| `get_server_info` | 同步 | 版本、实际 OS/CPU 架构、Node/npm、浏览器状态、存储（相对安装目录）、限制、恢复问题。不下载任何东西 |
| `prepare_project` | 异步 | 快照工程 → 服务端 `npm ci`（环境不变时复用）→ 确保浏览器可启动 |
| `list_compositions` | 同步 | 用当前源码打包并返回合成 ID、尺寸、fps、时长（支持 `inputProps`） |
| `render_still` | 异步 | 渲染单帧 PNG，解码校验后保存为可下载产物 |
| `render_contact_sheet` | 异步 | 一次浏览器渲染 1–24 帧，按请求顺序生成带帧号/秒数的 PNG 拼图 |
| `submit_render` | 异步 | 渲染 H.264 MP4、ProRes MOV 或纯音频 WAV，支持帧范围、按次编码选项，ffprobe + 完整解码后交付 |
| `get_render_job` | 同步/有界等待 | 默认小摘要；支持阶段计时、近期速度/帧 ETA，按需取增量日志 |
| `cancel_render_job` | 同步 | 取消排队任务，或停止运行中任务及其全部进程 |
| `cleanup_project` | 同步 | 只删除该工程的 `.remotion-mcp/cache/projects/<id>/` |

**工具发现**：当前版本 0.5.0，共 12 个工具（含列出上传修订的 list_project_revisions 与删除单个修订的 delete_project_revision）。`tools/list` 的每个渲染/查询选项均有字段说明；若仍看到旧描述或缺少 frameRange/view，请核对连接的服务版本与地址，并重连 MCP 客户端以刷新其缓存的工具列表。

**自带使用说明**：调用方只连上 MCP 就能拿到完整用法，不依赖客户端另装 skill。server instructions 开头、`get_server_info.guide` 和 `prepare_project` 描述都指向 `get_guide`：

- `contract`：上传的工程必须满足的规则（npm 锁文件、必需依赖、Remotion 版本一致、打包排除项、确定性渲染、素材、字体、`delayRender` 等），附一个可直接运行的最小工程。
- `workflow`：打包 → 上传 → `prepare_project` → 查看 → 渲染 → 下载校验 → 清理的顺序，以及错误码与处理办法。

正文在 [`guide/`](guide/)，由 `npm run package` 复制到 `app/guide/`。F27 会从 `contract` 中抽出示例、按 `workflow` 的 tar 命令打包上传并实际渲染，要求零 warning 且画面非空白。

异步工具立即返回 `jobId`；用 `get_render_job` 轮询。任务状态：`queued → running → succeeded | failed | cancelled | interrupted`；阶段：`snapshot → install → bundle → render → verify → publish`（视具体任务）。

### 7.1 一次完整制作（无共享目录）

客户端使用同一仓库的独立本地副本，执行 `npm ci && npm run build`，然后运行 `node dist/client.js`；也可使用打包目录的 `remotion-mcp-client`。不要在服务端和客户端之间复用 node_modules。

```bash
export REMOTION_MCP_URL=http://127.0.0.1:9005/mcp
node dist/client.js upload ~/videos/demo --name=demo
```

客户端会按快照规则排除 node_modules、.git、缓存、根目录 out/build/dist，打包源码、依赖清单/锁文件和 public 素材。上传只接受自包含的 tar.gz，package.json 和 package-lock.json 在包根；不接受符号链接、硬链接、越界/重复/大小写冲突路径。压缩包、展开内容和文件数量受 snapshot 配置限制。上传工程是可信代码，会在服务端执行安装和工程配置；工作副本不是代码沙箱。

响应中的 `project` 如 `upload:demo-<hash>/<revision>`，原样用于后续 MCP 请求：

```jsonc
{"name":"prepare_project","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts"}}
// 轮询准备任务至 succeeded，再查询合成、预览或渲染
{"name":"list_compositions","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts"}}
{"name":"render_still","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts","compositionId":"Basic","frame":10,"output":"out/preview.png"}}
{"name":"submit_render","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts","compositionId":"Basic","output":"out/final.mp4"}}
{"name":"get_render_job","arguments":{"jobId":"job_…","waitMs":20000}}
```

任务 succeeded 表示服务端产物已验证并持久化，可下载；`artifact.kind` 为 download，返回 downloadPath、artifactId、filename、bytes、sha256、media 和 expiresAt。`artifact.path` 在新模式中是 HTTP 路径；显式 `delivery:"shared"` 的任务 `kind` 为 shared，`path` 是共享目录路径；更早的旧任务可能没有 `kind`。请按 kind/downloadPath 区分，没有 downloadPath 的产物不能下载。实际服务器文件位于 `<安装目录>/artifacts/<project-id>/<job-id>/<output>`，例如 out/final.mp4 是产物内部的逻辑路径，不写入上传工程。

```bash
node dist/client.js pull job_… --output=~/videos/demo/final.mp4
# 允许替换客户端已有的普通文件：
node dist/client.js pull job_… --output=~/videos/demo/final.mp4 --overwrite
```

客户端下载到同目录的隐藏 partial，支持断点续传，核对字节数和 SHA-256 后才提交本地目标；默认拒绝覆盖。下载失败可以重试，不需要重新渲染。相同输出名的不同任务有不同 URL，旧任务仍能下载其原始内容。不要把下载目标设回 virtiofs 后又要求另一端立即可见。

修改源码后，用相同 --name 再上传；得到新 revision，旧版本不变，package.json/锁文件和服务端运行环境不变时可复用原工程依赖，不必反复 prepare。同一版本重复上传返回同一固定版本。某个源码版本连续 `uploads.retentionHours`（默认 7 天）未使用会被自动删除，之后用该句柄调用 prepare、渲染或合成查询会返回错误码 `PROJECT_EXPIRED`，重新上传即可。也可用下列命令立即删除不用的源码版本（忙碌时拒绝），不影响已有产物或历史任务：

```bash
node dist/client.js delete-project 'upload:demo-<hash>/<revision>'
```

独立 HTTP 接口（同端口；上传和下载免认证，只有删除源码要求 Authorization: Bearer；MCP 调用仍需认证）：

调用 MCP `get_server_info`，读取返回的 `fileTransfer` 即可获得完整接口说明，无需另查本文：包含服务入口与代理前缀的拼接规则、上传参数与认证、tar.gz 根目录要求及排除项、当前配置的大小/数量限制、响应字段、下载与断点续传、大小/SHA-256 校验、源码版本删除、错误状态以及 curl/MCP 调用示例。MCP 连接初始化说明及工具说明均提示这个入口。此字段只返回说明和元数据，工程包和成品仍通过独立 HTTP 传输。

| 接口 | 用途 |
| --- | --- |
| POST /projects?name=demo | 无需认证；application/gzip 请求体，接收工程包并返回版本句柄 |
| DELETE /projects/<project-id>/<revision> | 删除指定上传源码版本；保留缓存清理入口、任务记录和产物 |
| GET /artifacts/<project-id>/<job-id>/<output> | 无需认证的流式下载；支持单段 Range、ETag/If-Range |
| HEAD /artifacts/<project-id>/<job-id>/<output> | 无需认证；返回大小、类型、摘要 ETag，不返回文件内容 |

产物保存期限默认 7 天，容量上限默认 20 GiB；上传源码另有 20 GiB 上限，闲置 7 天自动删除；工程缓存闲置 3 天或总量超过 20 GiB 时自动删除。容量不足明确失败，不会自动淘汰仍在保留期的成品；下载一次不会删除。过期返回 410、未知产物 404、暂不可用 503、并发繁忙 409、容量不足 507。下载链接不含令牌，也不会公开服务端绝对路径。

兼容旧模式时，可继续传 `project:"~/work/project/demo"`。默认仍保存为 HTTP 下载产物；选择 `delivery:"shared"` 才写回工程 out/，此时才允许 overwrite:true。旧流程也可显式配置 `defaultDelivery:"shared"`；此配置下上传工程须在请求中指定 `delivery:"download"`。共享目录在跨主机文件系统（如 virtiofs）上可能读到旧内容，见 [已知限制](docs/implementation-plan.md#已知限制与未验证项)。

### 无需凭据的成品下载

返回的 downloadPath 可通过普通 HTTP GET/HEAD 访问，不需 Authorization、签名 URL 或读取 MCP headers.sh。将 downloadPath 接到服务入口地址即可；有反向代理路径前缀时保留该前缀。示例：

```bash
curl --fail --location \
  'http://<service-host>:9005/artifacts/<project-id>/<job-id>/out/final.mp4' \
  --output final.mp4
```

下载完成后按 MCP 返回的 bytes、sha256 核对文件。文件内容经 HTTP 保存到本地，不进入 MCP 工具返回或模型上下文；客户端本身是否允许执行下载命令，仍取决于其权限策略。已有下载客户端的 pull 命令仍先通过认证 MCP 查询任务元数据，再匿名下载文件；无需通过模型逐块搬运 base64。

工程上传 POST /projects 无需认证；上传客户端不读取令牌文件、不发送认证头。带 Origin 的工程请求仍按服务配置检查允许的来源，普通命令行客户端不需要添加 Origin。源码删除和 MCP 调用继续认证。文件字节走独立 HTTP，MCP 只传渲染控制和元数据。

### 7.2 局部预览、编码与拼图

```jsonc
// 检查第 300–359 帧（两端包含，共 60 帧），动画保持原来的时间位置
{"name":"submit_render","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts","compositionId":"Demo","frameRange":[300,359],"scale":0.5,"crf":26,"pixelFormat":"yuv420p","colorSpace":"bt709","imageFormat":"png","output":"out/preview.mp4"}}

// ProRes 母版：必须 .mov，使用 profile 控制质量，不传 CRF
{"name":"submit_render","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts","compositionId":"Demo","codec":"prores","proResProfile":"hq","output":"out/master.mov"}}

// 两行三列的抽帧检查；只快照/打包一次并复用同一浏览器
{"name":"render_contact_sheet","arguments":{"project":"upload:demo-<hash>/<revision>","entry":"src/index.ts","compositionId":"Demo","frames":[0,30,60,90,120,150],"columns":3,"scale":0.25,"output":"out/check.png"}}
```

| 视频选项 | 约定 |
| --- | --- |
| `frameRange` | 从 0 开始的 `[start,end]`，两端包含；按本次快照和 inputProps 的实际时长检查。未提供时沿用工程配置，通常渲染整条 |
| `codec` | `h264`（默认，`.mp4`）、`prores`（`.mov`）或 `wav`（只导出混音，默认 `out/audio.wav`） |
| `concurrency` | 单次渲染的并行帧数，上限取可用 CPU 数与服务端已配置的 `renderConcurrency` 中较小者 |
| `timeoutInMilliseconds` | 单次 Remotion 等待超时，例如 `60000`。省略时沿用工程设置或 Remotion 默认值，整次渲染仍受 `timeouts.renderMs` 限制 |
| `maxRate` / `bufferSize` | H.264 限制峰值码率时成对指定，例如 `20M`、`40M`，可配合 CRF |
| `crf` / `videoBitrate` | H.264 质量或目标码率，二者不能同时指定；CRF 0–51，码率示例 `8M`。CRF 与硬件编码请求不兼容 |
| `pixelFormat` | 工具 schema 列出的像素格式；ProRes HQ 默认 `yuv422p10le`，4444 profile 默认 `yuva444p10le`。最终文件不符合显式请求时校验失败 |
| `colorSpace` / `imageFormat` | `default`、`bt601`、`bt709`、`bt2020-ncl`；中间帧 `jpeg` 或 `png`。有限范围 H.264 建议一起指定 `pixelFormat:yuv420p,colorSpace:bt709,imageFormat:png` |
| `scale` | 大于 0、至多 16；缩放后尺寸必须满足像素格式要求，不改变 fps 或选帧范围 |
| `x264Preset` | H.264 的 `ultrafast` 至 `placebo` 标准预设；取舍速度与压缩效率 |
| `proResProfile` | `proxy`、`light`、`standard`、`hq`、`4444`、`4444-xq`；不能与 CRF、码率、x264 preset 混用 |
| `hardwareAcceleration` | `disable`、`if-possible`、`required`；控制视频编码，与 Chrome GL 是两件事；实际支持由工程本地 Remotion/编码器决定 |
| `gl` | `angle`、`swangle`、`egl`、`swiftshader`、`vulkan`、`angle-egl`；同样支持合成查询、单帧和拼图 |

显式传入的选项优先于工程配置；未提供的质量选项由工程本地 CLI 读取配置和默认值。服务始终固定受支持的输出类型、浏览器和路径。选项记录在任务 `params` 和详细 `result.requestedOptions` 中；`artifact.media` 报告 ffprobe 实测的像素格式、颜色范围/空间、码率和 ProRes profile。JPEG 路径可能保留全范围，单独指定 `yuv420p` 不能保证最终范围；显式选择 PNG/BT.709 能通过 Remotion 的转换路径输出有限范围，代价可能是帧生成更慢。

单帧和拼图可以排到队尾连续等待不足 5 分钟的渲染任务前面。正在执行的任务和排在前面的准备任务会先完成。

单帧和拼图均支持 `timeoutInMilliseconds`，用于 Remotion 内部等待。拼图要求帧号互不重复，保持请求顺序，默认 3 列、scale 0.25；限制每格宽高 ≤4096、整图 ≤1600 万像素，整个批次受 `timeouts.stillMs` 限制。拼图中某帧渲染出错会重试一次；仍失败时在该格标 ERR，其他帧继续。至少一帧成功且拼图通过校验时发布，result.partial 标明是否缺帧，详情列出 result.failedFrames。failFast:true 遇错立即停止。详细结果 `result.cells` 给出原帧号、秒数与图上坐标。拼图复用浏览器。在 Remotion 4.x（自 4.0.541 起）可设 `reusePage:true` 在一个页面内渲染多帧，适用于静帧与视频模式下画面一致的工程。普通单帧/视频仍使用 CLI，不依赖全局 Remotion，也不隐式升级工程版本。

### 7.3 状态、日志与 GPU

- `get_render_job` 无日志参数时默认 `view:"summary"`，`log.text` 为空，错误只带有界诊断；`view:"details"` 返回详细结果和日志（默认 8 KiB）。旧调用显式传 `logCursor`/`maxLogBytes` 时自动进入 details。显式 summary 与日志参数冲突。
- 日志 cursor 是同一任务的**字节偏移**，原样回传 `log.nextCursor`。越过末尾会调整到末尾并返回空日志；`cursorAdjusted` 表示调整，`truncatedBefore` 表示旧内容已轮转丢弃。UTF-8 单字超过请求字节预算时，返回 `minBytesRequired`；提高预算后使用原游标重试。每页上限仍为 256 KiB。
- 只等结束时传 `waitFor:"terminal", waitMs:20000`，每次最多等待 20 秒。要观察阶段切换可用 `waitFor:"phase"`。这两种模式以本次查询时的状态为准。
- 默认按 revision 等待。`sinceRevision` 可传上次响应的 revision；记录改变、任务终止或等待超时即返回。HTTP 断连只结束等待，不取消后台任务。只读查询传输失败可以退避重试，不能因此自动重新提交渲染。
- `timing` 报告总运行耗时、阶段耗时和 `phaseDurationsMs`。`renderFps` 使用近期实际帧进度；`frameEtaSeconds` 仅估算剩余帧渲染时间，不包含编码、验证和发布。样本不足、停滞或阶段切换后为 null；排队/历史无计时记录的任务 timing 为 null。中断恢复保留最后一次计时采样，终态不再给 ETA。
- `result.gpu` 来自**本次 CLI/helper 启动的真实渲染浏览器进程**，通过受管启动器观察 CDP，报告 renderer、vendor、能力与来源；无可靠证据时为 unknown，不从速度猜测。`swangle` 使用 SwiftShader 软件渲染。`get_server_info.browser.lastRenderGpu` 展示最近一次已验证渲染的缓存信息与时间，不启动浏览器或下载东西。
- GPU 的 Video Encode 能力不表示 FFmpeg 使用了硬件编码；当前 `gpu.videoEncoder` 无实际证据时保持 unknown。`REMOTION_MCP_ACCESS_LOG=1` 可记录 HTTP 请求 ID、工具名、游标、字节数、耗时和断连原因，不记录 token 或完整工具参数。

### 7.4 错误

失败时返回 `{"error": {"code", "message", "details"}}`（工具调用 `isError: true`，或任务记录的 `error`）。日志与错误中的路径已转换为工程相对路径或 `.remotion-mcp/...`，不会暴露服务端绝对路径和令牌。

## 8. 故障定位

| 错误码 / 现象 | 原因与处理 |
| --- | --- |
| HTTP 401 | MCP 或源码删除请求缺少/错误 Bearer 认证；工程 POST 和成品 GET/HEAD 不要求认证 |
| HTTP 403 | 请求带有未列入 `allowedOrigins` 的 Origin |
| `PROJECT_PATH_NOT_ALLOWED` / `PROJECT_PATH_INVALID` | 路径不是 `~/work/project/<name>` 形式，或经符号链接跳出了共享根 |
| `PROJECT_LOCK_REQUIRED` | 工程缺少 `package-lock.json`：在工程中执行 `npm install` 生成并提交 |
| `DEPENDENCY_INSTALL_FAILED` | 看 `details.reason`：`lock_mismatch`（锁文件与 package.json 不同步，重新 `npm install`）、`platform_unsupported`（依赖不支持服务端的系统或架构）、`network`（registry 不可达/代理）、`disk_full`、`npm_failed`；`details.log` 有 npm 输出 |
| `REMOTION_VERSION_MISMATCH` | `@remotion/*` 与 `remotion` 版本不一致：统一版本后重新 `prepare_project` |
| `PROJECT_NOT_READY` | 尚未准备，或 `package.json`/锁文件/服务端的 Node 已变化，或缓存被清理：调用 `prepare_project` |
| `PROJECT_BUSY` | 该工程有排队或运行中的操作（`details.jobIds`）；等待完成或取消后再试 |
| `BROWSER_UNAVAILABLE` | 托管浏览器下载失败或配置的浏览器无法启动；看 `details.reason`，可设置 `browserExecutable` 为本机 Chrome |
| `BUNDLE_FAILED` | 语法错误或缺失 import；`details.diagnostics` 给出 `src/xxx.tsx:行:列` |
| `ASSET_LOAD_FAILED` | 素材（`staticFile()` 等）不存在或无法加载 |
| `COMPOSITION_NOT_FOUND` / `FRAME_OUT_OF_RANGE` | 合成 ID 或帧号不对：先 `list_compositions` |
| `FRAME_TIMEOUT` | 切换到指定帧时超时。整片或指定帧范围的渲染会在原时限内重跑一次，并行数减半（最少 1）。详情含尝试次数、故障帧、已完成帧数、并行数和 CLI 输出的最近标签页消息 |
| `OPERATION_TIMEOUT` | `delayRender()` 未释放或超过 `timeouts.*`；检查工程或调大超时 |
| `OUTPUT_EXISTS` / `OUTPUT_PATH_INVALID` / `OUTPUT_WRITE_FAILED` | 目标已存在且未显式允许覆盖、或目标被活动任务占用 / 不在 `out/` 内、符号链接、扩展名与编码不匹配 / 共享目录不可写或空间不足 |
| `SOURCE_CHANGED` | 快照期间工程文件被修改；稍后重试 |
| `INTERRUPTED` | 服务重启或停止；重新提交 |
| `get_server_info.recoveryIssues` 非空 | 重启后有遗留进程无法确认已停止，相关工程保持忙碌直到进程退出（每 10 秒重试） |

更多细节：`get_render_job` 的日志（`log`）、`.remotion-mcp/data/logs/<jobId>.log`，以及后台服务的日志（macOS launchd 为 `service.log`）。

## 9. 清理

- `cleanup_project` 只删除该工程在服务端的可再生成数据（工作副本、`node_modules`、临时文件）。**不删除**：上传源码、托管成品、共享工程中的任何文件（包括 `out/` 成品）、其他工程的缓存、共用浏览器、任务记录和日志。
- 结果：`cleaned`（含 `reclaimedBytes`，为删除的普通文件逻辑大小之和）、`nothing_to_clean`、`partial`（`failures` 列出无法删除的项，环境已标记为未就绪）。
- 工程有排队或运行中的任务时返回 `PROJECT_BUSY`，不做任何删除；从未使用过的工程返回 `PROJECT_NOT_FOUND`。
- **清理后需要重新 `prepare_project`** 才能查询或渲染；旧任务及其成品摘要仍可查询。
- 整体重置：停止服务后删除 `.remotion-mcp/cache/`（保留 `data/` 中的任务记录；`config.json` 和 `token` 在安装目录，不受影响）。

## 10. 测试与验收记录

```bash
node scripts/seed-test-browser.mjs        # 一次性：为测试准备共用托管浏览器
npm run test:feature -- F04               # 单个 feature；也可 F10-F14、F04,F06，或不带参数跑全部自动化 feature
REMOTION_MCP_TOKEN_FILE=~/.config/remotion-mcp/token npm run test:e2e        # F21：Linux 私有目录中的上传/下载流程（另需 REMOTION_MCP_URL；也可用 REMOTION_MCP_TOKEN；test:e2e:http 为同一脚本）
REMOTION_DOWNLOAD_BASE=http://<host>:9005 F26_ARTIFACT_RECORD=docs/verification/<F21 运行目录>/feature-results.json npm run test:e2e:download  # F26：用 curl 匿名下载上一步产物，不读取令牌；需要 curl 和 ffmpeg
REMOTION_MCP_TOKEN_FILE=~/.config/remotion-mcp/token npm run test:e2e:shared # 旧共享目录流程，保留 virtiofs 失败复现
```

浏览器准备脚本默认联网下载。若下载因网络中断而失败，可在可用网络取得完整的 Chrome Headless Shell ZIP，传到运行测试的机器后导入（必须匹配该机器的系统和 CPU 架构，如 `mac-arm64`、`linux64`；文件名应含实际浏览器版本号）：

```bash
node scripts/seed-test-browser.mjs --zip /path/to/chrome-headless-shell-mac-arm64-VERSION.zip
```

导入只准备测试缓存；服务的浏览器仍由 `browserExecutable` 配置决定。导入缓存后的测试不验证首次联网下载；可用 `REMOTION_MCP_TEST_BROWSER_DOWNLOAD=1 npm run test:feature -- F09` 单独验证下载。服务下载失败时，也可按 §4.2 将 `browserExecutable` 设为本机 Chrome（macOS 如 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，Linux 如 `/usr/bin/google-chrome`），再重新启动服务并调用 `prepare_project`。

测试沙箱位于 `<系统临时目录>/remotion-mcp-tests`（不在仓库内，避免模块解析到仓库的 `node_modules`）。每次运行在 `docs/verification/<run-id>/` 写入 `feature-results.json`、`environment.json`、`commands-and-results.md`、`artifacts.json`。状态只有 `not_run/passed/failed/blocked`：需要跨主机或按文档人工操作的 feature 在单机自动测试中记为 `blocked`，依赖未通过的 feature 也不会记为通过。F22 的文档验收清单见 [`tests/acceptance/F22-documentation.md`](tests/acceptance/F22-documentation.md)。

`docs/verification/` 是本机运行记录，不纳入版本库（见 `.gitignore`）。

## 11. 实现说明

- 合成查询：Remotion CLI 没有机器可读的合成列表输出，因此 `list_compositions` 在工作副本中用**工程本地**的 `@remotion/renderer`（随 `@remotion/cli` 安装）执行 `getCompositions`；打包和渲染仍使用工程本地 CLI（`remotion bundle/still/render`）。
- 浏览器检查：以 CDP 打开一个真实页面并执行脚本来确认浏览器可用（Chrome Headless Shell 不支持 `--dump-dom`）。
- 媒体校验使用工作副本中 Remotion 自带的 `ffprobe`/`ffmpeg`，服务端无需另装。
- 限制：只支持 npm；输出格式为 PNG、H.264 MP4 和 ProRes MOV；新成品保存在服务端专用目录并经免认证 HTTP 下载，逻辑输出路径限于 out/；共享输出须显式 delivery:shared。cleanup_project 只清服务端缓存；上传源码通过 DELETE 删除。三类数据均有自动清理：托管产物按保留期，上传源码和工程缓存按闲置时间（缓存另有容量上限），忙碌工程不清理。

### 维护使用说明

- 改服务端校验、参数或错误码时，同步修改 `guide/contract.md` / `guide/workflow.md`，每条说法对照代码或实测。
- 升级验证用的 Remotion 版本时：对比上游 [remotion-dev/skills](https://github.com/remotion-dev/skills) 的变化，更新 `contract` 文首的版本、示例 `package.json` 和 F27 中的版本断言。
- 新增 topic：在 `guide/` 加文件并登记到 `src/guide.ts` 的 `GUIDE_TOPICS`（F27 会检查两者一致）。
- 改完运行 F27。

### 工具参数未刷新

原始 `tools/list` 包含 `submit_render` 的 `frameRange`、`delivery`、编码参数，以及 `get_render_job` 的 `view`、`waitMs`、`sinceRevision` 等字段，概要说明也逐项列出参数。先通过 `get_server_info` 确认版本为 0.5.0，再重新连接并刷新工具列表；若仍缺字段，在新会话中核对实际连接地址和实例。定位时同时比较初始化版本与原始 `tools/list`，不要仅凭重连状态判断。
