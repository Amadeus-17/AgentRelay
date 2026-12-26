import { mkdtemp, mkdir, writeFile, rm, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { antigravityCommands, chatgptCommands, claudeCommands } from './agent-commands.js';

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'agent-commands-'));
  const file = async (name: string, text: string) => {
    const target = path.join(home, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
    return target;
  };
  return { home, file, clean: () => rm(home, { recursive: true, force: true }) };
}

it('collects only bounded skill headers from all three Antigravity roots, deduplicated and cached for one minute', async t => {
  const { home, file, clean } = await fixture();
  t.onTestFinished(clean);
  const root = '.gemini/config/skills/';
  await file(root + 'one/SKILL.md', '\uFEFF---\r\nname: "pdf"\r\ndescription: "Read: PDF"\r\n---\r\nprivate instructions');
  await file('.gemini/config/plugins/test/skills/duplicate/SKILL.md', '---\nname: pdf\ndescription: duplicate\n---\n');
  await file('.gemini/config/plugins/test/skills/nature/SKILL.md', "---\nname: 'nature-writing'\ndescription: >-\n  Write clearly\n  extra\n---\n");
  await file('.gemini/antigravity/builtin/skills/tool/SKILL.md', '---\nname: built-in\n---\n');
  await file(root + 'unsafe/SKILL.md', '---\nname: ../settings\n---\n');
  await file(root + 'large/SKILL.md', '---\nname: long\ndescription: ' + 'x'.repeat(4096) + '\n---\n');
  await file(root + 'body/SKILL.md', 'body\n---\nname: invalid\n---\n');
  await file(root + 'collision/SKILL.md', '---\nname: plan\n---\n');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const list = await antigravityCommands(home);
    expect(list.filter(item => item.kind === 'command').map(item => item.command)).toEqual([
      '/compact', '/plan', '/goal', '/schedule', '/browser', '/grill-me', '/teamwork', '/learn', '/boost', '/swarm', '/plugin',
    ]);
    expect(list.filter(item => item.kind === 'skill')).toMatchObject([
      { command: '/pdf', label: 'pdf', description: 'Read: PDF' },
      { command: '/nature-writing', description: 'Write clearly' },
      { command: '/built-in', description: 'Skill' },
    ]);
    await file(root + 'added/SKILL.md', '---\nname: added\n---\n');
    vi.setSystemTime(Date.now() + 59_999);
    expect(await antigravityCommands(home)).toBe(list);
    vi.setSystemTime(Date.now() + 1);
    expect((await antigravityCommands(home)).map(item => item.command)).toContain('/added');
  } finally { vi.useRealTimers(); }
});

it('uses only Claude command filenames and skill metadata and skips linked files', async t => {
  const { home, file, clean } = await fixture();
  t.onTestFinished(clean);
  await file('.claude/commands/diagnose.md', 'private instructions');
  await file('.claude/commands/compact.md', 'private instructions');
  await file('.claude/commands/not.md.json', 'private');
  await file('.claude/skills/a/SKILL.md', '---\nname: verify\ndescription: Check results\n---\nprivate');
  const linked = await file('.claude/skills/link/other.md', '---\nname: linked\n---\n');
  await link(linked, path.join(home, '.claude/skills/link/SKILL.md'));
  const list = await claudeCommands('distro', 'dev', home);
  expect(list.map(item => item.command)).toEqual([
    '/compact', '/clear', '/cost', '/context', '/review', '/plan', '/model', '/status', '/help', '/diagnose', '/verify',
  ]);
  expect(list.at(-1)).toEqual({ label: 'verify', command: '/verify', description: 'Check results', kind: 'skill' });
  expect(JSON.stringify(list)).not.toContain('private');
  expect(await claudeCommands('../bad', 'dev')).toEqual(list.slice(0, 9));
  expect(await claudeCommands('distro', '..')).toEqual(list.slice(0, 9));
});

it('caps dynamic skills and keeps ChatGPT shortcuts provider-specific', async t => {
  const { home, file, clean } = await fixture();
  t.onTestFinished(clean);
  await Promise.all(Array.from({ length: 62 }, (_, i) =>
    file('.gemini/config/skills/' + i + '/SKILL.md', '---\nname: skill-' + i + '\n---\n')));
  expect((await antigravityCommands(home)).filter(item => item.kind === 'skill')).toHaveLength(60);
  expect(chatgptCommands().map(item => item.command)).toEqual(['/search', '/deep-research', '/canvas', '/image']);
});
