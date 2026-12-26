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
      : kind === 'askQuestion' ? questionView(request) : undefined;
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

const approvalField = /permission|approval|confirm|ask_?question|user_?input|run_?command|open_?browser|browser_?(?:action|download|origin)|(?:^|_)mcp(?:_?tool)?$/i;

function hint(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 2048).replace(/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim().slice(0, 160).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

function approvalSummary(source) {
  if (!isRecord(source)) return '';
  return hint(source.actionDescription) || hint(source.title) || hint(source.message) || hint(source.description) ||
    hint(source.origin) || hint(source.url) || hint(source.resource?.target) || hint(source.absolutePathUri) ||
    hint(source.commandLine) || hint(source.questions?.[0]?.question);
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
      const summary = approvalSummary(entry.public) || hint(entry.public.target) || interactionType;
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
}
