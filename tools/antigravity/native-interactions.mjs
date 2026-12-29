import { createHash } from 'node:crypto';

const nativeId = /^[A-Za-z0-9_-]{1,128}$/;
const maxStepIndex = 0xffffffff;
const maxPending = 32;
const maxViewBytes = 64 * 1024;
const permissionScopeOnce = 1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && !value.includes('\0') && Boolean(value.trim());
}

function hasOnlyKeys(value, keys) {
  return isRecord(value) && Object.keys(value).every(key => keys.includes(key));
}

function permissionView(request) {
  const { action, target } = isRecord(request.resource) ? request.resource : {};
  if (!hasText(action, 256) || !hasText(target, 8192)) return;
  const scopes = request.approvalScopeFilter;
  const canAllow = scopes === undefined || (Array.isArray(scopes) && (!scopes.length ||
    scopes.includes(permissionScopeOnce) || scopes.includes('PERMISSION_SCOPE_ONCE')));
  return { kind: 'permission', action, target, canAllow,
    ...(hasText(request.actionDescription, 2048) ? { description: request.actionDescription } : {}) };
}

function filePermissionView(request) {
  const target = request.absolutePathUri;
  if (!hasText(target, 8192) || !/^file:\/\/\//i.test(target) || /[\x00-\x1f\x7f]/.test(target)) return;
  try {
    const uri = new URL(target);
    if (uri.protocol === 'file:' && !uri.host && uri.pathname !== '/' && !uri.search && !uri.hash) {
      return { kind: 'file_permission', action: 'file_access', target, canAllow: true };
    }
  } catch { /* Ignore malformed native paths. */ }
}

function commandView(step) {
  if (!isRecord(step.runCommand)) return;
  const { commandLine, proposedCommandLine, cwd, sandboxOverride } = step.runCommand;
  if (sandboxOverride === true || (commandLine && proposedCommandLine && commandLine !== proposedCommandLine)) return;
  const command = commandLine || proposedCommandLine;
  if (!hasText(command, 32767)) return;
  return { kind: 'run_command', commandLine: command, ...(hasText(cwd, 4096) ? { cwd } : {}) };
}

function questionView(request) {
  if (!Array.isArray(request.questions) || !request.questions.length || request.questions.length > 16) return;
  const questions = [];
  for (const item of request.questions) {
    if (!isRecord(item) || !hasText(item.question, 4096) || !Array.isArray(item.options) ||
        !item.options.length || item.options.length > 32 ||
        (item.isMultiSelect !== undefined && typeof item.isMultiSelect !== 'boolean')) return;
    const options = [];
    const ids = new Set();
    for (const option of item.options) {
      if (!isRecord(option) || !hasText(option.id, 128) || !hasText(option.text, 2048) || ids.has(option.id)) return;
      ids.add(option.id);
      options.push({ id: option.id, text: option.text });
    }
    questions.push({ question: item.question, isMultiSelect: item.isMultiSelect === true, options });
  }
  return { kind: 'ask_question', questions };
}

function clip(value, maxLength = 2048) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/\0/g, '').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength - 1) + '…' : cleaned;
}

