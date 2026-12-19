# remotion-mcp work loop

The order of HTTP calls and MCP tools for turning a local Remotion project into a downloaded video.
What the project must look like is in topic `contract`: read it first. `get_server_info` →
`fileTransfer` holds the full HTTP contract with the live limits; this topic does not repeat them.

`<base>` is the MCP endpoint URL with its trailing `/mcp` removed, keeping any proxy prefix
(`https://render.example/proxy/mcp` → `https://render.example/proxy`). Project upload and artifact
download need no credentials; MCP calls and project deletion need the Bearer token your MCP client
already sends.

## 1. Build and pack locally

1. Write the project following `contract`; run `npm install` so `package-lock.json` is current.
2. Pack the project root itself, leaving out the paths of contract rule 7. This command behaves the
   same with GNU tar (Linux) and bsdtar (macOS): `-name` prunes at any depth, `-path ./out` only at
   the project root, so `src/out/` or `public/dist/` stay in the archive.

   ```bash
   cd ./my-video && find . \( -name node_modules -o -name .git -o -name .remotion -o -name .remotion-mcp \
       -o -name .cache -o -name .turbo -o -name .parcel-cache -o -name __MACOSX -o -name .Spotlight-V100 \
       -o -name .Trashes -o -name .fseventsd -o -name .TemporaryItems -o -name .DS_Store -o -name Thumbs.db \
       -o -name desktop.ini -o -name '._*' -o -path ./out -o -path ./build -o -path ./dist -o -path ./.npm \
       -o -path ./.idea -o -path ./.vscode \) -prune -o ! -type d -print \
     | COPYFILE_DISABLE=1 tar -czf /tmp/project.tar.gz -T -
   ```

   Symlinks are packed as links and the upload is rejected (`UPLOAD_INVALID`, `details.path` names
   the entry): replace them with copies. Do not exclude more than this: anything else the project
   needs at render time must be in the archive.

## 2. Upload

`POST <base>/projects?name=<name>` with `Content-Type: application/gzip` and the raw archive as body:

```bash
curl -q --fail-with-body -X POST "<base>/projects?name=my-video" \
  -H "Content-Type: application/gzip" --data-binary @/tmp/project.tar.gz
```

The 201 response's `project` (`upload:<project-id>/<revision>`) is the handle for every tool below.
Uploading the same name again after edits returns a new revision and reuses installed dependencies
when `package.json` and `package-lock.json` are unchanged. 409 `UPLOAD_BUSY`: retry shortly.

## 3. Prepare

1. `prepare_project` with `project` and `entry` (e.g. `src/index.ts`) returns a `jobId`.
2. Poll `get_render_job` with `jobId`, `waitFor: "terminal"` and `waitMs: 20000` until `status` is `succeeded`, `failed`,
   `cancelled` or `interrupted`. Each call waits up to 20 seconds. Use `waitFor: "phase"` for the next
   phase or status change. For progress updates, omit `waitFor` and pass the last `revision` as
   `sinceRevision`. The default view is a bounded summary.
3. On success, the top-level `warnings` lists imports of packages not declared in `package.json`:
   fix them. `result.dependenciesReused` and `result.runtime` are in the summary; the installed
   Remotion/React versions (`result.versions`) need `view: "details"`. The first prepare runs
   `npm ci` and may download the browser (minutes); later revisions with the same dependencies reuse
   them.

Prepare again whenever `package.json` or `package-lock.json` changes; other tools then fail with
`PROJECT_NOT_READY`. Source-only changes need only a new upload.

## 4. Inspect

- `list_compositions` (synchronous) with `project`, `entry` and optional `inputProps`: ids, size,
  fps and `durationInFrames`. Use these ids and frame counts; do not guess them.
- `render_still` with `compositionId` and `frame` renders one PNG; `render_contact_sheet` with
  `frames` (up to 24 zero-based frames, e.g. start, middle, last) renders one labelled PNG at scale
  0.25. Both return a `jobId`; poll as in step 3, then download (step 6) and look at the image
  before rendering video. Previews can pass video jobs queued for less than five minutes. An
  active job or an earlier prepare for the same workspace must finish first.

