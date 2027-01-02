import { ChoiceSheet } from './ChoiceSheet';

export function TextSelectSheet({ text, onClose }: {
  text: string;
  onClose: () => void;
}) {
  return <ChoiceSheet title="自由选字" onClose={onClose}>
    <div className="dd-select-free" aria-label="可选文本区域">{text}</div>
  </ChoiceSheet>;
}
