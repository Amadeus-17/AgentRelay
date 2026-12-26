import type { Nodes, PhrasingContent, Root } from 'mdast';

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const punctuation = /[\p{P}\p{S}]/u;

// CommonMark can pair the two middle markers in 中**「一」**和**「二」**文.
// Only undo that pairing inside a confirmed pair of unmatched outer markers.
function wrapStrong(children: PhrasingContent[], source: string): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  let start = 0;
  for (const [index, child] of children.entries()) {
    if (child.type !== 'strong' || !child.position) continue;
    const offset = child.position.start.offset!;
    if (source.startsWith('**', offset) && punctuation.test(source[offset - 1] ?? '') &&
        cjk.test(source[offset + 2] ?? '') && index > start && index < children.length - 1) {
      result.push({ type: 'strong', children: children.slice(start, index) }, ...child.children);
      start = index + 1;
    }
  }
  result.push({ type: 'strong', children: children.slice(start) });
  return result;
}

function repairStrong(children: PhrasingContent[], source: string): PhrasingContent[] {
  if (!children.some(child => child.type === 'text' && child.value.includes('**'))) return children;
  const result: PhrasingContent[] = [];
  let open: { index: number; cjk: boolean } | undefined;
  const text = (value: string) => { if (value) result.push({ type: 'text', value }); };
  for (const child of children) {
    if (child.type !== 'text' || !child.position || !child.value.includes('**')) {
      if (child.type === 'html' || child.type === 'break') open = undefined;
      result.push(child);
      continue;
    }
    // Escapes are already decoded. Match star runs against the original source
    // so an escaped asterisk can never become a delimiter.
    const offset = child.position.start.offset!;
    const raw = source.slice(offset, child.position.end.offset);
    const runs = [...raw.matchAll(/\*(?:\\?\*)*/g)];
    const decoded = [...child.value.matchAll(/\*+/g)];
    if (runs.length !== decoded.length || runs.some((run, i) => run[0].replace(/\\/g, '') !== decoded[i]![0])) {
      result.push(child);
      continue;
    }
    let cursor = 0;
    for (const [i, run] of runs.entries()) {
      if (run[0] !== '**' || raw[run.index - 1] === '\\') continue;
      const at = offset + run.index;
      const before = source[at - 1] ?? '';
      const after = source[at + 2] ?? '';
      const index = decoded[i]!.index;
      text(child.value.slice(cursor, index));
      cursor = index + 2;
      if (open && /\S/.test(before) && (open.cjk || cjk.test(after)) && result.length > open.index + 1) {
        const contents = result.splice(open.index + 1);
        result.pop();
        result.push(...wrapStrong(contents, source));
        open = undefined;
      } else {
        open = /\S/.test(after) ? { index: result.length, cjk: cjk.test(before) } : undefined;
        text('**');
      }
    }
    text(child.value.slice(cursor));
  }
  return result;
}

export function remarkCjkStrong() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    if (!source.includes('**') || !cjk.test(source)) return;
    const visit = (node: Nodes): void => {
      if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
        node.children = repairStrong(node.children, source);
      } else if ('children' in node) node.children.forEach(visit);
    };
    visit(tree);
  };
}
