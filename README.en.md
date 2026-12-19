# remotion-mcp

[中文](README.md) · English

**Let an AI agent hand a Remotion video project to another computer for rendering: upload the project, preview it, render the final video and download it back.**

[What it does](#what-it-does) · [Features](#features) · [Requirements](#requirements) · [Getting started](#getting-started) · [Common settings](#common-settings) · [Automatic cleanup](#automatic-cleanup) · [Troubleshooting](#troubleshooting) · [Detailed guide (Chinese)](docs/guide.md)

## What it does

[Remotion](https://www.remotion.dev/) lets you write videos in React. Actually rendering them means installing npm dependencies, setting up Chrome and keeping the CPU busy, which is often not something you want to do on the machine where you write code.

This project is a rendering service that runs on a dedicated computer (called the "render machine" below; macOS or Linux). Agents such as Claude Code or Codex talk to it over MCP:

- **Upload a project.** Pack your local Remotion project and upload it. You get back a revision handle that refers to exactly this version from then on.
- **Look before you render.** List the videos (compositions) in the project, render a single frame, or render several frames into one contact sheet to check the picture.
- **Render the final video.** Render MP4, ProRes MOV or audio-only WAV, optionally just a range of frames.
- **Download it back.** A video is delivered only after it has been decoded and checked; the client verifies its size and SHA-256 after downloading.

The caller's computer does not need Remotion installed. The render machine installs dependencies from the project's own `package-lock.json` and renders with the project's own Remotion version. Video files travel over plain HTTP and never pass through the agent's conversation.

## How a job flows

```text
Agent: render ~/videos/demo to MP4
        │
        ▼
1. Upload: the client packs the project and sends it to the render machine over HTTP
           → returns a handle upload:demo-xxxx/<revision>
        │
        ▼
2. Prepare: prepare_project → the render machine installs dependencies and gets a browser ready
            (reused when nothing changed, so later runs are fast)
        │
        ▼
3. Preview: list_compositions shows the videos → render_still / render_contact_sheet shows a few frames
        │
        ▼
4. Render: submit_render → poll get_render_job until succeeded
        │
        ▼
5. Download: the client pulls the video and saves it locally only after checking size and SHA-256
```

Long operations such as preparing and rendering return a job ID immediately; you then check progress with `get_render_job`. After changing the code, upload again under the same name to get a new revision. Older revisions and their outputs are not affected.

## Features

| Feature | Description |
| --- | --- |
| Upload projects | Upload a packed project and get an immutable revision handle; uploading identical content again returns the same revision |
| Prepare the environment | Install the project's dependencies and a browser on the render machine; reused while dependencies and the runtime stay the same |
| List compositions | Video IDs, size, frame rate and duration |
| Stills and contact sheets | Render a single PNG frame, or 1–24 frames combined into one image labelled with frame numbers and seconds |
| Render videos | H.264 MP4, ProRes MOV, audio-only WAV; frame ranges, quality and encoding options |
| Progress and logs | Phase, elapsed time, render speed and estimated time left; detailed logs on request |
| Cancel jobs | Cancel a queued job, or stop a running job together with all its processes |
| Verified delivery | A video counts as finished only after ffprobe and a full decode pass; downloads can resume |
| Automatic cleanup | Outputs, uploaded projects and dependency caches are cleaned up automatically, or on demand |
| Built-in manual | Agents call `get_guide` to read the project rules and the full call sequence, so no extra skill needs to be installed |

There are 12 MCP tools in total; see [detailed guide §7](docs/guide.md#7-工具) for the full list and parameters.

**Not provided:**

- The render machine does not support Windows yet: cancelling jobs and recovering processes after a restart rely on Unix process groups and the `ps` command, and the launcher is an sh script. Running it the Linux way under WSL2 may work (not verified).
- Projects must use npm; pnpm and yarn are not supported.
- Jobs that were not finished when the service restarted are not resumed; submit them again.
- It is not a code sandbox: uploaded projects install dependencies and run code on the render machine, so only upload projects you trust.

## Requirements

Have the following ready before you start.

| Requirement | Details | What happens without it |
| --- | --- | --- |
| **A render machine** | macOS (Apple Silicon or Intel) or Linux, running as a regular user. On Linux, install the system libraries Chrome Headless Shell needs (see "Linux Dependencies" in the Remotion docs) | Nowhere to run the service |
| **Node.js 22 or later** | On the render machine, with npm (verified with Node 24 and npm 11) | The service does not start |
| **Internet access** | The first prepare needs the npm registry; the browser is downloaded from Remotion the first time, or you can use a locally installed Chrome | Installing dependencies or the browser fails |
| **A valid project** | `package.json` and **`package-lock.json`** in the project root; dependencies include `remotion`, `@remotion/cli`, `react` and `react-dom`; every `@remotion/*` package has the same version as `remotion` | Prepare fails, e.g. with `PROJECT_LOCK_REQUIRED` or `REMOTION_VERSION_MISMATCH` |
| **An MCP client with HTTP support** | Supports Streamable HTTP and custom request headers, e.g. Claude Code | The agent cannot connect |
| **Network access** | The agent's computer can reach the render machine's service port (9005 by default) and the firewall allows it. For a public-facing service, put an HTTPS reverse proxy such as Nginx in front | The agent cannot connect |

## Getting started

The steps below cover a first deployment. Each step is described in full in the [detailed guide](docs/guide.md) (Chinese).

**1. Install on the render machine**

The service lives in its own install directory, separate from the source. Below, the source is in `~/src/remotion-mcp` and the service is installed to `~/work/tools/remotion-mcp`:

```bash
git clone <repository URL> ~/src/remotion-mcp
cd ~/src/remotion-mcp
npm ci
npm run package -- --out=~/work/tools/remotion-mcp
~/work/tools/remotion-mcp/remotion-mcp --version
```

Do not put the install directory in a shared folder or a synced folder such as iCloud or Dropbox, and make sure none of its parent directories contains `node_modules`. See [detailed guide §3](docs/guide.md#3-安装目录) for why.

**2. Create a token and listen on all interfaces**

Agents must send a token (at least 16 characters) with MCP calls. Create the token and a config file in the install directory:

```bash
cd ~/work/tools/remotion-mcp
(umask 077; openssl rand -hex 32 > token)
cat > config.json <<'EOF'
{"host": "0.0.0.0", "port": 9005}
EOF
chmod 600 config.json
```

`"host": "0.0.0.0"` accepts connections on every network interface, so other computers can reach the service. Without `config.json`, the service listens only on `127.0.0.1`.

Copy the token securely to each computer that will use the service and save it as `~/.config/remotion-mcp/token` (mode 600). Never put the token in a shared folder or a repository.

**3. Start and check**

```bash
~/work/tools/remotion-mcp/remotion-mcp           # runs in the foreground; Ctrl-C stops it
```

From the agent's computer, check the connection; `{"ok":true}` means it works (replace `<render-machine-ip>` with the real address, e.g. `192.168.1.20`):

```bash
curl http://<render-machine-ip>:9005/healthz
```

If it does not connect, first check that the render machine's firewall allows port 9005. To keep the service running, install it as a background service: launchd on macOS, or a process manager such as systemd on Linux. See [detailed guide §5](docs/guide.md#5-启动与停止).

**4. Add the MCP server to your agent**

For Claude Code:

```bash
claude mcp add --transport http remotion http://<render-machine-ip>:9005/mcp --header "Authorization: Bearer <token>"
```

This command stores the token in plain text in `~/.claude.json`. To avoid that, read the token from the token file on each connection instead; see [detailed guide §6](docs/guide.md#6-客户端接入).

If an Nginx reverse proxy sits in front, use the proxy's HTTPS address instead, e.g. `https://render.example.com/mcp`. The proxy must forward all three paths `/mcp`, `/projects` and `/artifacts/`, and allow large uploads; see [detailed guide §4.3](docs/guide.md#43-网络入口).

**5. Try it**

Just tell the agent: "Use the remotion service to render `~/videos/demo` to MP4." The agent reads the instructions from `get_guide` first, then uploads, prepares, renders and downloads as described above.

You can also walk through it by hand with the bundled client. On the render machine it is `~/work/tools/remotion-mcp/remotion-mcp-client` in the install directory; on another computer, clone this repository, run `npm ci && npm run build` and use `node dist/client.js`. Both are written as `remotion-mcp-client` below:

```bash
export REMOTION_MCP_URL=http://<render-machine-ip>:9005/mcp
remotion-mcp-client upload ~/videos/demo --name=demo                # upload; prints the handle
# ...have the agent prepare and render with this handle to get a job ID job_…
remotion-mcp-client pull job_… --output=~/videos/demo/final.mp4     # download and verify
```

## Common settings

The config file is `config.json` in the install directory; it is created on first start. Most of the time only these fields matter:

```json
{
  "host": "0.0.0.0",
  "port": 9005,
  "allowedRoots": [],
  "maxConcurrentJobs": 1,
  "browserExecutable": null
}
```

| Field | Default | Purpose |
| --- | --- | --- |
| `host` / `port` | `127.0.0.1` / `9005` | Listen address and port. By default only local connections are accepted; set `0.0.0.0` so other computers can connect |
| `allowedRoots` | `["~/work/project"]` | Directories the legacy shared-folder mode may read. Set `[]` if you only use uploads |
| `maxConcurrentJobs` | `1` | How many jobs run at once. Jobs of the same project always run one after another |
| `browserExecutable` | `null` | `null` downloads a browser automatically; if that fails, set the path of a local Chrome, e.g. `/usr/bin/google-chrome` |
| `artifacts` / `uploads` / `cache` | See next section | Retention and size limits for outputs, uploaded projects and dependency caches |

Restart the service after changing the config. An invalid config stops the service from starting and lists the fields that are wrong. See [detailed guide §4.2](docs/guide.md#42-configjson) for every field.

## Automatic cleanup

The render machine cleans up after itself, so the disk does not slowly fill up:

| What | Default rule | After deletion | Settings |
| --- | --- | --- | --- |
| Rendered outputs | Deleted 7 days after creation; total limit 20 GiB. When full, new outputs fail instead of pushing out older outputs that have not expired | The download link returns 410; render again | `artifacts.retentionHours`, `artifacts.maxBytes` |
| Uploaded project revisions | Deleted after 7 days without use | Using the handle returns `PROJECT_EXPIRED`; upload again | `uploads.retentionHours` |
| Dependency caches | Deleted after 3 days without use; above 20 GiB in total, the least recently used are deleted first | The next render reports `PROJECT_NOT_READY`; run `prepare_project` again | `cache.retentionHours`, `cache.maxBytes` |

- Set a retention time or the cache size limit to `0` to turn that rule off (the output size limit cannot be 0).
- "Use" means an upload, prepare, composition query, render or the end of a job; each use restarts the clock.
- Projects with queued or running jobs are never cleaned up.
- To free a project's cache right away, call `cleanup_project`; to delete an uploaded revision, run `remotion-mcp-client delete-project <handle>`.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| HTTP 401 | The token is missing or wrong. MCP calls and project deletion need the token; uploads and downloads do not |
| `PROJECT_LOCK_REQUIRED` | The project has no `package-lock.json`: run `npm install` in the project, then upload again |
| `DEPENDENCY_INSTALL_FAILED` | Dependencies could not be installed. Check `details.reason`: lock file out of sync, network unreachable, disk full, or a dependency that does not support the render machine's system |
| `PROJECT_NOT_READY` | Not prepared yet, or the cache was cleaned up: call `prepare_project` |
| `PROJECT_EXPIRED` | This uploaded revision went unused too long and was deleted: upload again |
| `PROJECT_BUSY` | The project still has queued or running jobs: wait for them, or cancel them first |
| `BROWSER_UNAVAILABLE` | The browser could not be downloaded or started: set `browserExecutable` to a local Chrome |
| `BUNDLE_FAILED` | Syntax error or missing import: `details.diagnostics` points to the file and line |
| `INTERRUPTED` | The service restarted or stopped: submit the job again |

See [detailed guide §8](docs/guide.md#8-故障定位) for the full error code table. Job logs are available from `get_render_job` with `view:"details"`.

## Security

- **Add HTTPS for public access.** The service itself speaks plain HTTP; when exposing it, put a reverse proxy such as Nginx in front to provide HTTPS.
- **Uploads and downloads need no token.** Anyone who can reach the service can upload projects, and anyone who knows a download URL can download the output. MCP calls and project deletion require the token. To restrict who can use it, limit source addresses in the firewall or reverse proxy.
- **Uploaded projects are executed.** The render machine installs the project's dependencies and runs its code. It is not a sandbox; only upload projects you trust.
- **No server details leak.** Paths in logs and responses are rewritten as relative paths; the token never appears in logs or responses; download URLs contain no token.

## Upgrading

Pull the new code, run the install command again, then restart the service:

```bash
cd ~/src/remotion-mcp && git pull && npm ci
npm run package -- --out=~/work/tools/remotion-mcp
```

An upgrade replaces only the program; `config.json`, `token`, uploaded projects and outputs are kept.

## More documentation

- [Detailed guide](docs/guide.md) (Chinese): install directory, all settings, background services, client setup, tool parameters, HTTP API, error codes, cleanup and tests
- [Project contract](guide/contract.md): what an uploaded project must satisfy, with a minimal working example (this is what agents read through `get_guide`)
- [Workflow](guide/workflow.md): the call sequence from packing to downloading, and how to handle each error code
- [Architecture](docs/architecture.md) (Chinese): how data flows, where it is stored and when it is deleted
- [Implementation and acceptance](docs/implementation-plan.md) (Chinese): feature list, acceptance scope and known limitations

## Development

```bash
npm ci
npm run build
npm run test:feature -- F28    # run one feature's tests; no argument runs all of them
```

See [detailed guide §10](docs/guide.md#10-测试与验收记录) for test setup and acceptance records.
