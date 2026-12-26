import { createInterface } from 'node:readline';
import './gateway/dist-server/server/index.js';

const control = createInterface({ input: process.stdin });
control.on('line', line => {
  if (line.trim() !== 'stop') return;
  control.close();
  process.emit('SIGINT');
});
