import type { CodexModels } from '../codex-models';
import { ChoiceSheet } from './ChoiceSheet';

function modelName(label: string, id: string) {
  const match = /^(?:openai\/)?(?:gpt-)?(\d+(?:\.\d+)*)(?:[-\s]+)(sol|astra|terra|luna)$/i.exec(id);
  if (!match) return label;
  const variant = match[2].toLowerCase();
  return 'GPT-' + match[1] + ' ' + variant[0].toUpperCase() + variant.slice(1);
}

export function ModelSheet({ settings, focus = 'model', onChanged, onClose }: {
  settings: CodexModels; focus?: 'model' | 'effort'; onChanged: () => void; onClose: () => void;
}) {
  return <ChoiceSheet title="模型与推理" onClose={onClose}>
    <section className="dd-model-options" aria-label="模型">
      <h3>模型</h3>
      <div className="dd-sheet-group">
        <div className="dd-model-list">
          {settings.models.map(option => {
            const selected = settings.model === option.value;
            const inherited = option.value === '';
            const detail = inherited ? option.label.split(' · ').slice(1).join(' · ') : '';
            return <button type="button" className="dd-model-option" aria-pressed={selected}
              autoFocus={focus === 'model' && selected} key={option.value}
              onClick={() => { settings.selectModel(option.value); onChanged(); }}>
              <span className="dd-option-body"><strong>{inherited ? '跟随桌面' : modelName(option.label, option.value)}</strong>
                {detail && <small>{detail}</small>}</span>
              {selected && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
            </button>;
          })}
        </div>
      </div>
    </section>
    <section className="dd-speed-options" aria-label="响应速度">
      <h3>响应速度</h3>
      <div className="dd-effort-segments">
        {([['', '跟随桌面'], ['default', '标准'], ['priority', '快速']] as const).map(([value, label]) =>
          <button type="button" key={value} aria-pressed={(settings.speed ?? '') === value}
            disabled={Boolean(value && !settings.canSetSpeed)}
            onClick={() => { settings.selectSpeed(value); onChanged(); }}>{label}</button>)}
      </div>
      <small className="dd-persistent-note">{settings.speedNote}
        {settings.canSetSpeed && '。快速模式会消耗更多额度，仅影响新一轮发送。'}</small>
    </section>
    <section className="dd-effort-options" aria-label="推理强度">
      <h3>推理强度</h3>
      <div className="dd-effort-segments">
        {settings.efforts.map(option => {
          const persistent = option.value === 'persistent';
          const active = persistent ? settings.persistent : !settings.persistent && option.value === settings.effort;
          return <button type="button" aria-pressed={active}
            autoFocus={focus === 'effort' && active} key={option.value}
            onClick={() => { settings.selectEffort(option.value); onChanged(); }}>
            {persistent && <span aria-hidden="true">∞ </span>}{option.value ? option.label : '跟随桌面'}
          </button>;
        })}
      </div>
      {settings.persistent && <small className="dd-persistent-note">
        {settings.effort ? '持续处理当前任务，可能消耗更多额度。' : '正在跟随桌面的持续模式。'}
        {settings.previousEffort && (settings.effort ? '再次点按切回「' + settings.previousEffort.label + '」。' : '选普通档位即可退出。')}
      </small>}
      {settings.effortHint && <small className="dd-persistent-note">{settings.effortHint}</small>}
    </section>
    <footer className="dd-choice-footer"><small>下一轮生效</small><button type="button" className="dd-primary" onClick={onClose}>完成</button></footer>
  </ChoiceSheet>;
}
