import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  ExternalLink,
  FolderOpen,
  Info,
  Minus,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  XCircle
} from 'lucide-react';
import { formatExactDateTime, sanitizePlainText } from '../state';
import type {
  AppActionResponse,
  AppBindingKey,
  AppBindingRecord,
  AppCandidate,
  AppSaveBindingRequest,
  AppSaveBindingResponse,
  AppsDiscoveryPayload,
  AppVerifyRequest,
  AppVerifyResponse,
  WorkbenchOptionalCapabilities
} from '../types';

interface AppsPathsPanelProps {
  discovery: AppsDiscoveryPayload | null;
  scanning: boolean;
  gatewayOnline: boolean;
  optionalCapabilities?: WorkbenchOptionalCapabilities | undefined;
  onScan: (force?: boolean) => Promise<void>;
  onBrowse: (app: AppBindingKey, currentPath?: string) => Promise<{ ok: boolean; cancelled?: boolean; path?: string | null; error?: string | null }>;
  onVerify: (req: AppVerifyRequest) => Promise<AppVerifyResponse>;
  onSaveBinding: (req: AppSaveBindingRequest) => Promise<AppSaveBindingResponse>;
  onResetAuto: (app: AppBindingKey) => Promise<AppActionResponse>;
  onLaunch: (app: AppBindingKey) => Promise<AppActionResponse>;
  onCopyPath: (text: string) => Promise<AppActionResponse>;
  onOpenClaudeDialog: () => Promise<AppActionResponse>;
}

interface CardFeedback {
  tone: 'ok' | 'err' | 'info';
  text: string;
}

interface PendingConfirm {
  req: AppSaveBindingRequest;
  warning: string;
  targetCard: string;
}

const BINARY_STATUS_LABELS: Array<{
  key: keyof Pick<
    AppBindingRecord,
    'discovered' | 'pathVerified' | 'processRunning' | 'bridgeConnected' | 'sessionsReadable'
  >;
  label: string;
}> = [
  { key: 'discovered', label: '发现安装' },
  { key: 'pathVerified', label: '路径已验证' },
  { key: 'processRunning', label: '软件正在运行' },
  { key: 'bridgeConnected', label: '桥接已连通' },
  { key: 'sessionsReadable', label: '可读到会话' }
];

function bindingStatusMeta(status: AppBindingRecord['bindingStatus'], mode?: string): { label: string; cls: string } {
  if (status === 'invalid') return { label: '绑定已失效', cls: 'wb-bstate-invalid' };
  if (status === 'valid' && mode === 'manual') return { label: '已手动绑定', cls: 'wb-bstate-valid' };
  if (status === 'valid') return { label: '已绑定有效', cls: 'wb-bstate-valid' };
  if (status === 'auto') return { label: '自动选择', cls: 'wb-bstate-auto' };
  return { label: '未发现', cls: 'wb-bstate-missing' };
}

interface DraftState {
  path: string;
  kind: string;
  packageFamilyName: string;
  aumid: string;
}

function initialDraftFromRecord(rec: AppBindingRecord | null | undefined): DraftState {
  if (!rec) {
    return { path: '', kind: 'exe', packageFamilyName: '', aumid: '' };
  }
  const preferredPath = rec.boundPath || rec.resolvedPath || rec.selectedPath || rec.candidates[0]?.path || '';
  const preferredFamily = rec.packageFamilyName || rec.selectedPackageFamilyName || '';
  const preferredAumid = rec.aumid || rec.selectedAumid || '';
  const preferredKind = rec.selectedKind || (preferredFamily ? 'appx' : rec.candidates[0]?.kind || 'exe');
  return {
    path: preferredPath,
    kind: preferredKind,
    packageFamilyName: preferredFamily,
    aumid: preferredAumid
  };
}

function formatAuthorizedProject(item: string | { id?: string; name?: string; cwd: string }, idx: number): { key: string; label: string; title: string } {
  if (typeof item === 'string') {
    const clean = sanitizePlainText(item);
    return { key: `${clean}_${idx}`, label: clean, title: clean };
  }
  const cwd = sanitizePlainText(item.cwd);
  const name = sanitizePlainText(item.name);
  const label = name && cwd && name !== cwd ? `${name} (${cwd})` : cwd || name || `项目 ${idx + 1}`;
  return { key: item.id || `${cwd}_${idx}`, label, title: cwd || label };
}

