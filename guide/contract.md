# Remotion project contract (via remotion-mcp)

Read this before you write, pack or upload a Remotion project for this server. You author the project
on your own machine, upload it as a tar.gz, and the server installs, bundles and renders it on its own host
with the project's own Remotion version. A project that breaks these rules is rejected at upload or
`prepare_project`, or renders wrong frames. The order of tools and HTTP calls is in topic `workflow`.
Verified with Remotion 4.0.541 and React 19.2.0; adapted in part from the upstream Remotion agent
skills (`remotion-dev/skills` 4.0.547).

## Not for you here

- Upstream Remotion skills and docs tell you to open Remotion Studio, run `npx remotion render` or
  `npx remotion still`, or render on Lambda. On this server, preview with `render_still` /
  `render_contact_sheet` and render with `submit_render`. Your machine needs no browser and no
  Remotion render; it only needs Node/npm to create `package-lock.json`.
- You have no shell on the server. Do not try to read or send the MCP Bearer token for uploads or
  downloads; they are public HTTP routes (see `get_server_info` → `fileTransfer`).
- Studio-only features (`<Interactive.*>` editing, WebMCP, Studio props editor) have no effect on
  renders here. Newer upstream APIs exist only in newer Remotion versions: use only APIs that exist in
  the version your lock file pins.

## Project layout

```text
package.json          at the archive root, no enclosing project-name directory
package-lock.json     required (npm only)
src/index.ts          entry: calls registerRoot()
src/Root.tsx          registers <Composition> elements
src/...               components
public/...            images, audio, video, fonts used via staticFile()
remotion.config.ts    optional
```

## The rules

1. **npm and a lock file.** `package.json` and `package-lock.json` sit at the archive root and agree
   with each other: the server runs `npm ci`, so a stale lock fails with `DEPENDENCY_INSTALL_FAILED`
   (`reason: lock_mismatch`). Run `npm install` locally after every dependency change. `yarn.lock`,
   `pnpm-lock.yaml` and `bun.lockb` are not used. The lock may be created on any OS: npm records every
   platform's optional Remotion binaries in it (`@remotion/compositor-*`), so the server installs the
   ones for its own platform. The server downloads packages from the lock's `resolved` URLs, so they
   must point to a registry the server can reach; a lock resolved against a private registry fails with `DEPENDENCY_INSTALL_FAILED`
   (`reason: network`).
2. **Required dependencies.** Declare `remotion`, `@remotion/cli`, `react` and `react-dom` in
   `dependencies` or `devDependencies` (else `PROJECT_DEPENDENCY_MISSING`). The server does not
   check the Remotion version, but it relies on Remotion 4 CLI and renderer APIs: use a recent 4.0.x
   release (verified with 4.0.541). Remotion 3 and early 4.0 releases fail in unpredictable places.
3. **One Remotion version.** Every installed `@remotion/*` package must have exactly the version of
   `remotion` (else `REMOTION_VERSION_MISMATCH`). Pin exact versions without `^` or `~` for
   `remotion` and every `@remotion/*` package; `npx remotion add <pkg>` run locally adds a matching version.
4. **Self-contained dependencies.** No `workspaces`, no `link:`, `workspace:` or `portal:` specs, no
   `file:` or path dependency that points outside the project (else `UNSUPPORTED_LOCAL_DEPENDENCY`).
   Every package imported from `src/` must be declared in `package.json`: undeclared imports produce
   a warning in the `prepare_project` result, and missing packages fail with `BUNDLE_FAILED`.
5. **Entry.** The entry file (usually `src/index.ts`) calls `registerRoot()` with a component that
   renders `<Composition>` elements. Pass the same project-relative entry path to every tool; a
   missing file fails with `ENTRY_NOT_FOUND`. `list_compositions` returns exactly what the root
   registers (id, size, fps, duration after `calculateMetadata`).
6. **Composition ids and sizes.** `id` may contain only `a-z`, `A-Z`, `0-9`, `-` and CJK unified
   ideographs U+4E00–U+9FFF (Remotion rule; no `_`, spaces, dots, kana or hangul). For H.264 (`yuv420p`) keep width and height even, also after `scale`.
7. **What to leave out.** These are dropped when the server snapshots the project, and an upload
   archive that contains them is rejected: `node_modules`, `.git`, `.remotion`, `.remotion-mcp`,
   `.cache`, `.turbo`, `.parcel-cache`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `__MACOSX`,
   `.Spotlight-V100`, `.Trashes`, `.fseventsd`, `.TemporaryItems` and `._*` files at any depth, and
   `out/`, `build/`, `dist/`, `.npm/`, `.idea/`, `.vscode/` at the root only. The pack command in
   topic `workflow` leaves out exactly these. So
   never keep sources or assets in a root `out/`, `build/` or `dist/`. The live list and size limits
   are in `get_server_info` → `fileTransfer.upload`.
8. **Regular files only.** No symlinks or hard links: replace them with real copies before packing
   (`cp -L` resolves a symlink). No absolute or `..` paths, no two paths that differ only by case.
