import type { ModelSettingsModel } from './types';
import { ChoiceSheet } from './ChoiceSheet';

function modelName(label: string, id: string) {
  const match = /^(?:openai\/)?(?:gpt-)?(\d+(?:\.\d+)*)(?:[-\s]+)(sol|astra|terra|luna)$/i.exec(id);
  if (!match) return label;
  const variant = match[2].toLowerCase();
  return 'GPT-' + match[1] + ' ' + variant[0].toUpperCase() + variant.slice(1);
}

export function ModelSheet({ settings, focus, onChanged, onClose }: {
  settings: ModelSettingsModel; focus: 'model' | 'effort'; onChanged: () => void; onClose: () => void;
}) {
  return <ChoiceSheet title={settings.efforts.length >= 2 ? '模型与推理' : '选择模型'} onClose={onClose}>
    <section className="dd-model-options" aria-label="模型">
      <h3>模型</h3>
      <div className="dd-model-list">
        {settings.models.map(option => {
          const selected = settings.model === option.value;
          const inherited = option.value === '';
          const detail = inherited ? option.label.split(' · ').slice(1).join(' · ') : '';
          return <button type="button" className="dd-model-option" aria-pressed={selected}
            autoFocus={focus === 'model' && selected} key={option.value}
            onClick={() => { settings.selectModel(option.value); onChanged(); }}>
            <span><strong>{inherited ? option.label.split(' · ')[0] : modelName(option.label, option.value)}</strong>
              {detail && <small>{detail}</small>}</span>
            {selected && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
          </button>;
        })}
      </div>
    </section>
    {settings.efforts.length >= 2 && <section className="dd-effort-options" aria-label="推理强度">
      <h3>推理强度</h3>
      <div className="dd-effort-segments">
        {settings.efforts.map(option => <button type="button" aria-pressed={option.value === settings.effort}
          autoFocus={focus === 'effort' && option.value === settings.effort} key={option.value}
          onClick={() => { settings.selectEffort(option.value); onChanged(); }}>
          {option.value ? option.label : option.label.split(' · ')[0]}
        </button>)}
      </div>
      {settings.effortHint && <small>{settings.effortHint}</small>}
    </section>}
    {typeof settings.selectSpeed === 'function' && <section className="dd-speed-options" aria-label="响应速度">
      <h3>响应速度</h3>
      <div className="dd-effort-segments">
        {([['', '跟随桌面'], ['default', '标准'], ['priority', '快速']] as const).map(([value, label]) =>
          <button type="button" key={value} aria-pressed={(settings.speed ?? '') === value}
            disabled={Boolean(value && !settings.canSetSpeed)}
            onClick={() => { settings.selectSpeed?.(value); onChanged(); }}>{label}</button>)}
      </div>
      <small>{settings.speedNote}{settings.canSetSpeed ? '。快速模式会消耗更多额度，仅影响新一轮发送。' : ''}</small>
    </section>}
    <footer className="dd-choice-footer"><small>下一轮生效</small><button type="button" className="dd-primary" onClick={onClose}>完成</button></footer>
  </ChoiceSheet>;
}
