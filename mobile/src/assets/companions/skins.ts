export type CompanionSkinId = 'xiao-li' | 'da-fei-yu' | 'cloud-fox' | 'pro-butler' | 'custom';
export type BuiltinCompanionSkinId = Exclude<CompanionSkinId, 'custom'>;
export type CompanionExpressionKey = 'idle' | 'happy' | 'shy';

export interface SkinPersonaPreset {
  readonly style: string;
  readonly toneLabel: string;
  readonly summary: string;
}

export const SKIN_PERSONA_PRESETS: Record<BuiltinCompanionSkinId, SkinPersonaPreset> = {
  'xiao-li': {
    style: '猫娘小璃，灵巧温柔，偶尔说喵，言简意赅',
    toneLabel: '小璃口吻',
    summary: '灵巧温柔，言简意赅',
  },
  'da-fei-yu': {
    style: '大肥鱼，胖乎乎的蓝色小鱼伙伴，轻松幽默，偶尔吐泡泡打气，回报简洁清晰',
    toneLabel: '大肥鱼口吻',
    summary: '轻松幽默，简洁清晰',
  },
  'cloud-fox': {
    style: '绒耳灵狐，轻快温暖，细心体贴，言简意赅，先给重点',
    toneLabel: '灵狐口吻',
    summary: '轻快温暖，先给重点',
  },
  'pro-butler': {
    style: '专业管家，简洁直接，先说结论',
    toneLabel: '专业管家口吻',
    summary: '简洁直接，先说结论',
  },
};

export interface CompanionPetBubbles {
  readonly idle: readonly string[];
  readonly running: string;
  readonly waiting: string;
  readonly error: string;
  readonly sleep: string;
  readonly tickle: string;
}

export interface CompanionSpriteStripSpec {
  readonly frames: number;
  readonly cellSize: number;
  readonly baselineY: number;
  readonly frameMap: {
    readonly idle: readonly [number, number];
    readonly thinking: readonly [number, number];
    readonly happy: number;
    readonly listening: number;
    readonly sleep: number;
    readonly warn: number;
    readonly tickle: number;
  };
}

export interface CompanionSkinMeta {
  readonly id: CompanionSkinId;
  readonly defaultName: string;
  readonly shortName: string;
  readonly label: string;
  readonly petLabel: string;
  readonly shortDesc: string;
  readonly petDesc: string;
  readonly greetings: readonly string[];
  readonly patLine: string;
  readonly dizzyLine: string;
  readonly tapBubble: string;
  readonly petBubbles: CompanionPetBubbles;
  readonly spriteStrip?: CompanionSpriteStripSpec;
}

export const DA_FEI_YU_SPRITE_SPEC: CompanionSpriteStripSpec = {
  frames: 8,
  cellSize: 160,
  baselineY: 154,
  frameMap: {
    idle: [0, 1],
    thinking: [2, 3],
    happy: 4,
    listening: 5,
    sleep: 6,
    warn: 7,
    tickle: 7,
  },
};

