// Linux lab only. The seed must be the only human prompt in a fresh scratch
// conversation. A peer's statement about delivery is never used as a receipt.
export function requireLab(ok) {
  if (!ok) throw Error('unverified-test');
}

export function initialPrompt(seed) {
  requireLab(/^[A-Z0-9]{8}$/.test(seed));
  return 'ARTEST-' + seed + ' AgentRelay desktop loopback test. This is a dedicated test conversation. ' +
    'No tools, file reads, file writes, or external actions. Reply only READY-' + seed + ' and wait.';
}

export function challenge(tag) {
  requireLab(/^[A-Z0-9]{10}$/.test(tag));
  return 'AgentRelay 桌面连通测试 ' + tag + '。只在本对话回复 PONG-' + tag +
    '，然后加一个空格和第一轮的完整 READY 编号。禁止使用工具、读写文件或联系其他会话。';
}

function legacyChallenge(tag) {
  return 'AgentRelay desktop loopback test ' + tag + '. Reply in this conversation only, with PONG-' + tag +
    ' then a space and your previous READY code. Do not use tools, access files or contact other sessions.';
}

function textOf(row) {
  const body = row.message?.content;
  if (typeof body === 'string') return body;
  if (!Array.isArray(body) || body.some(item => item?.type !== 'text' || typeof item.text !== 'string')) return;
  const parts = body.map(b => b.text);
  if (row.type === 'user' && parts.length === 2 && /^<system-reminder>[\s\S]*<\/system-reminder>$/.test(parts[0].trim())) parts.shift();
  if (parts.length === 1) return parts[0];
}

// Follow actual parent links, including native attachments. Never associate
// a response on a fork, a hidden turn, or a different user's intervening turn.
export function linked(rows, from, to) {
  if (!from?.uuid || !to?.uuid || from.sessionId !== to.sessionId || from.cwd !== to.cwd || !rows.includes(from)) return false;
  const path = new Set([from.uuid]);
  for (const row of rows.slice(rows.indexOf(from) + 1)) {
    if (row === to) return path.has(row.parentUuid);
    if (!path.has(row.parentUuid) || !row.uuid || row.sessionId !== from.sessionId || row.cwd !== from.cwd || row.isSidechain) continue;
    if (['attachment', 'system', 'progress'].includes(row.type)) path.add(row.uuid);
  }
  return false;
}

export function verifySeed(rows, target, seed, desktopEcho) {
  const turns = rows.filter(row => row.type === 'user' || row.type === 'assistant');
  const [first, ready, previous, reply] = turns;
  requireLab((turns.length === 2 || turns.length === 4) && turns.every(row =>
    row.sessionId === target.sessionId && row.entrypoint === 'claude-desktop' && row.cwd === target.cwd &&
    row.uuid && !row.isSidechain && row.message?.role === row.type));
  requireLab(first.type === 'user' && !first.isMeta && first.origin?.kind === 'human' && textOf(first) === initialPrompt(seed) &&
    ready.type === 'assistant' && !ready.isMeta && textOf(ready) === 'READY-' + seed && linked(rows, first, ready));
  // Also accept a completed English round from the original manual smoke test.
  if (previous) {
    const tag = /^PONG-([A-Z0-9]{10}) READY-[A-Z0-9]{8}$/.exec(textOf(reply))?.[1];
    requireLab(tag && reply.type === 'assistant' && !reply.isMeta && textOf(reply) === 'PONG-' + tag + ' READY-' + seed);
    const messageId = previous.origin?.msg_id;
    const previousSend = { sessionId: target.sessionId, messageId, sender: 'AgentRelay-Test', text: legacyChallenge(tag) };
    requireLab(desktopEcho(previous, target.sessionId, new Map([[messageId, previousSend]])) &&
      linked(rows, ready, previous) && linked(rows, previous, reply));
  }
  return turns.at(-1);
}

export function verifyReceipt(rows, from, sent, expected, desktopEcho) {
  const sends = new Map([[sent.messageId, sent]]);
  const matches = rows.filter(r => desktopEcho(r, sent.sessionId, sends));
  if (matches.length !== 1) return { stage: 'unconfirmed' };
  const incoming = matches[0];
  if (!incoming.uuid || !linked(rows, from, incoming)) return { stage: 'unconfirmed' };
  const receipt = { stage: 'received', incoming };
  const replies = rows.filter(r => r.sessionId === sent.sessionId && r.entrypoint === 'claude-desktop' &&
    r.type === 'assistant' && r.message?.role === 'assistant' && !r.isMeta && !r.isSidechain &&
    textOf(r) === expected && linked(rows, incoming, r));
  if (replies.length !== 1) return receipt;
  return { ...receipt, stage: 'replied', answer: replies[0] };
}
