import { useRef, useState } from 'react';
import type { AvatarSlot, ButlerMood, CustomAvatarPack } from '../butler';

const moodLabel: Record<ButlerMood, string> = {
  idle: 'ONLINE · 待命中',
  listening: 'LISTENING · 语音输入中',
  thinking: 'ANALYZING · 检索查证中',
  speaking: 'SPEAKING · 语音播报中',
  happy: 'CONFIRMED · 进展顺利',
  alert: 'ATTENTION · 有待处理项',
  uncertain: 'VERIFY · 证据待核实',
};

function selectPortrait(pack: CustomAvatarPack, mood: ButlerMood): string | undefined {
  if (mood === 'thinking' && pack.thinking) return pack.thinking;
  if (mood === 'speaking' && pack.speaking) return pack.speaking;
  if ((mood === 'alert' || mood === 'uncertain') && pack.alert) return pack.alert;
  return pack.default ?? pack.speaking ?? pack.thinking ?? pack.alert;
}

export function ButlerAvatar({
  mood,
  brainLabel,
  speaking,
  mouthPulse,
  personaEnabled,
  pack,
  onImportImage,
  onClearPack,
  onTogglePersona,
}: {
  mood: ButlerMood;
  brainLabel: string;
  speaking: boolean;
  mouthPulse: number;
  personaEnabled: boolean;
  pack: CustomAvatarPack;
  onImportImage: (slot: AvatarSlot, file: File) => Promise<void>;
  onClearPack: () => void;
  onTogglePersona: () => void;
}) {
  const [configuring, setConfiguring] = useState(false);
  const [importError, setImportError] = useState('');
  const [activeSlot, setActiveSlot] = useState<AvatarSlot>('default');
  const fileRef = useRef<HTMLInputElement>(null);
  const portrait = selectPortrait(pack, speaking ? 'speaking' : mood);
  const effectiveMood: ButlerMood = speaking ? 'speaking' : mood;
  const barSeed = speaking ? (mouthPulse % 3) + 1 : 0;

  return <section className="dd-butler-shell" data-mood={effectiveMood} data-speaking={speaking ? 'true' : undefined}>
    <div className="dd-butler-avatar-row">
      <div className="dd-butler-portrait" data-speaking={speaking ? 'true' : undefined}>
        {portrait ? (
          <img src={portrait} alt="Amadeus 形象" className="dd-butler-portrait-img" />
        ) : (
          <svg viewBox="0 0 80 80" className="dd-butler-emblem" aria-hidden="true">
            <circle cx="40" cy="40" r="35" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 3" opacity="0.55" />
            <circle cx="40" cy="40" r="24" fill="none" stroke="currentColor" strokeWidth="1.8" opacity="0.9" />
            <path d="M28 52 L40 22 L52 52 M32 43 H48" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        <span className="dd-butler-ring" />
      </div>

      <div className="dd-butler-meta">
        <div className="dd-butler-title-line">
          <strong>AMADEUS</strong>
          <span className="dd-butler-brain-pill">{brainLabel}</span>
        </div>
        <div className="dd-butler-status">{moodLabel[effectiveMood]}</div>
        <div className="dd-butler-wave" data-active={speaking || effectiveMood === 'thinking' || effectiveMood === 'listening' ? 'true' : undefined} data-pulse={barSeed}>
          <i /><i /><i /><i /><i /><i /><i /><i />
        </div>
      </div>

      <div className="dd-butler-shell-actions">
        <button type="button" className="dd-butler-mini-btn" onClick={onTogglePersona}>
          {personaEnabled ? '红莉栖口吻:开' : '纯事实:开'}
        </button>
        <button type="button" className="dd-butler-mini-btn" onClick={() => setConfiguring(v => !v)}>
          {configuring ? '收起外观' : '自定义立绘'}
        </button>
      </div>
    </div>

    {configuring && <div className="dd-butler-pack-panel">
      <p className="dd-butler-pack-hint">仅保存在本机手机存储中，不上传云端。可为不同状态导入你自备的个人立绘图片：</p>
      <div className="dd-butler-pack-slots">
        {([
          ['default', '默认/待命'],
          ['thinking', '思考/查证'],
          ['speaking', '说话/回复'],
          ['alert', '待审批/提醒'],
        ] as Array<[AvatarSlot, string]>).map(([slot, label]) => (
          <button key={slot} type="button" className="dd-butler-slot-btn" data-filled={pack[slot] ? 'true' : undefined}
            onClick={() => { setActiveSlot(slot); setImportError(''); fileRef.current?.click(); }}>
            {label}{pack[slot] ? ' ✓' : ' ＋'}
          </button>
        ))}
        {Object.keys(pack).length > 0 && (
          <button type="button" className="dd-butler-slot-btn" data-danger="true" onClick={onClearPack}>
            恢复默认图标
          </button>
        )}
      </div>
      {importError && <p className="dd-butler-pack-err">{importError}</p>}
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        void onImportImage(activeSlot, file).catch(err => setImportError(err instanceof Error ? err.message : '导入失败'));
      }} />
    </div>}
  </section>;
}