9. **Animate from the frame.** Everything visible is a function of `useCurrentFrame()`; derive
   timing with `interpolate()`, `spring()` and `Easing`, and get `fps` from `useVideoConfig()` for
   seconds-to-frames. CSS `transition`/`animation`, Tailwind animation classes, `requestAnimationFrame`
   and timers do not render correctly. Place things in time with `<Sequence from durationInFrames>`
   or `<Series>`.
10. **Deterministic.** Frames are rendered out of order and in parallel. Use `random('seed')` from
    `remotion`, never `Math.random()`; no `Date.now()`/`new Date()` for anything visible; no state
    that accumulates across frames.
11. **Assets.** Put files in `public/` and reference them with `staticFile('name.png')`, through
    Remotion components: `<Img>`, `<Html5Audio>`/`<Audio>`, `<OffthreadVideo>`/`<Video>` (pick the
    ones your Remotion version exports). A missing file fails with `ASSET_LOAD_FAILED`. Remote URLs
    are fetched by the server at render time; prefer uploading the file.
12. **Wait for async work.** Data, fonts or anything loaded asynchronously must be wrapped in
    `delayRender()` / `continueRender()` (or computed in `calculateMetadata`). A handle that is never
    cleared fails the job with `OPERATION_TIMEOUT` (Remotion's default is 30 s per handle).
13. **Fonts.** The server renders with its own system fonts, which differ from yours. For text that must
    look the same, ship the font in `public/` and load it with `FontFace` + `staticFile()` inside
    `delayRender()`, or use `@remotion/google-fonts` (fetched from the network at render time).
14. **Props.** `defaultProps` and `inputProps` are JSON. `inputProps` passed to a tool are merged
    over `defaultProps`; use `calculateMetadata` to derive duration or size from props.
15. **Project config.** Include root-level `tsconfig.json` when shipping `remotion.config.ts`. `remotion.config.ts` is read by the bundle step (e.g. a webpack override) and
    by `render_still` and `submit_render` (e.g. `Config.setCrf()`, `setPixelFormat()`,
    `setProResProfile()`); per-call tool options override it. The server always sets the codec
    (`codec`, default H.264), the still image format (PNG), the props, the browser and the log level,
    and the frame concurrency when the operator configured one, so those config settings never
    apply. `render_contact_sheet` and `list_compositions` ignore its render settings.

For synthesized Web Audio, render to WAV with `OfflineAudioContext` before upload. Pack the WAV in `public/` and add `<Html5Audio src={staticFile("sound.wav")} />` to the composition to include its audio in the video.

## Minimal example

These four files are a complete project that prepares without warnings. Create them, run
`npm install` to write `package-lock.json`, then follow topic `workflow`.

```json title="package.json"
{
  "name": "my-video",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@remotion/cli": "4.0.541",
    "react": "19.2.0",
    "react-dom": "19.2.0",
    "remotion": "4.0.541"
  }
}
```

```ts title="src/index.ts"
import {registerRoot} from 'remotion';
import {RemotionRoot} from './Root';

registerRoot(RemotionRoot);
```

```tsx title="src/Root.tsx"
import React from 'react';
import {Composition} from 'remotion';
import {Title} from './Title';

export const RemotionRoot: React.FC = () => (
	<Composition
		id="Title"
		component={Title}
		width={1280}
		height={720}
		fps={30}
		durationInFrames={90}
		defaultProps={{text: 'Hello from remotion-mcp'}}
	/>
);
```

```tsx title="src/Title.tsx"
import React from 'react';
import {AbsoluteFill, Sequence, interpolate, random, spring, useCurrentFrame, useVideoConfig} from 'remotion';

const Dots: React.FC = () => {
	const frame = useCurrentFrame();
	return (
		<>
			{Array.from({length: 12}, (_, i) => (
				<div
					key={i}
					style={{
						position: 'absolute',
						left: `${random(`x-${i}`) * 100}%`,
						top: `${random(`y-${i}`) * 100}%`,
						width: 16,
						height: 16,
						borderRadius: 8,
						backgroundColor: '#3fa9f5',
						opacity: interpolate(frame, [0, 20], [0, 0.6], {extrapolateRight: 'clamp'}),
					}}
				/>
			))}
		</>
	);
};

export const Title: React.FC<{text: string}> = ({text}) => {
	const frame = useCurrentFrame();
	const {fps} = useVideoConfig();
	const enter = spring({frame, fps, config: {damping: 200}});
	return (
		<AbsoluteFill style={{backgroundColor: '#101820'}}>
			<Dots />
			<Sequence from={Math.round(0.5 * fps)}>
				<AbsoluteFill style={{justifyContent: 'center', alignItems: 'center'}}>
					<div
						style={{
							color: '#ffffff',
							fontFamily: 'sans-serif',
							fontSize: 96,
							fontWeight: 700,
							opacity: enter,
							translate: `0 ${interpolate(enter, [0, 1], [40, 0])}px`,
						}}
					>
						{text}
					</div>
				</AbsoluteFill>
			</Sequence>
		</AbsoluteFill>
	);
};
```

Upstream Remotion documentation (https://www.remotion.dev/docs) covers further APIs: transitions,
audio, video, captions, Lottie, three.js. Check that an API exists in your pinned version before
using it.
