import express from 'express';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { butlerRouter, type Sources } from './router.js';
import { compactHistoryEntries } from '../history-payload.js';
import * as flashMod from './flash.mjs';
import * as libraryMod from './library.mjs';
import * as visionMod from './vision.mjs';
import { createOrchestra } from './orchestra.mjs';
import { PassageIndex } from './passages.mjs';

const shutdown: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const end of shutdown.splice(0)) await end();
  vi.unstubAllEnvs();
});

const now = Date.now();
const liveSignal = new AbortController().signal;

async function makeRouterFixture(opts: {
  sources?: Sources;
  model?: (input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => Promise<unknown>;
  omitModel?: boolean;
  sidHeader?: boolean;
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'butler-v2-'));
  const lifetime = new AbortController();
  const app = express();
  const sources: Sources = opts.sources ?? {
    codex: {
      list: async () => ({
        data: [
          { id: 't-a', name: '论文主会话', projectName: 'Paper', cwd: 'C:\\Users\\alice\\work\\DeskDuo\\gateway', status: { type: 'idle' }, updatedAt: now - 2000 },
          { id: 't-b', name: '图表排版', projectName: 'Paper', cwd: 'C:\\Users\\alice\\work\\DeskDuo\\gateway', status: { type: 'active' }, updatedAt: now - 1000 },
          { id: 't-c', name: '审稿回复', projectName: 'Paper', cwd: 'C:\\Users\\alice\\work\\DeskDuo\\gateway', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now },
        ],
      }),
      history: async (_id: string) => ({
        items: [{ item: { type: 'agentMessage', text: '最新进展已同步' } }],
      }),
    },
    claude: { list: async () => ({ provider: 'claude', data: [] }), history: async () => ({ provider: 'claude', items: [] }) },
    antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
  };
  const model = opts.omitModel
    ? undefined
    : vi.fn(opts.model ?? (async (_input: unknown, _sig: AbortSignal, task: string) =>
        task === 'plan' ? { kind: 'reply', reply: '好的' } : '总结完成 [1]'));

  app.use((req, _res, next) => {
    Object.defineProperty(req, 'secure', { value: true });
    next();
  });
  app.use(
    '/api/butler',
    butlerRouter({
      dataDir,
      lifetime: lifetime.signal,
      sources,
      ...(model ? { model } : {}),
      session: req => {
        const cookie = req.get('cookie');
        if (!cookie) return null;
        const sid = req.get('x-sid') || 'phone-sid-1';
        return { sid, scope: cookie };
      },
      ownsPhoneSocket: () => true,
    }),
  );

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing server addr');
  const origin = `http://127.0.0.1:${addr.port}`;
  shutdown.push(async () => {
    lifetime.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const call = (
    endpoint = 'ask',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}/api/butler/${endpoint}`, {
      headers: { cookie: 'mobile', ...(endpoint === 'status' ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(endpoint === 'status' ? { method: 'GET' } : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }),
    });

  return { call, model, sources, dataDir, lifetime };
}

describe('Butler V2 — capability negotiation, UTF-8 byte budgets & error enums', () => {
  it('advertises protocolVersion 2 and capabilities when available, missing DSH (localStatus=true), and disabled', async () => {
    const f = await makeRouterFixture();
    const okRes = await f.call('status');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      available: true,
      protocolVersion: 2,
      capabilities: {
        viewId: true,
        splitContext: true,
        verifyTarget: true,
        errorCodes: true,
        blockers: true,
        brief: true,
        localStatus: true,
      },
    });

    // Missing DSH: point LOCALAPPDATA at an empty temp dir and omit injected model
    const emptyAppData = await mkdtemp(join(tmpdir(), 'no-dsh-'));
    shutdown.push(async () => rm(emptyAppData, { recursive: true, force: true }));
    vi.stubEnv('LOCALAPPDATA', emptyAppData);

    const fMissing = await makeRouterFixture({ omitModel: true });
    const missStatus = await fMissing.call('status');
    expect(missStatus.status).toBe(200);
    expect(await missStatus.json()).toEqual({
      available: false,
      reason: 'missing',
      protocolVersion: 2,
      capabilities: {
        viewId: true,
        splitContext: true,
        verifyTarget: true,
        errorCodes: true,
        blockers: true,
        brief: false,
        localStatus: true,
      },
    });

    // Local status fast-path & /verify still succeed without DSH!
    const localAsk = await fMissing.call('ask', { text: '哪些线程在跑？' });
    expect(localAsk.status).toBe(200);
    const localBody = await localAsk.json();
    expect(localBody.kind).toBe('reply');
    expect(localBody.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    const verifyOk = await fMissing.call('verify', { target: { agent: 'codex', id: 't-b' } });
    expect(verifyOk.status).toBe(200);
    expect(await verifyOk.json()).toMatchObject({ ok: true, target: { agent: 'codex', id: 't-b' } });

    // LLM-dependent requests return 503 dsh_missing when DSH is missing
    const briefMiss = await fMissing.call('ask', { text: '总结一下所有线程进展', intentHint: { kind: 'brief' } });
    expect(briefMiss.status).toBe(503);
    expect(await briefMiss.json()).toEqual({ error: 'dsh_missing', code: 'dsh_missing' });

    // Disabled refuses everything including status & verify
    vi.stubEnv('AGENTRELAY_BUTLER', '0');
    expect(await (await fMissing.call('status')).json()).toEqual({ available: false, reason: 'disabled' });
    expect((await fMissing.call('ask', { text: '哪些线程在跑？' })).status).toBe(503);
    expect((await fMissing.call('verify', { target: { agent: 'codex', id: 't-b' } })).status).toBe(503);
  });

  it('accepts long Chinese payload (2000 CJK text + 6x450 CJK previous + 240 CJK style + viewId + openedFrom) with HTTP 200 and enforces strict 413 field codes', async () => {
    const f = await makeRouterFixture();
    // Mint a real viewId first
    const statusBody = await (await f.call('ask', { text: '哪些线程在跑？' })).json();
    expect(statusBody.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    // Long Chinese request well past old 24KB limit once combined with JSON/formatting, NEVER 413!
    const longChinesePayload = {
      text: '请'.repeat(2000),
      previous: Array.from({ length: 6 }, (_, i) => `用户:${i}` + '文'.repeat(446)),
      style: '柔'.repeat(240),
      activeViewId: statusBody.viewId,
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
    };
    const jsonBytes = Buffer.byteLength(JSON.stringify(longChinesePayload), 'utf8');
    expect(jsonBytes).toBeGreaterThan(14000);
    const ok = await f.call('ask', longChinesePayload);
    expect(ok.status).toBe(200);

    // > 2000 chars -> 413 text_too_long (NEVER silently truncated!)
    const overText = await f.call('ask', { text: '字'.repeat(2001), previous: [] });
    expect(overText.status).toBe(413);
    expect(await overText.json()).toEqual({ error: 'text_too_long', code: 'text_too_long' });

    // > 6 previous items -> 413 context_too_long
    const overPrevCount = await f.call('ask', {
      text: '查一下',
      previous: ['1', '2', '3', '4', '5', '6', '7'],
    });
    expect(overPrevCount.status).toBe(413);
    expect(await overPrevCount.json()).toEqual({ error: 'context_too_long', code: 'context_too_long' });

    // Any previous item > 450 chars -> 413 context_too_long
    const overPrevItem = await f.call('ask', {
      text: '查一下',
      previous: ['甲'.repeat(451)],
    });
    expect(overPrevItem.status).toBe(413);
    expect(await overPrevItem.json()).toEqual({ error: 'context_too_long', code: 'context_too_long' });

    // Oversized image (> 1MB base64) -> 413 images_too_large
    const overImg = await f.call('vision', {
      text: '看图',
      images: [{ mimeType: 'image/png', data: 'A'.repeat(1048580) }],
    });
    expect(overImg.status).toBe(413);
    expect(await overImg.json()).toEqual({ error: 'images_too_large', code: 'images_too_large' });

    // > 64KB raw JSON body on /ask -> 413 payload_too_large
    const hugeBody = JSON.stringify({ text: 'hi', pad: 'x'.repeat(70_000) });
    const overRaw = await f.call('ask', hugeBody);
    expect(overRaw.status).toBe(413);
    expect(await overRaw.json()).toEqual({ error: 'payload_too_large', code: 'payload_too_large' });
  });

  it('propagates bounded error enums (auth_required 502, quota_exceeded 502, timeout 504, bad_format 422, unavailable 502) and tightens classifyStderr', async () => {
    const classify = (flashMod as any).classifyStderr as (buf: Buffer, sig?: string | null) => string;
    expect(typeof classify).toBe('function');

    // Benign stderr lines MUST NOT trigger auth_required!
    expect(classify(Buffer.from('INFO: auth module loaded successfully\n'))).toBe('unavailable');
    expect(classify(Buffer.from('debug: login ui theme initialized\n'))).toBe('unavailable');
    expect(classify(Buffer.from('HTTP 401 Unauthorized: invalid_api_key'))).toBe('auth_required');
    expect(classify(Buffer.from('Error: authentication failed, not logged in'))).toBe('auth_required');
    expect(classify(Buffer.from('HTTP 429 Too Many Requests: quota exceeded'))).toBe('quota_exceeded');
    expect(classify(Buffer.from('Error: request ETIMEDOUT'))).toBe('timeout');
    expect(classify(Buffer.from(''), 'SIGTERM')).toBe('timeout');

    // vision parseImagePlan accepts kind: 'brief'
    expect(visionMod.parseImagePlan('{"kind":"brief","agent":""}', 1)).toMatchObject({ kind: 'brief', attach: [] });

    // Router bounded error codes (never exposing raw stderr!)
    const f = await makeRouterFixture();
    f.model!.mockRejectedValueOnce(Object.assign(new Error('SECRET_RAW_STDERR_SHOULD_NOT_LEAK'), { code: 'auth_required' }));
    const authRes = await f.call('ask', { text: '你好呀' });
    expect(authRes.status).toBe(502);
    const authJson = await authRes.json();
    expect(authJson).toEqual({ error: 'auth_required', code: 'auth_required' });
    expect(JSON.stringify(authJson)).not.toContain('SECRET_RAW_STDERR');

    f.model!.mockRejectedValueOnce(Object.assign(new Error('raw billing trace'), { code: 'quota_exceeded' }));
    const quotaRes = await f.call('ask', { text: '你好呀' });
    expect(quotaRes.status).toBe(502);
    expect(await quotaRes.json()).toEqual({ error: 'quota_exceeded', code: 'quota_exceeded' });

    f.model!.mockRejectedValueOnce(Object.assign(new Error('raw timeout'), { code: 'timeout' }));
    const timeoutRes = await f.call('ask', { text: '你好呀' });
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toEqual({ error: 'timeout', code: 'timeout' });

    f.model!.mockRejectedValueOnce(new Error('format'));
    const fmtRes = await f.call('ask', { text: '你好呀' });
    expect(fmtRes.status).toBe(422);
    expect(await fmtRes.json()).toEqual({ error: 'bad_format', code: 'bad_format' });

    f.model!.mockRejectedValueOnce(new Error('auth module loaded'));
    const unavailRes = await f.call('ask', { text: '你好呀' });
    expect(unavailRes.status).toBe(502);
    expect(await unavailRes.json()).toEqual({ error: 'unavailable', code: 'unavailable' });
  });
});

describe('Butler V2 — /verify, viewId isolation, fresh 15s-cache bypass & cancelled-draft flow', () => {
  it('bypasses 15s cache on /verify and detects not_found, scope_mismatch, and workspace_mismatch', async () => {
    let codexRows = [
      { id: 't-live', name: '网关重构', projectName: 'DeskDuo', cwd: 'E:\\work\\DeskDuo\\gateway', status: { type: 'idle' }, updatedAt: now },
    ];
    let claudeRows = [
      {
        id: 'cl-1',
        title: 'Claude 会话',
        project: { name: 'DeskDuo' },
        cwd: '/home/dev/DeskDuo/mobile',
        runtime: { kind: 'wsl', distribution: 'Ubuntu-22.04', user: 'dev', key: 'k1' },
        status: 'idle',
        updatedAt: now,
      },
    ];
    const f = await makeRouterFixture({
      sources: {
        codex: { list: async () => ({ data: codexRows }), history: async () => ({ items: [] }) },
        claude: { list: async () => ({ provider: 'claude', data: claudeRows }), history: async () => ({ provider: 'claude', items: [] }) },
        antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
      },
    });

    // Warm 15s cache via sync
    expect((await f.call('sync')).status).toBe(200);

    // Valid verify returns sanitized workspace (never raw drive/home!)
    const v1 = await (await f.call('verify', { target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' } })).json();
    expect(v1.ok).toBe(true);
    expect(v1.target.workspace).toBe('DeskDuo/gateway');

    // Workspace mismatch
    const vWs = await (await f.call('verify', { target: { agent: 'codex', id: 't-live', workspace: 'OtherRepo/gateway' } })).json();
    expect(vWs).toMatchObject({ ok: false, reason: 'workspace_mismatch' });

    // Claude scope mismatch
    const vScope = await (await f.call('verify', { target: { agent: 'claude', id: 'cl-1', scope: '["native",null,null,null]' } })).json();
    expect(vScope).toMatchObject({ ok: false, reason: 'scope_mismatch' });

    // Delete t-live INSIDE the 15s cache window -> /verify MUST bypass cache and report not_found!
    codexRows = [];
    const vGone = await (await f.call('verify', { target: { agent: 'codex', id: 't-live' } })).json();
    expect(vGone).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('executes full A -> list [1:B, 2:C] -> cancel draft B -> send #2 C -> deleted C hard-stop -> cross-sid isolation', async () => {
    let codexRows = [
      { id: 't-a', name: '论文主会话', projectName: 'Paper', cwd: 'E:\\Proj\\Paper', status: { type: 'idle' }, updatedAt: now - 3000 },
      { id: 't-b', name: '图表排版', projectName: 'Paper', cwd: 'E:\\Proj\\Paper', status: { type: 'active' }, updatedAt: now - 1000 },
      { id: 't-c', name: '审稿回复', projectName: 'Paper', cwd: 'E:\\Proj\\Paper', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now },
    ];
    let nextPlan: Record<string, unknown> = { kind: 'draft', query: '图表排版', agent: '', text: '检查第三章', follow: false };
    const f = await makeRouterFixture({
      sources: {
        codex: {
          list: async () => ({ data: codexRows }),
          history: async () => ({ items: [{ item: { type: 'agentMessage', text: '正在处理' } }] }),
        },
        claude: { list: async () => ({ provider: 'claude', data: [] }), history: async () => ({ provider: 'claude', items: [] }) },
        antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
      },
      model: async (_input, _sig, task) => (task === 'plan' ? nextPlan : '已汇总 [1]'),
    });

    // Step 1: Open from A, query status -> returns [1: C (waiting), 2: B (running)] with fresh viewId V1
    const statusRes = await (await f.call('ask', {
      text: '哪些线程在跑？',
      openedFrom: { agent: 'codex', id: 't-a', fresh: true },
    })).json();
    expect(statusRes.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    const v1 = statusRes.viewId;
    expect(statusRes.sources.map((s: any) => s.id)).toEqual(['t-c', 't-b']);

    // Step 2: Draft to B (user cancels draft on mobile) -> MUST NOT mint or overwrite viewId V1!
    nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '检查第三章', follow: false };
    const draftB = await (await f.call('ask', {
      text: '让图表排版检查第三章',
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
      activeViewId: v1,
    })).json();
    expect(draftB.kind).toBe('draft');
    expect(draftB.viewId).toBeUndefined();
    expect(draftB.index).toBe(0);
    expect(draftB.options.map((o: any) => o.id)).toEqual(['t-b']);

    // Step 3: Casual cardless reply preserves V1
    nextPlan = { kind: 'reply', reply: '没问题，取消了。' };
    const casual = await (await f.call('ask', { text: '算了先不发', activeViewId: v1 })).json();
    expect(casual.kind).toBe('reply');
    expect(casual.viewId).toBeUndefined();

    // Step 4: Now say "改发第二条" with activeViewId V1 -> resolves to #2 (t-b) cleanly!
    nextPlan = { kind: 'draft', query: '第二条', agent: '', text: '请先修图', follow: true };
    const draft2 = await (await f.call('ask', {
      text: '改发第二条：请先修图',
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
      activeViewId: v1,
    })).json();
    expect(draft2.kind).toBe('draft');
    expect(draft2.index).toBe(0);
    expect(draft2.options.map((o: any) => o.id)).toEqual(['t-b']);

    // Step 5: Out-of-range ordinal -> HARD STOP (never falls back to openedFrom A!)
    nextPlan = { kind: 'draft', query: '第五条', agent: '', text: '继续', follow: true };
    const oob = await (await f.call('ask', {
      text: '发给第五条：继续',
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
      activeViewId: v1,
    })).json();
    expect(oob.kind).toBe('reply');
    expect(oob.sources ?? []).toHaveLength(0);

    // Step 6: Cross-session isolation -> sid-2 using sid-1's viewId V1 -> HARD STOP!
    nextPlan = { kind: 'draft', query: '第一条', agent: '', text: '继续', follow: true };
    const crossSid = await (await f.call(
      'ask',
      { text: '让第一条继续', activeViewId: v1 },
      { 'x-sid': 'phone-sid-2' },
    )).json();
    expect(crossSid.kind).toBe('reply');
    expect(crossSid.sources ?? []).toHaveLength(0);

    // Step 7: Delete #1 (t-c) INSIDE 15s cache window -> asking for #1 MUST HARD STOP (never shifts #2 -> #1!)
    codexRows = codexRows.filter(r => r.id !== 't-c');
    nextPlan = { kind: 'draft', query: '第一条', agent: '', text: '请回复审稿', follow: true };
    const deletedOrd = await (await f.call('ask', {
      text: '让第一条请回复审稿',
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
      activeViewId: v1,
    })).json();
    expect(deletedOrd.kind).toBe('reply');
    expect(deletedOrd.sources ?? []).toHaveLength(0);

    // Step 7b: Also delete t-b by name INSIDE 15s cache window -> draft MUST re-verify fresh and NEVER return stale t-b!
    codexRows = codexRows.filter(r => r.id !== 't-b');
    nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '继续修改', follow: false };
    const deletedNamed = await (await f.call('ask', {
      text: '让图表排版继续修改',
      openedFrom: { agent: 'codex', id: 't-a', fresh: false },
    })).json();
    expect(deletedNamed.kind).toBe('reply');
    expect(deletedNamed.sources ?? []).toHaveLength(0);

    // Step 8: /clear invalidates V1 for sid-1 -> #2 also HARD STOPS!
    expect((await f.call('clear')).status).toBe(200);
    nextPlan = { kind: 'draft', query: '第二条', agent: '', text: '继续', follow: true };
    const afterClear = await (await f.call('ask', {
      text: '让第二条继续',
      activeViewId: v1,
    })).json();
    expect(afterClear.kind).toBe('reply');
    expect(afterClear.sources ?? []).toHaveLength(0);
  });
});

describe('Butler V2 — 5 NL scoping sentences, conflicts, deictics, brief & CJK bigrams', () => {
  it('handles all 5 natural-language scoping sentences cleanly without relying on deleting plan.text', async () => {
    const rows = [
      { id: 't-a', name: 'A', projectName: 'Lab', cwd: 'E:\\work\\Lab', status: { type: 'active' }, updatedAt: now },
      { id: 't-b', name: 'B', projectName: 'Lab', cwd: 'E:\\work\\Lab', status: { type: 'active' }, updatedAt: now - 1000 },
      { id: 't-ch6', name: '第六章审稿', projectName: 'Paper', cwd: 'E:\\work\\Paper', status: { type: 'idle' }, updatedAt: now - 2000 },
    ];
    const list = async (agent: string) => ({ provider: agent, data: agent === 'codex' ? rows : [] });
    const history = async () => ({ items: [{ item: { type: 'agentMessage', text: '处理中' } }] });
    let nextPlan: Record<string, unknown> = { kind: 'status', agent: '' };
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) =>
      task === 'plan' ? nextPlan : '已核对 [1]');
    const run = createOrchestra(model);
    try {
      // Populate active view [1: t-a (A), 2: t-b (B)]
      const st = await run({ text: '哪些线程在跑？', style: '', previous: [] }, { list, history }, 'nl-sid', liveSignal);
      const viewId = st.viewId;
      expect(st.sources.map((s: any) => s.id)).toEqual(['t-a', 't-b']);

      // Sentence 1: "让第一个检查第六章" -> picks #1 (t-a), NOT distractor "第六章审稿"!
      nextPlan = { kind: 'draft', query: '第六章审稿', agent: '', text: '请帮我核查第六章的数据与文字', follow: true };
      const s1 = await run(
        { text: '让第一个检查第六章', style: '', previous: [], activeViewId: viewId },
        { list, history },
        'nl-sid',
        liveSignal,
      );
      expect(s1.kind).toBe('draft');
      expect(s1.index).toBe(0);
      expect(s1.options.map((o: any) => o.id)).toEqual(['t-a']);

      // Sentence 2: "告诉 B，第一条先不改" -> picks B (t-b), does NOT trigger ordinal #1!
      nextPlan = { kind: 'draft', query: 'B', agent: '', text: '第一条先不要修改', follow: false };
      const s2 = await run(
        { text: '告诉 B，第一条先不改', style: '', previous: [], activeViewId: viewId },
        { list, history },
        'nl-sid',
        liveSignal,
      );
      expect(s2.kind).toBe('draft');
      expect(s2.index).toBe(0);
      expect(s2.options.map((o: any) => o.id)).toEqual(['t-b']);

      // Sentence 3: "不要发给 A，转给 B" -> excludes A, picks B!
      nextPlan = { kind: 'draft', query: 'A B', agent: '', text: '请跟进处理', follow: false };
      const s3 = await run(
        { text: '不要发给 A，转给 B', style: '', previous: [], activeViewId: viewId },
        { list, history },
        'nl-sid',
        liveSignal,
      );
      expect(s3.kind).toBe('draft');
      expect(s3.index).toBe(0);
      expect(s3.options.map((o: any) => o.id)).toEqual(['t-b']);

      // Sentence 4: "问一下它" with no unambiguous single active target -> NEVER silently pre-selects!
      nextPlan = { kind: 'draft', query: '', agent: '', text: '现在到哪一步了', follow: true };
      const s4 = await run(
        { text: '问一下它', style: '', previous: [], activeViewId: viewId, openedFrom: { agent: 'codex', id: 't-a', fresh: false } },
        { list, history },
        'nl-sid',
        liveSignal,
      );
      if (s4.kind === 'draft') {
        expect(s4.index).toBe(-1);
      } else {
        expect(s4.kind).toBe('reply');
        expect(s4.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      }

      // Sentence 5: "只查状态，别发" -> even if planner says draft, NEVER produces draft; routes to status!
      nextPlan = { kind: 'draft', query: 'A', agent: '', text: '查状态', follow: false };
      const s5 = await run(
        { text: '只查状态，别发', style: '', previous: [] },
        { list, history },
        'nl-sid',
        liveSignal,
      );
      expect(s5.kind).toBe('reply');
      expect(s5.reply).toContain('运行中');
    } finally {
      run.close();
    }
  });

  it('handles A->B cross-thread, cross-agent same-title, same-name diff-workspace, explicitPin/legacy pinned conflicts, and deictics', async () => {
    const codexRows = [
      { id: 'cx-a', name: '论文主会话', projectName: 'Paper', cwd: 'E:\\work\\Paper', status: { type: 'idle' }, updatedAt: now - 4000 },
      { id: 'cx-b', name: '图表排版', projectName: 'Paper', cwd: 'E:\\work\\Paper', status: { type: 'active' }, updatedAt: now - 3000 },
      { id: 'cx-same', name: '发布检查', projectName: 'DeskDuo', cwd: 'E:\\work\\DeskDuo\\gateway', status: { type: 'idle' }, updatedAt: now - 2000 },
      { id: 'cx-ws2', name: '发布检查', projectName: 'Other', cwd: 'E:\\work\\OtherRepo\\gateway', status: { type: 'idle' }, updatedAt: now - 1000 },
    ];
    const claudeRows = [
      { id: 'cl-same', title: '发布检查', project: { name: 'DeskDuo' }, cwd: 'E:\\work\\DeskDuo\\gateway', runtime: { kind: 'native' }, status: 'idle', updatedAt: now },
    ];
    const list = async (agent: string) => ({
      provider: agent,
      data: agent === 'codex' ? codexRows : agent === 'claude' ? claudeRows : [],
    });
    const history = vi.fn(async (agent: string, id: string) =>
      agent === 'codex'
        ? { items: [{ item: { type: 'agentMessage', text: `${id} ok` } }] }
        : { provider: 'claude', conversationId: id, conversation: claudeRows[0], items: [{ kind: 'assistant', text: `${id} ok` }] },
    );
    let nextPlan: Record<string, unknown> = { kind: 'draft', query: '图表排版', agent: '', text: '检查第六章', follow: false };
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) =>
      task === 'plan' ? nextPlan : '总结完成 [1]');
    const run = createOrchestra(model);
    try {
      // 1. A openedFrom, user drafts to B -> B ONLY, index 0!
      nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '检查第六章', follow: false };
      const abDraft = await run(
        { text: '请让图表排版检查第六章', style: '', previous: [], openedFrom: { agent: 'codex', id: 'cx-a', fresh: true } },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(abDraft.kind).toBe('draft');
      expect(abDraft.index).toBe(0);
      expect(abDraft.options.map((o: any) => o.id)).toEqual(['cx-b']);

      // 2. Cross-agent same-title ("发布检查" in codex & claude) without agent -> multi-candidate index -1
      nextPlan = { kind: 'draft', query: '发布检查', agent: '', text: '继续', follow: false };
      const crossAgent = await run(
        { text: '让发布检查继续', style: '', previous: [] },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(crossAgent.kind).toBe('draft');
      expect(crossAgent.index).toBe(-1);
      expect(crossAgent.options.length).toBe(3);

      // 3. Same-name diff-workspace disambiguated by workspace + agent
      nextPlan = { kind: 'draft', query: 'DeskDuo/gateway 发布检查', agent: 'codex', text: '继续', follow: false };
      const wsDisambig = await run(
        { text: '让 Codex 的 DeskDuo/gateway 发布检查继续', style: '', previous: [] },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(wsDisambig.kind).toBe('draft');
      expect(wsDisambig.index).toBe(0);
      expect(wsDisambig.options.map((o: any) => o.id)).toEqual(['cx-same']);

      // 4. explicitPin conflicts with named target -> pin_vs_named, index -1 on draft, disambiguation on read
      nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '检查第六章', follow: false };
      const pinConflictDraft = await run(
        { text: '让图表排版检查第六章', style: '', previous: [], explicitPin: { agent: 'codex', id: 'cx-a' } },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(pinConflictDraft.kind).toBe('draft');
      expect(pinConflictDraft.index).toBe(-1);
      expect(pinConflictDraft.conflict).toBe('pin_vs_named');
      expect(pinConflictDraft.options.map((o: any) => o.id)).toEqual(['cx-b', 'cx-a']);

      nextPlan = { kind: 'read', query: '图表排版', agent: '', follow: false };
      const pinConflictRead = await run(
        { text: '看看图表排版进展', style: '', previous: [], explicitPin: { agent: 'codex', id: 'cx-a' } },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(pinConflictRead.kind).toBe('reply');
      expect(pinConflictRead.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(pinConflictRead.sources.map((s: any) => s.id)).toEqual(['cx-b', 'cx-a']);

      // 5. Legacy pinned A + explicitly named B -> NEVER force-selects A!
      nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '检查第六章', follow: false };
      const legacyDraft = await run(
        { text: '请让图表排版检查第六章', style: '', previous: [], pinned: { agent: 'codex', id: 'cx-a' } },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(legacyDraft.kind).toBe('draft');
      expect(legacyDraft.index).toBe(-1);
      expect(legacyDraft.conflict).toBe('legacy_pin_vs_named');
      expect(legacyDraft.options.map((o: any) => o.id)).toEqual(['cx-b', 'cx-a']);

      // 6. Deictics: "这里" -> openedFrom; "这条" honors openedFrom.fresh true vs false
      nextPlan = { kind: 'draft', query: '', agent: '', text: '继续执行', follow: false };
      const hereDraft = await run(
        { text: '让这里继续执行', style: '', previous: [], openedFrom: { agent: 'codex', id: 'cx-a', fresh: false } },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(hereDraft.kind).toBe('draft');
      expect(hereDraft.index).toBe(0);
      expect(hereDraft.options.map((o: any) => o.id)).toEqual(['cx-a']);

      // Create a single-card activeView pointing to cx-b
      nextPlan = { kind: 'read', query: '图表排版', agent: '', follow: false };
      const readB = await run(
        { text: '查看图表排版进展', style: '', previous: [] },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(readB.sources.map((s: any) => s.id)).toEqual(['cx-b']);

      // "这条" with openedFrom.fresh = false prefers activeView single card (cx-b)
      nextPlan = { kind: 'draft', query: '', agent: '', text: '再核对一下', follow: true };
      const recentView = await run(
        {
          text: '让这条再核对一下',
          style: '',
          previous: [],
          activeViewId: readB.viewId,
          openedFrom: { agent: 'codex', id: 'cx-a', fresh: false },
        },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(recentView.kind).toBe('draft');
      expect(recentView.index).toBe(0);
      expect(recentView.options.map((o: any) => o.id)).toEqual(['cx-b']);

      // "这条" with openedFrom.fresh = true prefers openedFrom (cx-a)
      const recentFresh = await run(
        {
          text: '让这条再核对一下',
          style: '',
          previous: [],
          activeViewId: readB.viewId,
          openedFrom: { agent: 'codex', id: 'cx-a', fresh: true },
        },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(recentFresh.kind).toBe('draft');
      expect(recentFresh.index).toBe(0);
      expect(recentFresh.options.map((o: any) => o.id)).toEqual(['cx-a']);

      // "这里" conflicting with explicitPin -> pin_vs_deictic, index -1
      const pinVsDeictic = await run(
        {
          text: '让这里继续执行',
          style: '',
          previous: [],
          openedFrom: { agent: 'codex', id: 'cx-a', fresh: true },
          explicitPin: { agent: 'codex', id: 'cx-b' },
        },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(pinVsDeictic.kind).toBe('draft');
      expect(pinVsDeictic.index).toBe(-1);
      expect(pinVsDeictic.conflict).toBe('pin_vs_deictic');

      // "这条" when openedFrom.fresh is unset and differs from single-card activeView -> deictic_ambiguous, index -1
      const ambigDeictic = await run(
        {
          text: '让这条再核对一下',
          style: '',
          previous: [],
          activeViewId: readB.viewId,
          openedFrom: { agent: 'codex', id: 'cx-a' },
        },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(ambigDeictic.kind).toBe('draft');
      expect(ambigDeictic.index).toBe(-1);
      expect(ambigDeictic.conflict).toBe('deictic_ambiguous');

      // 7. Compound query MUST NOT hit zero-LLM status fast-path!
      model.mockClear();
      nextPlan = { kind: 'draft', query: '图表排版', agent: '', text: '检查第六章', follow: false };
      const compound = await run(
        { text: '哪些线程在跑？顺便让图表排版检查第六章', style: '', previous: [] },
        { list, history },
        'route-sid',
        liveSignal,
      );
      expect(model).toHaveBeenCalledTimes(1);
      expect(compound.kind).toBe('draft');
      expect(compound.options.map((o: any) => o.id)).toEqual(['cx-b']);
    } finally {
      run.close();
    }
  });

  it('supports kind: brief capped at 6 threads with overflow count (excluded from progress.test hijack) and Tier-2 CJK bigram recall forcing draft index -1', async () => {
    const active8 = Array.from({ length: 8 }, (_, i) => ({
      id: `act-${i + 1}`,
      name: `活跃任务 ${i + 1}`,
      projectName: 'Suite',
      status: { type: 'active' },
      updatedAt: now - i * 1000,
    }));
    const list = async (agent: string) => ({ provider: agent, data: agent === 'codex' ? active8 : [] });
    const history = vi.fn(async (_agent: string, id: string) => ({
      items: [{ item: { type: 'agentMessage', text: `${id} 进展正常` } }],
    }));
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) =>
      task === 'plan' ? { kind: 'brief', agent: '' } : '总体进展顺利 [1]',
    );
    const run = createOrchestra(model);
    try {
      // Notice "进展" would trigger progress.test — brief MUST NOT be hijacked to read!
      const briefRes = await run(
        { text: '给我简报一下各线程进展如何', style: '', previous: [] },
        { list, history },
        'brief-sid',
        liveSignal,
      );
      expect(briefRes.kind).toBe('reply');
      expect(briefRes.sources).toHaveLength(6);
      expect(briefRes.viewId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(briefRes.reply).toContain('已概览 6 条，另有 2 条未展开。');
    } finally {
      run.close();
    }

    // Tier-2 CJK bigram recall after stripping filler particles (的/里/中/和/把/被/在) -> draft MUST have index -1
    const cjkRows = [
      { id: 'cjk-1', name: '图表排版方案', projectName: 'Paper', status: { type: 'idle' }, updatedAt: now },
      { id: 'cjk-2', name: '网络部署脚本', projectName: 'Ops', status: { type: 'idle' }, updatedAt: now - 1000 },
    ];
    const idx = new PassageIndex();
    const cjkRead = {
      list: async (agent: string) => ({ provider: agent, data: agent === 'codex' ? cjkRows : [] }),
      history: async () => ({ items: [{ item: { type: 'agentMessage', text: '正在优化图表的排版细节' } }] }),
    };
    const searchRes = await idx.search(
      cjkRead,
      cjkRows.map(r => ({ agent: 'codex', id: r.id, title: r.name, project: r.projectName, updatedAt: r.updatedAt, state: 'idle' })),
      '论文里的图表和排版',
      '论文里的图表和排版',
      liveSignal,
    );
    expect(searchRes.hits.map((h: any) => h.id)).toContain('cjk-1');

    const cjkModel = vi.fn(async () => ({ kind: 'draft', query: '论文里的图表和排版', agent: '', text: '检查字号', follow: false }));
    const cjkRun = createOrchestra(cjkModel);
    try {
      const d = await cjkRun(
        { text: '让做论文里的图表和排版的那个检查字号', style: '', previous: [] },
        cjkRead,
        'cjk-sid',
        liveSignal,
      );
      expect(d.kind).toBe('draft');
      expect(d.index).toBe(-1);
      expect(d.options.map((o: any) => o.id)).toContain('cjk-1');
    } finally {
      cjkRun.close();
    }
  });
});

describe('Butler V2 — SafeBlocker allowlist, sanitizeWorkspace, compactHistoryEntries & zero-secret outbound gate', () => {
  it('sanitizes workspaces fail-closed without leaking drives, /mnt, usernames, home paths, or system roots', () => {
    const sanitizeWorkspace = (libraryMod as any).sanitizeWorkspace as (raw: string, runtime?: unknown) => string;
    expect(typeof sanitizeWorkspace).toBe('function');

    expect(sanitizeWorkspace('C:\\Users\\alice\\Projects\\DeskDuo\\gateway')).toBe('DeskDuo/gateway');
    expect(sanitizeWorkspace('E:\\SampleProjects\\Research\\DeskDuo\\gateway')).toBe('DeskDuo/gateway');
    expect(sanitizeWorkspace('/home/bob/work/my-repo')).toBe('work/my-repo');
    expect(sanitizeWorkspace('/mnt/e/Users/bob/DeskDuo')).toBe('DeskDuo');
    expect(sanitizeWorkspace('\\\\wsl.localhost\\Ubuntu-22.04\\home\\alice\\src\\app')).toBe('WSL:Ubuntu-22.04 · src/app');
    expect(sanitizeWorkspace('/home/alice/code/app', { kind: 'wsl', distribution: 'Ubuntu' })).toBe('WSL:Ubuntu · code/app');
    // Fail-closed on bare home dirs and system roots
    expect(sanitizeWorkspace('C:\\Users\\alice')).toBe('');
    expect(sanitizeWorkspace('/home/bob')).toBe('');
    expect(sanitizeWorkspace('C:\\Windows\\System32')).toBe('');
    expect(sanitizeWorkspace('/etc/ssh')).toBe('');
    // Idempotent on already sanitized values
    expect(sanitizeWorkspace('DeskDuo/gateway')).toBe('DeskDuo/gateway');
    expect(sanitizeWorkspace('WSL:Ubuntu-22.04 · src/app')).toBe('WSL:Ubuntu-22.04 · src/app');
  });

  it('scrubs ALL secret vectors across real compactHistoryEntries, plan, summarize, vision, and previous echo while preserving numeric token metrics', async () => {
    const VECS = [
      'SYNTH_VEC1_SPACE',
      'SYNTH_VEC2_EQ',
      'SYNTH VEC3 QUOTED',
      'SYNTH_VEC4_ATTACH',
      'SYNTH_VEC5_SHORTA',
      'SYNTH_VEC6_USERPASS',
      'SYNTH_VEC7_BASHENV',
      'SYNTH_VEC8_JSONARGV',
      'SYNTH_VEC9_JSONESC',
      'SYNTH_VEC10_TRUNCATED',
      'SYNTH_VEC11_MULTILINE',
      'SYNTH_VEC12_PREVECHO',
      'SYNTH_VEC13_PREVIEW',
      'SYNTH_VEC14_URLCRED',
      'SYNTH_VEC15_PEMKEY',
    ];

    // Pass real Codex commandExecution entries through REAL compactHistoryEntries()!
    const rawEntries = [
      {
        item: {
          type: 'userMessage',
          content: [{ type: 'text', text: `请排查 max_tokens: 4096 total_tokens: 58320 --password ${VECS[0]} --token=${VECS[1]}` }],
        },
      },
      {
        item: {
          type: 'commandExecution',
          command: `mytool --password ${VECS[0]} --token=${VECS[1]} -p "${VECS[2]}" -p${VECS[3]} -a ${VECS[4]} --user u:${VECS[5]}`,
          status: 'failed',
          exitCode: 1,
          aggregatedOutput: `ECONNREFUSED 5432 bash -lc "API_KEY=${VECS[6]} tool"`,
        },
      },
      {
        item: {
          type: 'commandExecution',
          // Craft a >240 char command whose quoted password gets truncated unclosed by compactHistoryEntries!
          command: `${'x'.repeat(210)} --password "${VECS[9]}_TAIL_AFTER_240"`,
          status: 'failed',
          exitCode: 2,
          aggregatedOutput: 'failed',
        },
      },
      {
        item: {
          type: 'agentMessage',
          text: [
            `测试报告：max_tokens: 4096，total_tokens: 58320`,
            `bash -lc "API_KEY=${VECS[6]} tool"`,
            `["tool","--password","${VECS[7]}"]`,
            `\\"--password\\",\\"${VECS[8]}\\"`,
            `API_KEY:\n  ${VECS[10]}`,
            `https://admin:${VECS[13]}@db.internal:5432/app`,
            `-----BEGIN RSA PRIVATE KEY-----\n${VECS[14]}\n-----END RSA PRIVATE KEY-----`,
            `-p "${VECS[2]}" -p${VECS[3]} -a ${VECS[4]} --user u:${VECS[5]}`,
            `${'y'.repeat(20)} --password "${VECS[9]}`,
          ].join('\n'),
        },
      },
    ];
    const compacted = compactHistoryEntries(rawEntries);
    // Confirm compactHistoryEntries actually truncated the 2nd command at 240 chars (unclosed quote!)
    expect((compacted[2]!.item as any).command.length).toBe(240);
    expect((compacted[2]!.item as any).command).toContain('--password "SYNTH_VEC10');

    // transcript() MUST return ONLY user/assistant prose — ZERO system/commandExecution/stdout/approval!
    const codexRow = { agent: 'codex', id: 'cx-sec', title: '安全审计', project: 'Core', updatedAt: now };
    const turns = libraryMod.transcript(codexRow, { items: compacted }, false);
    expect(turns.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(JSON.stringify(turns)).not.toContain('mytool');
    expect(JSON.stringify(turns)).not.toContain('ECONNREFUSED');

    // extractSafeBlockers() MUST emit ONLY allowlisted enum SafeBlocker objects!
    const extractSafeBlockers = (libraryMod as any).extractSafeBlockers;
    expect(typeof extractSafeBlockers).toBe('function');
    const blockers = extractSafeBlockers(codexRow, { items: compacted }, null);
    expect(blockers.length).toBeGreaterThanOrEqual(1);
    for (const b of blockers) {
      expect(Object.keys(b).every(k => ['kind', 'toolCategory', 'exitCode', 'safeReasonTag', 'count', 'turnScope', 'at'].includes(k))).toBe(true);
      expect(b.kind).toBe('command_failed');
      expect(b.toolCategory).toBe('shell');
    }
    expect(JSON.stringify(blockers)).not.toContain('mytool');
    expect(JSON.stringify(blockers)).not.toContain('SYNTH_VEC');

    // End-to-end orchestra: verify plan, summarize, AND vision outbound scrubber have ZERO secret leaks + preserve numeric metrics!
    const capturedPayloads: unknown[] = [];
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      capturedPayloads.push({ task, payload });
      if (task === 'plan') return { kind: 'read', query: '安全审计', agent: 'codex', follow: false };
      return '已完成排查，max_tokens: 4096 [1]';
    });
    const run = createOrchestra(model);
    try {
      await run(
        {
          text: `排查一下安全审计 --password ${VECS[0]}`,
          style: `口吻正常 max_tokens: 4096 --token=${VECS[1]}`,
          previous: [`管家: 上次提到 --password ${VECS[11]} 和 total_tokens: 58320`],
        },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'codex'
              ? [{ id: 'cx-sec', name: '', preview: `安全审计 --password ${VECS[12]}`, projectName: 'Core', status: { type: 'idle' }, updatedAt: now }]
              : [],
          }),
          history: async () => ({ items: compacted }),
        },
        'sec-sid',
        liveSignal,
      );

      expect(capturedPayloads).toHaveLength(2);
      const serialized = JSON.stringify(capturedPayloads);
      for (const secret of VECS) {
        expect(serialized).not.toContain(secret);
      }
      // Numeric token metrics MUST survive!
      expect(serialized).toContain('max_tokens: 4096');
      expect(serialized).toContain('total_tokens: 58320');

      // Direct outbound chokepoint test (used by flash.mjs & vision.mjs)
      const scrubForExternalModel = (libraryMod as any).scrubForExternalModel;
      expect(typeof scrubForExternalModel).toBe('function');
      const visionOut = scrubForExternalModel({
        text: `看图 --password ${VECS[0]} max_tokens: 4096`,
        previous: [`用户: -p "${VECS[2]}"`],
        imageObservation: `图中出现 API_KEY:\n  ${VECS[10]}`,
      });
      const vSer = JSON.stringify(visionOut);
      expect(vSer).not.toContain(VECS[0]);
      expect(vSer).not.toContain(VECS[2]);
      expect(vSer).not.toContain(VECS[10]);
      expect(vSer).toContain('max_tokens: 4096');
    } finally {
      run.close();
    }
  });

  it('supports optional read.blockers hook, emits honest fallback when waiting details unavailable, and ignores older-turn failures', async () => {
    const oldTurnFailedPage = {
      provider: 'claude',
      conversationId: 'cl-wait',
      conversation: { id: 'cl-wait', runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'alice', key: 'secret-key' } },
      items: [
        { kind: 'user', text: '第一轮任务' },
        { kind: 'activity', status: 'failed', toolName: 'Bash', detailText: 'old failure in turn 1' },
        { kind: 'assistant', text: '第一轮已修复' },
        { kind: 'user', text: '第二轮任务' },
        { kind: 'assistant', text: '正在等待确认' },
      ],
    };

    let summarizePayload: any;
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return { kind: 'read', query: '等待确认任务', agent: 'claude', follow: false };
      summarizePayload = payload;
      return '当前会话处于等待状态 [1]';
    });
    const run = createOrchestra(model);
    try {
      // Case 1: waiting state with no live approval details -> waitingDetailStatus: 'unavailable' + exact honest fallback!
      const resUnavail = await run(
        { text: '等待确认任务卡在哪', style: '', previous: [] },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'claude'
              ? [{
                  id: 'cl-wait',
                  title: '等待确认任务',
                  project: { name: 'App' },
                  runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'alice', key: 'secret-key' },
                  status: 'waiting',
                  updatedAt: now,
                }]
              : [],
          }),
          history: async () => oldTurnFailedPage,
          blockers: async () => ({ blockers: [], waitingDetailStatus: 'unavailable' }),
        },
        'blk-sid',
        liveSignal,
      );
      expect(summarizePayload.sources[0].waitingDetailStatus).toBe('unavailable');
      // Old failure from turn 1 MUST NOT appear in current blockers!
      expect(summarizePayload.sources[0].blockers).toEqual([]);
      // Honest fallback phrase MUST be present!
      expect(resUnavail.reply).toContain('有待处理事项，详情未获取，请打开原会话核对');

      // Case 2: verified live approval from read.blockers -> waitingDetailStatus: 'verified', ZERO Claude scope inside SafeBlocker, history called ONCE!
      const historyOnce = vi.fn(async () => oldTurnFailedPage);
      const resVerified = await run(
        { text: '等待确认任务卡在哪', style: '', previous: [] },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'claude'
              ? [{
                  id: 'cl-wait',
                  title: '等待确认任务',
                  project: { name: 'App' },
                  runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'alice', key: 'secret-key' },
                  status: 'waiting',
                  updatedAt: now,
                }]
              : [],
          }),
          history: historyOnce,
          blockers: async () => ({
            waitingDetailStatus: 'verified',
            blockers: [
              {
                kind: 'approval_required',
                toolCategory: 'shell',
                turnScope: 'live_pending',
                // Extra unsafe fields MUST be stripped by SafeBlocker allowlist!
                scope: '["wsl","Ubuntu","alice","secret-key"]',
                command: 'rm -rf /secret',
              },
            ],
          }),
        },
        'blk-sid-2',
        liveSignal,
      );
      expect(historyOnce).toHaveBeenCalledTimes(1);
      expect(summarizePayload.sources[0].waitingDetailStatus).toBe('verified');
      expect(summarizePayload.sources[0].blockers).toEqual([
        { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending' },
      ]);
      expect(JSON.stringify(summarizePayload.sources[0].blockers)).not.toContain('secret-key');
      expect(JSON.stringify(summarizePayload.sources[0].blockers)).not.toContain('rm -rf');
      expect(resVerified.reply).not.toContain('详情未获取');
    } finally {
      run.close();
    }
  });
});
