// Keep path contents out of every punctuation, filler and stutter substitution.
const pathPattern = /(?:https?:\/\/|[a-z]:[\\/]|\\\\|<USER_HOME>[\\/]|[~.]{0,2}\/|[\w.-]+[\\/])[^\s，。！？；、：“”‘’"',;<>]+/gi;
const numberPattern = /[+-]?\d+(?:[.,:]\d+)*(?:%|％)?/g;
const termPattern = /[a-z_][a-z_0-9]*(?:[.+-][a-z_0-9]+)*(?:\+\+|#)?/gi;
const chatPrefix = /^(?:(?:好的|当然可以|没问题|可以的|当然|好)[，,！!。:\s]+|(?:以下是|这是|下面是|为你|为您|已为你|已为您)?(?:整理|改写|修改|优化|润色|转写)(?:后的?|如下|完成)?(?:文本|版本|内容|结果|表达|句子)?(?:如下)?\s*[:：]|(?:以下|下面)(?:是|为).{0,16}[:：]|(?:Sure|Here(?:'s| is))\b)/i;

export interface VoiceHotwordRule {
  from: string;
  to: string;
}

const builtInHotwords: Array<[RegExp, string]> = [
  [/\b(?:nt|anti|auntie|andy|any)\s*[-]?\s*gravity\b/gi, 'Antigravity'],
  [/安(?:提|特|体)格拉维提/g, 'Antigravity'],
  [/\bantigravity\b/gi, 'Antigravity'],
  [/(?:风群|封群|蜂裙|凤群|奉群|峰群)/g, '蜂群'],
  [/分群(?=开|里|中|的|对|会|任|协|派|子|模|跑|启|关|删|过|隐|显|主|工)/g, '蜂群'],
  [/\bdoation\s*的?写作/gi, '多 agent 协作'],
  [/\bdoation\b/gi, '多 agent'],
  [/多(?:一针|一帧|一正)/g, '多 agent'],
  [/多\s*agent\s*的?写作/gi, '多 agent 协作'],
  [/大大\s*R\s*模型/gi, '大模型'],
  [/流档/g, '留档'],
  [/维调/g, '微调'],
  [/\b(?:code\s*x|co\s*dex|codex)\b/gi, 'Codex'],
  [/(?:扣的克斯|口德克斯|科德克斯|考德克斯)/g, 'Codex'],
  [/\b(?:cloud|claud|claude)\s+code\b/gi, 'Claude Code'],
  [/克劳德\s*code\b/gi, 'Claude Code'],
  [/\bclaude\b|克劳德/gi, 'Claude'],
  [/\bchat\s*gpt\b/gi, 'ChatGPT'],
  [/\b(?:six|6)\s*pro\b/gi, '6 Pro'],
  [/\bagent\s*relay\b/gi, 'AgentRelay'],
  [/\b(?:a\s*p\s*k|apk)\b/gi, 'APK'],
  [/\b(?:a\s*p\s*i|api)\b/gi, 'API'],
  [/\b(?:g\s*p\s*u|gpu)\b/gi, 'GPU'],
  [/\b(?:c\s*p\s*u|cpu)\b/gi, 'CPU'],
  [/\b(?:w\s*s\s*l|wsl)\b/gi, 'WSL'],
  [/\b(?:s\s*s\s*h|ssh)\b/gi, 'SSH'],
  [/\b(?:m\s*c\s*p|mcp)\b/gi, 'MCP'],
  [/\b(?:u\s*i|ui)\b/gi, 'UI'],
  [/\b(?:l\s*o\s*r\s*a|lora)\b/gi, 'LoRA'],
  [/\b(?:g\s*g\s*u\s*f|gguf)\b/gi, 'GGUF'],
  [/\bgithub\b/gi, 'GitHub'],
];

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskPaths(text: string) {
  const preserved: string[] = [];
  const masked = text.replace(pathPattern, value => {
    preserved.push(value);
    return '\uE000' + (preserved.length - 1) + '\uE001';
  });
  return { masked, restore: (value: string) => value.replace(/\uE000(\d+)\uE001/g, (match, index) => preserved[Number(index)] ?? match) };
}

export function applyVoiceHotwords(text: string, custom: VoiceHotwordRule[] = []): string {
  const { masked, restore } = maskPaths(text);
  let out = masked;
  for (const [pattern, replacement] of builtInHotwords) out = out.replace(pattern, replacement);
  for (const rule of custom) {
    const from = rule.from.trim(), to = rule.to.trim();
    if (!from || !to || from.length > 64 || to.length > 64) continue;
    const ascii = /^[A-Za-z0-9 _.-]+$/.test(from);
    const re = new RegExp(ascii ? `\\b${escapeRegex(from)}\\b` : escapeRegex(from), ascii ? 'gi' : 'g');
    out = out.replace(re, to);
  }
  return restore(out)
    .replace(/(?<=\p{Script=Han})(?=[A-Za-z\d])|(?<=[A-Za-z\d])(?=\p{Script=Han})/giu, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*([，。！？；：、])[ \t]*/g, '$1')
    .trim();
}

export function cleanVoiceFillers(raw: string, customHotwords: VoiceHotwordRule[] = []): string {
  const { masked, restore } = maskPaths(raw);
  const cleaned = masked
    // Stutter deduplication (e.g. 这个这个, 那个那个, 就是就是)
    .replace(/(这个|就是|那个)(?:[，, \t]*\1)+/g, '$1')
    // Inline hesitation chains such as "就是呃这个呃" / "那个呃" / "就是说呃"
    .replace(/(?:就是|然后|其实)?[呃嗯]+[，, \t]*(?:这个|那个)?[呃嗯]+/gu, m =>
      m.startsWith('其实') ? '其实' : m.startsWith('然后') ? '然后' : '')
    // Standalone boundary fillers
    .replace(/(^|[\s，,。！？!?；;、：:])(?:(?:嗯+|啊+|额+|呃+|哦+|那个|就是说|然后呢|对吧|怎么说呢)(?=$|[\s，,。！？!?；;、：:])[\s，,、]*)+/gu, '$1')
    // Leading hesitation right before Han/Latin/digits (e.g. "呃现在" -> "现在", "其实是呃没有用" -> "其实是没有用")
    .replace(/(^|[，,。！？!?；;、：:]\s*)[嗯呃]+(?=\p{Script=Han}|[a-z\d])/giu, '$1')
    // Inline standalone 呃/嗯 glued inside Chinese sentences (never part of normal technical nouns)
    .replace(/(?<=\p{Script=Han})[呃嗯]+(?=\p{Script=Han}|[a-z\d])/giu, '')
    // Inline 额 only when not part of real quota/amount words (额度/限额/金额/份额/余额/定额/超额/名额/数额/全额/配额/差额/满额/巨额/大额/小额/高额/低额/总额/净额/日额/周额/月额/年额)
    .replace(/(?<![限金份余定超名数全配差满巨大高小低总净日月年])额(?![度外头定金数])/gu, '')
    // Conversational "就是说" / "怎么说呢" padding right after comma or start
    .replace(/(^|[，,。！？!?；;、：:\s])(?:就是说|怎么说呢)(?=\p{Script=Han}|[a-z\d])/giu, '$1')
    // Strip filler "那个" immediately before domain nouns (e.g. "那个蜂群" / "那个风群" / "那个对话")
    .replace(/(^|[，,。！？!?；;、：:\s])那个(?=(?:[蜂风分封奉峰]群|对话|软件|功能|模型|按钮|白边|提醒|服务|接口|问题))/gu, '$1')
    .replace(/[ \t]+/g, ' ').replace(/ *\r?\n */g, '\n')
    .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '')
    .replace(/(?<=\p{Script=Han})(?=[a-z\d])|(?<=[a-z\d])(?=\p{Script=Han})/giu, ' ')
    .replace(/[ \t]*([，。！？；：、])[ \t]*/g, '$1')
    .replace(/(?<=\p{Script=Han}) *, */gu, '，')
    .replace(/^[，,、。；;\s]+|[，,、；;\s]+$/g, '')
    .replace(/[，,、]+(?=[，,、。！？!?；;])/g, '')
    .replace(/([。！？])\1+/g, '$1')
    .trim();
  return applyVoiceHotwords(restore(cleaned), customHotwords);
}

export function stripRewritePrefix(value: string) {
  return value.trim().replace(/^(?:好的|当然可以|没问题)[，,！!。\s]*(?=(?:以下|下面|整理|改写|润色|优化))/u, '')
    .replace(/^(?:以下是|下面是)?(?:整理|改写|润色|优化)(?:后的?|如下)?(?:文本|内容|结果)?(?:如下)?[：:]\s*/u, '').trim();
}

export function verifyRewriteFidelity(cleaned: string, rewritten: string): { ok: boolean; reason?: string } {
  const input = cleaned.trim(), result = rewritten.trim();
  if (!input || !result) return { ok: false, reason: 'empty' };
  if (chatPrefix.test(result)) return { ok: false, reason: 'chat-prefix' };
  const ratio = Array.from(result).length / Array.from(input).length;
  if (ratio < 0.35 || ratio > 1.65) return { ok: false, reason: 'length' };
  for (const [reason, pattern] of [['numbers', numberPattern], ['paths', pathPattern], ['terms', termPattern]] as const) {
    const parts = (text: string) => (text.match(pattern) ?? []).map(item =>
      reason === 'terms' ? item.toLowerCase() : item).sort();
    if (JSON.stringify(parts(input)) !== JSON.stringify(parts(result))) return { ok: false, reason };
  }
  return { ok: true };
}

// Never persist audio, identifiers for devices/sessions, or unfiltered free-form metadata.
export function sanitizeVoiceText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 ||
      /sk-|ghp_|github_pat_|bearer\s|passw(?:or)?d|cookie|(?:token|authorization|proxy)["']?\s*[:=]|secret|-----BEGIN|api[_ -]?key|密码|口令|令牌|私钥|代理(?:地址|端口|配置|服务器)|(?:https?|all)_proxy|socks\d?:\/\/|:\/\/[^/\s]+@|[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|<\||```/i.test(value.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, ''))) return;
  return value.replace(/@\[([^\]\n]*)\](?:\([^)\n]*\))?/g, ' ')
    .replace(/(?:[a-z]:[\\/]users[\\/]|\/home\/)[^\\/\s，。；、：！？“”"'<>()[\]{}]+(?: +[\w.-]+(?=[\\/"']| +[\w.-]+[\\/]))*/gi, '<USER_HOME>')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, ip =>
      ip === '127.0.0.1' || ip.split('.').some(part => +part > 255) ? ip : '<IP>').trim() || undefined;
}