A contact sheet accepts 1–24 distinct frames. It retries a frame error once. A verified sheet with
missing frames has job status `succeeded`, `result.partial: true` and ERR cells. Details include
`result.failedFrames` with frame numbers and errors. Use `failFast: true` to stop at the first error.
For expensive initialization, `reusePage: true` renders the selected frames on one page
(Remotion 4.x from 4.0.541). This uses video-frame rendering. Leave it off for projects that
depend on still-only behavior. If the batch errors, the service keeps completed frames and
renders the remaining cells individually unless `failFast` is set.
Invalid requests, all frames failing or the batch exceeding its server deadline fail the job.

## 5. Render

`submit_render` with `project`, `entry`, `compositionId`, optional `inputProps` and `output`
(a logical name such as `out/final.mp4`; it is not written into the project):

- H.264 (default) needs `.mp4`; `codec: "prores"` needs `.mov` and uses `proResProfile`, not `crf`.
- For narration or music edits, `codec: "wav"` renders the composition's audio mix to
  `out/audio.wav` by default. It accepts `frameRange` for checking a short section.
- `concurrency` sets the number of parallel frames, up to the server's configured limit and available
  CPUs. `timeoutInMilliseconds` sets Remotion's delayRender timeout (minimum 7000 ms), e.g. `60000`. Omit these options
  to use the existing service and project defaults. All three render tools accept
  `timeoutInMilliseconds` for renderer waits. The server separately limits the render process with
  `limits.timeoutsMs.stillMs` (still or whole sheet) or `renderMs` (video, including retries).
  Bundle and verification have their own deadlines. A 300000 ms renderer wait allows a film to run longer than five minutes.
- For H.264 delivery, try `imageFormat: "png", pixelFormat: "yuv420p", colorSpace: "bt709"`
  and check `artifact.media.colorRange`. For high-detail scenes try `crf: 25, x264Preset: "slow",
  maxRate: "20M", bufferSize: "40M"`. Render a representative motion segment before estimating final size.
- Submission and job status include the one-based pending queue position. Running jobs and project locks
  affect start time. Summary includes `inputPropsSha256`; details also include `params.inputProps`.
  If a status connection resets, query the same job ID again.
- `frameRange: [start, end]` is zero-based and inclusive: `[0, 29]` renders 30 frames. Omit it for
  the full composition. Draft quickly with `scale: 0.5` and a short `frameRange`.
- Poll `get_render_job`; `progress` and `timing.frameEtaSeconds` track the frame stage. The job only
  succeeds after ffprobe and a full decode verified the file; `artifact.media` reports the actual
  codec, size, fps, frame count and audio.

## 6. Download and verify

From a succeeded job's `artifact`: `GET <base><artifact.downloadPath>` with no Authorization header
(Range resume supported). Check the local byte count equals `artifact.bytes` and the SHA-256 equals
`artifact.sha256` before using the file. An exact pending output path returns HTTP 409 with `ARTIFACT_NOT_READY`. Unknown paths return 404. Artifacts expire at `artifact.expiresAt` (HTTP 410 afterwards); without
`expiresAt` they are kept until the operator removes them. Download soon after the job succeeds.

```bash
curl -q --fail -o final.mp4 "<base><artifact.downloadPath>"
sha256sum final.mp4        # macOS: shasum -a 256 final.mp4; compare with artifact.sha256
```

## 7. Finish

- `cleanup_project` with `project` deletes the server's dependency cache and temp files (keeps uploaded
  sources and artifacts). The next prepare reinstalls.
- All revisions under the same project ID share the dependency cache. One cleanup is sufficient.
- Use `list_project_revisions` with an uploaded handle and `delete_project_revision` with the exact
  handle to remove its source through the authenticated MCP connection. The HTTP equivalent is
  `DELETE <base>/projects/<project-id>/<revision>` (the handle without `upload:`) with the Bearer
  token. Neither step deletes downloadable artifacts.
- `cancel_render_job` stops a queued or running job.
- The server also cleans up by itself. Limits are in `get_server_info` (`storage.uploadedProjects`,
  `storage.cache`, `storage.artifacts`; `retentionHours: 0` means that rule is off):
  - an uploaded revision unused for `uploads.retentionHours` is deleted (using it means re-uploading
    the same content, prepare, list_compositions or a render); its handle then fails with
    `PROJECT_EXPIRED`;
  - a project cache unused for `cache.retentionHours`, or the least recently used ones when caches
    exceed `cache.maxBytes`, is deleted; the next render reports `PROJECT_NOT_READY`;
  - busy projects are never cleaned; only prepare, renders and list_compositions reject an expired handle. Keep your local project: it is the source of truth.

