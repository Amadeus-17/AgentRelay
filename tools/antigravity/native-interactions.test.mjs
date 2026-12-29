import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInteractionReply, collectPendingInteractions, collectWaitingApprovals } from './native-interactions.mjs';

const trajectoryId = '11111111-2222-3333-4444-555555555555';
const waiting = 'CORTEX_STEP_STATUS_WAITING';

test('reports desktop-only setup/deploy and unrecognized waiting steps as bounded desktop-only hints', () => {
  const setupStep = { status: waiting, type: 'BROWSER_SETUP', metadata: { executionId: 'run1', createdAt: 'now' },
    requestedInteraction: { openBrowserSetup: { actionDescription: ' \nOpen\0browser setup\u202e ' } } };
  const steps = [
    { status: 9, requestedInteraction: { deploy: { private: 'hidden' } } },
    { status: waiting, requestedInteraction: { permission: { message: 'Alternate permission' } } },
    { status: 9, type: 'CORTEX_STEP_TYPE_OPEN_BROWSER_URL', openBrowserUrl: { url: 'https://example.test' } },
    { status: 9, requestedInteraction: { confirmBrowserSetup: { title: 'x'.repeat(200) } } },
    { status: waiting, type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', requestedInteraction: {} },
    { ...setupStep, status: 'CORTEX_STEP_STATUS_RUNNING' }, setupStep,
  ];
  assert.deepEqual(collectPendingInteractions(steps, trajectoryId), []);
  const found = collectWaitingApprovals(steps, trajectoryId, 30);
  assert.deepEqual(found.map(item => item.summary), ['Open browser setup', 'x'.repeat(160), 'https://example.test', 'Alternate permission', 'deploy']);
  assert.equal(found[0].interactionType, 'openBrowserSetup');
  for (const item of found) {
    assert.match(item.id, /^[a-f0-9]{64}$/);
    assert.equal(item.kind, 'desktop_approval');
    assert.equal(buildInteractionReply(item, { allow: true }), undefined);
    assert.equal(buildInteractionReply(item, { allow: false }), undefined);
  }
  assert.equal(found[0].id, collectWaitingApprovals([setupStep], trajectoryId, 36)[0].id);
  assert.notEqual(found[0].id, collectWaitingApprovals([setupStep], trajectoryId, 37)[0].id);
  assert.notEqual(found[0].id, collectWaitingApprovals([setupStep], 'other', 36)[0].id);
  assert.deepEqual(collectWaitingApprovals([setupStep], 'invalid/trajectory'), []);
  assert.equal(collectWaitingApprovals(Array(40).fill(setupStep), trajectoryId).length, 32);
});

test('supports all 10 confirm-style interactions and elicitation with exact proto replies', () => {
  const cases = [
    ['approvalInteraction', 'approval_interaction', {}],
    ['mcp', 'mcp_tool', { mcpTool: { serverName: 'github', toolCall: { name: 'create_issue', argumentsJson: '{"title":"bug"}' } } }],
    ['sendCommandInput', 'send_command_input', { sendCommandInput: { commandId: 'cmd-1', input: 'y\n' } }],
    ['readUrlContent', 'read_url_content', { readUrlContent: { url: 'https://example.com/doc' } }],
    ['openBrowserUrl', 'open_browser_url', { openBrowserUrl: { url: 'https://example.com/app' } }],
    ['browserAction', 'browser_action', { browserSubagent: { taskName: 'Allow download from http://127.0.0.1:48498?' } }],
    ['executeBrowserJavascript', 'execute_browser_javascript', { executeBrowserJavascript: { title: 'Inspect DOM', javascriptSource: 'document.title' } }],
    ['captureBrowserScreenshot', 'capture_browser_screenshot', { captureBrowserScreenshot: { screenshotName: 'page.png' } }],
    ['clickBrowserPixel', 'click_browser_pixel', { clickBrowserPixel: { clickType: 'LEFT', x: 100, y: 200 } }],
    ['runExtensionCode', 'run_extension_code', { runExtensionCode: { userFacingExplanation: 'Open diff view', code: 'vscode.commands.executeCommand("x")' } }],
  ];
  for (const [protoKey, expectedKind, extra] of cases) {
    const step = { status: waiting, requestedInteraction: { [protoKey]: {} }, ...extra };
    const [entry] = collectPendingInteractions([step], trajectoryId, 5);
    assert.equal(entry?.kind, expectedKind, `expected ${expectedKind} for ${protoKey}`);
    assert.deepEqual(buildInteractionReply(entry, { allow: true }), {
      trajectoryId, stepIndex: 5, [protoKey]: { confirm: true },
    });
    assert.deepEqual(buildInteractionReply(entry, { allow: false }), {
      trajectoryId, stepIndex: 5, [protoKey]: { confirm: false },
    });
  }
  const elicitStep = {
    status: waiting,
    requestedInteraction: {
      elicitation: {
        serverName: 'linear',
        mode: 'form',
        message: 'Confirm workspace token scope?',
        requestedSchemaJson: '{"type":"object","properties":{"confirm":{"type":"boolean"}}}',
      },
    },
  };
  const [elicit] = collectPendingInteractions([elicitStep], trajectoryId, 8);
  assert.equal(elicit?.kind, 'elicitation');
  assert.equal(elicit.public.serverName, 'linear');
  assert.deepEqual(buildInteractionReply(elicit, { action: 'accept', contentJson: '{"confirm":true}' }), {
    trajectoryId, stepIndex: 8, elicitation: { action: 'accept', contentJson: '{"confirm":true}' },
  });
  assert.deepEqual(buildInteractionReply(elicit, { action: 'decline' }), {
    trajectoryId, stepIndex: 8, elicitation: { action: 'decline' },
  });
  assert.equal(buildInteractionReply(elicit, { action: 'invalid' }), undefined);
});

test('reuses actionable IDs without extending reply privileges to display hints', () => {
  const steps = [permission([1]), command('Write-Output test'), question(),
    { status: waiting, requestedInteraction: { filePermission: { absolutePathUri: 'file:///C:/test' } } }];
  const entries = collectPendingInteractions(steps, trajectoryId, 15);
  const hints = collectWaitingApprovals(steps, trajectoryId, 15);
  assert.deepEqual(hints.map(({ id, kind }) => [id, kind]), entries.map(({ id, kind }) => [id, kind]));
  assert.deepEqual(hints.map(item => item.summary), ['file:///C:/test', 'Choose a single option', 'Write-Output test', 'Read the local file']);
  for (const item of hints) assert.equal(buildInteractionReply(item, { allow: true }), undefined);
});

test('a description or approval type can signal a prompt without a reply schema, but a timer cannot', () => {
  const steps = [
    { status: waiting, type: 'CORTEX_STEP_TYPE_TIMER', title: 'Waiting for a timer' },
    { status: waiting, type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', childCascadeId: trajectoryId },
    { status: 9, type: 'CORTEX_STEP_TYPE_PERMISSION', permission: { resource: { target: 'example.test' } } },
    { status: 9, message: 'Allow download from example.test?' },
    { status: 9, requestedInteraction: { futureApproval: { title: 'x'.repeat(159) + '📌' } } },
  ];
  assert.deepEqual(collectPendingInteractions(steps, trajectoryId), []);
  const hints = collectWaitingApprovals(steps, trajectoryId);
  assert.deepEqual(hints.map(item => item.summary), ['x'.repeat(159), 'Allow download from example.test?', 'example.test']);
  assert.ok(hints.every(item => item.kind === 'desktop_approval'));
});

const permission = (approvalScopeFilter) => ({
  status: waiting,
  requestedInteraction: { permission: {
    resource: { action: 'read_file', target: 'C:\\Example\\text.txt' },
    actionDescription: 'Read the local file', approvalScopeFilter,
  } },
});

const command = (commandLine, fields = {}) => ({
  status: 9,
  requestedInteraction: { runCommand: {} },
  runCommand: { commandLine, cwd: 'C:\\Example', ...fields },
});

const question = () => ({
  status: waiting,
  requestedInteraction: { askQuestion: { questions: [
    { question: 'Choose a single option', options: [ { id: 'n', text: 'No' }, { id: 'y', text: 'Yes' } ] },
    { question: 'Choose several options', isMultiSelect: true, options: [ { id: 'a', text: 'A' }, { id: 'b', text: 'B' } ] },
  ] } },
});

test('projects only genuine waiting interactions and binds each request to its absolute step', () => {
  const text = '  Write-Output "hi"\r\nGet-Date  ';
  const found = collectPendingInteractions([
    permission(['PERMISSION_SCOPE_ONCE']),
    { ...permission(), status: 'CORTEX_STEP_STATUS_DONE' },
    command(text),
    { status: waiting, requestedInteraction: { openBrowserSetup: {} } },
    { ...command('modified'), requestedInteraction: { runCommand: {}, permission: {} } },
    command('wild', { sandboxOverride: true }),
    command('old', { proposedCommandLine: 'changed' }),
    { status: waiting, requestedInteraction: { runCommand: { commandLine: 'spec is not the native step' } } },
  ], trajectoryId, 17);
  assert.deepEqual(found.map(({ kind, trajectoryId: id, stepIndex }) => [kind, id, stepIndex]), [
    ['run_command', trajectoryId, 19], ['permission', trajectoryId, 17],
  ]);
  assert.deepEqual(found[0].public, { id: found[0].id, kind: 'run_command', commandLine: text, cwd: 'C:\\Example' });
  assert.match(found[0].id, /^[a-f0-9]{64}$/);
  assert.equal(found[0].id, collectPendingInteractions([command(text)], trajectoryId, 19)[0].id);
  assert.notEqual(found[0].id, collectPendingInteractions([command(text + '!')], trajectoryId, 19)[0].id);
  assert.notEqual(found[0].id, collectPendingInteractions([command(text, { cwd: 'C:\\Another' })], trajectoryId, 19)[0].id);
  assert.notEqual(found[0].id, collectPendingInteractions([command(text)], trajectoryId, 20)[0].id);
  assert.deepEqual(collectPendingInteractions([permission()], 'with/slashes', 0), []);
  assert.deepEqual(collectPendingInteractions([permission(), command(text)], trajectoryId, 0xffffffff), []);
});

test('permission only allows a native one-time scope and command review cannot edit the command', () => {
  const [pending] = collectPendingInteractions([permission([1, 3])], trajectoryId);
  assert.deepEqual(buildInteractionReply(pending, { allow: true }), {
    trajectoryId, stepIndex: 0, permission: { allow: true, scope: 1 },
  });
  assert.equal(buildInteractionReply(pending, { allow: true, scope: 4 }), undefined);
  assert.equal(buildInteractionReply(pending, { allow: true, editedTarget: 'C:\\' }), undefined);
  assert.equal(buildInteractionReply(pending, { allow: 'false' }), undefined);
  const [denyOnly] = collectPendingInteractions([permission(['PERMISSION_SCOPE_CONVERSATION'])], trajectoryId);
  assert.equal(denyOnly.public.canAllow, false);
  assert.equal(buildInteractionReply(denyOnly, { allow: true }), undefined);
  assert.deepEqual(buildInteractionReply(denyOnly, { allow: false }), {
    trajectoryId, stepIndex: 0, permission: { allow: false },
  });
  const [exec] = collectPendingInteractions([command(' Write-Output "测试" ')], trajectoryId, 24);
  assert.deepEqual(buildInteractionReply(exec, { allow: true }), {
    trajectoryId, stepIndex: 24, runCommand: { confirm: true, submittedCommandLine: ' Write-Output "测试" ' },
  });
  assert.equal(buildInteractionReply(exec, { allow: true, commandLine: 'another command' }), undefined);
  assert.equal(buildInteractionReply(exec, { allow: true, sandboxOverride: true }), undefined);
  assert.deepEqual(buildInteractionReply(exec, { allow: false }), {
    trajectoryId, stepIndex: 24, runCommand: { confirm: false },
  });
});

test('file access grants only the waiting native file URI and the one-time scope', () => {
  const request = absolutePathUri => ({ status: waiting, requestedInteraction: { filePermission: { absolutePathUri } } });
  const uri = 'file:///C:/Example/Outside/test.ini';
  const [entry] = collectPendingInteractions([request(uri)], trajectoryId, 52);
  assert.equal(entry.public.kind, 'file_permission');
  assert.equal(entry.public.target, uri);
  assert.deepEqual(buildInteractionReply(entry, { allow: true }), {
    trajectoryId, stepIndex: 52, filePermission: { allow: true, scope: 1, absolutePathUri: uri },
  });
  assert.deepEqual(buildInteractionReply(entry, { allow: false }), {
    trajectoryId, stepIndex: 52, filePermission: { allow: false, scope: 0, absolutePathUri: uri },
  });
  assert.equal(buildInteractionReply(entry, { allow: true, scope: 4 }), undefined);
  assert.equal(buildInteractionReply(entry, { allow: true, absolutePathUri: 'file:///C:/Other' }), undefined);
  assert.deepEqual(collectPendingInteractions([request('https://example.invalid/'), request('file://remote.example/file')], trajectoryId), []);
  assert.notEqual(entry.id, collectPendingInteractions([request('file:///C:/Example/Outside/other.ini')], trajectoryId, 52)[0].id);
});

test('questions enforce native option IDs and selection count, and support explicit cancellation', () => {
  const [pending] = collectPendingInteractions([question()], trajectoryId, 30);
  assert.equal(pending.public.questions.length, 2);
  assert.equal(pending.public.questions[0].isMultiSelect, false);
  assert.deepEqual(buildInteractionReply(pending, { responses: [
    { selectedOptionIds: ['y'] }, { selectedOptionIds: ['a', 'b'], writeInResponse: 'Other thought' },
  ] }), { trajectoryId, stepIndex: 30, askQuestion: { cancelled: false, responses: [
    { selectedOptionIds: ['y'], writeInResponse: '', skipped: false },
    { selectedOptionIds: ['a', 'b'], writeInResponse: 'Other thought', skipped: false },
  ] } });
  assert.deepEqual(buildInteractionReply(pending, { cancelled: true }), {
    trajectoryId, stepIndex: 30, askQuestion: { cancelled: true, responses: [
      { selectedOptionIds: [], writeInResponse: '', skipped: true },
      { selectedOptionIds: [], writeInResponse: '', skipped: true },
    ] },
  });
  for (const answer of [
    { selectedOptionIds: ['not-an-option'] },
    { selectedOptionIds: ['y', 'y'] },
    { selectedOptionIds: ['n', 'y'] },
    { selectedOptionIds: [], writeInResponse: ' ' },
    { selectedOptionIds: ['y'], skipped: true },
  ]) assert.equal(buildInteractionReply(pending, { responses: [answer, { selectedOptionIds: ['a'] }] }), undefined);
  assert.equal(buildInteractionReply(pending, { responses: [ { selectedOptionIds: ['y'] } ] }), undefined);
  const invalidNative = question();
  invalidNative.requestedInteraction.askQuestion.questions[0].options[0].id = '';
  assert.deepEqual(collectPendingInteractions([invalidNative], trajectoryId), []);
});
