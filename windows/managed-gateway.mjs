import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const control = createInterface({ input: process.stdin });
let start;
let stopped = false;
const ready = process.env.DESKDUO_MANAGED_START === '1' ? new Promise(resolve => { start = resolve; }) : Promise.resolve();
function stop() {
  if (stopped) return;
  stopped = true;
  start?.();
  process.emit('SIGINT');
}
control.on('line', line => {
  if (line.trim() === 'start') { start?.(); start = undefined; }
  if (line.trim() === 'stop') stop();
});
control.on('close', stop);
await ready;
if (!stopped) await import('./gateway/dist-server/server/index.js');
if (!stopped && process.env.DESKDUO_MANAGED_START === '1' && path.isAbsolute(process.env.DATA_DIR ?? '')) {
  const request = path.join(process.env.DATA_DIR, '.agentrelay-stop-' + process.pid + '.json');
  const poll = setInterval(async () => {
    try {
      const read = await readFile(request, 'utf8');
      if (read.length > 1024) return;
      const marker = JSON.parse(read);
      const age = Date.now() - Date.parse(marker.at);
      if (marker.pid === process.pid && /^[a-f0-9-]{36}$/i.test(marker.id) && age >= 0 && age < 20_000) {
        clearInterval(poll);
        stop();
      }
    } catch { /* No valid updater request. Continue serving the paired app. */ }
  }, 500).unref();
}