## When something fails

There are two places errors come from:

- **Upload (HTTP).** `POST /projects` checks the archive and the manifest. A failure is an HTTP status
  with JSON `{error: "<CODE>", message, details?}`. `details` names the offending path or dependencies.
- **Jobs (MCP).** A failed or interrupted job has `status: "failed"` or `"interrupted"` and `error: {code, message, details}`. In the
  default summary view `details` holds only `phase`, `diagnostics` (the error lines, often with file
  and line) and sometimes `hint`. Call `get_render_job` with `view: "details"` for the full `details`
  (`reason`, `missing`, `mismatched`, ...) and the log.

Upload errors:

| Status / code | Usual cause | Do |
| --- | --- | --- |
| 400 `PROJECT_MANIFEST_REQUIRED` / `PROJECT_LOCK_REQUIRED` | No `package.json` / `package-lock.json` at the archive root, or an enclosing directory | Pack from inside the project as in step 1; run `npm install` |
| 400 `UPLOAD_INVALID` | Archive holds an excluded path, a link or a case collision (`details.path`) | Repack following contract rules 7–8 |
| 400 `INVALID_ARGUMENT` | Archive entry with an absolute or `..` path (`details.value`), or an invalid `name` | Pack from inside the project as in step 1 |
| 400 `UNSUPPORTED_LOCAL_DEPENDENCY` | `workspaces`, `link:`/`file:..` dependencies (`details.dependencies`) | Make the project self-contained (contract rule 4) |
| 413 `UPLOAD_TOO_LARGE`, 400 `SNAPSHOT_TOO_LARGE` | Over the size or file-count limits in `fileTransfer.upload.limits` | Remove unused assets |
| 409 `UPLOAD_BUSY` | Another upload is running | Retry shortly |
| 507 `PROJECT_CAPACITY` | Server storage for uploaded sources is full | Delete unused revisions (step 7) |

Job errors:

| Code | Usual cause | Do |
| --- | --- | --- |
| `DEPENDENCY_INSTALL_FAILED` | `npm ci` failed; `details.reason` (details view) is `lock_mismatch`, `network`, `platform_unsupported`, `disk_full` or `npm_failed` | `lock_mismatch`: rerun `npm install` locally, re-upload, prepare again. `network`: see contract rule 1 on registry URLs |
| `PROJECT_DEPENDENCY_MISSING` / `REMOTION_VERSION_MISMATCH` | Required package missing, or `@remotion/*` versions differ | Contract rules 2–3 |
| `PROJECT_NOT_READY` | Dependencies changed since the last prepare, or the cache was cleaned | `prepare_project` again |
| `PROJECT_BUSY` | Another job holds this project | Wait for it or cancel it |
| `PROJECT_EXPIRED` | The uploaded revision was unused longer than `uploads.retentionHours` and was deleted | Upload again (step 2), then prepare |
| `PROJECT_NOT_FOUND` | The revision was deleted with `delete_project_revision`, or the handle is unknown | Upload again (step 2) |
| `ENTRY_NOT_FOUND` | `entry` is not in the upload | Use the project-relative path, e.g. `src/index.ts` |
| `PROJECT_CONFIG_INVALID` | Remotion CLI could not load the project TypeScript configuration | Include the file named in diagnostics and upload again |
| `BUNDLE_FAILED` | Syntax error, missing import or undeclared package | Read `diagnostics`; fix and re-upload |
| `COMPOSITION_NOT_FOUND` / `FRAME_OUT_OF_RANGE` | Wrong id or frame | Take both from `list_compositions` |
| `ASSET_LOAD_FAILED` | File missing from `public/`, or a remote URL failed | Contract rule 11 |
| `FRAME_TIMEOUT` | Chrome timed out switching to the named frame | For `submit_render`, the service restarts the render once with fewer parallel frames within the original deadline. Inspect `view: "details"` for the frame count, attempt, reported concurrency, host free memory and recent CLI-reported tab messages. |
| `OPERATION_TIMEOUT` | `delayRender()` never cleared, or `calculateMetadata` never resolved | Contract rule 12 |
| `VERIFY_FAILED` | Output does not match the request (e.g. pixel format or range) | Read `details` (details view); follow `hint` when present |
| `INTERRUPTED` | The service restarted while the job was queued or running | Submit again |
| `ARTIFACT_CAPACITY` | Server artifact storage is full | Report to the server operator |
