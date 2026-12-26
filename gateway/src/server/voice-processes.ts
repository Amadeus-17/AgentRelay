import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

export interface VoiceWorker {
  run(input: string): Promise<string>;
  close(): void;
}
export interface VoiceProcesses {
  asr(dir: string): VoiceWorker;
  style(dir: string, model: string, threads: number, examples: string[]): VoiceWorker;
}
interface ProcessHost {
  launch(file: string, args: string[]): ChildProcessWithoutNullStreams;
  port(): Promise<number>;
  fetch: typeof fetch;
}

const host: ProcessHost = {
  launch: (file, args) => spawn(file, args, { windowsHide: true, stdio: 'pipe' }),
  port: () => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => address && typeof address !== 'string' ? resolve(address.port) : reject(new Error('port')));
    });
  }),
  fetch: (...args) => fetch(...args),
};

const system = '将用户的语音转写文本改写为用户的手打叙述风格：保持原意与全部数字、路径、英文术语完全不变，精简口语冗余并整理为清晰干练的表达，不扩写、不回答问题。';

export function localVoiceProcesses(io: ProcessHost = host): VoiceProcesses {
  return {
    asr(dir) {
      const child = io.launch(join(dir, 'venv', 'Scripts', 'python.exe'),
        ['-u', '-X', 'utf8', join(dir, 'bin', 'asr-worker.py')]);
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let pending: { resolve: (s: string) => void; reject: (e: Error) => void } | undefined;
      let dead = false;
      const fail = () => {
        dead = true;
        pending?.reject(new Error('asr-worker'));
        pending = undefined;
      };
      child.stderr.resume();
      child.on('error', fail).on('exit', fail);
      child.stdin.on('error', fail);
      lines.on('line', line => {
        if (!pending) return;
        try {
          const data = JSON.parse(line);
          if (typeof data.text !== 'string') throw new Error();
          pending.resolve(data.text);
          pending = undefined;
        } catch { fail(); }
      });
      return {
        run: audioInput => new Promise((resolve, reject) => {
          if (dead || pending) { reject(new Error('asr-worker')); return; }
          pending = { resolve, reject };
          const payload = audioInput.startsWith('file:')
            ? { audioPath: audioInput.slice(5) }
            : { audioBase64: audioInput };
          child.stdin.write(JSON.stringify(payload) + '\n');
        }),
        close() { fail(); lines.close(); child.kill(); },
      };
    },
    style(dir, model, threads, examples) {
      let child: ChildProcessWithoutNullStreams | undefined;
      let dead = false, url = '';
      const abort = new AbortController();
      const stop = () => { dead = true; abort.abort(); };
      async function start() {
        const port = await io.port();
        if (dead) throw new Error('closed');
        url = 'http://127.0.0.1:' + port;
        child = io.launch(join(dir, 'bin', 'llama-server.exe'), [
          '-m', model, '--host', '127.0.0.1', '--port', String(port), '-t', String(threads),
          '-c', '4096', '--parallel', '1', '--no-webui',
        ]);
        child.stdout.resume();
        child.stderr.resume();
        child.on('error', stop).on('exit', stop);
        for (let i = 0; i < 200 && !dead; ++i) {
          const response = await io.fetch(url + '/health', { redirect: 'error',
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1000)]) }).catch(() => undefined);
          await response?.body?.cancel();
          if (response?.ok && !dead) return;
          await sleep(150, undefined, { signal: abort.signal });
        }
        throw new Error('style-start');
      }
      return {
        async run(input) {
          if (!child) await start();
          if (dead) throw new Error('style-exit');
          const instruction = examples.length ? system + '\n下列仅为表达风格示例，不要引入示例中的内容。\n' +
            JSON.stringify(examples) : system;
          const response = await io.fetch(url + '/v1/chat/completions', {
            method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: [{ role: 'system', content: instruction }, { role: 'user', content: input }],
              cache_prompt: true, temperature: 0.1, max_tokens: Math.min(1024, Math.max(64, Math.ceil(input.length * 1.8) + 24)) }),
            signal: abort.signal,
          });
          if (!response.ok) { await response.body?.cancel(); throw new Error('style-http'); }
          const data = await response.json() as { choices?: { message?: { content?: unknown }; finish_reason?: string }[] };
          const choice = data.choices?.[0];
          if (typeof choice?.message?.content !== 'string' || choice.finish_reason === 'length') throw new Error('style-response');
          return choice.message.content;
        },
        close() { stop(); child?.kill(); },
      };
    },
  };
}

// One in-flight request per worker. A timed-out process is discarded before the next line can arrive.
export class WarmWorker {
  private timer: NodeJS.Timeout | undefined;
  private current: VoiceWorker | undefined;
  private key = '';
  private busy = false;
  private disposed = false;

  constructor(private idleMs: number) {}

  async run(key: string, create: () => VoiceWorker, input: string, timeout: number) {
    if (this.busy || this.disposed) throw new Error('busy');
    this.busy = true;
    clearTimeout(this.timer);
    let deadline: NodeJS.Timeout | undefined;
    try {
      if (!this.current || this.key !== key) {
        this.release();
        this.current = create();
        this.key = key;
      }
      return await Promise.race([this.current.run(input), new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('timeout')), timeout);
      })]);
    } catch (error) {
      this.release();
      throw error;
    } finally {
      clearTimeout(deadline);
      this.busy = false;
      if (this.current) this.timer = setTimeout(() => this.release(), this.idleMs).unref();
    }
  }
  private release() {
    this.current?.close();
    this.current = undefined;
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.release();
  }
}