// All 10 actionable Cortex RequestedInteraction variants whose CascadeUserInteraction reply is `{ confirm: bool }`.
// (`openBrowserSetup`, `confirmBrowserSetup`, and `deploy` remain desktop-only hints for safety.)
const confirmInteractionMeta = {
  approvalInteraction: {
    kind: 'approval_interaction',
    title: '允许执行此操作？',
    describe: (step, req) => ({
      description: clip(approvalSummary(req) || (step.metadata?.toolCall?.name ? `请求确认操作：${step.metadata.toolCall.name}` : 'Antigravity 请求你的确认以继续执行。'), 512),
      target: clip(approvalSummary(req) || approvalSummary(step) || step.type || 'approval_interaction', 2048),
    }),
  },
  mcp: {
    kind: 'mcp_tool',
    title: '允许调用 MCP 工具？',
    describe: (step, req) => {
      const mcp = isRecord(step.mcpTool) ? step.mcpTool : {};
      const server = clip(mcp.serverName || mcp.serverInfo?.name, 256);
      const toolName = clip(mcp.toolCall?.name, 256);
      const rawArgs = clip(mcp.toolCall?.argumentsJson, 2048);
      const header = [server && `MCP · ${server}`, toolName].filter(Boolean).join(' / ');
      const fallback = approvalSummary(req);
      return {
        description: header ? `请求调用 ${header}` : (fallback || '请求调用 MCP 工具。'),
        target: [header, rawArgs].filter(Boolean).join('\n') || fallback || 'mcp_tool',
      };
    },
  },
  sendCommandInput: {
    kind: 'send_command_input',
    title: '允许向终端发送输入？',
    describe: (step, req) => {
      const cmd = isRecord(step.sendCommandInput) ? step.sendCommandInput : {};
      const input = clip(cmd.input, 2048);
      const action = cmd.terminate === true ? '终止终端命令' : '向运行中的终端发送输入';
      return {
        description: cmd.commandId ? `${action}（${clip(cmd.commandId, 128)}）` : (approvalSummary(req) || action),
        target: input || (cmd.terminate === true ? '[终止命令]' : clip(cmd.commandId, 256) || approvalSummary(req) || 'send_command_input'),
      };
    },
  },
  readUrlContent: {
    kind: 'read_url_content',
    title: '允许读取网页内容？',
    describe: (step, req) => {
      const url = clip(step.readUrlContent?.url, 2048) || approvalSummary(req);
      return { description: 'Antigravity 请求读取外部网页内容。', target: url || 'read_url_content' };
    },
  },
  openBrowserUrl: {
    kind: 'open_browser_url',
    title: '允许打开浏览器网址？',
    describe: (step, req) => {
      const url = clip(step.openBrowserUrl?.url, 2048) || approvalSummary(req);
      return { description: 'Antigravity 请求在内置浏览器中打开网址。', target: url || 'open_browser_url' };
    },
  },
  browserAction: {
    kind: 'browser_action',
    title: '允许执行浏览器操作？',
    describe: (step, req) => {
      const sub = isRecord(step.browserSubagent) ? step.browserSubagent : {};
      const reqSummary = approvalSummary(req);
      const target = reqSummary || clip(sub.taskName || sub.task || approvalSummary(step), 2048);
      return { description: reqSummary || 'Antigravity 请求继续执行浏览器操作。', target: target || 'browser_action' };
    },
  },
  executeBrowserJavascript: {
    kind: 'execute_browser_javascript',
    title: '允许执行浏览器脚本？',
    describe: (step, req) => {
      const js = isRecord(step.executeBrowserJavascript) ? step.executeBrowserJavascript : {};
      const desc = clip(js.title || js.javascriptDescription, 512) || approvalSummary(req) || 'Antigravity 请求在浏览器页面中执行 JavaScript。';
      const target = clip(js.javascriptSource || js.pageId, 2048) || approvalSummary(req) || 'execute_browser_javascript';
      return { description: desc, target };
    },
  },
  captureBrowserScreenshot: {
    kind: 'capture_browser_screenshot',
    title: '允许截取浏览器画面？',
    describe: (step, req) => {
      const shot = isRecord(step.captureBrowserScreenshot) ? step.captureBrowserScreenshot : {};
      const target = clip(shot.screenshotName || shot.pageId, 1024) || approvalSummary(req) || 'capture_browser_screenshot';
      return { description: 'Antigravity 请求截取当前浏览器页面画面。', target };
    },
  },
  clickBrowserPixel: {
    kind: 'click_browser_pixel',
    title: '允许点击浏览器页面？',
    describe: (step, req) => {
      const click = isRecord(step.clickBrowserPixel) ? step.clickBrowserPixel : {};
      const coords = Number.isFinite(click.x) && Number.isFinite(click.y) ? `(${click.x}, ${click.y})` : '';
      const target = [clip(click.clickType, 64), coords, clip(click.pageId, 256)].filter(Boolean).join(' ') || approvalSummary(req) || 'click_browser_pixel';
      return { description: 'Antigravity 请求在浏览器页面执行点击操作。', target };
    },
  },
  runExtensionCode: {
    kind: 'run_extension_code',
    title: '允许执行扩展代码？',
    describe: (step, req) => {
      const ext = isRecord(step.runExtensionCode) ? step.runExtensionCode : {};
      const desc = clip(ext.userFacingExplanation, 512) || approvalSummary(req) || 'Antigravity 请求执行编辑器扩展代码。';
      const target = clip(ext.code, 2048) || clip(ext.language, 64) || approvalSummary(req) || 'run_extension_code';
      return { description: desc, target };
    },
  },
};

const confirmProtoByKind = Object.fromEntries(
  Object.entries(confirmInteractionMeta).map(([protoKey, meta]) => [meta.kind, protoKey]),
);

function confirmView(protoKey, step, request) {
  const meta = confirmInteractionMeta[protoKey];
  if (!meta) return;
  const { description, target } = meta.describe(step, request);
  return { kind: meta.kind, title: meta.title, action: meta.kind, target, description, canAllow: true };
}

function elicitationView(request) {
  const mode = clip(request.mode, 64) || 'form';
  const serverName = clip(request.serverName, 256);
  const message = clip(request.message, 4096) || '请求你的确认以继续执行。';
  const url = clip(request.url, 4096);
  const requestedSchemaJson = typeof request.requestedSchemaJson === 'string' && request.requestedSchemaJson.length <= 32768
    && !request.requestedSchemaJson.includes('\0') ? request.requestedSchemaJson : '';
  return {
    kind: 'elicitation',
    mode,
    message,
    ...(serverName ? { serverName } : {}),
    ...(url ? { url } : {}),
    ...(requestedSchemaJson ? { requestedSchemaJson } : {}),
  };
}