export const AppsPathsPanel: React.FC<AppsPathsPanelProps> = ({
  discovery,
  scanning,
  gatewayOnline,
  optionalCapabilities,
  onScan,
  onBrowse,
  onVerify,
  onSaveBinding,
  onResetAuto,
  onLaunch,
  onCopyPath,
  onOpenClaudeDialog
}) => {
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const [feedback, setFeedback] = useState<Record<string, CardFeedback | null>>({});
  const [verifyResults, setVerifyResults] = useState<Record<string, AppVerifyResponse | null>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  // Claude CLI runtime editor state
  const [claudeRuntime, setClaudeRuntime] = useState<'native' | 'wsl'>('native');
  const [claudeNativePath, setClaudeNativePath] = useState('');
  const [claudeWslDistro, setClaudeWslDistro] = useState('');
  const [claudeWslUser, setClaudeWslUser] = useState('');
  const [claudeWslExe, setClaudeWslExe] = useState('');
  const [claudeWslNode, setClaudeWslNode] = useState('');

  useEffect(() => {
    if (!discovery) return;
    setDrafts(prev => ({
      codex: prev.codex?.path ? prev.codex : initialDraftFromRecord(discovery.apps.codex),
      antigravity: prev.antigravity?.path ? prev.antigravity : initialDraftFromRecord(discovery.apps.antigravity),
      claudeDesktop: prev.claudeDesktop?.path
        ? prev.claudeDesktop
        : initialDraftFromRecord(discovery.claudeDesktop || discovery.claudeEnv?.desktopBinding || {
            ...discovery.apps.claude,
            candidates: discovery.claudeEnv?.desktopCandidates || []
          })
    }));
    if (discovery.claudeEnv) {
      setClaudeRuntime(discovery.claudeEnv.runtime === 'wsl' ? 'wsl' : 'native');
      setClaudeNativePath(discovery.claudeEnv.nativeExecutable || '');
      setClaudeWslDistro(
        discovery.claudeEnv.wslDistribution || discovery.claudeEnv.wslDistrosAvailable[0] || ''
      );
      setClaudeWslUser(discovery.claudeEnv.wslUser || '');
      setClaudeWslExe(discovery.claudeEnv.wslExecutable || '');
      setClaudeWslNode(discovery.claudeEnv.wslNodeExecutable || '');
    }
  }, [discovery]);

  const setCardFeedback = (card: string, fb: CardFeedback | null) => {
    setFeedback(prev => ({ ...prev, [card]: fb }));
  };

  const getDraft = (card: string, rec?: AppBindingRecord | null): DraftState => {
    return drafts[card] ?? initialDraftFromRecord(rec);
  };

  const updateDraft = (card: string, patch: Partial<DraftState>) => {
    setDrafts(prev => ({
      ...prev,
      [card]: {
        ...(prev[card] ?? { path: '', kind: 'exe', packageFamilyName: '', aumid: '' }),
        ...patch
      }
    }));
  };

  const handleSelectCandidate = (card: string, candidate: AppCandidate) => {
    updateDraft(card, {
      path: candidate.path,
      kind: candidate.kind,
      packageFamilyName: candidate.packageFamilyName || '',
      aumid: candidate.aumid || ''
    });
    setVerifyResults(prev => ({ ...prev, [card]: null }));
    setCardFeedback(card, {
      tone: 'info',
      text: `已选中候选：${candidate.productName}${candidate.version ? ` (${candidate.version})` : ''}，点击“校验路径”或“保存绑定”生效。`
    });
  };

  const handleBrowse = async (app: AppBindingKey, card: string, rec?: AppBindingRecord | null) => {
    const current = getDraft(card, rec).path;
    setBusyKey(`${card}:browse`);
    try {
      const res = await onBrowse(app, current);
      if (res.cancelled) {
        setCardFeedback(card, { tone: 'info', text: '已取消选择，原有绑定未变更。' });
      } else if (res.ok && res.path) {
        updateDraft(card, { path: res.path, kind: 'exe', packageFamilyName: '', aumid: '' });
        setVerifyResults(prev => ({ ...prev, [card]: null }));
        setCardFeedback(card, { tone: 'info', text: '已选择本地路径，请校验后保存绑定。' });
      } else {
        setCardFeedback(card, { tone: 'err', text: res.error || '未能打开文件选择器。' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleVerify = async (app: AppBindingKey, card: string, reqOverride?: AppVerifyRequest) => {
    const draft = getDraft(card);
    const req: AppVerifyRequest = reqOverride ?? {
      app,
      path: draft.path.trim(),
      kind: draft.kind,
      ...(draft.packageFamilyName ? { packageFamilyName: draft.packageFamilyName } : {}),
      ...(draft.aumid ? { aumid: draft.aumid } : {})
    };
    setBusyKey(`${card}:verify`);
    try {
      const res = await onVerify(req);
      setVerifyResults(prev => ({ ...prev, [card]: res }));
      if (res.ok && res.verified) {
        const resolved = res.resolvedPath || res.path || '';
        if (resolved && !reqOverride) {
          updateDraft(card, { path: resolved });
        }
        setCardFeedback(card, {
          tone: 'ok',
          text: `校验通过：${res.verificationLabel || res.publisher || '已通过官方身份与签名校验'}${
            res.version ? ` · 版本 ${res.version}` : ''
          }`
        });
      } else {
        setCardFeedback(card, {
          tone: 'err',
          text: res.error || res.verificationError || '路径未通过可信校验，未修改已有绑定。'
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleSave = async (card: string, req: AppSaveBindingRequest) => {
    setBusyKey(`${card}:save`);
    try {
      const res = await onSaveBinding(req);
      if (res.needsConfirmation) {
        setPendingConfirm({
          req,
          warning: res.warning || '切换 Claude 运行环境可能影响现有活动会话或项目授权，请确认后再保存。',
          targetCard: card
        });
        return;
      }
      if (res.ok) {
        if (res.discovery) {
          if (card === 'codex') {
            setDrafts(prev => ({ ...prev, codex: initialDraftFromRecord(res.discovery!.apps.codex) }));
          } else if (card === 'antigravity') {
            setDrafts(prev => ({ ...prev, antigravity: initialDraftFromRecord(res.discovery!.apps.antigravity) }));
          } else if (card === 'claudeDesktop') {
            const deskRec = res.discovery.claudeDesktop || res.discovery.claudeEnv?.desktopBinding || {
              ...res.discovery.apps.claude,
              selectedPath: res.discovery.claudeEnv?.desktopSelectedPath || res.discovery.apps.claude.selectedPath || null,
              candidates: res.discovery.claudeEnv?.desktopCandidates || []
            };
            setDrafts(prev => ({ ...prev, claudeDesktop: initialDraftFromRecord(deskRec) }));
          }
        }
        setCardFeedback(card, { tone: 'ok', text: '绑定已验证并原子保存，重启后仍然生效。' });
        setVerifyResults(prev => ({ ...prev, [card]: null }));
      } else {
        setCardFeedback(card, {
          tone: 'err',
          text: res.error || '保存绑定失败，原有有效绑定保持不变。'
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmRuntimeSwitch = async () => {
    if (!pendingConfirm) return;
    const { req, targetCard } = pendingConfirm;
    setPendingConfirm(null);
    await handleSave(targetCard, { ...req, confirmRuntimeSwitch: true });
  };

  const handleResetAuto = async (app: AppBindingKey, card: string) => {
    setBusyKey(`${card}:reset`);
    try {
      const res = await onResetAuto(app);
      if (res.ok) {
        setDrafts(prev => {
          const next = { ...prev };
          delete next[card];
          return next;
        });
        setVerifyResults(prev => ({ ...prev, [card]: null }));
        setCardFeedback(card, {
          tone: 'ok',
          text: res.message || '已恢复该应用的自动发现，其余应用绑定与 Claude 项目授权均未受影响。'
        });
      } else {
        setCardFeedback(card, { tone: 'err', text: res.error || '恢复自动发现失败。' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleLaunch = async (app: AppBindingKey, card: string) => {
    setBusyKey(`${card}:launch`);
    try {
      const res = await onLaunch(app);
      if (res.ok) {
        setCardFeedback(card, { tone: 'ok', text: res.message || '已触发启动/聚焦该软件。' });
      } else {
        setCardFeedback(card, { tone: 'err', text: res.error || '未能启动软件，请先核实绑定路径。' });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopy = async (card: string, text: string) => {
    if (!text.trim()) {
      setCardFeedback(card, { tone: 'info', text: '当前没有可复制的路径。' });
      return;
    }
    const res = await onCopyPath(text);
    setCardFeedback(card, {
      tone: res.ok ? 'ok' : 'err',
      text: res.ok ? res.message || '已复制路径到剪贴板。' : res.error || '复制失败。'
    });
  };

  const renderSixStatusBar = (record: AppBindingRecord) => {
    const isInvalid = record.bindingStatus === 'invalid';
    const isManualSaved = !isInvalid && (record.bindingSaved || record.mode === 'manual');
    const isAuto = !isInvalid && !isManualSaved && record.bindingStatus === 'auto';

    const bindingPillLabel = isInvalid
      ? '绑定已失效'
      : isManualSaved
        ? '已手动绑定'
        : isAuto
          ? '自动选择'
          : '未发现';
    const bindingPillClass = isInvalid
      ? 'is-err'
      : isManualSaved
        ? 'is-on'
        : isAuto
          ? 'is-auto'
          : 'is-off';

    const renderBinaryPill = (item: (typeof BINARY_STATUS_LABELS)[number]) => {
      const active = Boolean(record[item.key]);
      return (
        <span
          key={item.key}
          className={`wb-six-pill ${active ? 'is-on' : 'is-off'}`}
          data-status-flag={item.key}
          data-status-value={active ? 'true' : 'false'}
        >
          {active ? (
            <Check size={12} strokeWidth={2.5} aria-hidden="true" />
          ) : (
            <Minus size={12} strokeWidth={2.2} aria-hidden="true" />
          )}
          <span>{item.label}</span>
        </span>
      );
    };

    return (
      <div className="wb-six-status-grid" aria-label="六项独立状态">
        {BINARY_STATUS_LABELS.slice(0, 2).map(renderBinaryPill)}
        <span
          className={`wb-six-pill ${bindingPillClass}`}
          data-status-flag="bindingSaved"
          data-status-value={isManualSaved ? 'true' : record.bindingStatus}
        >
          {isInvalid ? (
            <AlertTriangle size={12} strokeWidth={2.3} aria-hidden="true" />
          ) : isManualSaved ? (
            <Check size={12} strokeWidth={2.5} aria-hidden="true" />
          ) : isAuto ? (
            <Compass size={12} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Minus size={12} strokeWidth={2.2} aria-hidden="true" />
          )}
          <span>{bindingPillLabel}</span>
        </span>
        {BINARY_STATUS_LABELS.slice(2).map(renderBinaryPill)}
      </div>
    );
  };

  const renderCandidateList = (
    card: string,
    candidates: AppCandidate[],
    selectedPath: string,
    selectedPfn: string
  ) => {
    if (candidates.length === 0) {
      return (
        <div className="wb-candidates-empty">
          未自动发现已安装候选。若安装在自定义目录，可在下方浏览文件或粘贴绝对路径后校验并绑定。
        </div>
      );
    }
    return (
      <div className="wb-candidate-list" role="radiogroup" aria-label={`${card} 发现候选`}>
        {candidates.map(cand => {
          const isSelected =
            (cand.packageFamilyName && selectedPfn && cand.packageFamilyName === selectedPfn) ||
            (selectedPath && cand.path === selectedPath);
          return (
            <div
              key={cand.id}
              className={`wb-candidate-row${isSelected ? ' is-selected' : ''}`}
              data-candidate-id={cand.id}
            >
              <div className="wb-candidate-main">
                <div className="wb-candidate-head">
                  <strong className="wb-candidate-name">{sanitizePlainText(cand.productName)}</strong>
                  {cand.version && <span className="wb-cand-chip wb-mono">v{sanitizePlainText(cand.version)}</span>}
                  <span className="wb-cand-chip">{sanitizePlainText(cand.source)}</span>
                  {cand.running && <span className="wb-cand-chip wb-cand-running">运行中</span>}
                  <span className={`wb-cand-verify ${cand.verified ? 'is-ok' : 'is-err'}`}>
                    {cand.verified ? (
                      <>
                        <ShieldCheck size={12} aria-hidden="true" />
                        <span>{sanitizePlainText(cand.verificationLabel, '已验证')}</span>
                      </>
                    ) : (
                      <>
                        <XCircle size={12} aria-hidden="true" />
                        <span>{sanitizePlainText(cand.verificationError, '未验证')}</span>
                      </>
                    )}
                  </span>
                </div>
                <div className="wb-candidate-path wb-mono" title={cand.path}>
                  {sanitizePlainText(cand.path)}
                  {cand.packageFamilyName ? ` · 包身份: ${sanitizePlainText(cand.packageFamilyName)}` : ''}
                </div>
              </div>
              <button
                type="button"
                className={`wb-btn wb-btn-xs ${isSelected ? 'wb-btn-primary' : 'wb-btn-secondary'}`}
                onClick={() => handleSelectCandidate(card, cand)}
                aria-pressed={Boolean(isSelected)}
                data-testid={`select-candidate-${cand.id}`}
              >
                {isSelected ? '已选中' : '选择'}
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  const renderStandardAppCard = (
    cardId: 'codex' | 'antigravity',
    appKey: AppBindingKey,
    record: AppBindingRecord,
    subtitle: string
  ) => {
    const draft = getDraft(cardId, record);
    const bMeta = bindingStatusMeta(record.bindingStatus, record.mode);
    const cardFb = feedback[cardId];
    const verifyRes = verifyResults[cardId];
    const canLaunch =
      record.bindingStatus !== 'invalid' &&
      (record.pathVerified || record.discovered || Boolean(record.resolvedPath || record.aumid));

    return (
      <section className="wb-app-card" data-app-card={cardId} aria-label={record.label}>
        <div className="wb-app-card-head">
          <div className="wb-app-card-title-block">
            <div className="wb-app-title-row">
              <h3>{record.label}</h3>
              <span className={`wb-binding-pill ${bMeta.cls}`} data-testid={`binding-status-${cardId}`}>
                {bMeta.label}
              </span>
              {record.displayVersion && (
                <span className="wb-cand-chip wb-mono">v{sanitizePlainText(record.displayVersion)}</span>
              )}
            </div>
            <p className="wb-app-subtitle">{subtitle}</p>
          </div>
          <div className="wb-app-head-actions">
            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={() => void handleLaunch(appKey, cardId)}
              disabled={!canLaunch || busyKey === `${cardId}:launch`}
              title={
                record.bindingStatus === 'invalid'
                  ? '当前绑定已失效，请先重新验证或恢复自动'
                  : `独立启动 ${record.label}`
              }
              data-testid={`launch-app-${cardId}`}
            >
              <Play size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>{busyKey === `${cardId}:launch` ? '启动中…' : '启动软件'}</span>
            </button>
          </div>
        </div>

        {renderSixStatusBar(record)}

        {record.bindingStatus === 'invalid' && (
          <div className="wb-app-alert wb-alert-danger" role="alert" data-testid={`invalid-banner-${cardId}`}>
            <AlertTriangle size={15} strokeWidth={2.2} aria-hidden="true" />
            <div>
              <strong>已保存的手动绑定已失效</strong>
              <p>
                {sanitizePlainText(record.bindingInvalidReason, '原绑定文件已移动、删除或未通过签名校验。')}
                {' '}系统未静默切换到其他程序；请重新选择并保存有效路径，或点击“恢复自动”。
              </p>
            </div>
          </div>
        )}

        {(record.bridgeNote || record.multiInstanceNote) && (
          <div className="wb-app-notes">
            {record.bridgeNote && (
              <div className="wb-app-note-item">
                <Info size={13} aria-hidden="true" />
                <span>{sanitizePlainText(record.bridgeNote)}</span>
              </div>
            )}
            {record.multiInstanceNote && (
              <div className="wb-app-note-item">
                <Info size={13} aria-hidden="true" />
                <span>{sanitizePlainText(record.multiInstanceNote)}</span>
              </div>
            )}
          </div>
        )}

        <div className="wb-app-subsection">
          <div className="wb-subhead">
            <span>自动发现的候选 ({record.candidates.length})</span>
            {(record.selectedPath || record.boundPath) && (
              <span className="wb-bound-summary wb-mono" title={record.selectedPath || record.boundPath || ''}>
                当前生效：{sanitizePlainText(record.selectedPath || record.boundPath)}
              </span>
            )}
          </div>
          {renderCandidateList(cardId, record.candidates, draft.path, draft.packageFamilyName)}
        </div>

        <div className="wb-app-manual-box">
          <label className="wb-field-label" htmlFor={`path-input-${cardId}`}>
            手动指定绝对路径（支持包含空格与中文字符的本机路径）
          </label>
          <div className="wb-path-input-row">
            <input
              id={`path-input-${cardId}`}
              type="text"
              className="wb-text-input wb-mono"
              value={draft.path}
              onChange={e => {
                updateDraft(cardId, { path: e.target.value, kind: 'exe', packageFamilyName: '', aumid: '' });
                setVerifyResults(prev => ({ ...prev, [cardId]: null }));
              }}
              placeholder={
                cardId === 'codex'
                  ? '例如：C:\\Program Files\\Codex\\Codex.exe 或选择上方 Store 候选'
                  : '例如：C:\\Users\\<用户>\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'
              }
              data-testid={`path-input-${cardId}`}
            />
            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={() => void handleBrowse(appKey, cardId, record)}
              disabled={busyKey === `${cardId}:browse`}
              data-testid={`browse-btn-${cardId}`}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>浏览文件…</span>
            </button>
          </div>

          <div className="wb-app-action-row">
            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={() => void handleVerify(appKey, cardId)}
              disabled={busyKey === `${cardId}:verify` || (!draft.path.trim() && !draft.packageFamilyName)}
              data-testid={`verify-btn-${cardId}`}
            >
              <ShieldCheck size={14} aria-hidden="true" />
              <span>{busyKey === `${cardId}:verify` ? '校验中…' : '校验路径'}</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-primary wb-btn-sm"
              onClick={() =>
                void handleSave(cardId, {
                  app: appKey,
                  mode: 'manual',
                  kind: draft.kind,
                  path: draft.path.trim(),
                  ...(draft.packageFamilyName ? { packageFamilyName: draft.packageFamilyName } : {}),
                  ...(draft.aumid ? { aumid: draft.aumid } : {})
                })
              }
              disabled={busyKey === `${cardId}:save` || (!draft.path.trim() && !draft.packageFamilyName)}
              data-testid={`save-btn-${cardId}`}
            >
              <Save size={14} aria-hidden="true" />
              <span>{busyKey === `${cardId}:save` ? '保存中…' : '保存绑定'}</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-sm"
              onClick={() => void handleCopy(cardId, draft.path || record.resolvedPath || record.boundPath || '')}
              data-testid={`copy-btn-${cardId}`}
            >
              <Copy size={13} aria-hidden="true" />
              <span>复制路径</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-sm"
              onClick={() => void onScan(true)}
              disabled={scanning}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>重新检查</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-sm"
              onClick={() => void handleResetAuto(appKey, cardId)}
              disabled={busyKey === `${cardId}:reset`}
              data-testid={`reset-btn-${cardId}`}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>恢复自动</span>
            </button>
          </div>

          {verifyRes && (
            <div
              className={`wb-verify-result ${verifyRes.verified ? 'is-ok' : 'is-err'}`}
              data-testid={`verify-result-${cardId}`}
            >
              {verifyRes.verified ? <CheckCircle2 size={14} aria-hidden="true" /> : <XCircle size={14} aria-hidden="true" />}
              <div className="wb-verify-detail">
                <div>
                  <strong>{verifyRes.verified ? '已通过可信校验' : '路径校验未通过'}</strong>
                  {verifyRes.publisher ? ` · 发布者：${sanitizePlainText(verifyRes.publisher)}` : ''}
                  {verifyRes.version ? ` · 版本：${sanitizePlainText(verifyRes.version)}` : ''}
                </div>
                {(verifyRes.resolvedPath || verifyRes.path) && (
                  <div className="wb-mono wb-verify-path">
                    解析路径：{sanitizePlainText(verifyRes.resolvedPath || verifyRes.path)}
                  </div>
                )}
                {(verifyRes.error || verifyRes.verificationError) && (
                  <div>{sanitizePlainText(verifyRes.error || verifyRes.verificationError)}</div>
                )}
              </div>
            </div>
          )}

          {cardFb && (
            <div
              className={`wb-card-feedback wb-fb-${cardFb.tone}`}
              role={cardFb.tone === 'err' ? 'alert' : 'status'}
              data-testid={`feedback-${cardId}`}
            >
              {cardFb.text}
            </div>
          )}
        </div>
      </section>
    );
  };

  const renderClaudeCard = () => {
    if (!discovery) return null;
    const claudeRecord = discovery.apps.claude;
    const claudeEnv = discovery.claudeEnv;
    const desktopRecord: AppBindingRecord = discovery.claudeDesktop || claudeEnv?.desktopBinding || {
      ...claudeRecord,
      app: 'claudeDesktop',
      label: 'Claude Desktop',
      mode: claudeEnv?.desktopBindingMode || claudeRecord.mode || 'auto',
      bindingStatus: claudeEnv?.desktopBindingStatus || claudeRecord.bindingStatus,
      bindingInvalidReason: claudeEnv?.desktopBindingInvalidReason ?? claudeRecord.bindingInvalidReason ?? null,
      boundPath: claudeEnv?.desktopSelectedPath || claudeRecord.boundPath || null,
      resolvedPath: claudeEnv?.desktopSelectedPath || claudeRecord.resolvedPath || null,
      candidates: claudeEnv?.desktopCandidates || []
    };
    const desktopDraft = getDraft('claudeDesktop', desktopRecord);
    const cliFb = feedback.claudeCli;
    const desktopFb = feedback.claudeDesktop;
    const bMeta = bindingStatusMeta(claudeRecord.bindingStatus, claudeRecord.mode);

    return (
      <section className="wb-app-card" data-app-card="claude" aria-label="Claude 应用与环境">
        <div className="wb-app-card-head">
          <div className="wb-app-card-title-block">
            <div className="wb-app-title-row">
              <h3>Claude（Desktop 与 Code CLI）</h3>
              <span className={`wb-binding-pill ${bMeta.cls}`} data-testid="binding-status-claude">
                {bMeta.label}
              </span>
              {claudeEnv && (
                <span className="wb-runtime-chip">
                  当前 CLI：{claudeEnv.runtime === 'wsl' ? `WSL (${claudeEnv.wslDistribution || '未选'})` : 'Windows 原生'}
                </span>
              )}
            </div>
            <p className="wb-app-subtitle">
              桌面端与 Code CLI（Windows 原生 / WSL）独立管理，复用既有项目授权。
            </p>
          </div>
          <div className="wb-app-head-actions">
            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={() => void onOpenClaudeDialog().then(res => setCardFeedback('claudeCli', { tone: res.ok ? 'ok' : 'err', text: res.message || res.error || '' }))}
              data-testid="open-claude-dialog-btn"
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>打开原有 Claude 设置</span>
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={() => void handleLaunch('claudeDesktop', 'claudeDesktop')}
              disabled={busyKey === 'claudeDesktop:launch' || desktopRecord.bindingStatus === 'invalid'}
              data-testid="launch-app-claude"
            >
              <Play size={13} aria-hidden="true" />
              <span>启动桌面端</span>
            </button>
          </div>
        </div>

        {renderSixStatusBar(claudeRecord)}

        {claudeRecord.bindingStatus === 'invalid' && (
          <div className="wb-app-alert wb-alert-danger" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <div>
              <strong>Claude 绑定已失效</strong>
              <p>{sanitizePlainText(claudeRecord.bindingInvalidReason, '请核实本地程序路径或恢复自动发现。')}</p>
            </div>
          </div>
        )}

        {(claudeRecord.bridgeNote || claudeRecord.multiInstanceNote) && (
          <div className="wb-app-notes">
            {claudeRecord.bridgeNote && (
              <div className="wb-app-note-item">
                <Info size={13} aria-hidden="true" />
                <span>{sanitizePlainText(claudeRecord.bridgeNote)}</span>
              </div>
            )}
            {claudeRecord.multiInstanceNote && (
              <div className="wb-app-note-item">
                <Info size={13} aria-hidden="true" />
                <span>{sanitizePlainText(claudeRecord.multiInstanceNote)}</span>
              </div>
            )}
          </div>
        )}

        <div className="wb-claude-split">
          <div className="wb-claude-subpanel" data-testid="claude-cli-section">
            <div className="wb-subhead">
              <span className="wb-subhead-with-icon">
                <Terminal size={14} aria-hidden="true" />
                <strong>Claude Code CLI（Windows 原生 / WSL）</strong>
              </span>
              <span className="wb-cand-chip" data-testid="claude-cli-mode-pill">
                {claudeEnv?.runtime === 'wsl'
                  ? `WSL · ${claudeEnv.wslDistribution || '未选发行版'}`
                  : claudeEnv?.nativeExecutable
                    ? 'Windows · 手动路径'
                    : 'Windows · 自动选择'}
              </span>
            </div>

            <div className="wb-runtime-switch" role="radiogroup" aria-label="Claude Code 运行环境">
              <button
                type="button"
                className={`wb-filter-pill${claudeRuntime === 'native' ? ' is-active' : ''}`}
                aria-pressed={claudeRuntime === 'native'}
                onClick={() => setClaudeRuntime('native')}
                data-testid="claude-runtime-native"
              >
                Windows 原生 CLI
              </button>
              <button
                type="button"
                className={`wb-filter-pill${claudeRuntime === 'wsl' ? ' is-active' : ''}`}
                aria-pressed={claudeRuntime === 'wsl'}
                onClick={() => setClaudeRuntime('wsl')}
                data-testid="claude-runtime-wsl"
              >
                WSL Linux CLI
              </button>
            </div>

            {claudeRuntime === 'native' ? (
              <div className="wb-claude-fields">
                <label className="wb-field-label" htmlFor="claude-native-input">
                  Windows CLI 程序路径（claude.exe 或官方 cli.js）
                </label>
                <div className="wb-path-input-row">
                  <input
                    id="claude-native-input"
                    type="text"
                    className="wb-text-input wb-mono"
                    value={claudeNativePath}
                    onChange={e => setClaudeNativePath(e.target.value)}
                    placeholder="留空则使用自动发现，或浏览选择本机 claude.exe"
                    data-testid="claude-native-path-input"
                  />
                  <button
                    type="button"
                    className="wb-btn wb-btn-secondary wb-btn-sm"
                    onClick={async () => {
                      const res = await onBrowse('claudeCli', claudeNativePath);
                      if (res.ok && res.path) setClaudeNativePath(res.path);
                    }}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    <span>浏览…</span>
                  </button>
                </div>
                {claudeEnv && claudeEnv.nativeProjects.length > 0 && (
                  <div className="wb-projects-list">
                    <span className="wb-meta-label">已授权 Windows 项目 ({claudeEnv.nativeProjects.length})：</span>
                    <div className="wb-project-chips">
                      {claudeEnv.nativeProjects.map((p, idx) => {
                        const proj = formatAuthorizedProject(p, idx);
                        return (
                          <span key={proj.key} className="wb-cand-chip wb-mono" title={proj.title}>
                            {proj.label}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="wb-claude-fields">
                <div className="wb-wsl-grid">
                  <div>
                    <label className="wb-field-label" htmlFor="claude-wsl-distro">
                      WSL 发行版（只读枚举，不唤醒休眠发行版）
                    </label>
                    <select
                      id="claude-wsl-distro"
                      className="wb-text-input"
                      value={claudeWslDistro}
                      onChange={e => setClaudeWslDistro(e.target.value)}
                      data-testid="claude-wsl-distro-select"
                    >
                      <option value="">请选择发行版</option>
                      {(claudeEnv?.wslDistrosAvailable || []).map(d => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="wb-field-label" htmlFor="claude-wsl-user">
                      Linux 用户名
                    </label>
                    <input
                      id="claude-wsl-user"
                      type="text"
                      className="wb-text-input wb-mono"
                      value={claudeWslUser}
                      onChange={e => setClaudeWslUser(e.target.value)}
                      placeholder="例如：ubuntu"
                      data-testid="claude-wsl-user-input"
                    />
                  </div>
                </div>
                <label className="wb-field-label" htmlFor="claude-wsl-exe">
                  WSL 内 Linux Claude 程序路径（必须为 Linux 绝对路径，不可填 C:\ 路径）
                </label>
                <input
                  id="claude-wsl-exe"
                  type="text"
                  className="wb-text-input wb-mono"
                  value={claudeWslExe}
                  onChange={e => setClaudeWslExe(e.target.value)}
                  placeholder="例如：/home/user/.local/bin/claude"
                  data-testid="claude-wsl-exe-input"
                />
                <label className="wb-field-label" htmlFor="claude-wsl-node">
                  WSL 内 Node 路径（可选）
                </label>
                <input
                  id="claude-wsl-node"
                  type="text"
                  className="wb-text-input wb-mono"
                  value={claudeWslNode}
                  onChange={e => setClaudeWslNode(e.target.value)}
                  placeholder="例如：/usr/bin/node"
                />
                {claudeEnv && claudeEnv.wslProjects.length > 0 && (
                  <div className="wb-projects-list">
                    <span className="wb-meta-label">已授权 WSL 项目 ({claudeEnv.wslProjects.length})：</span>
                    <div className="wb-project-chips">
                      {claudeEnv.wslProjects.map((p, idx) => {
                        const proj = formatAuthorizedProject(p, idx);
                        return (
                          <span key={proj.key} className="wb-cand-chip wb-mono" title={proj.title}>
                            {proj.label}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="wb-app-action-row">
              <button
                type="button"
                className="wb-btn wb-btn-secondary wb-btn-sm"
                onClick={() =>
                  void handleVerify('claudeCli', 'claudeCli', {
                    app: 'claudeCli',
                    runtime: claudeRuntime,
                    path: claudeRuntime === 'wsl' ? claudeWslExe.trim() : claudeNativePath.trim()
                  })
                }
                disabled={busyKey === 'claudeCli:verify'}
                data-testid="verify-btn-claudeCli"
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span>校验 CLI 路径</span>
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-primary wb-btn-sm"
                onClick={() =>
                  void handleSave('claudeCli', {
                    app: 'claudeCli',
                    mode: 'manual',
                    runtime: claudeRuntime,
                    ...(claudeRuntime === 'native'
                      ? { path: claudeNativePath.trim(), executablePath: claudeNativePath.trim() }
                      : {
                          path: claudeWslExe.trim(),
                          executablePath: claudeWslExe.trim(),
                          wslDistribution: claudeWslDistro.trim(),
                          wslUser: claudeWslUser.trim(),
                          wslExecutable: claudeWslExe.trim(),
                          wslNodeExecutable: claudeWslNode.trim()
                        })
                  })
                }
                disabled={busyKey === 'claudeCli:save'}
                data-testid="save-btn-claudeCli"
              >
                <Save size={14} aria-hidden="true" />
                <span>保存 CLI 环境</span>
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-ghost wb-btn-sm"
                onClick={() => void handleResetAuto('claudeCli', 'claudeCli')}
                disabled={busyKey === 'claudeCli:reset'}
                data-testid="reset-btn-claudeCli"
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>恢复自动</span>
              </button>
            </div>

            {cliFb && (
              <div
                className={`wb-card-feedback wb-fb-${cliFb.tone}`}
                role={cliFb.tone === 'err' ? 'alert' : 'status'}
                data-testid="feedback-claudeCli"
              >
                {cliFb.text}
              </div>
            )}
          </div>

          <div className="wb-claude-subpanel" data-testid="claude-desktop-section">
            <div className="wb-subhead">
              <strong>Claude Desktop 桌面端</strong>
              <span
                className={`wb-binding-pill ${bindingStatusMeta(desktopRecord.bindingStatus, desktopRecord.mode).cls}`}
                data-testid="claude-desktop-mode-pill"
              >
                {bindingStatusMeta(desktopRecord.bindingStatus, desktopRecord.mode).label}
              </span>
            </div>
            {renderCandidateList(
              'claudeDesktop',
              desktopRecord.candidates,
              desktopDraft.path,
              desktopDraft.packageFamilyName
            )}
            <div className="wb-path-input-row">
              <input
                type="text"
                className="wb-text-input wb-mono"
                value={desktopDraft.path}
                onChange={e => updateDraft('claudeDesktop', { path: e.target.value, kind: 'exe' })}
                placeholder="Claude Desktop 可执行文件绝对路径"
                aria-label="Claude Desktop 路径"
                data-testid="path-input-claudeDesktop"
              />
              <button
                type="button"
                className="wb-btn wb-btn-secondary wb-btn-sm"
                onClick={() => void handleBrowse('claudeDesktop', 'claudeDesktop', desktopRecord)}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>浏览…</span>
              </button>
            </div>
            <div className="wb-app-action-row">
              <button
                type="button"
                className="wb-btn wb-btn-secondary wb-btn-sm"
                onClick={() => void handleVerify('claudeDesktop', 'claudeDesktop')}
                disabled={!desktopDraft.path.trim() || busyKey === 'claudeDesktop:verify'}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span>校验路径</span>
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-primary wb-btn-sm"
                onClick={() =>
                  void handleSave('claudeDesktop', {
                    app: 'claudeDesktop',
                    mode: 'manual',
                    kind: desktopDraft.kind,
                    path: desktopDraft.path.trim()
                  })
                }
                disabled={!desktopDraft.path.trim() || busyKey === 'claudeDesktop:save'}
              >
                <Save size={14} aria-hidden="true" />
                <span>保存绑定</span>
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-ghost wb-btn-sm"
                onClick={() => void handleCopy('claudeDesktop', desktopDraft.path)}
              >
                <Copy size={13} aria-hidden="true" />
                <span>复制路径</span>
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-ghost wb-btn-sm"
                onClick={() => void handleResetAuto('claudeDesktop', 'claudeDesktop')}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>恢复自动</span>
              </button>
            </div>
            {desktopFb && (
              <div
                className={`wb-card-feedback wb-fb-${desktopFb.tone}`}
                role={desktopFb.tone === 'err' ? 'alert' : 'status'}
              >
                {desktopFb.text}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  };

  return (
    <div className="wb-page-scroll" data-testid="apps-paths-panel">
      <div className="wb-panel-header">
        <div>
          <h1 className="wb-panel-title">应用与路径</h1>
          <p className="wb-panel-desc">
            仅检查本机可信安装与进程，不遍历全盘或唤醒休眠 WSL。
            {!gatewayOnline ? ' 当前网关离线，仍可扫描与保存绑定。' : ''}
          </p>
        </div>
        <div className="wb-panel-head-actions">
          <span className="wb-last-scan" data-testid="apps-last-scan">
            上次扫描：<span className="wb-mono">{formatExactDateTime(discovery?.scannedAt)}</span>
          </span>
          <button
            type="button"
            className="wb-btn wb-btn-primary wb-btn-sm"
            onClick={() => void onScan(true)}
            disabled={scanning}
            data-testid="apps-rescan-btn"
          >
            <RefreshCw size={14} aria-hidden="true" className={scanning ? 'wb-spin' : undefined} />
            <span>{scanning ? '正在扫描本机应用…' : '重新扫描本机应用'}</span>
          </button>
        </div>
      </div>

      {discovery?.configWarning && (
        <div className="wb-app-alert wb-alert-warn" role="alert" data-testid="apps-config-warning">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>本地绑定配置提示</strong>
            <p>{sanitizePlainText(discovery.configWarning)}</p>
          </div>
        </div>
      )}

      {discovery?.error && !discovery.apps.codex.discovered && !discovery.apps.antigravity.discovered && !discovery.apps.claude.discovered && (
        <div className="wb-app-alert wb-alert-info" role="status">
          <Info size={16} aria-hidden="true" />
          <div>
            <strong>发现服务提示</strong>
            <p>{sanitizePlainText(discovery.error)}</p>
          </div>
        </div>
      )}

      {!discovery ? (
        <div className="wb-empty-state">
          <p className="wb-empty-title">{scanning ? '正在异步扫描本机应用…' : '点击上方“重新扫描本机应用”加载绑定信息'}</p>
        </div>
      ) : (
        <div className="wb-apps-stack">
          {renderStandardAppCard(
            'codex',
            'codex',
            discovery.apps.codex,
            '支持 Microsoft Store 应用包（跨升级包身份）与官方签名可执行程序。'
          )}
          {renderStandardAppCard(
            'antigravity',
            'antigravity',
            discovery.apps.antigravity,
            '独立展示安装路径与 Sidecar/Hook 桥接状态。'
          )}
          {renderClaudeCard()}

          <section className="wb-app-card wb-optional-card" aria-label="可选扩展能力" data-testid="optional-capabilities-card">
            <div className="wb-subhead">
              <strong>可选能力</strong>
              <span className="wb-section-sub">不影响 Codex / Antigravity / Claude 独立使用</span>
            </div>
            <div className="wb-optional-grid">
              <div className="wb-optional-item" data-testid="optional-dsh-item">
                <span className="wb-optional-name">
                  {sanitizePlainText(optionalCapabilities?.dshLabel, 'DSH / WorkBuddy')}
                </span>
                <span
                  className={`wb-cand-chip ${
                    optionalCapabilities?.dshAvailable
                      ? 'wb-cand-running'
                      : optionalCapabilities?.dshDiscovered
                        ? 'wb-bstate-auto'
                        : ''
                  }`}
                >
                  {optionalCapabilities?.dshAvailable
                    ? '已就绪'
                    : optionalCapabilities?.dshDiscovered
                      ? '已发现（未启用）'
                      : '未安装 / 可选'}
                </span>
              </div>
              <div className="wb-optional-item">
                <span className="wb-optional-name">本地用量统计（Usage）</span>
                <span className={`wb-cand-chip ${optionalCapabilities?.usageAvailable ? 'wb-cand-running' : ''}`}>
                  {optionalCapabilities?.usageAvailable ? '已就绪' : '可选'}
                </span>
              </div>
              <div className="wb-optional-item">
                <span className="wb-optional-name">RelayButler 管家</span>
                <span className={`wb-cand-chip ${optionalCapabilities?.butlerAvailable ? 'wb-cand-running' : ''}`}>
                  {optionalCapabilities?.butlerAvailable ? '已就绪' : '可选'}
                </span>
              </div>
            </div>
          </section>
        </div>
      )}

      {pendingConfirm && (
        <div className="wb-modal-backdrop" role="presentation">
          <div
            className="wb-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="claude-switch-confirm-title"
            data-testid="claude-switch-confirm-modal"
          >
            <div className="wb-modal-head">
              <AlertTriangle size={18} aria-hidden="true" className="wb-partial-icon" />
              <h2 id="claude-switch-confirm-title">确认切换 Claude 运行环境</h2>
            </div>
            <p className="wb-modal-body">{sanitizePlainText(pendingConfirm.warning)}</p>
            <div className="wb-modal-actions">
              <button
                type="button"
                className="wb-btn wb-btn-secondary wb-btn-sm"
                onClick={() => {
                  setPendingConfirm(null);
                  setCardFeedback('claudeCli', { tone: 'info', text: '已取消切换，原有 Claude 运行环境未修改。' });
                }}
                data-testid="claude-switch-cancel-btn"
              >
                取消（保持原配置）
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-primary wb-btn-sm"
                onClick={() => void handleConfirmRuntimeSwitch()}
                data-testid="claude-switch-confirm-btn"
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>确认切换并保存</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
