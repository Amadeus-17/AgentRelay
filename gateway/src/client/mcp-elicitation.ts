type Primitive = string | number | boolean;
type Fields = Record<string, unknown>;
export type ElicitationDecision = 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel';
export type ElicitationValues = Record<string, Primitive | undefined>;

interface FormField {
  name: string;
  label: string;
  description: string;
  type: 'string' | 'boolean' | 'number' | 'integer' | 'enum';
  choices: Primitive[] | undefined;
  required: boolean;
  initial: Primitive | undefined;
  min: number | undefined;
  max: number | undefined;
}

function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function primitive(value: unknown): value is Primitive {
  return typeof value === 'string' || typeof value === 'boolean' || finite(value);
}

// An unsupported field makes the whole form desktop-only. Never approve a partial schema.
function formFields(schema: unknown): FormField[] | null {
  if (schema == null) return [];
  if (!object(schema) || schema.type !== 'object' || complex(schema)) return null;
  const { properties = {}, required = [] } = schema;
  if (!object(properties) || !Array.isArray(required) ||
      required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key))) return null;
  const fields: FormField[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (!object(property) || complex(property) || Object.hasOwn(property, 'properties')) return null;
    const choices = property.enum;
    if (choices !== undefined && (!Array.isArray(choices) || !choices.length || !choices.every(primitive))) return null;
    const type = property.type ?? (choices ? 'enum' : undefined);
    if (type !== 'string' && type !== 'boolean' && type !== 'number' && type !== 'integer' && !(type === 'enum' && choices)) return null;
    const min = type === 'string' ? property.minLength : property.minimum;
    const max = type === 'string' ? property.maxLength : property.maximum;
    fields.push({ name, label: text(property.title) || name, description: text(property.description),
      type, choices, required: required.includes(name), initial: primitive(property.default) ? property.default : undefined,
      min: finite(min) ? min : undefined, max: finite(max) ? max : undefined });
  }
  return fields;
}

function complex(schema: Fields) {
  return object(schema.additionalProperties) ||
    ['$ref', 'oneOf', 'anyOf', 'allOf', 'items', 'if', 'not', 'patternProperties', 'dependentSchemas']
      .some(key => Object.hasOwn(schema, key));
}

function formatToolParams(meta: Fields): string[] {
  const display = meta.tool_params_display;
  if (!Array.isArray(display) || display.length === 0) return [];
  const lines: string[] = [];
  for (const item of display.slice(0, 6)) {
    if (!object(item)) continue;
    const label = text(item.display_name) || text(item.displayName) || text(item.name);
    if (!label) continue;
    const raw = item.value;
    const formatted = typeof raw === 'string' ? raw : raw == null ? '' : JSON.stringify(raw);
    if (!formatted) continue;
    lines.push(`${label}: ${formatted.length > 160 ? formatted.slice(0, 157) + '...' : formatted}`);
  }
  return lines;
}

const desktopOnlyKinds: Record<string, string> = {
  browser_auth: '此请求需要电脑上的浏览器凭据或密码管理器，请在 Codex Desktop 中处理。',
  browser_email_otp: '此请求需要电脑上的邮箱验证码校验，请在 Codex Desktop 中处理。',
  wallet_enrollment: '此请求需要在电脑上完成支付或钱包注册，请在 Codex Desktop 中处理。',
};

export function readElicitation(params: Fields) {
  const server = text(params.serverName);
  const mode = text(params.mode);
  const isUserVerification = mode === 'openai/userVerification';
  const message = text(params.message) || text(params.title) || text(params.description) || '请求你的确认以继续执行。';
  const meta = object(params._meta) ? params._meta : {};
  const approvalKind = text(meta.codex_approval_kind);
  const urls = [...new Set([params.url, meta.origin, meta.host, meta.url].map(text).filter(Boolean))];
  const paramLines = formatToolParams(meta);
  const verificationDesc = isUserVerification && text(params.description) && text(params.description) !== message
    ? [text(params.description)] : [];
  const context = [server && 'MCP · ' + server, ...urls.map(url => 'Origin / URL · ' + url), ...verificationDesc, ...paramLines]
    .filter(Boolean).join('\n');
  const urlMode = mode === 'url';
  const explicitDesktopReason = isUserVerification
    ? '此请求需要在电脑上完成身份验证（WebAuthn / 生物识别），请在 Codex Desktop 中处理。'
    : desktopOnlyKinds[approvalKind] ?? null;
  const fields = explicitDesktopReason ? null
    : urlMode ? []
    : ['form', 'openai/form', 'openaiForm'].includes(mode) ? formFields(params.requestedSchema) : null;
  const desktopOnlyReason = explicitDesktopReason ?? (fields === null ? '此表单包含复杂字段，请在电脑上的 Codex Desktop 中填写。' : null);
  const options: Array<{ decision: ElicitationDecision; label: string }> = [];
  if (fields) {
    options.push({ decision: 'accept', label: fields.length ? '允许并提交' : '允许一次' });
    if (!fields.length) {
      const offered = [meta.persist, meta.persistOptions].flat();
      // Explicit scopes take precedence over the generic tool-approval marker.
      const tool = approvalKind === 'mcp_tool_call' && meta.persist == null && meta.persistOptions == null;
      if (tool || offered.includes('session')) options.push({ decision: 'acceptForSession', label: '本次会话允许' });
      if (tool || offered.includes('always')) options.push({ decision: 'acceptAlways', label: '始终允许' });
    }
  }
  options.push({ decision: 'decline', label: '拒绝' });
  return { server, message, context, urls, fields, urlMode, desktopOnlyReason, options };
}

export type Elicitation = ReturnType<typeof readElicitation>;

function valid(field: FormField, value: Primitive) {
  if (field.choices && !field.choices.includes(value)) return false;
  if (field.type === 'enum') return true;
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.type === 'string') {
    if (typeof value !== 'string' || (field.required && !value.trim())) return false;
  } else if (!finite(value) || (field.type === 'integer' && !Number.isSafeInteger(value))) return false;
  const size = typeof value === 'string' ? Array.from(value).length : value;
  return (field.min === undefined || size >= field.min) && (field.max === undefined || size <= field.max);
}

/** Both clients submit the same envelope. Never echo arbitrary metadata or undeclared keys. */
export function elicitationResponse(card: Elicitation, decision: ElicitationDecision, values: ElicitationValues = {}) {
  if (decision === 'decline' || decision === 'cancel') return { action: decision, content: null, _meta: null };
  if (!card.fields || !card.options.some(option => option.decision === decision)) return;
  const entries: [string, Primitive][] = [];
  for (const field of card.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : field.initial;
    if (value === undefined && !field.required) continue;
    if (value === undefined || !valid(field, value)) return;
    entries.push([field.name, value]);
  }
  const persist = decision === 'acceptForSession' ? 'session' : decision === 'acceptAlways' ? 'always' : null;
  return { action: 'accept', content: card.urlMode ? null : Object.fromEntries(entries), _meta: persist ? { persist } : null };
}