export function collectPendingInteractions(steps, trajectoryId, stepOffset = 0) {
  if (!Array.isArray(steps) || typeof trajectoryId !== 'string' || !nativeId.test(trajectoryId) ||
      !Number.isSafeInteger(stepOffset) || stepOffset < 0 || stepOffset + steps.length - 1 > maxStepIndex) return [];
  const pending = [];
  for (let index = steps.length - 1; index >= 0 && pending.length < maxPending; index--) {
    const step = steps[index];
    if (!isRecord(step) || ![9, 'CORTEX_STEP_STATUS_WAITING'].includes(step.status) ||
        !isRecord(step.requestedInteraction)) continue;
    const keys = Object.keys(step.requestedInteraction);
    if (keys.length !== 1) continue;
    const [kind] = keys;
    const request = step.requestedInteraction[kind];
    if (!isRecord(request)) continue;
    const view = kind === 'permission' ? permissionView(request)
      : kind === 'filePermission' ? filePermissionView(request)
      : kind === 'runCommand' ? commandView(step)
      : kind === 'askQuestion' ? questionView(request)
      : kind === 'elicitation' ? elicitationView(request)
      : Object.hasOwn(confirmInteractionMeta, kind) ? confirmView(kind, step, request) : undefined;
    if (!view) continue;
    const stepIndex = stepOffset + index;
    const execution = hasText(step.metadata?.executionId, 128) ? step.metadata.executionId : null;
    const created = hasText(step.metadata?.createdAt, 128) ? step.metadata.createdAt : null;
    const fingerprint = JSON.stringify([trajectoryId, stepIndex, execution, created, view]);
    if (Buffer.byteLength(fingerprint) > maxViewBytes) continue;
    const id = createHash('sha256').update(fingerprint).digest('hex');
    pending.push({ id, kind: view.kind, trajectoryId, stepIndex, public: { id, ...view } });
  }
  return pending;
}

const approvalField = /permission|approval|confirm|ask_?question|user_?input|run_?command|send_?command_?input|read_?url|open_?browser|execute_?browser|capture_?browser|click_?browser|run_?extension|browser_?(?:action|download|origin|setup)|elicit|deploy|(?:^|_)mcp(?:_?tool)?$/i;