export const COMPANION_SKIN_META: Record<CompanionSkinId, CompanionSkinMeta> = {
  'xiao-li': {
    id: 'xiao-li',
    defaultName: '小璃',
    shortName: '小璃',
    label: '猫娘小璃',
    petLabel: '猫娘小璃',
    shortDesc: '灵巧猫耳 · 视线互动',
    petDesc: '趴在输入框边陪你，随对话状态互动',
    greetings: [
      '直接问项目进度，我会查最近的对话；要转达指令时，会先拟稿给你确认。',
      '在呢～直接问我哪条线程在跑、卡在哪一步就行喵。',
      '截图或报错也可以直接发给我，我看完帮你整理成清晰的指令。',
      '先指定一条会话后，我可以一直帮你盯紧它的上下文。',
    ],
    patLine: '呼噜呼噜…摸头好舒服喵 ♥',
    dizzyLine: '呜哇～戳得有点晕啦～',
    tapBubble: '在呢喵~',
    petBubbles: {
      idle: ['在呢喵~', '随时待命~', '长按可换造型'],
      running: '运行中…',
      waiting: '等你处理',
      error: '出错了，看看提示',
      sleep: '打个小盹喵…',
      tickle: '痒痒的~ ♥',
    },
  },
  'da-fei-yu': {
    id: 'da-fei-yu',
    defaultName: '大肥鱼',
    shortName: '大肥鱼',
    label: '大肥鱼',
    petLabel: '大肥鱼',
    shortDesc: '胖嘟蓝鱼 · 冒泡互动',
    petDesc: '8 帧动态胖鱼小宠，会吐泡泡、划鳍、鼓脸',
    greetings: [
      '咕噜咕噜…吹个泡泡给你看！直接问项目进度，要转达指令时会先拟稿给你确认。',
      '摸鱼中…才没有，在帮你盯着任务呢！哪条线程在跑直接问我就行。',
      '截图或报错也可以丢给我，我浮出水面帮你理清重点。',
      '先指定一条会话后，我就一直帮你盯紧它的上下文进展。',
    ],
    patLine: '戳肚皮会鼓起来的哦~',
    dizzyLine: '鼓成圆球啦，别再戳啦~',
    tapBubble: '咕噜咕噜…吹个泡泡给你看',
    petBubbles: {
      idle: ['咕噜咕噜…吹个泡泡给你看', '摸鱼中…才没有，在帮你盯着任务呢', '吐个泡泡，醒醒神！'],
      running: '划鳍加速盯进度中…',
      waiting: '吐个泡泡提醒你，等你处理！',
      error: '吐个泡泡，醒醒神！看看报错提示',
      sleep: '咕噜…飘在水里打盹呢',
      tickle: '鼓成圆球啦，别再戳啦~',
    },
    spriteStrip: DA_FEI_YU_SPRITE_SPEC,
  },
  'cloud-fox': {
    id: 'cloud-fox',
    defaultName: '绒耳灵狐',
    shortName: '灵狐',
    label: '绒耳灵狐',
    petLabel: '绒耳灵狐',
    shortDesc: '蓬松狐耳 · 轻盈灵动',
    petDesc: '暖金狐耳小宠，轻盈陪伴',
    greetings: [
      '尾巴暖暖的，在陪你盯着任务呢；直接问进度或让我先拟稿确认。',
      '耳朵正竖着听呢～哪条线程在跑、卡在哪一步都可以直接问我。',
      '截图或报错也可以交给我，我看完帮你整理成清晰的指令。',
      '先指定一条会话后，我会一直守着它的上下文进展。',
    ],
    patLine: '耳朵被摸得有点痒~',
    dizzyLine: '呼呼…晃晃尾巴醒醒神',
    tapBubble: '尾巴暖暖的，在陪你盯着任务呢',
    petBubbles: {
      idle: ['尾巴暖暖的，在陪你盯着任务呢', '随时待命~', '长按可换造型'],
      running: '竖着耳朵盯着进度…',
      waiting: '等你处理呢',
      error: '出错了，看看提示',
      sleep: '呼呼…晃晃尾巴醒醒神',
      tickle: '耳朵被摸得有点痒~',
    },
  },
  'pro-butler': {
    id: 'pro-butler',
    defaultName: '星轨管家',
    shortName: '管家',
    label: '星轨管家',
    petLabel: '星轨灵核',
    shortDesc: '几何星盘 · 沉稳聚焦',
    petDesc: '极简星盘，专注稳重',
    greetings: [
      '直接查询会话进度或起草转发指令，发出前可核对目标、正文与附图。',
      '已就绪，可直接询问当前运行中的线程或快速检索历史记录。',
      '支持带图提问与草稿核对，不会在未经确认前自动发送。',
      '可先指定目标会话，缩小检索范围并提升定位精度。',
    ],
    patLine: '收到致意，随时准备协助。',
    dizzyLine: '请慢一点，我一直都在。',
    tapBubble: '已就绪',
    petBubbles: {
      idle: ['已就绪', '待命中', '长按可调整小宠'],
      running: '运行中…',
      waiting: '等你处理',
      error: '出错了，看看提示',
      sleep: '低功耗待机中',
      tickle: '星轨微颤 ✦',
    },
  },
  custom: {
    id: 'custom',
    defaultName: '管家',
    shortName: '管家',
    label: '自定义立绘',
    petLabel: '自定义',
    shortDesc: '本地 2.5D 倾斜呼吸',
    petDesc: '使用你在管家上传的立绘',
    greetings: [
      '直接问项目进度，我会查最近的对话；要转达指令时，会先拟稿给你确认。',
      '在呢～直接问我哪条线程在跑、卡在哪一步就行。',
      '截图或报错也可以直接发给我，我看完帮你整理成清晰的指令。',
      '先指定一条会话后，我可以一直帮你盯紧它的上下文。',
    ],
    patLine: '轻轻收到啦，随时陪你跟进。',
    dizzyLine: '慢一点呀，我在看着呢～',
    tapBubble: '随时待命~',
    petBubbles: {
      idle: ['随时待命~', '在呢~', '长按可换造型'],
      running: '运行中…',
      waiting: '等你处理',
      error: '出错了，看看提示',
      sleep: '休息片刻…',
      tickle: '痒痒的~ ♥',
    },
  },
};

export function resolveCompanionExpressionKey(
  _avatar: CompanionSkinId,
  mood: string,
): CompanionExpressionKey {
  if (mood === 'happy' || mood === 'speaking') return 'happy';
  if (mood === 'shy' || mood === 'dizzy') return 'shy';
  return 'idle';
}
