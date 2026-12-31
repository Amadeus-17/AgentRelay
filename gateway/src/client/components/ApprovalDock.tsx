import { CircleAlert, Copy, FileCode2, LoaderCircle, MessageSquareText, ShieldCheck } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { copyText } from '../clipboard';

import { approvalDecisions, commandApprovalOptions, permissionApprovalResponse, type PermissionDecision } from '../approval';
import { elicitationResponse, readElicitation, type ElicitationValues } from '../mcp-elicitation';
import type { ServerRequest } from '../types';

interface ApprovalDockProps {
  agentName?: string;
  singleRequestDecisions?: boolean;
  requests: ServerRequest[];
  onRespond: (request: ServerRequest, result: unknown) => Promise<void>;
  onError: (error: unknown) => void;
}

export function ApprovalDock({ agentName = 'Codex', singleRequestDecisions = false, requests, onRespond, onError }: ApprovalDockProps) {
  if (requests.length === 0) return null;
  return (
    <section className="approval-dock" aria-label="等待中的审批">
      {requests.map((request) => (
        <ApprovalCard key={String(request.requestId)} agentName={agentName} singleRequestDecisions={singleRequestDecisions}
          request={request} onRespond={onRespond} onError={onError} />
      ))}
    </section>
  );
}

function ApprovalCard({
  agentName,
  singleRequestDecisions,
  request,
  onRespond,
  onError
}: {
  agentName: string;
  singleRequestDecisions: boolean;
  request: ServerRequest;
  onRespond: (request: ServerRequest, result: unknown) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [working, setWorking] = useState(false);
  const [policySheetOpen, setPolicySheetOpen] = useState(false);
  const responding = useRef(false);
  const respond = async (result: unknown) => {
    if (responding.current) return;
    responding.current = true;
    setWorking(true);
    try {
      await onRespond(request, result);
      setPolicySheetOpen(false);
    } catch (error) {
      onError(error);
    } finally {
      responding.current = false;
      setWorking(false);
    }
  };
  const offered = request.params.availableDecisions;
  const available = !singleRequestDecisions ? offered
    : Array.isArray(offered) ? offered.filter(decision => decision === 'accept' || decision === 'decline') : [];

  if (request.method === 'item/commandExecution/requestApproval') {
    const allOptions = commandApprovalOptions(available);
    const primaryOptions = allOptions.filter((option) => !option.detail);
    const policyOptions = allOptions.filter((option) => Boolean(option.detail));
    const singlePolicy = policyOptions.length === 1 ? policyOptions[0] : undefined;
    const policySheet = policySheetOpen && policyOptions.length > 1 ? (
      <div className="approval-policy-sheet-backdrop" role="presentation" onClick={() => !working && setPolicySheetOpen(false)}>
        <div className="approval-policy-sheet" role="dialog" aria-modal="true" aria-label="选择始终允许的规则"
          onClick={(event) => event.stopPropagation()}>
          <div className="approval-policy-sheet-head">
            <strong>选择始终允许的规则</strong>
            <button type="button" className="approval-policy-sheet-close" disabled={working}
              onClick={() => setPolicySheetOpen(false)}>关闭</button>
          </div>
          <div className="approval-policy-list">
            {policyOptions.map((option, index) => (
              <button type="button" key={index}
                className="secondary-button approval-policy-item"
                title={option.detail}
                disabled={working} onClick={() => void respond({ decision: option.decision })}>
                <span className="approval-policy-item-head">
                  <span>{option.label}</span>
                  <small>允许</small>
                </span>
                {option.detail && <code className="approval-policy-detail">{option.detail}</code>}
              </button>
            ))}
          </div>
        </div>
      </div>
    ) : null;
    return (
      <div className="approval-card">
        <ApprovalHeading
          icon={<CircleAlert size={17} />}
          title="允许运行命令？"
          description={String(request.params.reason ?? `${agentName} 请求在这台电脑上执行命令。`)}
        />
        <pre className="approval-command">{String(request.params.command ?? '')}</pre>
        {primaryOptions.length > 0 && (
          <div className="approval-actions">
            {primaryOptions.map((option, index) => (
              <button type="button" key={index}
                className={option.decision === 'accept' ? 'primary-button' : 'secondary-button'}
                disabled={working} onClick={() => void respond({ decision: option.decision })}>
                <span>{option.label}</span>
              </button>
            ))}
          </div>
        )}
        {singlePolicy && (
          <button type="button" className="secondary-button approval-policy-direct"
            title={singlePolicy.detail} disabled={working}
            onClick={() => void respond({ decision: singlePolicy.decision })}>
            <span className="approval-policy-direct-label">{singlePolicy.label === '始终允许类似命令' ? '始终允许' : singlePolicy.label}</span>
            {singlePolicy.detail && <code className="approval-policy-inline-preview">{singlePolicy.detail}</code>}
          </button>
        )}
        {policyOptions.length > 1 && (
          <button type="button" className="secondary-button approval-policy-trigger"
            disabled={working} onClick={() => setPolicySheetOpen(true)}>
            <span className="approval-policy-direct-label">始终允许（{policyOptions.length} 条规则）</span>
            <span className="approval-policy-trigger-hint">选择 ›</span>
          </button>
        )}
        {policySheet && (typeof document !== 'undefined' ? createPortal(policySheet, document.querySelector('.dd-app') ?? document.body) : policySheet)}
      </div>
    );
  }

  if (request.method === 'item/fileChange/requestApproval') {
    return (
      <div className="approval-card">
        <ApprovalHeading
          icon={<FileCode2 size={17} />}
          title="允许修改文件？"
          description={String(request.params.reason ?? `${agentName} 请求写入工作区文件。`)}
        />
        {request.params.grantRoot ? <pre className="approval-command">{String(request.params.grantRoot)}</pre> : null}
        <ApprovalButtons working={working} availableDecisions={available} onDecision={(decision) => void respond({ decision })} />
      </div>
    );
  }

  if (request.method === 'item/permissions/requestApproval') {
    const permissions = request.params.permissions as
      | { network?: unknown; fileSystem?: unknown; action?: string; target?: string }
      | undefined;
    const file = singleRequestDecisions && request.params.permissionKind === 'file';
    const confirm = singleRequestDecisions && request.params.permissionKind === 'confirm';
    const customTitle = typeof request.params.permissionTitle === 'string' && request.params.permissionTitle.trim()
      ? request.params.permissionTitle.trim() : '';
    const detailText = (file || confirm) && typeof permissions?.target === 'string' && permissions.target.trim()
      ? permissions.target : JSON.stringify(permissions ?? {}, null, 2);
    return (
      <div className="approval-card">
        <ApprovalHeading
          icon={<ShieldCheck size={17} />}
          title={customTitle || (file ? '允许访问工作区外的文件？' : '允许额外权限？')}
          description={String(request.params.reason ?? `${agentName} 请求扩展当前任务的权限。`)}
        />
        {detailText ? <pre className="approval-command">{detailText}</pre> : null}
        <ApprovalButtons
          working={working}
          availableDecisions={singleRequestDecisions ? available : undefined}
          onDecision={(decision) => void respond(singleRequestDecisions ? { decision } : permissionApprovalResponse(decision, permissions))}
        />
      </div>
    );
  }

  if (request.method === 'item/tool/requestUserInput') {
    return <UserInputApproval agentName={agentName} request={request} working={working} onRespond={respond} />;
  }

  if (request.method === 'item/tool/requestOptionPicker') {
    return <OptionPickerApproval agentName={agentName} request={request} working={working} onRespond={respond} />;
  }

  if (request.method === 'mcpServer/elicitation/request') {
    return <ElicitationApproval request={request} singleRequestDecisions={singleRequestDecisions} working={working} onRespond={respond} />;
  }

  return (
    <div className="approval-card">
      <ApprovalHeading
        icon={<CircleAlert size={17} />}
        title="需要在 Desktop 处理"
        description={agentName === 'Codex' ? '此审批类型尚未适配。请在主机的 Codex Desktop 中处理，Remote 会同步结果。'
          : `此审批类型尚未适配。请在电脑上的 ${agentName} 处理。`}
      />
      <details className="approval-details">
        <summary>请求详情</summary>
        <code>{request.method}</code>
        <pre className="approval-command">{JSON.stringify(request.params, null, 2).slice(0, 20_000)}</pre>
      </details>
      <button type="button" className="secondary-button" onClick={() => {
        void copyText(JSON.stringify({ method: request.method, params: request.params }, null, 2)).catch(onError);
      }}><Copy size={14} />复制请求</button>
    </div>
  );
}

function ElicitationApproval({ request, singleRequestDecisions, working, onRespond }: {
  request: ServerRequest;
  singleRequestDecisions: boolean;
  working: boolean;
  onRespond: (result: unknown) => Promise<void>;
}) {
  const card = readElicitation(request.params);
  const options = singleRequestDecisions
    ? card.options.filter(option => option.decision === 'accept' || option.decision === 'decline' || option.decision === 'cancel')
    : card.options;
  const [values, setValues] = useState<ElicitationValues>({});
  const title = card.server === 'cua_repl' ? 'Browser use 权限审批' : card.server ? `允许 ${card.server} 操作？` : '允许 MCP 请求？';
  return (
    <div className="approval-card elicitation-card">
      <ApprovalHeading icon={<ShieldCheck size={17} />} title={title} description={card.message} />
      {card.context && <pre className="approval-command">{card.context}</pre>}
      {card.fields === null && <p role="status">{card.desktopOnlyReason ?? '此表单包含复杂字段，请在电脑上的 Codex Desktop 中填写。'}</p>}
      {card.fields?.map(field => {
        const { name, type, required } = field;
        const value = Object.hasOwn(values, name) ? values[name] : field.initial;
        const change = (next: ElicitationValues[string]) => setValues(previous => ({ ...previous, [name]: next }));
        const choices = field.choices ?? (type === 'boolean' ? [true, false] : undefined);
        const selected = choices?.findIndex(choice => choice === value) ?? -1;
        return (
          <label key={name} className="question-block">
            <strong>{field.label}{required && ' *'}</strong>
            {field.description && <small>{field.description}</small>}
            {choices ? (
              <select className="question-input" required={required} disabled={working} value={selected < 0 ? '' : selected}
                onChange={event => change(event.currentTarget.value === '' ? undefined : choices[Number(event.currentTarget.value)])}>
                <option value="">请选择</option>
                {choices.map((choice, index) => <option key={index} value={index}>
                  {typeof choice === 'boolean' ? (choice ? '是' : '否') : String(choice)}
                </option>)}
              </select>
            ) : type === 'string' ? (
              <input className="question-input" type="text" required={required} disabled={working} autoComplete="off"
                minLength={field.min} maxLength={field.max} value={String(value ?? '')}
                onChange={event => change(event.currentTarget.value || undefined)} />
            ) : (
              <input className="question-input" type="number" step={type === 'integer' ? 1 : 'any'}
                required={required} disabled={working} min={field.min} max={field.max} value={String(value ?? '')}
                onChange={event => change(event.currentTarget.value ? event.currentTarget.valueAsNumber : undefined)} />
            )}
          </label>
        );
      })}
      <div className="approval-actions">
        {options.map(({ decision, label }) => {
          const response = elicitationResponse(card, decision, values);
          return <button key={decision} type="button" className={decision === 'accept' ? 'primary-button' : 'secondary-button'}
            disabled={working || !response} onClick={() => { if (response) void onRespond(response); }}>{label}</button>;
        })}
      </div>
    </div>
  );
}

function OptionPickerApproval({
  agentName,
  request,
  working,
  onRespond,
}: {
  agentName: string;
  request: ServerRequest;
  working: boolean;
  onRespond: (result: unknown) => Promise<void>;
}) {
  const question = typeof request.params.question === 'string' && request.params.question.trim()
    ? request.params.question.trim() : '请选择一项以继续执行';
  const allowMultiple = request.params.allowMultiple === true;
  const options = (Array.isArray(request.params.options) ? request.params.options : []) as Array<{
    label: string;
    description?: string | null;
  }>;
  const submitLabel = typeof request.params.submitLabel === 'string' && request.params.submitLabel.trim()
    ? request.params.submitLabel.trim() : '提交选择';
  const skipLabel = typeof request.params.skipLabel === 'string' && request.params.skipLabel.trim()
    ? request.params.skipLabel.trim() : '跳过';
  const [selected, setSelected] = useState<string[]>([]);
  const [freeform, setFreeform] = useState('');
  const canSubmit = selected.length > 0 || freeform.trim().length > 0;
  return (
    <div className="approval-card">
      <ApprovalHeading
        icon={<MessageSquareText size={17} />}
        title={`${agentName} 需要你的选择`}
        description={question}
      />
      {options.length > 0 && (
        <div className="choice-grid">
          {options.map((option, index) => {
            const active = selected.includes(option.label);
            return (
              <button
                type="button"
                key={option.label + ':' + index}
                disabled={working}
                className={`choice-button${active ? ' choice-button--active' : ''}`}
                aria-pressed={active}
                onClick={() => setSelected(prev => !allowMultiple
                  ? [option.label]
                  : prev.includes(option.label) ? prev.filter(item => item !== option.label) : [...prev, option.label])}
              >
                <span>{option.label}</span>
                {option.description ? <small>{option.description}</small> : null}
              </button>
            );
          })}
        </div>
      )}
      <input
        className="question-input"
        type="text"
        disabled={working}
        value={freeform}
        onChange={event => setFreeform(event.currentTarget.value)}
        placeholder="或在此输入自定义补充内容…"
      />
      <div className="approval-actions">
        <button
          type="button"
          className="primary-button"
          disabled={working || !canSubmit}
          onClick={() => void onRespond({
            action: 'submit',
            selectedOptions: selected,
            freeformAnswer: freeform.trim() || null,
          })}
        >
          {working ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : null}
          {submitLabel}
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={working}
          onClick={() => void onRespond({ action: 'dismiss', selectedOptions: [], freeformAnswer: null })}
        >
          {skipLabel}
        </button>
      </div>
    </div>
  );
}

function ApprovalHeading({
  icon,
  title,
  description
}: {
  icon: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="approval-heading">
      <span className="approval-icon">{icon}</span>
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
    </div>
  );
}

function UserInputApproval({
  agentName,
  request,
  working,
  onRespond
}: {
  agentName: string;
  request: ServerRequest;
  working: boolean;
  onRespond: (result: unknown) => Promise<void>;
}) {
  const questions = (request.params.questions ?? []) as Array<{
    id: string;
    header: string;
    question: string;
    isOther?: boolean;
    isSecret?: boolean;
    isMultiSelect?: boolean;
    options?: Array<{ id?: string; label: string; description?: string }> | null;
  }>;
  const [answers, setAnswers] = useState<Record<string, { selected: string[]; other: string }>>({});
  const entryFor = (id: string) => answers[id] ?? { selected: [], other: '' };
  const answerPayload = (question: typeof questions[number]) => {
    const { selected, other } = entryFor(question.id);
    const trimmed = other.trim();
    const list = question.isMultiSelect
      ? [...selected, ...(trimmed ? [trimmed] : [])]
      : trimmed ? [trimmed] : selected;
    return list;
  };

  const canCancel = request.params.canCancel === true;
  const submitDisabled = working || questions.length === 0 || (canCancel
    ? questions.some(question => answerPayload(question).length === 0)
    : questions.every(question => answerPayload(question).length === 0));

  return (
    <div className="approval-card">
      <ApprovalHeading
        icon={<MessageSquareText size={17} />}
        title={`${agentName} 需要你的选择`}
        description={canCancel ? '回答后任务会继续执行。' : '回答后任务会继续执行，也可直接跳过。'}
      />
      {questions.map((question) => {
        const options = question.options ?? [];
        const { selected, other } = entryFor(question.id);
        return (
          <fieldset className="question-block" key={question.id}>
            <legend>{question.header || question.question}{question.isMultiSelect ? '（可多选）' : ''}</legend>
            <p>{question.question}</p>
            {options.length > 0 && (
              <div className="choice-grid">
                {options.map((option, index) => {
                  const value = option.id ?? option.label;
                  const checked = selected.includes(value);
                  return (
                    <button type="button" key={option.id ?? index} disabled={working}
                      className={`choice-button${checked ? ' choice-button--active' : ''}`} aria-pressed={checked}
                      onClick={() => setAnswers(current => {
                        const prev = current[question.id] ?? { selected: [], other: '' };
                        const choices = !question.isMultiSelect ? [value] : prev.selected.includes(value)
                          ? prev.selected.filter(item => item !== value) : [...prev.selected, value];
                        return { ...current, [question.id]: { selected: choices, other: question.isMultiSelect ? prev.other : '' } };
                      })}>
                      <span>{option.label}</span>
                      {option.description && <small>{option.description}</small>}
                    </button>
                  );
                })}
              </div>
            )}
            {(options.length === 0 || question.isOther) && (
              <input
                className="question-input"
                type={question.isSecret ? 'password' : 'text'}
                disabled={working}
                value={other}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setAnswers(current => {
                    const prev = current[question.id] ?? { selected: [], other: '' };
                    return {
                      ...current,
                      [question.id]: {
                        selected: question.isMultiSelect ? prev.selected : (value.trim() ? [] : prev.selected),
                        other: value,
                      },
                    };
                  });
                }}
                placeholder={question.isOther ? '或在此输入自定义答案（其他）…' : '输入答案'}
              />
            )}
          </fieldset>
        );
      })}
      <div className="approval-actions">
        <button type="button" className="primary-button"
          disabled={submitDisabled}
          onClick={() => {
            const entries = questions
              .map(q => [q.id, answerPayload(q)] as const)
              .filter(([, list]) => list.length > 0);
            void onRespond({
              answers: Object.fromEntries(entries.map(([id, list]) => [id, { answers: list }])),
            });
          }}>
          {working ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : null}
          提交回答
        </button>
        {canCancel ? <button type="button" className="secondary-button"
          disabled={working} onClick={() => void onRespond({ cancelled: true })}>取消提问</button>
          : <button type="button" className="secondary-button"
            disabled={working} onClick={() => void onRespond({ answers: {} })}>跳过</button>}
      </div>
    </div>
  );
}

function ApprovalButtons({
  working,
  availableDecisions,
  onDecision
}: {
  working: boolean;
  availableDecisions?: unknown;
  onDecision: (decision: PermissionDecision) => void;
}) {
  return (
    <div className="approval-actions">
      {approvalDecisions(availableDecisions).map((decision) => (
        <button type="button" key={decision} className={decision === 'accept' ? 'primary-button' : 'secondary-button'}
          disabled={working} onClick={() => onDecision(decision)}>
          {working && decision === 'accept' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : null}
          {decision === 'accept' ? '允许一次' : decision === 'acceptForSession' ? '本次会话允许' : decision === 'cancel' ? '取消' : '拒绝'}
        </button>
      ))}
    </div>
  );
}
