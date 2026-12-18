import assert from 'node:assert/strict';
import test from 'node:test';
import { agentLights, claudeOfflineLink, countAgentActivity } from '../src/ui/agent-lights';
import type { AgentActivity, AgentLink } from '../src/ui/agent-lights';
import type { LinkDisplay } from '../src/ui/types';

const idle = { running: 0, waiting: 0 };
const running = { running: 2, waiting: 0 };
const waiting = { running: 2, waiting: 1 };

test('a ready Agent reports the connection separately from its idle or running activity', () => {
  assert.deepEqual(agentLights('connected', { state: 'ready' }, idle), {
    link: { state: 'connected', label: '已连接' }, activity: { state: 'idle', label: '空闲' },
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, running).activity, {
    state: 'running', label: '运行中 2', shortLabel: '运行 2', count: 2,
  });
});

test('waiting takes precedence over work running on the same Agent', () => {
  assert.deepEqual(agentLights('connected', { state: 'ready', label: 'WSL 已就绪' }, waiting), {
    link: { state: 'connected', label: 'WSL 已就绪' },
    activity: { state: 'waiting', label: '等你处理 1', shortLabel: '待处理 1', count: 1 },
  });
});

const statusCases: Array<[string, LinkDisplay, AgentLink, AgentActivity, string, string, string | undefined]> = [
  ['gateway reconnecting', 'reconnecting', { state: 'ready' }, idle, 'connecting', '重新连接中', 'idle'],
  ['local pairing restoring', 'restoring', { state: 'ready' }, idle, 'connecting', '正在恢复连接', 'idle'],
  ['provider is discovering chats', 'connected', { state: 'discovering' }, running, 'connecting', '正在发现对话', 'running'],
  ['gateway disconnected', 'offline', { state: 'ready' }, waiting, 'offline', '已断开', undefined],
  ['desktop offline', 'connected', { state: 'offline' }, waiting, 'offline', '桌面离线', undefined],
  ['Claude proxy unavailable', 'connected', claudeOfflineLink('proxy_unavailable'), waiting, 'offline', '代理不可用', undefined],
  ['Claude isolation required', 'connected', claudeOfflineLink('claude_isolation_required'), waiting, 'offline', '未隔离', undefined],
  ['Claude needs login', 'connected', claudeOfflineLink('请先登录 Claude CLI'), waiting, 'offline', '需要登录', undefined],
  ['gateway incompatible', 'connected', { state: 'incompatible' }, waiting, 'offline', '网关待升级', undefined],
  ['provider disabled', 'connected', { state: 'disabled' }, running, 'disabled', '暂未接入', undefined],
];

for (const [name, gateway, provider, counts, light, label, activity] of statusCases) {
  test(name, () => {
    const lights = agentLights(gateway, provider, counts);
    assert.deepEqual(lights.link, { state: light, label });
    assert.equal(lights.activity?.state, activity);
  });
}

test('activity counts are independently computed per Agent from both state types', () => {
  assert.deepEqual(countAgentActivity([
    { agent: 'codex', state: 'idle' }, { agent: 'antigravity', state: 'running' },
    { agent: 'antigravity', state: 'running' }, { agent: 'claude', state: 'waiting' },
    { agent: 'claude', state: 'waiting' }, { agent: 'claude', state: 'running' },
  ]), { codex: idle, antigravity: running, claude: { waiting: 2, running: 1 } });
});
