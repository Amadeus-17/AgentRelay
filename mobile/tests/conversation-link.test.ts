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

test('accepts the certificate-bound namespace and confirmed HTTPS addresses after re-pairing', () => {
  const stable = 'agentrelay:' + 'a'.repeat(64);
  const https = 'https://100.111.10.2:4546/';
  const withHint = (address: string) => parseConversationLink(base + '?gateway=' + encodeURIComponent(address))!;
  assert.equal(resolveConversationLink(parseConversationLink(base)!, stable)?.gateway, stable);
  assert.equal(resolveConversationLink(withHint(stable), stable)?.gateway, stable);
  assert.equal(resolveConversationLink(withHint(https), paired, [https])?.gateway, paired);
  assert.equal(resolveConversationLink(withHint(https), stable, [https])?.gateway, stable);
  assert.equal(resolveConversationLink(withHint(https), paired), undefined);
  assert.equal(resolveConversationLink(withHint('agentrelay:' + 'b'.repeat(64)), stable, [https]), undefined);
});

test('rejects another gateway and query parameters that could imply a write', () => {
  assert.equal(resolveConversationLink(parseConversationLink(base + '?gateway=http%3A%2F%2F100.111.10.3%3A4546')!, paired), undefined);
  for (const url of [
    base + '?text=send', base + '?action=send', base + '?gateway=http://100.111.10.2/path',
    base + '?gateway=http://name:secret@100.111.10.2:4546', base + '?gateway=http://test&gateway=http://test',
    base + '/send', base + '#send', 'agentrelay://conversation/antigravity/hello', 'https://conversation/antigravity/' + id,
  ]) assert.equal(parseConversationLink(url), undefined, url);
});
