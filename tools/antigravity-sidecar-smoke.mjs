// One-shot Antigravity command sidecar. Use restart_policy "never".
//   node antigravity-sidecar-smoke.mjs help
//   node antigravity-sidecar-smoke.mjs send <qaDir> <allowedConversationId> <operationId>
//   node antigravity-sidecar-smoke.mjs new <qaDir> <boundQaProjectId> <operationId>
// qaDir is a fresh %TEMP%/deskduo-ag-qa-* directory. Its UTF-8 job.json contains
// {conversationId OR projectId, operationId, prompt}. Pin the IDs independently
// in the launch arguments. For new, the host must bind the sidecar to this QA
// project in advance; agentapi does not take a project argument.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ready = 'Reply with DESKDUO_QA_READY only';
const sendPrompts = [
  'Reply with DESKDUO_QA_ACK only',
  'Wait 45 seconds using a local sleep tool then reply with only the Chinese word for apple',
  'Change the fruit to orange and reply with only the two Chinese characters for orange',
  'Use a file reading tool to read the README file in this test project then reply only with the Chinese word for apple',
];

function isFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function agentapiOnPath() {
  const name = process.platform === 'win32' ? 'agentapi.exe' : 'agentapi';
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    if (isFile(candidate)) return { executable: candidate };
    if (process.platform === 'win32') {
      for (const ext of ['.cmd', '.bat']) {
        const wrapper = path.join(directory, 'agentapi' + ext);
        if (isFile(wrapper)) return { executable: wrapper };
      }
    }
  }
  return { status: 'agentapi_missing' };
}

function callAgentapi(executable, args) {
  const help = args[0] === '--help';
  const options = {
    stdio: help ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    maxBuffer: 128 * 1024,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 30_000,
  };
  let result;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    // Only the checked UUID and hardcoded ASCII phrases reach cmd. The pathname
    // is passed as cwd, never expanded or inserted into a command line.
    const wrapper = path.basename(executable);
    if (wrapper !== 'agentapi.cmd' && wrapper !== 'agentapi.bat') return 'invalid_arguments';
    let line;
    if (help && args.length === 1) line = wrapper + ' --help';
    if (args[0] === 'new-conversation' && args.length === 2 && args[1] === ready) {
      line = wrapper + ' new-conversation "' + ready + '"';
    }
    if (args[0] === 'send-message' && args.length === 3 && uuid.test(args[1]) && sendPrompts.includes(args[2])) {
      line = wrapper + ' send-message ' + args[1] + ' "' + args[2] + '"';
    }
    if (!line) return 'invalid_arguments';
    const cmd = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
    result = spawnSync(cmd, ['/d', '/v:off', '/s', '/c', line], {
      ...options, cwd: path.dirname(executable), windowsVerbatimArguments: true,
    });
  } else {
    result = spawnSync(executable, args, options);
  }
  if (result.error?.code === 'ENOENT') return 'agentapi_missing';
  if (result.error?.code === 'ETIMEDOUT') return 'agentapi_timeout';
  if (result.error) return 'agentapi_unavailable';
  if (result.status === 0) return 'ok';
  if (!help) return 'cli_failed';
  const usage = (result.stdout || '') + (result.stderr || '');
  return /\busage\b/i.test(usage) && /\b(send-message|new-conversation)\b/i.test(usage)
    ? 'help_usage_nonzero' : 'help_nonzero';
}

function readQaJob(directory, command) {
  if (!path.isAbsolute(directory) || !/^deskduo-ag-qa-[\w-]+$/.test(path.basename(directory))) {
    throw new Error();
  }
  const canonical = realpathSync(directory);
  if (path.relative(realpathSync(tmpdir()), canonical) !== path.basename(directory) ||
      !lstatSync(directory).isDirectory()) throw new Error();
  const jobPath = path.join(canonical, 'job.json');
  if (!lstatSync(jobPath).isFile()) throw new Error();
  const json = readFileSync(jobPath, 'utf8').replace(/^\uFEFF/, '');
  return { job: JSON.parse(json), claim: path.join(canonical, command + '.attempted') };
}

export function runSmoke(argv, findAgentapi = agentapiOnPath, call = callAgentapi, canDispatch = () => true) {
  const [command, directory, target, operationId] = argv;
  const helpOnly = command === 'help' && argv.length === 1;
  if (!helpOnly && (!['new', 'send'].includes(command) || argv.length !== 4)) return 'invalid_arguments';

  let input;
  if (!helpOnly) {
    try {
      input = readQaJob(directory, command);
    } catch {
      return 'invalid_qa_job';
    }
    const { job } = input;
    if (!job || (command === 'send' ? !sendPrompts.includes(job.prompt) : job.prompt !== ready)) {
      return 'invalid_qa_job';
    }
    const rawTarget = command === 'new' ? job.projectId : job.conversationId;
    if (rawTarget !== target || job.operationId !== operationId ||
        !/^[a-z\d][a-z\d_-]{0,127}$/i.test(operationId) || !uuid.test(target)) {
      return 'target_or_operation_mismatch';
    }
  }

  const { executable, status: lookupStatus } = findAgentapi();
  if (!executable) return lookupStatus;
  const helpStatus = call(executable, ['--help']);
  if (helpOnly) return helpStatus === 'ok' ? 'help_ok' : helpStatus;
  if (!['ok', 'help_nonzero', 'help_usage_nonzero'].includes(helpStatus)) return helpStatus;
  if (!canDispatch()) return 'expired';
  try {
    // Claim before invoking the CLI. A crash or timeout may follow real delivery.
    writeFileSync(input.claim, '', { flag: 'wx' });
  } catch (error) {
    return error.code === 'EEXIST' ? 'already_attempted' : 'claim_failed';
  }
  const args = command === 'new' ? ['new-conversation', ready] : ['send-message', target, input.job.prompt];
  const status = call(executable, args);
  return status === 'ok' ? 'cli_accepted' : status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let status;
  try {
    status = runSmoke(process.argv.slice(2));
  } catch {
    status = 'probe_failed';
  }
  console.log(JSON.stringify({ status }));
  process.exitCode = status === 'help_ok' || status === 'cli_accepted' ? 0 : 1;
}
