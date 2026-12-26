import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConversationLink, resolveConversationLink } from '../src/conversation-link';

const id = '20000000-0000-4000-8000-000000000001';
const paired = 'http://100.111.10.2:4546/';
const base = 'agentrelay://conversation/antigravity/' + id;

test('read-only conversation links resolve against the current paired gateway', () => {
  for (const url of [base, base + '?gateway=' + encodeURIComponent(paired)]) {
    const parsed = parseConversationLink(url);
    assert.ok(parsed);
    assert.deepEqual(resolveConversationLink(parsed, paired), { gateway: paired, provider: 'antigravity', conversationId: id });
  }
});

test('rejects another gateway and query parameters that could imply a write', () => {
  assert.equal(resolveConversationLink(parseConversationLink(base + '?gateway=http%3A%2F%2F100.111.10.3%3A4546')!, paired), undefined);
  for (const url of [
    base + '?text=send', base + '?action=send', base + '?gateway=http://100.111.10.2/path',
    base + '?gateway=http://name:secret@100.111.10.2:4546', base + '?gateway=http://test&gateway=http://test',
    base + '/send', base + '#send', 'agentrelay://conversation/antigravity/hello', 'https://conversation/antigravity/' + id,
  ]) assert.equal(parseConversationLink(url), undefined, url);
});

test('ChatGPT notifications preserve native and generated ids', () => {
  for (const id of ['cg-1234567812345678', 'native_A-B']) {
    const link = parseConversationLink('agentrelay://conversation/chatgpt/' + id);
    assert.ok(link);
    assert.deepEqual(resolveConversationLink(link, paired), { gateway: paired, provider: 'chatgpt', conversationId: id });
  }
});
