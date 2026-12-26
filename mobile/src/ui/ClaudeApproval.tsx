import { useState } from 'react';
import type { ClaudePermissionRequest } from '../../../gateway/src/shared/claude';
import { ChevronDown, ShieldIcon } from './icons';

export function ClaudeApproval({ request, disabled, respond, report }: {
  request: ClaudePermissionRequest; disabled: boolean;
  respond: (id: string, allow: boolean, answers?: Record<string, string | string[]>) => Promise<void>;
  report: (error: unknown) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  // The host owns the deadline. The phone and WSL clocks can differ.
  const blocked = disabled || submitting;
  const questions = request.questions ?? [];
  const complete = questions.every(question => answers[question.question]?.length || custom[question.question]?.trim());
  const submit = async (allow: boolean) => {
    if (blocked || allow && questions.length > 0 && !complete) return;
    setSubmitting(true);
    try {
      const result = questions.length ? Object.fromEntries(questions.map(question => {
        const values = [...(answers[question.question] ?? []), ...(custom[question.question]?.trim() ? [custom[question.question].trim()] : [])];
        return [question.question, question.multiSelect ? values : values.at(-1) ?? ''];
      })) : undefined;
      await respond(request.id, allow, allow ? result : undefined);
    } catch (error) { report(error); }
    finally { setSubmitting(false); }
  };
  const detail = JSON.stringify(request.input, null, 2);
  const inputRecord = request.input && typeof request.input === 'object' && !Array.isArray(request.input)
    ? (request.input as Record<string, unknown>) : undefined;
  const command = typeof inputRecord?.command === 'string' && inputRecord.command.trim() ? inputRecord.command : undefined;
  const commandDescription = command && typeof inputRecord?.description === 'string' && inputRecord.description.trim()
    ? inputRecord.description.trim() : undefined;
  const extraInput = command && inputRecord
    ? Object.fromEntries(Object.entries(inputRecord).filter(([key]) => key !== 'command' && !(key === 'description' && commandDescription)))
    : undefined;
  const hasExtraInput = Boolean(extraInput && Object.keys(extraInput).length > 0);
  return <section className="dd-approval dd-claude-approval" data-kind={questions.length ? 'question' : 'approval'}
    aria-label={questions.length ? 'Claude 等待回答' : 'Claude 请求权限'}>
    <div className="dd-approval-head">
      <span className="dd-approval-icon" aria-hidden="true"><ShieldIcon size={16} /></span>
      <div className="dd-approval-head-copy">
        <h4>{questions.length ? 'Claude 等你回答' : `允许 Claude 使用 ${request.toolName}？`}</h4>
        <p className="dd-desktop-action">{commandDescription ?? (questions.length ? '请明确选择或填写答案。' : '本次确认只授权这一条工具请求。')}</p>
      </div>
    </div>
    {questions.length ? questions.map((question, index) => <fieldset key={question.question + index} disabled={blocked}>
      <legend>{question.header ? `${question.header} · ` : ''}{question.question}</legend>
      <div className="dd-claude-answer-list">
        {question.options.map(option => {
          const selected = answers[question.question]?.includes(option.label) ?? false;
          return <label className="dd-claude-answer" key={option.label}>
            <input type={question.multiSelect ? 'checkbox' : 'radio'} name={request.id + ':' + index} checked={selected}
              onChange={() => {
                if (!question.multiSelect) setCustom(old => ({ ...old, [question.question]: '' }));
                setAnswers(old => ({ ...old, [question.question]: question.multiSelect
                  ? selected ? (old[question.question] ?? []).filter(value => value !== option.label) : [...(old[question.question] ?? []), option.label]
                  : [option.label] }));
              }} /><span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
          </label>;
        })}
      </div>
      <label className="dd-claude-custom">补充或自定义回答<input value={custom[question.question] ?? ''} maxLength={4000}
        placeholder="输入回答" onChange={event => {
          if (!question.multiSelect) setAnswers(old => ({ ...old, [question.question]: [] }));
          setCustom(old => ({ ...old, [question.question]: event.currentTarget.value }));
        }} /></label>
    </fieldset>) : command ? <>
      <pre className="dd-approval-code" data-kind="command">{command}</pre>
      {hasExtraInput && <details className="dd-claude-tool-input">
        <summary><span>查看操作参数</span><ChevronDown size={14} /></summary>
        <pre>{JSON.stringify(extraInput, null, 2)}</pre>
      </details>}
    </> : <details open className="dd-claude-tool-input">
      <summary><span>查看操作参数</span><ChevronDown size={14} /></summary>
      <pre>{detail}</pre>
    </details>}
    <div className="dd-approval-actions">
      <button type="button" disabled={blocked} onClick={() => void submit(false)}>拒绝</button>
      <button type="button" className="dd-allow" disabled={blocked || Boolean(questions.length && !complete)}
        onClick={() => void submit(true)}>{submitting ? '正在提交…' : questions.length ? '提交回答' : '允许本次'}</button>
    </div>
  </section>;
}
