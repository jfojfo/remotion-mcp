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
  const r = createRequire(projectRequire.resolve('@remotion/cli/package.json'))('@remotion/renderer');
  const chromiumOptions = {gl: p.gl ?? null};
  const browser = await r.openBrowser('chrome', {browserExecutable: p.browserExecutable, chromiumOptions, logLevel: 'error'});
  try {
    const composition = await r.selectComposition({serveUrl: p.serveUrl, id: p.compositionId, inputProps: p.inputProps, puppeteerInstance: browser, timeoutInMilliseconds: p.timeoutMs, logLevel: 'error'});
    for (const frame of p.frames) if (frame >= composition.durationInFrames) throw new Error(`Frame ${frame} is out of range (duration ${composition.durationInFrames})`);
    const width = Math.floor(composition.width * p.scale);
    const height = Math.floor(composition.height * p.scale);
    if (width < 1 || height < 1 || width > 4096 || height > 4096 || (width * (height + 24) * p.frames.length) > 16000000) throw new Error('Contact sheet exceeds the 16 million pixel or 4096px cell limit; reduce scale');
    fs.mkdirSync(p.outDir, {recursive: true});
    for (const [index, frame] of p.frames.entries()) {
      await r.renderStill({serveUrl: p.serveUrl, composition, inputProps: p.inputProps, puppeteerInstance: browser, frame, imageFormat: 'png', scale: p.scale, output: path.join(p.outDir, `frame-${frame}.png`), timeoutInMilliseconds: p.timeoutMs, logLevel: 'error'});
      console.log(`Rendered ${index + 1}/${p.frames.length}`);
    }
    console.log('__REMOTION_MCP_RESULT__ ' + JSON.stringify({width: composition.width, height: composition.height, fps: composition.fps, durationInFrames: composition.durationInFrames}));
  } finally { await browser.close({silent: true}); }
}
main().catch(error => { console.error(error.stack ?? String(error)); process.exitCode = 1; });
