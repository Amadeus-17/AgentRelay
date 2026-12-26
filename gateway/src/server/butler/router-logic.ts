import type { ButlerBrain, ButlerBrainMode, ButlerClaudeEffort } from '../../shared/butler.js';

export interface RouteDecision {
  brain: ButlerBrain;
  effort?: ButlerClaudeEffort;
  reason: string;
}

const LLM_ML_PATTERN = /(?:大模型|大语言模型|\bllm\b|transformer|attention|注意力机制|自注意力|\blora\b|qlora|微调|预训练|神经网络|神经解码|脉冲解码|\bndt3?\b|\bpoyo\b|\bpossm\b|梯度|反向传播|强化学习|\brlhf\b|\bgrpo\b|\bdpo\b|扩散模型|embedding|词向量|分词|tokenizer|上下文窗口|消融实验|消融|超参|学习率|\bloss\b|损失函数|\br\^?2\b|r²|主干模型|基础模型|模型架构|蒸馏|量化|对齐|推理模型|思维链|\bcot\b|\bmoe\b|scaling\s*law|deepseek|qwen|llama|gemini|gpt-?6|claude.*模型|权重衰减|过拟合|欠拟合|泛化|kill-?test|idea-?r\d+|exp-?\d+|科研立项|科研品味|解码器|编码器)/i;

const EXPERIMENT_OR_CONVERSATION_PATTERN = /(?:实验|进展|汇总|总结|梳理|报告|简报|昨天|今天|本周|上周|最近|哪条|哪个对话|哪个会话|对话里|聊天记录|历史|之前|上次|刚才|报错|错误|bug|故障|排查|复核|检查|改了什么|改动|结果|数据|指标|对比|方案|文档|记录|代码|架构|为什么|怎么实现|原理|状态|审批|卡住|完成了什么|做了什么)/i;

const SIMPLE_GREETING_PATTERN = /^(?:你好|嗨|hi|hello|在吗|早安|晚安|谢谢|辛苦了|收到|好的|ok|测试|ping|红莉栖|助手|管家)[！!。.?？\s]*$/i;

export function routeButlerBrain(input: {
  text: string;
  mode: ButlerBrainMode;
  hasEvidenceHits?: boolean;
}): RouteDecision {
  const clean = input.text.trim();
  const isLlmMl = LLM_ML_PATTERN.test(clean);
  const isDeepQuestion = !SIMPLE_GREETING_PATTERN.test(clean) && (
    EXPERIMENT_OR_CONVERSATION_PATTERN.test(clean)
    || Boolean(input.hasEvidenceHits && clean.length >= 10)
    || clean.length >= 48
  );

  if (input.mode === 'antigravity') {
    return { brain: 'antigravity', reason: '手动指定 Antigravity' };
  }
  if (input.mode === 'claude') {
    const effort: ButlerClaudeEffort = isDeepQuestion || isLlmMl ? 'medium' : 'low';
    return {
      brain: 'claude',
      effort,
      reason: effort === 'medium' ? '手动指定 Claude（实验/深度问题 · Opus medium）' : '手动指定 Claude（日常问题 · Opus low）',
    };
  }

  // Auto mode: only LLM / ML scientific questions switch to Antigravity; everything else uses Claude Code.
  if (isLlmMl) {
    return { brain: 'antigravity', reason: '检测到机器学习/大模型问题，自动切换 Antigravity' };
  }
  if (isDeepQuestion) {
    return { brain: 'claude', effort: 'medium', reason: '实验/对话查证问题 · Claude Opus 5.6 medium' };
  }
  return { brain: 'claude', effort: 'low', reason: '日常普通问题 · Claude Opus 5.6 low' };
}
