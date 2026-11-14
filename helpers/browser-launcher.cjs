// Copied into each render's private temp directory with an executable Node shebang.
// Transparently launches the configured browser, then observes THAT process via CDP.
'use strict';
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const settings = JSON.parse(process.env.REMOTION_MCP_GPU_SETTINGS);
const child = spawn(settings.executable, process.argv.slice(2), {stdio: ['pipe', 'pipe', 'pipe']});
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.stdout.pipe(process.stdout);
let socket;
let timer;
let stderr = '';
const finish = () => {
  clearTimeout(timer);
  try { socket?.close(); } catch {}
};
child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk);
  if (socket) return;
  stderr = (stderr + chunk.toString('utf8')).slice(-16384);
  const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
  if (!match) return;
  // Only connect to the loopback endpoint emitted by this child.
  const url = new URL(match[1]);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
  socket = new WebSocket(url);
  timer = setTimeout(finish, 5000);
  socket.addEventListener('error', finish);
  socket.addEventListener('open', () => socket.send(JSON.stringify({id: 1, method: 'SystemInfo.getInfo'})));
  socket.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(String(event.data));
      if (message.id !== 1) return;
      if (message.result?.gpu) {
        const gpu = message.result.gpu;
        const renderer = gpu.auxAttributes?.glRenderer ?? null;
        const info = {
          source: 'render-process', observedAt: new Date().toISOString(),
          glRequested: settings.gl ?? null, renderer,
          vendor: gpu.auxAttributes?.glVendor ?? null,
          acceleration: /swiftshader|llvmpipe|software/i.test(renderer ?? '') ? 'software' :
            /metal|nvidia|radeon|intel|apple|adreno/i.test(renderer ?? '') ? 'hardware' : 'unknown',
          devices: (gpu.devices ?? []).slice(0, 8).map(d => ({vendor: d.vendorString ?? null, device: d.deviceString ?? null})),
          featureStatus: gpu.featureStatus ?? {},
          // Browser GPU capability does not identify the video encoder used by FFmpeg.
          videoEncoder: {source: 'unknown', encoder: null},
        };
        const file = settings.output + '.tmp';
        fs.writeFileSync(file, JSON.stringify(info), {mode: 0o600});
        fs.renameSync(file, settings.output);
      }
      finish();
    } catch { finish(); }
  });
});
child.on('error', (error) => { finish(); process.stderr.write(error.message + '\n'); process.exitCode = 1; });
child.on('exit', (code, signal) => {
  finish();
  process.stdin.unpipe(child.stdin);
  process.stdin.pause();
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
