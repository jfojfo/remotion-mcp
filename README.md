# remotion-mcp

中文 · [English](README.en.md)

**让 AI Agent 把 Remotion 视频工程交给另一台电脑去渲染：上传工程、看预览、出成片、下载回来。**

[它是做什么的](#它是做什么的) · [能做什么](#能做什么) · [依赖什么](#依赖什么) · [上手](#上手) · [常用配置](#常用配置) · [自动清理](#自动清理) · [出问题时](#出问题时) · [详细说明](docs/guide.md)

## 它是做什么的

[Remotion](https://www.remotion.dev/) 用 React 代码写视频。真要把视频渲染出来，得装 npm 依赖、准备 Chrome、跑满 CPU，很多时候并不适合在写代码的那台机器上做。

这个项目是一个渲染服务，装在一台专门干活的电脑上（下文称"渲染机"，macOS 或 Linux 都行）。Claude Code、Codex 这类 Agent 通过 MCP 协议找它干活：

- **上传工程。** 把本地的 Remotion 工程打成一个包传上去，拿到一个版本号（"句柄"），以后都用它指代这一版。
- **先看再渲染。** 列出工程里有哪些视频（合成），渲染某一帧，或者一次抽几帧拼成一张图，确认画面没问题。
- **出成片。** 渲染 MP4、ProRes MOV 或只导出音频 WAV；可以只渲染其中一段。
- **下载回来。** 成片经过解码校验后才交付，客户端下载完再核对大小和 SHA-256。

调用方的电脑不需要装 Remotion。渲染机会按工程自己的 `package-lock.json` 安装依赖，用工程自带的 Remotion 版本渲染。视频文件走普通 HTTP 传输，不会塞进 Agent 的对话里。

## 一件事怎么转起来

```text
Agent：把 ~/videos/demo 渲染成 MP4
        │
        ▼
1. 上传：客户端把工程打包，HTTP 传到渲染机 → 拿到句柄 upload:demo-xxxx/版本号
        │
        ▼
2. 准备：prepare_project → 渲染机安装依赖、准备浏览器（依赖没变时直接复用，下次很快）
        │
        ▼
3. 预览：list_compositions 看有哪些视频 → render_still / render_contact_sheet 看几帧
        │
        ▼
4. 渲染：submit_render → get_render_job 查进度，直到 succeeded
        │
        ▼
5. 下载：客户端 pull 下载成片，核对大小和 SHA-256 后才保存到本地
```

渲染、准备这类耗时操作都是"先领号再查进度"：调用后立即返回任务号，再用 `get_render_job` 查询。改了代码就用同一个名字再上传一次，会得到新版本，旧版本和它的成品都不受影响。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 上传工程 | 打包上传，得到不可变的版本句柄；同样的内容重复上传，得到的还是同一个版本 |
| 准备环境 | 在渲染机上安装工程依赖、准备浏览器；依赖和运行环境不变时复用，不用每次重装 |
| 查看合成 | 列出工程里的视频 ID、尺寸、帧率、时长 |
| 单帧和拼图 | 渲染单帧 PNG；或一次渲染 1–24 帧，拼成一张标好帧号和秒数的图 |
| 渲染成片 | H.264 MP4、ProRes MOV、纯音频 WAV；支持只渲染某段帧、调整画质和编码参数 |
| 进度和日志 | 查看阶段、耗时、渲染速度、预计剩余时间；需要时查看详细日志 |
| 取消任务 | 取消排队中的任务，或停止正在运行的任务及其所有进程 |
| 校验后交付 | 成片经 ffprobe 和完整解码检查后才算完成；下载支持断点续传 |
| 自动清理 | 成品、上传的工程、依赖缓存都会按时自动清理，也能手动清理 |
| 自带说明书 | Agent 调用 `get_guide` 就能读到工程要满足的规则和完整调用流程，不用另装 skill |

一共 12 个 MCP 工具，完整列表和参数见[详细说明 §7](docs/guide.md#7-工具)。

**不提供的：**

- 渲染机暂未适配 Windows：取消任务和重启后的进程恢复依赖 Unix 的进程组和 `ps` 命令，启动器也是 sh 脚本。可以试试在 WSL2 里按 Linux 方式运行（未验证）。
- 工程只支持 npm，不支持 pnpm、yarn。
- 服务重启后，没跑完的任务不会自动续跑，需要重新提交。
- 不是代码沙箱：上传的工程会在渲染机上安装依赖、执行代码，只接受你信任的工程。

## 依赖什么

开始之前，下面这些要先准备好。

| 依赖 | 要求 | 没准备会怎样 |
| --- | --- | --- |
| **一台渲染机** | macOS（Apple Silicon 或 Intel）或 Linux，以普通用户运行。Linux 要装好 Chrome Headless Shell 需要的系统库（见 Remotion 文档 "Linux Dependencies"） | 没地方跑服务 |
| **Node.js 22 或更新** | 渲染机上要有，带 npm（已用 Node 24、npm 11 验证） | 服务无法启动 |
| **能上网** | 第一次准备工程时要访问 npm 源；浏览器第一次要从 Remotion 下载，也可以改用本机已装的 Chrome | 安装依赖或准备浏览器失败 |
| **符合要求的工程** | 根目录有 `package.json` 和 **`package-lock.json`**；依赖里有 `remotion`、`@remotion/cli`、`react`、`react-dom`；所有 `@remotion/*` 版本和 `remotion` 一致 | 准备阶段报错，比如 `PROJECT_LOCK_REQUIRED`、`REMOTION_VERSION_MISMATCH` |
| **支持 HTTP 的 MCP 客户端** | 支持 Streamable HTTP 和自定义请求头，比如 Claude Code | Agent 连不上服务 |
| **网络能通** | Agent 所在的电脑能访问渲染机的服务端口（默认 9005），防火墙要放行。对外提供服务时，通常在前面挂一个 Nginx 之类的 HTTPS 反向代理 | Agent 连不上服务 |

## 上手

下面是第一次部署的顺序。每一步的完整说明见[详细说明](docs/guide.md)。

**1. 在渲染机上安装**

服务装在一个独立目录里，和源码分开。下文源码放在 `~/src/remotion-mcp`，安装到 `~/work/tools/remotion-mcp`：

```bash
git clone <本仓库地址> ~/src/remotion-mcp
cd ~/src/remotion-mcp
npm ci
npm run package -- --out=~/work/tools/remotion-mcp
~/work/tools/remotion-mcp/remotion-mcp --version
```

安装目录不能放在共享文件夹、iCloud/Dropbox 这类同步目录里，它的上级目录里也不能有 `node_modules`。具体原因见[详细说明 §3](docs/guide.md#3-安装目录)。

**2. 生成令牌，并让服务对外监听**

Agent 调用 MCP 时要带一个令牌（至少 16 个字符）。在安装目录里生成令牌和配置文件：

```bash
cd ~/work/tools/remotion-mcp
(umask 077; openssl rand -hex 32 > token)
cat > config.json <<'EOF'
{"host": "0.0.0.0", "port": 9005}
EOF
chmod 600 config.json
```

`"host": "0.0.0.0"` 表示接受来自任何网卡的连接，这样别的电脑才能访问。不写 `config.json` 的话，服务默认只监听本机 `127.0.0.1`。

把令牌安全地复制到要用服务的电脑上，放在 `~/.config/remotion-mcp/token`（权限 600）。不要把令牌放进共享目录或代码仓库。

**3. 启动并检查**

```bash
~/work/tools/remotion-mcp/remotion-mcp           # 前台运行，Ctrl-C 停止
```

在 Agent 所在的电脑上检查能不能连通，返回 `{"ok":true}` 就是好了（把 `<渲染机IP>` 换成实际地址，比如 `192.168.1.20`）：

```bash
curl http://<渲染机IP>:9005/healthz
```

连不上的话，先检查渲染机的防火墙有没有放行 9005 端口。想长期运行，可以装成后台服务：macOS 用 launchd，Linux 用 systemd 这类进程管理器，见[详细说明 §5](docs/guide.md#5-启动与停止)。

**4. 在 Agent 里添加这个 MCP 服务**

以 Claude Code 为例：

```bash
claude mcp add --transport http remotion http://<渲染机IP>:9005/mcp --header "Authorization: Bearer <令牌>"
```

这条命令会把令牌明文写进 `~/.claude.json`。不想这样的话，可以每次连接时从令牌文件读取，做法见[详细说明 §6](docs/guide.md#6-客户端接入)。

如果前面挂了 Nginx 反向代理，就把地址换成代理的 HTTPS 地址，比如 `https://render.example.com/mcp`。代理要同时转发 `/mcp`、`/projects` 和 `/artifacts/` 这三个路径，并允许大文件上传，见[详细说明 §4.3](docs/guide.md#43-网络入口)。

**5. 试一下**

直接对 Agent 说："用 remotion 服务把 `~/videos/demo` 渲染成 MP4。"Agent 会先读 `get_guide` 里的说明，再按上面的流程上传、准备、渲染、下载。

也可以用自带的客户端命令手动走一遍。渲染机上它是安装目录里的 `~/work/tools/remotion-mcp/remotion-mcp-client`；在另一台电脑上，克隆本仓库后执行 `npm ci && npm run build`，用 `node dist/client.js`。下面统一写成 `remotion-mcp-client`：

```bash
export REMOTION_MCP_URL=http://<渲染机IP>:9005/mcp
remotion-mcp-client upload ~/videos/demo --name=demo                # 上传，返回句柄
# ……让 Agent 用这个句柄准备、渲染，拿到任务号 job_…
remotion-mcp-client pull job_… --output=~/videos/demo/final.mp4     # 下载并校验
```

## 常用配置

配置文件是安装目录里的 `config.json`，第一次启动时会自动生成。大多数情况下只需要关心下面几项：

```json
{
  "host": "0.0.0.0",
  "port": 9005,
  "allowedRoots": [],
  "maxConcurrentJobs": 1,
  "browserExecutable": null
}
```

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `host` / `port` | `127.0.0.1` / `9005` | 监听地址和端口。默认只接受本机连接；设为 `0.0.0.0` 后别的电脑才能访问 |
| `allowedRoots` | `["~/work/project"]` | 旧的共享目录模式允许读取的目录。只用上传方式的话设为 `[]` |
| `maxConcurrentJobs` | `1` | 同时跑几个任务。同一个工程的任务总是一个接一个跑 |
| `browserExecutable` | `null` | `null` 表示自动下载浏览器；下载不下来时，填本机 Chrome 的路径，比如 `/usr/bin/google-chrome` |
| `artifacts` / `uploads` / `cache` | 见下一节 | 成品、上传工程、依赖缓存的保留时间和容量 |

改完配置要重启服务。配置写错时服务不会启动，会列出哪个字段有问题。全部字段见[详细说明 §4.2](docs/guide.md#42-configjson)。

## 自动清理

渲染机上的东西会自己清理，不用担心磁盘被慢慢占满：

| 内容 | 默认规则 | 删掉之后 | 配置项 |
| --- | --- | --- | --- |
| 成片 | 生成 7 天后删除；总容量上限 20 GiB，存满时新成片会失败，不会挤掉还没到期的旧成片 | 下载链接返回 410，需要重新渲染 | `artifacts.retentionHours`、`artifacts.maxBytes` |
| 上传的工程版本 | 连续 7 天没用就删除 | 再用这个句柄会报 `PROJECT_EXPIRED`，重新上传即可 | `uploads.retentionHours` |
| 依赖缓存 | 连续 3 天没用就删除；总量超过 20 GiB 时，从最久没用的开始删 | 下次渲染会提示 `PROJECT_NOT_READY`，重新 `prepare_project` 即可 | `cache.retentionHours`、`cache.maxBytes` |

- 保留时间和缓存容量设为 `0` 就关闭对应规则（成片容量上限不能设为 0）。
- "用过"指上传、准备、查看合成、渲染或任务结束，每用一次就重新计时。
- 正在排队或渲染的工程不会被清理。
- 想马上释放某个工程的缓存，调用 `cleanup_project`；想删掉某个上传版本，用 `remotion-mcp-client delete-project <句柄>`。

## 出问题时

| 看到什么 | 怎么办 |
| --- | --- |
| HTTP 401 | 令牌缺失或不对。MCP 调用和删除工程需要令牌，上传和下载不需要 |
| `PROJECT_LOCK_REQUIRED` | 工程缺 `package-lock.json`：在工程里执行 `npm install`，再重新上传 |
| `DEPENDENCY_INSTALL_FAILED` | 依赖装不上。看 `details.reason`：锁文件不同步、网络不通、磁盘满，或依赖不支持渲染机的系统 |
| `PROJECT_NOT_READY` | 还没准备，或缓存已被清理：调用 `prepare_project` |
| `PROJECT_EXPIRED` | 这个上传版本太久没用，已被自动删除：重新上传 |
| `PROJECT_BUSY` | 这个工程还有任务在排队或运行：等它跑完，或先取消 |
| `BROWSER_UNAVAILABLE` | 浏览器下载失败或启动不了：把 `browserExecutable` 设成本机 Chrome |
| `BUNDLE_FAILED` | 代码有语法错误或缺少 import：`details.diagnostics` 会指出文件和行号 |
| `INTERRUPTED` | 服务重启或停止过：重新提交任务 |

完整的错误码表见[详细说明 §8](docs/guide.md#8-故障定位)。任务日志可以用 `get_render_job` 的 `view:"details"` 查看。

## 安全边界

- **对外服务时加一层 HTTPS。** 服务本身只提供 HTTP，对外开放时建议在前面挂 Nginx 之类的反向代理，由它提供 HTTPS。
- **上传和下载不需要令牌。** 能访问到服务的人都可以上传工程，知道下载地址就能下载成片。MCP 调用和删除工程需要令牌。如果不希望所有人都能用，可以在防火墙或反向代理上限制来源。
- **上传的工程会被执行。** 渲染机会安装工程的依赖、运行工程代码，它不是沙箱，只上传你信任的工程。
- **不泄露服务端信息。** 日志和返回结果里的路径都改写成相对路径；令牌不会出现在日志和响应里；下载链接里也不含令牌。

## 升级

拉取新代码后，重新执行一遍安装命令，再重启服务：

```bash
cd ~/src/remotion-mcp && git pull && npm ci
npm run package -- --out=~/work/tools/remotion-mcp
```

升级只替换程序本身，`config.json`、`token`、已上传的工程和成片都会保留。

## 更多文档

- [详细说明](docs/guide.md)：安装目录、全部配置、后台服务、客户端接入、工具参数、HTTP 接口、错误码、清理和测试
- [工程规则](guide/contract.md)：上传的工程要满足什么条件，附一个能直接跑的最小示例（Agent 通过 `get_guide` 读到的就是它）
- [调用流程](guide/workflow.md)：从打包到下载的调用顺序，以及每个错误码怎么处理
- [当前架构](docs/architecture.md)：数据怎么流动、存在哪里、什么时候被删除
- [实现与验收](docs/implementation-plan.md)：功能清单、验收范围和已知限制

## 开发

```bash
npm ci
npm run build
npm run test:feature -- F28    # 跑单个功能的测试；不带参数跑全部
```

测试的准备方法和验收记录见[详细说明 §10](docs/guide.md#10-测试与验收记录)。