function hint(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 2048).replace(/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim().slice(0, 160).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

function approvalSummary(source) {
  if (!isRecord(source)) return '';
  return hint(source.actionDescription) || hint(source.title) || hint(source.message) || hint(source.description) ||
    hint(source.origin) || hint(source.url) || hint(source.resource?.target) || hint(source.absolutePathUri) ||
    hint(source.commandLine) || hint(source.questions?.[0]?.question) ||
    hint(source.mcpTool?.toolCall?.name) || hint(source.mcpTool?.serverName) ||
    hint(source.sendCommandInput?.input) || hint(source.readUrlContent?.url) || hint(source.openBrowserUrl?.url) ||
    hint(source.executeBrowserJavascript?.title) || hint(source.executeBrowserJavascript?.javascriptDescription) ||
    hint(source.runExtensionCode?.userFacingExplanation) || hint(source.browserSubagent?.taskName) ||
    hint(source.browserSubagent?.task) || hint(source.deployWebApp?.subdomain) || hint(source.deployWebApp?.projectPath);
}

// These hints describe a wait only. Only collectPendingInteractions can bind a reply.
export function collectWaitingApprovals(steps, trajectoryId, stepOffset = 0,
  entries = collectPendingInteractions(steps, trajectoryId, stepOffset)) {
  if (!Array.isArray(steps) || typeof trajectoryId !== 'string' || !nativeId.test(trajectoryId) ||
      !Number.isSafeInteger(stepOffset) || stepOffset < 0 || stepOffset + steps.length - 1 > maxStepIndex) return [];
  const actionable = new Map(entries.map(entry => [entry.stepIndex, entry]));
  const waiting = [];
  for (let index = steps.length - 1; index >= 0 && waiting.length < maxPending; index--) {
    const step = steps[index];
    if (!isRecord(step) || ![9, 'CORTEX_STEP_STATUS_WAITING'].includes(step.status)) continue;
    const request = isRecord(step.requestedInteraction) ? step.requestedInteraction : {};
    const interactionKeys = Object.keys(request).sort();
    const field = Object.keys(step).find(key => approvalField.test(key) && step[key]);
    if (!interactionKeys.length && !field && !approvalField.test(hint(step.type)) && !hint(step.actionDescription) &&
        !/^(?:allow|approve|confirm|grant permission)\b/i.test(approvalSummary(step))) continue;
    const stepIndex = stepOffset + index;
    const interactionType = hint(interactionKeys[0]) || hint(field) || hint(step.type) || 'approval';
    const entry = actionable.get(stepIndex);
    if (entry) {
      const summary = hint(entry.public.description) || hint(entry.public.message) || approvalSummary(entry.public) || hint(entry.public.target) || interactionType;
      waiting.push({ id: entry.id, kind: entry.kind, summary });
      continue;
    }
    const summary = interactionKeys.slice(0, 16).map(key => approvalSummary(request[key]) || approvalSummary(step[key])).find(Boolean)
      || approvalSummary(request) || approvalSummary(step) || (field && approvalSummary(step[field])) || interactionType;
    const executionId = hasText(step.metadata?.executionId, 128) ? step.metadata.executionId : null;
    const createdAt = hasText(step.metadata?.createdAt, 128) ? step.metadata.createdAt : null;
    const fingerprint = JSON.stringify([trajectoryId, stepIndex, executionId, createdAt, step.type ?? null, interactionKeys, summary]);
    const id = createHash('sha256').update(fingerprint).digest('hex');
    waiting.push({ id, kind: 'desktop_approval', interactionType, summary });
  }
  return waiting;
}

function questionReply(questions, decision) {
  if (hasOnlyKeys(decision, ['cancelled']) && decision.cancelled === true) {
    return { cancelled: true, responses: questions.map(() => ({ selectedOptionIds: [], writeInResponse: '', skipped: true })) };
  }
  if (!hasOnlyKeys(decision, ['responses']) || !Array.isArray(decision.responses) ||
      decision.responses.length !== questions.length) return;
  const responses = [];
  for (let index = 0; index < questions.length; index++) {
    const answer = decision.responses[index];
    const question = questions[index];
    if (!hasOnlyKeys(answer, ['selectedOptionIds', 'writeInResponse', 'skipped']) ||
        !Array.isArray(answer.selectedOptionIds) || answer.selectedOptionIds.length > question.options.length ||
        (answer.skipped !== undefined && typeof answer.skipped !== 'boolean') ||
        (answer.writeInResponse !== undefined && answer.writeInResponse !== '' && !hasText(answer.writeInResponse, 4096))) return;
    const selectedOptionIds = answer.selectedOptionIds;
    const writeInResponse = answer.writeInResponse ?? '';
    const skipped = answer.skipped === true;
    const count = selectedOptionIds.length + Number(Boolean(writeInResponse));
    if ((skipped ? count !== 0 : count === 0 || (!question.isMultiSelect && count > 1)) ||
        new Set(selectedOptionIds).size !== selectedOptionIds.length ||
        selectedOptionIds.some(id => !question.options.some(option => option.id === id))) return;
    responses.push({ selectedOptionIds: [...selectedOptionIds], writeInResponse, skipped });
  }
  return { cancelled: false, responses };
}

export function buildInteractionReply(entry, decision) {
  if (!entry?.public || !isRecord(decision)) return;
  const { trajectoryId, stepIndex } = entry;
  if (entry.kind === 'ask_question') {
    const answer = questionReply(entry.public.questions, decision);
    if (answer) return { trajectoryId, stepIndex, askQuestion: answer };
    return;
  }
  if (entry.kind === 'elicitation') {
    if (!hasOnlyKeys(decision, ['action', 'contentJson']) ||
        !['accept', 'decline', 'cancel'].includes(decision.action)) return;
    if (decision.contentJson !== undefined && (typeof decision.contentJson !== 'string' ||
        decision.contentJson.length > 16384 || decision.contentJson.includes('\0'))) return;
    return {
      trajectoryId, stepIndex,
      elicitation: { action: decision.action, ...(decision.contentJson ? { contentJson: decision.contentJson } : {}) },
    };
  }
  if (!hasOnlyKeys(decision, ['allow']) || typeof decision.allow !== 'boolean') return;
  if (entry.kind === 'permission' && (!decision.allow || entry.public.canAllow)) {
    return { trajectoryId, stepIndex, permission: decision.allow ? { allow: true, scope: permissionScopeOnce } : { allow: false } };
  }
  if (entry.kind === 'file_permission') {
    return { trajectoryId, stepIndex, filePermission: {
      allow: decision.allow, scope: decision.allow ? permissionScopeOnce : 0, absolutePathUri: entry.public.target,
    } };
  }
  if (entry.kind === 'run_command') {
    return { trajectoryId, stepIndex, runCommand: { confirm: decision.allow,
      ...(decision.allow ? { submittedCommandLine: entry.public.commandLine } : {}) } };
  }
  const confirmProto = confirmProtoByKind[entry.kind];
  if (confirmProto) {
    return { trajectoryId, stepIndex, [confirmProto]: { confirm: decision.allow } };
  }
}
