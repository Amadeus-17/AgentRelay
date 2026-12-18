const hostSections = {
  ADDITIONAL_METADATA: 'The current local time is:',
  USER_SETTINGS_CHANGE: 'The user changed setting ',
} as const;

type Metadata = { model?: string };
type VisibleMessage = { text?: string; model?: string };

function modelChange(body: string): string | undefined {
  const line = body.split(/\r?\n/, 1)[0] ?? '';
  const model = /^The user changed setting `Model Selection` from [^\r\n]+? to ([\p{L}\p{N}][\p{L}\p{N} ._()/+-]{0,79})\.$/u.exec(line)?.[1];
  return model?.trim();
}

/** A 0.6.4 gateway can return native transcript envelopes as plain strings. */
function hostMetadata(text: string, titleIsClipped = false): Metadata | undefined {
  let remaining = text.trim();
  let metadata: Metadata | undefined;
  while (remaining) {
    const header = /^<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>\r?\n/.exec(remaining);
    if (!header) {
      if (titleIsClipped && remaining.length >= 11 &&
        Object.keys(hostSections).some(section => ('<' + section + '>').startsWith(remaining))) return metadata ?? {};
      return;
    }
    const section = header[1] as keyof typeof hostSections;
    const body = remaining.slice(header[0].length);
    const prefix = hostSections[section];
    if (!body.startsWith(prefix)) return titleIsClipped && prefix.startsWith(body) ? metadata ?? {} : undefined;
    const close = new RegExp('\r?\n</' + section + '>(?=\r?\n|$)').exec(body);
    if (!close) return titleIsClipped ? metadata ?? {} : undefined;
    const bodyText = body.slice(0, close.index);
    if (section === 'ADDITIONAL_METADATA' && !/^The current local time is: \d{4}-\d{2}-\d{2}T/.test(bodyText)) return;
    if (section === 'USER_SETTINGS_CHANGE' && !/^The user changed setting `[^`\r\n]+` from /.test(bodyText)) return;
    metadata ??= {};
    const model = section === 'USER_SETTINGS_CHANGE' ? modelChange(bodyText) : undefined;
    if (model) metadata.model = model;
    remaining = body.slice(close.index + close[0].length).trim();
  }
  return metadata;
}

function visibleUserText(text: string, titleIsClipped = false): VisibleMessage {
  const metadataOnly = hostMetadata(text, titleIsClipped);
  if (metadataOnly) return metadataOnly;
  const header = /^<USER_REQUEST>\r?\n/.exec(text);
  if (!header) return { text };
  for (const close of text.matchAll(/\r?\n<\/USER_REQUEST>\r?\n/g)) {
    // Match the wrapper only when a known host section follows its closing line.
    const metadata = hostMetadata(text.slice(close.index + close[0].length), titleIsClipped);
    if (!metadata) continue;
    const body = text.slice(header[0].length, close.index);
    return body.trim() ? { text: body, ...metadata } : metadata;
  }
  return { text };
}

export function antigravityMessageProjection(kind: 'user' | 'assistant', text: string): VisibleMessage {
  return kind === 'user' ? visibleUserText(text) : { text };
}

export function antigravityConversationTitle(title: string): string {
  // The gateway clips titles derived from the first transcript message.
  const clipped = title.length === 120 || title.length === 160;
  const { text } = visibleUserText(title, clipped);
  const opener = clipped && text === title && !title.includes('</USER_REQUEST>') ? /^<USER_REQUEST>\r?\n/.exec(title) : null;
  const visible = opener ? title.slice(opener[0].length) : text;
  return visible?.trim().replace(/\s+/g, ' ') || 'Antigravity 会话';
}

export function antigravitySystemNote(text: string): string | undefined {
  if (text === '模型已切换' || text === '已更新会话设置') return text;
  if (text.trim() === text &&
    /^模型切换为 (?:Claude|Gemini|Gemma|GPT|OpenAI|o[1-9])[\p{L}\p{N} ._()/+-]{0,79}$/iu.test(text)) return text;
}
