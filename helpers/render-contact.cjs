'use strict';
// A bounded batch with one project-local browser. Video rendering stays on the CLI.
const {createRequire} = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const readStdin = () => new Promise(resolve => {
  let data = ''; process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => data += chunk);
  process.stdin.on('end', () => resolve(data));
});
async function main() {
  const p = JSON.parse(await readStdin());
  const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
  const cliRequire = createRequire(projectRequire.resolve('@remotion/cli/package.json'));
  const r = cliRequire('@remotion/renderer');
  const chromiumOptions = {gl: p.gl ?? null};
  const browser = await r.openBrowser('chrome', {browserExecutable: p.browserExecutable, chromiumOptions, logLevel: 'error'});
  try {
    const composition = await r.selectComposition({serveUrl: p.serveUrl, id: p.compositionId, inputProps: p.inputProps, puppeteerInstance: browser, timeoutInMilliseconds: p.timeoutMs, logLevel: 'error'});
    for (const frame of p.frames) if (frame >= composition.durationInFrames) throw new Error(`Frame ${frame} is out of range (duration ${composition.durationInFrames})`);
    const width = Math.floor(composition.width * p.scale);
    const height = Math.floor(composition.height * p.scale);
    if (width < 1 || height < 1 || width > 4096 || height > 4096 || (width * (height + 24) * p.frames.length) > 16000000) throw new Error('Contact sheet exceeds the 16 million pixel or 4096px cell limit; reduce scale');
    fs.mkdirSync(p.outDir, {recursive: true});
    const common = {serveUrl: p.serveUrl, composition, inputProps: p.inputProps, puppeteerInstance: browser,
      imageFormat: 'png', scale: p.scale, timeoutInMilliseconds: p.timeoutMs, logLevel: 'error'};
    const fileFor = frame => path.join(p.outDir, `frame-${frame}.png`);
    const completed = new Set();
    if (p.reusePage) {
      const version = cliRequire('@remotion/renderer/package.json').version;
      const [major, minor, patch] = version.split('.').map(Number);
      if (major !== 4 || !(minor > 0 || patch >= 541)) throw new Error('reusePage requires Remotion 4.0.541 or newer within 4.x');
      try {
        await r.renderFrames({...common, frames: p.frames, concurrency: 1, outputDir: null,
          onStart() {}, onFrameUpdate() {},
          onFrameBuffer(buffer, frame) {
            fs.writeFileSync(fileFor(frame), buffer);
            completed.add(frame);
            console.log(`Rendered ${completed.size}/${p.frames.length}`);
          },
        });
      } catch (error) {
        if (p.failFast) throw error;
        console.error('Batch render failed; continuing with individual frames:', error.message);
      }
    }
    const failedFrames = [];
    for (const frame of p.frames) {
      if (completed.has(frame)) continue;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await r.renderStill({...common, frame, output: fileFor(frame)});
          completed.add(frame);
          break;
        } catch (error) {
          if (p.failFast) throw error;
          if (attempt === 2) {
            failedFrames.push({frame, error: String(error.message ?? error).slice(0, 512)});
            if (failedFrames.length === p.frames.length) throw error;
          }
        }
      }
      console.log(`Rendered ${completed.size + failedFrames.length}/${p.frames.length}`);
    }
    console.log('__REMOTION_MCP_RESULT__ ' + JSON.stringify({failedFrames, width: composition.width, height: composition.height, fps: composition.fps, durationInFrames: composition.durationInFrames}));
  } finally { await browser.close({silent: true}); }
}
main().catch(error => { console.error(error.stack ?? String(error)); process.exitCode = 1; });
