import {createHash,randomBytes} from 'node:crypto'
import {Library,catalogue,key,agents,normal,pool,cut,keepRecent,sanitizeWorkspace,scrubForExternalModel,buildBlockerState,transcript,WAITING_DETAIL_UNAVAILABLE_TEXT} from './library.mjs'
import {PassageIndex,cjkBigrams} from './passages.mjs'
import {assertNotSensitive,messageFingerprint} from './store.mjs'
import {computeSourceWatermark} from './crawler.mjs'
import {
  buildUnverifiedPrimaryNotice,
  detectRootMemoryConfirm,
  extractDossierMeta,
  hybridRecall,
  isStaleResearchRow,
  isStrictPositiveReadIntent,
  lookupConfirmedBinding,
  verifyBindingAgainstBook,
} from './recall.mjs'

const bounded=(v,n=120)=>typeof v==='string'?v.trim().slice(0,n):''
const agentLabel={codex:'Codex',claude:'Claude',antigravity:'Antigravity'}
const publicRow=r=>({
  agent:r.agent,id:r.id,title:r.title,project:r.project,updatedAt:r.updatedAt,state:r.state,scope:r.scope,
  ...(r.workspace?{workspace:r.workspace}:{}),
  ...(r.backgroundRunning===true&&r.backgroundState!=='stale'?{backgroundRunning:true}:{}),
  ...(r.backgroundState==='active'||r.backgroundState==='stale'?{backgroundState:r.backgroundState}:{}),
})
const isConfirmedBackground=r=>r.backgroundRunning===true&&r.backgroundState!=='stale'
const isStaleBackground=r=>!isConfirmedBackground(r)&&r.backgroundState==='stale'
const time=ms=>ms?new Date(ms).toLocaleString('zh-CN',{hour12:false}):'时间未知'
const sidHashOf=sid=>createHash('sha256').update(String(sid||'')).digest('hex')

const progress=/(进展|进度|怎么样|如何了|到哪|做好了|做完|卡在哪|情况|有结果|搞定|什么结果|到哪一步|待处理|在等什么|等什么处理|how.*going|progress|status of)/i
const send=/(发给|转给|发消息|告诉|交代|帮我问|问一下|通知|催一下|让.+[做去查跑]|send |tell |ask .+ to )/i
const strip=t=>t.replace(/目前|现在|那个|那边|怎么样了?|进展|进度|情况|帮我|看看|查一下|做的|做得|最近|任务|线程|会话|项目|如何|到哪一步|codex|claude|antigravity/gi,' ')
const versions=s=>[...new Set(String(s).normalize('NFKC').match(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g)||[])]

const AUTO_SELECT_REASONS=new Set([
  'explicit_pin',
  'exact_id_suffix',
  'named_exact',
  'verified_ordinal',
  'explicit_deictic',
  'bound_task_followup',
])
const STOP_EXACT_REASONS=new Set([
  'explicit_pin',
  'exact_id_suffix',
  'named_exact',
  'verified_ordinal',
])
const NEW_DELIVERABLE_RE=/(?:新建|新开|另起|另开|重新写一份|再写一篇|写个新的|写一份新|做一个新|起草一份新|新任务|另外做一个|从头写|create\s+a?\s*new|start\s+a?\s*new)/i
const STOP_INTENT_RE=/(?:停掉|停止|中止|中断|终止|别跑了|取消运行|取消执行|\bstop\b|\babort\b)/i
const WATCH_FINISH_RE=/(?:做完|跑完|完成|好了|搞定|结束|出结果|有结果)(?:了|后|之后|的时候)?(?:告诉我|通知我|叫我|提醒我|喊我|发给我|说一声)/
const WATCH_PROBLEM_RE=/(?:有问题|卡住|卡了|报错|出错|失败|需要我|要我审批|断线|失联)(?:了|的话|时)?(?:再找我|找我|告诉我|通知我|提醒我|叫我)/
const WATCH_EXPLICIT_RE=/(?:帮我)?(?:盯一下|盯住|盯着|监控|关注)(?:这个|这条|当前|它|他|她|直到完成|进展|任务|线程)?/
const WATCH_SEND_EXCLUDE_RE=/(?:发给|转给|发消息|告诉\s*(?!我)|让.{1,16}(?:去|检查|改|写|跑|做)|叫.{1,16}(?:去|检查|改|写|跑|做))/
const NEEDS_ME_BADGE={approval:'审批',missing_info:'缺信息',decision:'选方案',failed:'失败',disconnected:'失联'}

function isNewDeliverableIntent(text){
  return NEW_DELIVERABLE_RE.test(String(text||''))
}

function isStopIntent(text){
  return STOP_INTENT_RE.test(String(text||''))
}

function detectWatchIntent(text){
  const raw=String(text||'').trim()
  if(!raw||raw.length>160)return null
  if(WATCH_SEND_EXCLUDE_RE.test(raw))return null
  const hasFinish=WATCH_FINISH_RE.test(raw)
  const hasProblem=WATCH_PROBLEM_RE.test(raw)
  const hasExplicit=WATCH_EXPLICIT_RE.test(raw)
  if(!hasFinish&&!hasProblem&&!hasExplicit)return null
  const triggers=[]
  if(hasFinish||hasExplicit){
    triggers.push('completed','background_finished')
  }
  if(hasProblem||hasExplicit){
    triggers.push('waiting','failed','disconnected')
  }
  if(!triggers.length){
    triggers.push('completed','background_finished','waiting','failed','disconnected')
  }
  return {triggers:[...new Set(triggers)]}
}

const MAX_VIEWS=16

function parts(q){
  return [...new Set(strip(q).split(/[^a-zA-Z0-9\p{Script=Han}]+/u).map(normal).filter(s=>s.length>=2))]
}

function parseChineseNum(token){
  if(!token)return null
  const t=String(token).normalize('NFKC').trim()
  if(/^\d+$/.test(t)){
    const n=Number(t)
    return n>=1&&n<=99?n:null
  }
  const map={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10}
  if(map[t])return map[t]
  if(t.startsWith('十')&&t.length===2&&map[t[1]])return 10+map[t[1]]
  if(t.endsWith('十')&&t.length===2&&map[t[0]])return map[t[0]]*10
  if(t.length===3&&t[1]==='十'&&map[t[0]]&&map[t[2]])return map[t[0]]*10+map[t[2]]
  return null
}

function extractExplicitAgent(text){
  const lower=String(text||'').toLowerCase()
  const hits=[]
  if(/\bcodex\b/.test(lower))hits.push('codex')
  if(/\bclaude\b/.test(lower))hits.push('claude')
  if(/\b(?:antigravity|anti)\b/.test(lower))hits.push('antigravity')
  return hits.length===1?hits[0]:''
}

function parseOrdinalFromPhrase(phrase){
  if(!phrase)return null
  const s=String(phrase).normalize('NFKC').trim()
  if(/(?:最后(?:一|1)?(?:个|条|项|位)?|倒数第\s*(?:一|1)\s*(?:个|条|项|位)?)/.test(s))return -1
  const rev=s.match(/倒数第\s*([二两三四五六七八九\d])\s*(?:个|条|项|位)/)
  if(rev){
    const n=parseChineseNum(rev[1])
    if(n)return -n
  }
  // Strictly require list-item classifiers (个/条/项/位/号) or #N — NEVER match 第六章/第3节/第2版!
  const pos=s.match(/第\s*([1-9]\d?|[一二三四五六七八九十两]{1,3})\s*(?:个|条|项|位|号)(?![章节页版步轮次天周月年遍层])/)
  if(pos){
    const n=parseChineseNum(pos[1])
    if(n)return n
  }
  const hash=s.match(/(?:^|[\s,，])#\s*([1-9]\d?)(?:$|[\s,，:：])/)
  if(hash)return Number(hash[1])
  return null
}

function parseNegativeSend(text){
  const s=String(text||'').trim()
  if(!s)return false
  if(/只(?:查|看)(?:一下)?(?:状态|列表|进度|情况)/.test(s))return true
  const hasForbidSend=/(?:^|[，,；;。.\s])(?:别|不要|不用|切勿|千万别|暂不|先不|不)(?:发消息|发送|转发|发出去|发|转)(?:$|[，,；;。.\s！!？?])/.test(s)
  const hasPositiveRedirect=/(?:转给|改发给?|改为发给|改转给?|而是发给|还是发给)/.test(s)
  return hasForbidSend&&!hasPositiveRedirect
}

const TASK_VERB_RE=/^(?:请|帮我|麻烦|顺便|先|再|那就)?(?:让|叫|要|请|催一下|催|找)\s*(.+?)\s*(?:去|来|先|再|继续|帮我|帮忙|马上|立刻|把)(?:检查|查一下|查|改一下|修改|改|写|跑一下|跑|执行|运行|测试|修复|修|整理|总结|分析|看看|看下|看|核对|确认|重新|停止|暂停|取消|导出|生成|编译|构建|部署|同步|提交|合并|审稿|评审|对比|比较|验证|优化|复现|补充|重跑|解释|说明|发|说|问|做|处理|排查|更新|补齐|加上|删掉|删除|.*)|^(?:请|帮我|麻烦|顺便|先|再|那就)?(?:让|叫|要|请|催一下|催|找)\s*(.+?)\s*(?:检查|查一下|查|改一下|修改|改|写|跑一下|跑|执行|运行|测试|修复|修|整理|总结|分析|看看|看下|看|核对|确认|重新|停止|暂停|取消|导出|生成|编译|构建|部署|同步|提交|合并|审稿|评审|对比|比较|验证|优化|复现|补充|重跑|解释|说明|回复|发消息|做|处理|排查|更新|补齐|加上|删掉|删除)/

function analyzeUtterance(text){
  const raw=String(text||'').trim()
  const noSend=parseNegativeSend(raw)
  const explicitAgent=extractExplicitAgent(raw)

  const excludedTerms=[]
  let positiveText=raw
  const negRe=/(?:不要|别|不是|不用|非)(?:发消息给|发给|转给|告诉|给|选|找|问|看|是)\s*(?:「([^」]{1,40})」|"([^"]{1,40})"|([^\s，,；;。.:：!?！？]{1,40}))[，,；;。.\s]*/g
  let m
  while((m=negRe.exec(raw))!==null){
    const term=(m[1]||m[2]||m[3]||'').replace(/(?:发消息|发|看)$/,'').trim()
    if(term&&!/(?:发消息|发送|转发|消息|状态|进度)/.test(term)){
      excludedTerms.push(term)
      positiveText=positiveText.replace(m[0],' ').trim()
    }
  }
  positiveText=positiveText.replace(/^[，,；;。.\s]+/,'').trim()

  let targetPhrase=''
  let hasClauseSplit=false

  const delimMatch=positiveText.match(/^(?:请|帮我|麻烦|顺便|先|再|改|还是)?(?:发消息给|发给|转给|改发给?|改转给?|告诉|通知|交代|回复|联系|问一下|问|向|给)\s*([^，,：:；;。.\n]{1,60}?)(?:发消息|发个消息|发一句|传话|转达|说|问)?\s*[，,：:]/)
  if(delimMatch){
    targetPhrase=delimMatch[1].trim()
    hasClauseSplit=true
  }

  // Space-delimited address + payload without comma: e.g. "告诉 A 记住测 corner"
  if(!targetPhrase){
    const spaceTell=positiveText.match(/^(?:请|帮我|麻烦|顺便|先|再|改|还是)?(?:告诉|通知|交代)\s+([^\s，,：:；;。.\n]{1,32})\s+(.+)$/)
    if(spaceTell){
      targetPhrase=spaceTell[1].trim()
      hasClauseSplit=true
    }
  }

  if(!targetPhrase){
    const taskMatch=positiveText.match(TASK_VERB_RE)
    if(taskMatch){
      targetPhrase=(taskMatch[1]||taskMatch[2]||'').trim()
      hasClauseSplit=true
    }
  }

  if(!targetPhrase){
    const giveMatch=positiveText.match(/^(?:请|帮我|麻烦|顺便|先|再|改|还是)?(?:给|向)\s*(.+?)\s*(?:发消息|发个消息|发一句|传话|转达)/)
    if(giveMatch){
      targetPhrase=giveMatch[1].trim()
      hasClauseSplit=true
    }
  }

  if(!targetPhrase){
    const tailMatch=positiveText.match(/(?:发消息给|改发给?|改转给?|转给|发给|告诉|问一下|通知|催一下)\s*(?:「([^」]{1,60})」|([^，,：:；;。.\n]{1,60}))$/)
    if(tailMatch){
      targetPhrase=(tailMatch[1]||tailMatch[2]||'').trim()
      hasClauseSplit=true
    }
  }

  if(!targetPhrase){
    const subjOrd=positiveText.match(/^(?:帮我|请)?(?:看看|查一下|查查|看下|查看)?\s*(第\s*[1-9]\d?\s*(?:个|条|项|位|号)|第\s*[一二三四五六七八九十两]{1,3}\s*(?:个|条|项|位|号)|最后(?:一|1)?(?:个|条|项|位)?|倒数第\s*[一二两三四五六七八九\d]\s*(?:个|条|项|位)|#\s*[1-9]\d?)/)
    if(subjOrd){
      targetPhrase=subjOrd[1].trim()
      hasClauseSplit=true
    }
  }

  const cleanTargetPhrase=targetPhrase
    .replace(/^[「"']+|[」"']+$/g,'')
    .replace(/^(?:codex|claude|antigravity)\s*(?:的|里|中)?\s*/i,'')
    .trim()

  const ordinalScope=hasClauseSplit
    ? cleanTargetPhrase
    : positiveText.split(/[，,：:]/)[0]
  const ordinal=parseOrdinalFromPhrase(ordinalScope)

  const deicticScope=hasClauseSplit?cleanTargetPhrase:positiveText
  let deictic=null
  if(/(?:这里|当前(?:这个)?(?:对话|会话|线程|任务|页面|窗口)|本(?:对话|会话|线程)|这个页面|当前打开的)/.test(deicticScope)){
    deictic='opened'
  }else if(/(?:这条|刚才(?:这|那)(?:个|条|项)?|刚刚(?:这|那)(?:个|条|项)?|上面(?:这|那)(?:个|条|项)?|上(?:一)?条|刚才查的|刚才那个)/.test(deicticScope)){
    deictic='recent'
  }

  const barePronoun=!ordinal&&!deictic&&(
    /^(?:它|他|她|对方|那边|那个|这个)$/.test(cleanTargetPhrase)||
    (!hasClauseSplit&&/^(?:请|帮我)?(?:问一下|问|告诉|发给|转给|催一下|看看)?\s*(?:它|他|她)(?:现在|目前|目前怎么样|卡在哪|进展|情况|怎么样|呢)?[？?！!。.]*$/.test(positiveText))
  )

  return {
    raw,
    positiveText,
    excludedTerms,
    targetPhrase:cleanTargetPhrase,
    hasClauseSplit,
    ordinal,
    deictic,
    barePronoun,
    noSend,
    explicitAgent,
  }
}

function matchLocalFastPath(text,intentHint,hasImages){
  if(intentHint?.kind==='status'){
    const filter=bounded(intentHint.filter,32)
    if(filter==='needs_me'||filter==='today_decisions'||filter==='radar'){
      return {kind:'needs_me',todayOnly:filter!=='radar',agent:agents.includes(intentHint.agent)?intentHint.agent:'',filter}
    }
    return {kind:'status',agent:agents.includes(intentHint.agent)?intentHint.agent:'',filter}
  }
  if(hasImages)return null
  const raw=String(text||'').trim()
  if(!raw||raw.length>48)return null
  if(/(?:顺便|另外|再把|并且|然后|接着|同时|帮我问|问一下|告诉|转给|发给|发消息|交代|通知|催一下|让.+[做去查跑改写看发]|简报|概览|总结|汇总|进展|进度|详情|为什么|卡在哪|具体|正文)/.test(raw)){
    return null
  }
  const explicitAgent=extractExplicitAgent(raw)
  const strippedPunct=raw
    .replace(/[？?。.!！\s]+$/g,'')
    .replace(/[，,\s]*(?:别发|不要发|不发|不用发|别转|不要转|不发送)$/,'')
    .trim()
  if(/^(?:请问|帮我|麻烦)?(?:只|光|就)?(?:看|查看|看看|查一下|列出|打开)?(?:今天|今日)?(?:需要我|要我|待我|等我)(?:决定|审批|拍板|确认|处理)的?(?:事|事项|任务|列表)?$/i.test(strippedPunct)
    ||/^(?:请问|帮我|麻烦)?(?:只|光|就)?(?:看|查看|看看|查一下|列出|打开)?(?:今天|今日)?(?:待决定(?:事项|列表)?|决策收件箱|任务雷达|雷达)$/i.test(strippedPunct)){
    return {kind:'needs_me',todayOnly:/今天|今日|只看/.test(strippedPunct),agent:explicitAgent,filter:'needs_me'}
  }
  let s=strippedPunct
    .replace(/^(?:请问|帮我|麻烦|能帮我|给我|现在|目前|当前|只|光|就|查一下|看一下|看看|查查|看下)+/g,'')
    .replace(/\b(?:codex|claude|antigravity)\b/gi,'')
    .replace(/^的/,'')
    .trim()
  if(/^(?:有?哪些|有什么|有几个|多少个?|查看|查|看)?(?:任务|线程|会话|对话|项目)?(?:正在|在)?(?:跑|运行中?|干活|工作|执行中?|忙|待处理|等待处理|等我?处理|等你?处理|阻塞|排队|状态)(?:吗|呢|的)?$/i.test(s)
    ||/^(?:状态|任务状态|线程状态|会话状态|运行状态|待处理(?:列表|任务|线程|会话)?|运行中(?:的?(?:任务|线程|会话))?|哪些在跑|在跑的(?:任务|线程|会话)?|status)$/i.test(s)){
    return {kind:'status',agent:explicitAgent,filter:''}
  }
  if(/^(?:列出|列一下|显示|查看|查|看看)?(?:全部|所有|最近的?)?(?:任务|线程|会话|对话)(?:列表)?$/i.test(s)){
    return {kind:'list',agent:explicitAgent,query:''}
  }
  return null
}

function escapeRegExp(s){
  return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
}

function matchesShortLabel(title,label){
  const t=String(title||'').normalize('NFKC').trim()
  const l=String(label||'').normalize('NFKC').trim()
  if(!l)return false
  if(normal(t)===normal(l))return true
  if(/^[a-zA-Z0-9]{1,2}$/.test(l)){
    const re=new RegExp(`(?:^|[^a-zA-Z0-9])${escapeRegExp(l)}(?:$|[^a-zA-Z0-9])`,'i')
    return re.test(t)
  }
  return false
}

function workspaceMatches(r,haystackNormal,rawQuery){
  if(!r.workspace)return false
  const wsNorm=normal(r.workspace)
  if(wsNorm.length>=3&&haystackNormal.includes(wsNorm))return true
  if(rawQuery&&rawQuery.toLowerCase().includes(r.workspace.toLowerCase()))return true
  return false
}

function rankNamesDetailed(book,query,raw,agent,{targetPhrase=''}={}){
  const effectiveQuery=targetPhrase||query
  const full=normal(effectiveQuery)
  const spoken=normal(targetPhrase||raw)
  const terms=parts(effectiveQuery)
  const targetVersions=versions(effectiveQuery)
  const searchTerms=terms.length?terms:parts(targetPhrase||raw)
  const qBigrams=cjkBigrams(effectiveQuery)
  const candidates=book.filter(r=>!agent||r.agent===agent)

  const idTokens=[...(String(effectiveQuery+' '+raw).match(/\b[a-zA-Z0-9_-]{6,180}\b/g)||[])]
  if(idTokens.length){
    const idHits=candidates.filter(r=>idTokens.some(tok=>r.id===tok||(tok.length>=6&&r.id.endsWith(tok))))
    if(idHits.length===1)return {rows:idHits,matchReason:'exact_id_suffix'}
    if(idHits.length>1)return {rows:idHits,matchReason:'multi_exact'}
  }

  const scored=candidates.map(r=>{
    const versionMatch=targetVersions.some(v=>versions(r.title+' '+r.project).includes(v))
    if(targetVersions.length&&!versionMatch)return {r,score:0,exact:false,exactComposite:false,tier2:false}
    const title=normal(r.title),project=normal(r.project)
    const wsHit=workspaceMatches(r,normal(query+' '+targetPhrase+' '+raw),query+' '+targetPhrase+' '+raw)
    const projHit=project.length>=2&&(spoken.includes(project)||full.includes(project))
    const exactTitle=(title.length>=1&&(full===title||normal(query)===title))
      ||(title.length>=3&&(spoken.includes(title)||normal(query).includes(title)))
      ||(effectiveQuery.trim().length<=2&&matchesShortLabel(r.title,effectiveQuery.trim()))
    const exactComposite=exactTitle&&(wsHit||projHit)

    let score=versionMatch?80:0
    if(exactComposite)score+=500
    else if(exactTitle)score+=220
    if(wsHit)score+=90
    if(project.length>=3&&spoken.includes(project))score+=30
    if(full.length>=2&&title.includes(full))score+=80
    for(const t of terms){
      if(title.includes(t))score+=24+Math.min(16,t.length)
      else if(project.includes(t))score+=16
    }
    let best=0
    for(const t of searchTerms){
      for(let i=0;i<t.length;i++)for(let n=Math.min(12,t.length-i);n>Math.max(best,1);n--){
        if(title.includes(t.slice(i,i+n))){best=n;break}
      }
    }
    score+=best>=3?best*4:best===2&&terms.some(t=>t.length===2&&title.includes(t))?2:0

    let tier2=false
    if(!score&&qBigrams.length>=2){
      let bgHits=0
      for(const bg of qBigrams)if(title.includes(bg)||project.includes(bg))bgHits++
      if(bgHits>=2){
        score=Math.min(48,18+bgHits*8)
        tier2=true
      }
    }
    return {r,score,exact:exactTitle,exactComposite,wsHit,tier2,full:full.length>=3&&title.includes(full)}
  }).filter(v=>v.score>0).sort((a,b)=>b.score-a.score||b.r.updatedAt-a.r.updatedAt)

  if(!scored.length)return {rows:[],matchReason:'none'}

  const composite=scored.filter(v=>v.exactComposite&&v.wsHit)
  if(composite.length){
    return {rows:composite.map(v=>v.r),matchReason:composite.length===1?'named_exact':'multi_exact'}
  }
  const exact=scored.filter(v=>v.exact||v.full)
  if(exact.length){
    const wsFiltered=exact.filter(v=>v.wsHit)
    const chosen=wsFiltered.length?wsFiltered:exact
    return {rows:chosen.map(v=>v.r),matchReason:chosen.length===1?'named_exact':'multi_exact'}
  }
  const filtered=scored.filter(v=>v.score>=scored[0].score*0.48)
  const allTier2=filtered.every(v=>v.tier2)
  return {rows:filtered.map(v=>v.r),matchReason:allTier2?'cjk_bigram':'fuzzy'}
}

function rankNames(book,query,raw,agent){
  return rankNamesDetailed(book,query,raw,agent).rows
}

function matchExcludedKeys(book,excludedTerms){
  const excluded=new Set()
  for(const term of excludedTerms){
    const res=rankNamesDetailed(book,term,term,'',{targetPhrase:term})
    for(const r of res.rows)excluded.add(key(r))
  }
  return excluded
}

const formatMissing=missing=>missing.length?'\n部分列表未完整同步（'+missing.map(a=>agentLabel[a]).join('、')+'）。':''
const briefRow=r=>{
  const title=cut(r.title,36)
  return r.project?`${cut(r.project,20)}「${title}」`:`「${title}」`
}
const lastUserTurn=previous=>{
  if(!Array.isArray(previous)||!previous.length)return ''
  for(let i=previous.length-1;i>=0;i--){
    const line=typeof previous[i]==='string'?previous[i].trim():''
    if(!line||/^(?:管家|助手)\s*[:：]/.test(line))continue
    const stripped=line.replace(/^用户\s*[:：]\s*/,'').trim()
    if(stripped)return stripped
  }
  return ''
}

function recordView(mem,sourceKind,rows){
  const viewId=randomBytes(12).toString('base64url')
  const refs=rows.map((r,i)=>({
    ordinal:i+1,
    agent:r.agent,
    id:r.id,
    ...(r.scope?{scope:r.scope}:{}),
    ...(r.workspace?{workspace:r.workspace}:{}),
    title:r.title,
  }))
  mem.views.set(viewId,{viewId,sourceKind,refs,createdAt:Date.now()})
  while(mem.views.size>MAX_VIEWS){
    const oldest=mem.views.keys().next().value
    mem.views.delete(oldest)
  }
  mem.latestViewId=viewId
  if(sourceKind==='status'||sourceKind==='list'||sourceKind==='brief'||sourceKind==='disambiguate'){
    mem.focus=rows.length===1?[key(rows[0])]:[]
  }else if(sourceKind==='read'){
    mem.focus=rows.map(key)
  }
  return viewId
}

function findExactRef(ref,rows){
  if(!ref)return undefined
  const hits=rows.filter(r=>r.agent===ref.agent&&r.id===ref.id
    &&(ref.scope?ref.scope===r.scope:ref.agent!=='claude')
    &&(!ref.workspace||ref.workspace===r.workspace))
  return hits.length===1?hits[0]:undefined
}

function findMatchingRefStrict(ref,rows){
  const hit=findExactRef(ref,rows)
  return hit&&(hit.workspace||'')===(ref.workspace||'')?hit:undefined
}

function ordinalConflicts(utterance,ref,rows){
  if(utterance.explicitAgent&&utterance.explicitAgent!==ref.agent)return true
  const address=utterance.targetPhrase
  if(!address)return false
  const name=address.replace(/(?:倒数)?第\s*[0-9一二三四五六七八九十两]+\s*(?:个|条|项|位|号)|最后(?:一|1)?(?:个|条|项|位)?|#\s*\d{1,2}\b/g,'')
    .replace(/^[的\s「」『』"“”]+|[\s「」『』"“”]+$/g,'').trim()
  if(!normal(name))return false
  const matches=rankNamesDetailed(rows,name,name,'',{targetPhrase:name})
  if(['named_exact','multi_exact','exact_id_suffix'].includes(matches.matchReason)){
    return !matches.rows.some(row=>key(row)===key(ref))
  }
  return /[「『“"]/.test(address)&&!normal(ref.title).includes(normal(name))
}

function dedupeRows(rows){
  return [...new Map(rows.map(r=>[key(r),r])).values()]
}

function aroundLive(s,needle){
  if(s.length<=360)return s
  const pos=s.normalize('NFKC').toLowerCase().indexOf(String(needle||'').toLowerCase())
  const offset=pos>=0?pos:0
  const start=Math.max(0,Math.min(s.length-360,offset-118))
  return (start?'…':'')+s.slice(start,start+360)+(start+360<s.length?'…':'')
}

async function fetchLiveChunkEvidence(read,row,ev,signal){
  if(!ev||signal?.aborted)return null
  try{
    const page=await read.history(row.agent,row.id,ev.beforeCursor,100)
    if(signal?.aborted)return null
    const visible=transcript(row,page,true).reverse()
    if(!visible.length)return null
    if(ev.msgFp){
      const exact=visible.find(m=>messageFingerprint(m)===ev.msgFp)
      if(exact)return {...exact,text:aroundLive(exact.text,ev.query)}
    }
    const qNorm=normal(ev.query||'')
    const qBigrams=cjkBigrams(ev.query||'')
    const matched=visible.find(m=>{
      const mn=normal(m.text)
      if(qNorm.length>=2&&mn.includes(qNorm))return true
      if(qBigrams.length>=2){
        let hits=0
        for(const bg of qBigrams)if(mn.includes(bg))hits++
        if(hits>=2)return true
      }
      return false
    })||visible[0]
    return matched?{...matched,text:aroundLive(matched.text,ev.query)}:null
  }catch{
    return null
  }
}

function suggestAliasFromTopic(topic,text){
  const raw=(topic||parts(text).join(' ')||'').trim()
  if(!raw||raw.length<2||raw.length>48)return ''
  try{
    return assertNotSensitive(raw)
  }catch{
    return ''
  }
}

/**
 * @param {any} flash
 * @param {{ store: any; crawler: any; watchHub?: any; isDisabled: () => boolean; getActiveAppKeys: () => Set<string> } | null} [v3]
 */
export function createOrchestra(flash,v3=null){
  const sessions=new Map()
  const cleanup=setInterval(()=>{
    for(const [id,s] of sessions)if(Date.now()-s.used>30*60e3)sessions.delete(id)
  },60000).unref()

  const getSession=(sid,appKey=null)=>{
    let mem=sessions.get(sid)
    if(!mem){
      mem={library:new Library(),passages:new PassageIndex(),focus:[],views:new Map(),latestViewId:null,used:Date.now(),sidHash:sidHashOf(sid),appKey}
      sessions.set(sid,mem)
    }
    if(appKey)mem.appKey=appKey
    mem.used=Date.now()
    return mem
  }

  const cardReply=(mem,sourceKind,reply,rows=[])=>{
    const viewId=recordView(mem,sourceKind,rows)
    return {kind:'reply',reply,sources:rows.map(publicRow),viewId}
  }
  const plainReply=reply=>({kind:'reply',reply,sources:[]})

  const safeFlash=(payload,signal,task,images)=>flash(scrubForExternalModel(payload),signal,task,images)

  async function verify(target,read,sid,signal){
    getSession(sid)
    // Fetch ONLY target.agent so unrelated offline providers never delay or interfere with explicit verification!
    let book=await catalogue(read,{agents:[target.agent]})
    if(signal.aborted)throw Error('cancelled')
    let issue=book.agentIssues?.[target.agent]||(book.missing.includes(target.agent)?'incomplete':null)
    if(issue==='stale'||issue==='indexing'){
      // Re-read target.agent ONCE cleanly (e.g. WorkspaceSnapshots mid-read workspace mutation).
      book=await catalogue(read,{agents:[target.agent]})
      if(signal.aborted)throw Error('cancelled')
      issue=book.agentIssues?.[target.agent]||(book.missing.includes(target.agent)?'incomplete':null)
    }
    if(issue){
      return {
        ok:false,
        reason:'directory_unverifiable',
        transient:true,
        issue,
        missing:book.missing,
      }
    }
    const byId=book.rows.filter(r=>r.agent===target.agent&&r.id===target.id)
    if(!byId.length){
      return {ok:false,reason:'not_found',missing:book.missing}
    }
    let found
    if(target.scope!=null&&target.scope!==''){
      found=byId.find(r=>(r.scope||'')===target.scope)
      if(!found)return {ok:false,reason:'scope_mismatch',missing:book.missing}
    }else{
      if(target.agent==='claude'||byId.length!==1)return {ok:false,reason:'scope_mismatch',missing:book.missing}
      found=byId[0]
    }
    if(target.workspace!=null&&target.workspace!==''){
      const wantWs=sanitizeWorkspace(target.workspace)||target.workspace
      if((found.workspace||'')!==target.workspace&&(found.workspace||'')!==wantWs){
        return {ok:false,reason:'workspace_mismatch',missing:book.missing}
      }
    }
    return {ok:true,target:publicRow(found)}
  }

  function renderStatus(mem,all,missing){
    const partial=formatMissing(missing)
    const fgRunning=all.filter(r=>r.state==='running')
    const waiting=all.filter(r=>r.state==='waiting')
    const bgOnly=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isConfirmedBackground(r))
    const staleBg=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isStaleBackground(r))
    const rows=dedupeRows([...waiting,...fgRunning,...bgOnly,...staleBg])
    let summaryText=bgOnly.length
      ?`已查到 ${fgRunning.length} 条前台运行中，${bgOnly.length} 条后台运行中，${waiting.length} 条等你处理。`
      :`已查到 ${fgRunning.length} 条运行中，${waiting.length} 条等你处理。`
    if(staleBg.length)summaryText+=`另有 ${staleBg.length} 条上次有后台任务，待核实。`
    const preview=[]
    let slots=3
    if(waiting.length){
      const shown=waiting.slice(0,slots)
      slots-=shown.length
      preview.push('待处理：'+shown.map(briefRow).join('、')+(waiting.length>shown.length?'…':''))
    }
    if(fgRunning.length&&slots>0){
      const shown=fgRunning.slice(0,slots)
      preview.push('运行中：'+shown.map(briefRow).join('、')+(fgRunning.length>shown.length?'…':''))
    }
    if(preview.length)summaryText+='\n'+preview.join('；')
    return cardReply(mem,'status',summaryText+partial,rows.slice(0,12))
  }

  async function readAndSummarize(mem,read,signal,input,plan,selectedRows,evidenceMap,sourceKind,{
    totalActive=0,
    totalHits=0,
    ctx=null,
    singlePageFastPath=false,
    secondarySources=null,
    unverifiedPrimaryNotice='',
    unsyncedScope='',
    bindingSuggestion=null,
    resolvedVia=null,
    userMemory=undefined,
  }={}){
    const {text,style,previous,images}=input
    const emit=ctx?.onProgress
    const data=new Map(),blockersMap=new Map(),waitingStatusMap=new Map(),watermarksMap=new Map(),reusableDossierMap=new Map()
    const picked=[]
    const maxRead=sourceKind==='brief'?6:8

    emit?.({stage:'reading',label:`正在读取 ${Math.min(selectedRows.length,maxRead)} 条相关记录…`,count:selectedRows.length})

    for(let offset=0;offset<selectedRows.length&&offset<12&&data.size<maxRead;){
      const batch=selectedRows.slice(offset,offset+Math.min(maxRead-data.size,12-offset))
      offset+=batch.length
      picked.push(...batch)
      await pool(batch,2,async r=>{
        try{
          signal.throwIfAborted()
          const id=key(r)
          let blockerSnapshot,refreshed
          if(singlePageFastPath){
            // Confirmed primary binding: STRICTLY 1 history fetch + live blockers()!
            const [bs,page]=await Promise.all([
              read.blockers?read.blockers(r.agent,r.id,{scope:r.scope,state:r.state}).catch(()=>null):Promise.resolve(null),
              read.history(r.agent,r.id,undefined,36),
            ])
            blockerSnapshot=bs
            const msgs=keepRecent(transcript(r,page,false),8)
            const bsState=buildBlockerState(r,page,blockerSnapshot)
            refreshed={messages:msgs,blockers:bsState.blockers,waitingDetailStatus:bsState.waitingDetailStatus,newestPage:page}
          }else{
            const [bs,rf]=await Promise.all([
              read.blockers?read.blockers(r.agent,r.id,{scope:r.scope,state:r.state}).catch(()=>null):Promise.resolve(null),
              mem.library.refreshWithBlockers(read,r,null).catch(()=>null),
            ])
            blockerSnapshot=bs
            refreshed=rf
          }
          if(!refreshed)return
          const {blockers,waitingDetailStatus}=blockerSnapshot&&!singlePageFastPath
            ?buildBlockerState(r,refreshed.newestPage,blockerSnapshot)
            :refreshed
          const turns=refreshed.messages
          const match=evidenceMap?.get(id)
          if(match){
            let excerpt=null
            if(match.chunkEvidence){
              excerpt=await fetchLiveChunkEvidence(read,r,match.chunkEvidence,signal)
            }else if(match.block){
              excerpt=await mem.passages.evidence(read,r,match.topic,match.block,signal)
            }
            if(!excerpt&&!match.chunkEvidence)return
            if(excerpt)match.excerpt=excerpt
          }
          if(turns.length||match?.excerpt||blockers.length||r.state==='waiting'){
            data.set(id,turns)
            blockersMap.set(id,blockers)
            if(waitingDetailStatus)waitingStatusMap.set(id,waitingDetailStatus)
            const newestMsg=turns[turns.length-1]
            const wm=computeSourceWatermark(r,newestMsg?messageFingerprint(newestMsg):'')
            watermarksMap.set(id,wm)
            if(v3?.store&&!v3.store.isClosed()&&ctx?.appKey){
              const dossier=v3.store.getDeviceDossier(ctx.appKey,id)
              if(v3.store.isTierBReusable(dossier,r,wm,blockers,Date.now())){
                reusableDossierMap.set(id,{
                  currentStage:dossier.current_stage,
                  latestMilestone:dossier.latest_milestone,
                })
              }
            }
          }
        }catch{ /* A failed read cannot authorize cached text. */ }
      })
      signal.throwIfAborted()
    }
    const rows=picked.filter(r=>data.has(key(r)))
    if(!rows.length){
      return cardReply(mem,sourceKind,'找到了相关会话，但没有读到最近的对话正文。可以点开原会话核对。'+formatMissing(mem.library.book?.missing||[]),picked)
    }
    const perTurn=Math.min(1600,Math.floor(30000/rows.length/5))
    let hasUnavailableWaiting=false
    const now=Date.now()
    const sources=rows.map((r,i)=>{
      const id=key(r)
      const excerpt=evidenceMap?.get(id)?.excerpt
      const messages=keepRecent(data.get(id),5).map(m=>({...m,text:cut(m.text,perTurn)}))
      const blockers=blockersMap.get(id)||[]
      const waitingDetailStatus=waitingStatusMap.get(id)
      const reusableDossier=reusableDossierMap.get(id)
      if(r.state==='waiting'&&waitingDetailStatus==='unavailable')hasUnavailableWaiting=true
      const ageDays=r.updatedAt?Math.max(0,Math.floor((now-r.updatedAt)/86400_000)):0
      return {
        source:i+1,agent:r.agent,project:r.project,
        ...(r.workspace?{workspace:r.workspace}:{}),
        title:r.title,updated:time(r.updatedAt),state:r.state,
        ...(v3?{ageDays,isStaleResearch:isStaleResearchRow(r,now)}:{}),
        ...(isConfirmedBackground(r)?{backgroundRunning:true,backgroundState:'active'}:isStaleBackground(r)?{backgroundRunning:false,backgroundState:'stale'}:{}),
        ...(r.backgroundUpdatedAt?{backgroundUpdatedAt:time(r.backgroundUpdatedAt)}:{}),
        ...(reusableDossier?{cachedDossier:reusableDossier}:{}),
        messages,
        blockers,
        ...(waitingDetailStatus?{waitingDetailStatus}:{}),
        ...(excerpt&&!messages.some(m=>m.text.includes(excerpt.text))?{topicEvidence:excerpt}:{}),
      }
    })

    emit?.({stage:'summarizing',label:'正在整理回复…',matchedTitle:rows[0]?.title})

    // Capture a lease BEFORE the external model call so any /memory/clear or device revocation
    // occurring mid-flight fences the optional Tier-B write cleanly to 0 committed rows.
    const ownedDossierLease=!ctx?.lease&&v3?.store&&!v3.store.isClosed()&&ctx?.appKey
      ?v3.store.acquireLease({appKey:ctx.appKey,kind:'request'})
      :null

    let reply
    try{
      reply=await safeFlash({
        text:text||(sourceKind==='brief'?'请概览当前活跃线程的进展':'请总结进展'),
        style,
        previous,
        ...(userMemory?{userMemory}:{}),
        asOf:time(Date.now()),
        sources,
        ...(images?.length?{imageObservation:bounded(plan?.visual,1200)}:{})
      },signal,'summarize')
    }catch(err){
      ownedDossierLease?.release?.()
      if(err?.code==='dsh_missing')throw err
      const excerpt=sources.flatMap(s=>{
        const last=s.messages.findLast(m=>m.role==='assistant')
        return last?['['+s.source+'] '+last.text.slice(0,220)]:[]
      })
      reply=excerpt.length?'总结暂不可用。最近的回复摘录如下。\n'+excerpt.join('\n'):'暂未读到助手回复。'
    }

    // Parse & strip optional end-anchored <dossier_meta> (per-device Tier B lazy piggyback ONLY)
    try{
      if(v3?.store&&!v3.store.isClosed()){
        const extracted=extractDossierMeta(reply)
        reply=extracted.cleanReply||reply
        if(extracted.meta&&rows.length>0&&ctx?.appKey){
          const primaryRow=rows[0]
          const primaryKey=key(primaryRow)
          const wm=watermarksMap.get(primaryKey)||computeSourceWatermark(primaryRow,'')
          const lease=ctx?.lease||ownedDossierLease
          if(lease){
            try{
              v3.store.commitWithLease(
                lease,
                {isDisabled:v3.isDisabled,getActiveAppKeys:v3.getActiveAppKeys},
                ()=>{
                  v3.store.upsertThreadRow(primaryRow)
                  v3.store.upsertDeviceDossier(ctx.appKey,primaryKey,{
                    currentStage:extracted.meta.currentStage,
                    latestMilestone:extracted.meta.latestMilestone,
                    llmDigestWatermark:wm,
                    terms:extracted.meta.terms,
                    projectNorm:normal(primaryRow.project||''),
                    now:Date.now(),
                  })
                },
              )
            }catch{ /* Never fail user reply on optional Tier B cache write. */ }
          }
        }
      }
    }finally{
      ownedDossierLease?.release?.()
    }

    if(hasUnavailableWaiting&&!reply.includes(WAITING_DETAIL_UNAVAILABLE_TEXT)){
      reply+='\n'+WAITING_DETAIL_UNAVAILABLE_TEXT
    }
    if(unverifiedPrimaryNotice&&!reply.includes(unverifiedPrimaryNotice)){
      reply+='\n'+unverifiedPrimaryNotice
    }
    if(sourceKind==='brief'){
      if(totalActive>6){
        const remaining=Math.max(0,totalActive-rows.length)
        reply+=`\n已概览 ${rows.length} 条，另有 ${remaining} 条未展开。`
      }
    }else{
      if(rows.length<picked.length)reply+='\n另有 '+(picked.length-rows.length)+' 条相关会话未读到正文。'
      if(totalHits>picked.length)reply+='\n找到 '+totalHits+' 条相关会话，本次核对了其中 '+rows.length+' 条。'
    }

    const baseCard=cardReply(mem,sourceKind,reply+formatMissing(mem.library.book?.missing||[]),rows)
    if(resolvedVia==='confirmed_binding'&&baseCard.sources.length){
      baseCard.sources[0]={...baseCard.sources[0],bindingRole:'primary',verified:true}
    }
    emit?.({stage:'done',label:'已完成',count:rows.length,matchedTitle:rows[0]?.title})
    return {
      ...baseCard,
      ...(secondarySources?.length?{secondarySources}:{}),
      ...(unverifiedPrimaryNotice?{unverifiedPrimaryNotice,verificationStatus:'unverified_primary_only_old_research'}:{}),
      ...(unsyncedScope?{unsyncedScope}:{}),
      ...(bindingSuggestion?{bindingSuggestion}:{}),
      ...(resolvedVia?{resolvedVia}:{}),
    }
  }

  async function run(input,read,sid,signal,ctx=null){
    const mem=getSession(sid,ctx?.appKey||null)
    const lib=mem.library
    const emit=ctx?.onProgress
    const hasV3=Boolean(v3?.store&&!v3.store.isClosed())
    const userMemory=hasV3&&ctx?.appKey?v3.store.serializeUserMemory(ctx.appKey):undefined

    if(input.mode==='sync'){
      emit?.({stage:'indexing',label:'正在同步会话索引…'})
      const book=await lib.index(read,{fresh:hasV3})
      mem.passages.prune(book.rows)
      if(hasV3&&v3.crawler){
        v3.crawler.syncCatalogue(book,signal)
        await v3.crawler.runBackfill(read,book,signal,{maxThreads:6,maxPagesPerThread:4,yieldToForeground:false})
        emit?.({stage:'done',label:'同步完成',count:book.rows.length})
        return {
          kind:'sync',
          count:book.rows.length,
          missing:book.missing,
          indexStats:v3.store.getIndexStats(book.rows.length),
        }
      }
      await mem.passages.warm(read,book.rows,signal)
      return {kind:'sync',count:book.rows.length,missing:book.missing}
    }

    const {text='',style='',previous=[],images,openedFrom,explicitPin,pinned:legacyPinnedRaw,activeViewId,intentHint}=input
    const legacyPinned=!openedFrom&&!explicitPin?legacyPinnedRaw:undefined
    const utterance=analyzeUtterance(text)

    // 0. Root-anchored memory confirmation ("记住...") — NEVER auto-writes, NEVER hijacks "告诉 A 记住..."!
    if(hasV3&&!images?.length&&!intentHint){
      const memCapture=detectRootMemoryConfirm(text)
      if(memCapture){
        if(memCapture.sensitiveRejected){
          return {
            kind:'reply',
            reply:'为保护隐私，管家不会保存凭据、令牌或敏感路径。',
            sources:[],
            code:'memory_rejected_sensitive',
          }
        }
        return {
          kind:'reply',
          reply:`要记住这条信息吗？「${memCapture.memoryConfirm.summary}」`,
          sources:[],
          memoryConfirm:memCapture.memoryConfirm,
        }
      }
    }

    // 1. Zero-LLM local fast-path for pure status/list, "今天要我决定的事" decision inbox, or explicit status intentHint
    const fastPath=matchLocalFastPath(text,intentHint,!!images?.length)
    if(fastPath){
      if(fastPath.kind==='needs_me'){
        if(hasV3&&v3.watchHub&&ctx?.appKey){
          const radar=await v3.watchHub.buildRadarSnapshot(ctx.appKey,read,signal)
          if(signal.aborted)throw Error('cancelled')
          const midnight=new Date()
          midnight.setHours(0,0,0,0)
          const midnightMs=midnight.getTime()
          const filtered=(radar.groups.needs_me||[]).filter(item=>{
            if(fastPath.agent&&item.agent!==fastPath.agent)return false
            if(!fastPath.todayOnly)return true
            // Live pending blockers are ALWAYS included in "today" even when `at` is missing!
            if(item.isLivePending===true)return true
            return Number(item.updatedAt||0)>=midnightMs
          })
          const lines=filtered.slice(0,6).map((item,i)=>{
            const badge=NEEDS_ME_BADGE[item.needsMeCategory]||'待决定'
            return `${i+1}. [${badge}] ${cut(item.title,36)}`
          })
          const header=fastPath.todayOnly
            ?(filtered.length?`今天需要你决定的事共 ${filtered.length} 项：`:'今天暂时没有需要你决定的事项。')
            :(filtered.length?`当前需要你处理的事项共 ${filtered.length} 项：`:'当前没有需要你处理的事项。')
          const replyText=(lines.length?`${header}\n${lines.join('\n')}`:header)+formatMissing(radar.missing||[])
          const viewId=recordView(mem,'status',filtered.slice(0,12))
          return {
            kind:'reply',
            reply:replyText,
            sources:filtered.slice(0,12),
            viewId,
            radar,
            radarGroup:'needs_me',
            todayOnly:Boolean(fastPath.todayOnly),
          }
        }
        const book=await lib.index(read,{fresh:true})
        if(signal.aborted)throw Error('cancelled')
        mem.passages.prune(book.rows)
        const waiting=book.rows.filter(r=>(!fastPath.agent||r.agent===fastPath.agent)&&(r.state==='waiting'||r.state==='error'))
        const replyText=waiting.length
          ?`需要你处理的事项共 ${waiting.length} 项：`+waiting.slice(0,5).map(briefRow).join('、')
          :'当前没有需要你处理的事项。'
        return cardReply(mem,'status',replyText+formatMissing(book.missing),waiting.slice(0,12))
      }
      const book=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(book.rows)
      if(hasV3&&v3.crawler)v3.crawler.syncCatalogue(book,signal)
      const all=book.rows.filter(r=>!fastPath.agent||r.agent===fastPath.agent)
      if(fastPath.kind==='list'){
        return cardReply(mem,'list','查到 '+all.length+' 条会话。'+formatMissing(book.missing),all.slice(0,12))
      }
      return renderStatus(mem,all,book.missing)
    }

    // 1.2 Watch intent ("做完告诉我，有问题再找我") — 0-LLM, strictly read-only suggestion (0 unintended writes!)
    if(hasV3&&!images?.length&&!intentHint&&!utterance.noSend){
      const watchIntent=detectWatchIntent(text)
      if(watchIntent){
        const book=await lib.index(read,{fresh:true})
        if(signal.aborted)throw Error('cancelled')
        mem.passages.prune(book.rows)
        v3.crawler?.syncCatalogue(book,signal)
        const poolAll=book.rows.filter(r=>!utterance.explicitAgent||r.agent===utterance.explicitAgent)

        let candidates=[]
        let matchedTaskId=null
        const pinRow=explicitPin?findExactRef(explicitPin,poolAll):undefined
        if(pinRow){
          candidates=[pinRow]
        }else if(ctx?.appKey&&v3.store.getAuthority().memoryAllowed){
          const bHit=lookupConfirmedBinding(v3.store,ctx.appKey,utterance,text,utterance.explicitAgent)
          if(bHit?.primaryMatches?.length===1){
            const vc=verifyBindingAgainstBook(bHit.primaryMatches[0],book)
            if(vc.ok)candidates=[vc.row]
          }
        }
        if(!candidates.length&&activeViewId){
          const view=mem.views.get(activeViewId)
          if(view&&view.refs.length===1){
            const single=findMatchingRefStrict(view.refs[0],poolAll)
            if(single)candidates=[single]
          }
        }
        if(!candidates.length&&ctx?.appKey){
          const recent=v3.store.findRecentConfirmedTasks(ctx.appKey,{withinMs:30*60*1000,now:Date.now()})
            .filter(t=>!utterance.explicitAgent||t.agent===utterance.explicitAgent)
          if(recent.length===1){
            const ref={agent:recent[0].agent,id:recent[0].thread_id,...(recent[0].scope?{scope:recent[0].scope}:{}),...(recent[0].workspace?{workspace:recent[0].workspace}:{})}
            const verified=findMatchingRefStrict(ref,poolAll)
            if(verified){
              candidates=[verified]
              matchedTaskId=recent[0].task_id
            }
          }
        }
        if(!candidates.length&&openedFrom){
          const opened=findExactRef(openedFrom,poolAll)
          if(opened)candidates=[opened]
        }
        if(!candidates.length){
          const activeLive=poolAll.filter(r=>r.state==='running'||r.state==='waiting'||isConfirmedBackground(r))
          candidates=activeLive.slice(0,5)
        }

        const primary=candidates.length===1?candidates[0]:null
        if(primary&&!matchedTaskId&&ctx?.appKey){
          const existingTask=v3.store.findTaskByThread(ctx.appKey,primary.agent,primary.id,primary.scope||'')
          if(existingTask&&existingTask.cancelled_at_ms==null)matchedTaskId=existingTask.task_id
        }
        const replyText=primary
          ?`可以帮你盯住「${cut(primary.title,40)}」，完成后或需要你处理时通知你。请点击确认开启盯办：`
          :candidates.length>1
            ?'当前有多个候选任务，请选择要盯办哪一条：'
            :'当前没有可自动关联的运行中任务，请先指定要盯办的会话。'
        const card=cardReply(mem,'read',replyText+formatMissing(book.missing),candidates)
        return {
          ...card,
          watchSuggestion:{
            target:primary?publicRow(primary):null,
            candidates:candidates.map(publicRow),
            triggers:watchIntent.triggers,
            note:cut(text.trim(),120),
            ...(matchedTaskId?{taskId:matchedTaskId}:{}),
          },
        }
      }
    }

    const positiveReadFastLane=hasV3&&isStrictPositiveReadIntent(text,utterance,{
      hasImages:!!images?.length,
      hasIntentHint:!!intentHint,
      hasExplicitPin:!!explicitPin,
      hasLegacyPin:!!legacyPinned,
    })

    // 1.5 Fast Path 0 — Confirmed Primary-Thread Binding (per-app_key, 0 plan LLM, 1 history fetch!)
    if(positiveReadFastLane&&ctx?.appKey&&v3.store.getAuthority().memoryAllowed){
      const bindingHit=lookupConfirmedBinding(v3.store,ctx.appKey,utterance,text,utterance.explicitAgent)
      if(bindingHit){
        const book=await lib.index(read,{fresh:true})
        if(signal.aborted)throw Error('cancelled')
        mem.passages.prune(book.rows)
        v3.crawler?.syncCatalogue(book,signal)
        emit?.({stage:'searching',label:`已检索 ${book.rows.length} 条线程`,count:book.rows.length})

        // Duplicate primary bindings -> disambiguate with 0 history reads & 0 LLM calls!
        // A temporarily offline or unverifiable competing provider MUST remain viable and NEVER
        // cause auto-selection of the remaining online provider!
        if(bindingHit.primaryMatches.length>1){
          const live=[]
          const transient=[]
          const invalid=[]
          for(const b of bindingHit.primaryMatches){
            const check=verifyBindingAgainstBook(b,book)
            if(check.ok)live.push({binding:b,row:check.row})
            else if(check.transient)transient.push({binding:b,reason:check.reason})
            else invalid.push({binding:b,reason:check.reason})
          }
          const viableCount=live.length+transient.length
          if(viableCount>1){
            const orderedLiveRows=dedupeRows(live.map(x=>x.row)).sort((a,b)=>b.updatedAt-a.updatedAt)
            const allViableSummaries=[
              ...live.map(x=>({
                bindingId:x.binding.binding_id,
                alias:x.binding.alias_display,
                project:x.binding.project_display||x.row.project||'',
                agent:x.row.agent,
                id:x.row.id,
                threadId:x.row.id,
                ...(x.row.scope?{scope:x.row.scope}:{}),
                ...(x.row.workspace?{workspace:x.row.workspace}:{}),
                title:x.row.title,
                status:'online',
                available:true,
              })),
              ...transient.map(x=>({
                bindingId:x.binding.binding_id,
                alias:x.binding.alias_display,
                project:x.binding.project_display||'',
                agent:x.binding.agent,
                id:x.binding.thread_id,
                threadId:x.binding.thread_id,
                ...(x.binding.scope?{scope:x.binding.scope}:{}),
                ...(x.binding.workspace?{workspace:x.binding.workspace}:{}),
                status:x.reason==='directory_unverifiable'?'unverifiable':'offline',
                reason:x.reason||'provider_unavailable',
                available:false,
                unavailableReason:x.reason||'provider_unavailable',
              })),
            ]
            const candidateDesc=allViableSummaries.map(c=>{
              const label=agentLabel[c.agent]||c.agent
              const proj=c.project?`${c.project}（${label}）`:label
              return c.available?`${proj}（在线）`:`${proj}（暂时离线/暂不可核实）`
            })
            const replyText=transient.length
              ?`别名「${bindingHit.alias}」对应多个主线程（${candidateDesc.join('、')}），其中部分来源暂时离线或未完整同步，未自动切换，请明确指定项目后再查：`
              :`别名「${bindingHit.alias}」对应多个主线程，请明确选择要查看哪一条：`
            const disambig=cardReply(mem,'disambiguate',replyText,orderedLiveRows)
            emit?.({stage:'done',label:'需要选择目标',count:viableCount})
            return {...disambig,code:'ambiguous_alias',ambiguousCandidates:allViableSummaries}
          }
          if(viableCount===0){
            return {
              kind:'reply',
              reply:`别名「${bindingHit.alias}」绑定的主线程均无法在当前列表中核实，未读取正文。`,
              sources:[],
              code:'ambiguous_alias',
            }
          }
          if(live.length===0&&transient.length===1){
            const onlyTransient=transient[0]
            return {
              kind:'reply',
              reply:`已绑定的主线程「${onlyTransient.binding.alias_display}」所在来源（${agentLabel[onlyTransient.binding.agent]||onlyTransient.binding.agent}）当前离线或目录未完整同步，未读取正文，原绑定已保留。`,
              sources:[],
              bindingRefusal:{
                bindingId:onlyTransient.binding.binding_id,
                alias:onlyTransient.binding.alias_display,
                reason:onlyTransient.reason||'provider_unavailable',
                transient:true,
              },
            }
          }
          // Exactly 1 live primary survived AND 0 transient competing primaries (all others verified truly missing/mismatched).
          bindingHit.primaryMatches=[live[0].binding]
        }

        const primaryBinding=bindingHit.primaryMatches[0]
        const check=verifyBindingAgainstBook(primaryBinding,book)
        if(!check.ok){
          if(check.transient){
            // Transient offline/unverifiable provider MUST NOT poison stale_reason!
            const reason=check.reason||'provider_unavailable'
            const stateDesc=reason==='directory_unverifiable'?'目录暂未完整同步':'当前离线'
            return {
              kind:'reply',
              reply:`已绑定的主线程「${primaryBinding.alias_display}」所在来源（${agentLabel[primaryBinding.agent]||primaryBinding.agent}）${stateDesc}，未读取正文，原绑定已保留。`,
              sources:[],
              bindingRefusal:{
                bindingId:primaryBinding.binding_id,
                alias:primaryBinding.alias_display,
                reason,
                transient:true,
              },
            }
          }
          v3.store.markBindingStale(ctx.appKey,primaryBinding.binding_id,check.reason)
          return {
            kind:'reply',
            reply:`已绑定的主线程「${primaryBinding.alias_display}」校验未通过（${check.reason}），未读取正文。可重新检索或更新绑定。`,
            sources:[],
            bindingRefusal:{
              bindingId:primaryBinding.binding_id,
              alias:primaryBinding.alias_display,
              reason:check.reason,
              transient:false,
            },
          }
        }

        // Verified primary! Update last_verified_ms, 1 live history fetch + live blockers(), separate secondarySources!
        v3.store.touchBindingVerified(ctx.appKey,primaryBinding.binding_id)
        const verifiedRow=check.row
        const primaryKey=key(verifiedRow)
        emit?.({stage:'matched',label:`命中已确认主线程「${cut(verifiedRow.title,28)}」`,matchedTitle:verifiedRow.title})

        const secondaryRows=[]
        const seenSecondary=new Set([primaryKey])
        for(const sb of bindingHit.secondaryBindings){
          const sc=verifyBindingAgainstBook(sb,book)
          if(sc.ok&&!seenSecondary.has(key(sc.row))){
            seenSecondary.add(key(sc.row))
            secondaryRows.push({...publicRow(sc.row),bindingRole:'secondary'})
          }
        }
        // Also collect related unconfirmed secondary peers (metadata-only, 0 body fetches!).
        const peerRecall=hybridRecall({
          store:v3.store,
          book,
          query:primaryBinding.alias_display,
          rawText:text,
          extraTerms:primaryBinding.project_display?[primaryBinding.project_display]:[],
          agent:'',
          excludedKeys:seenSecondary,
          allowLlmConcepts:true,
          appKey:ctx?.appKey||null,
        })
        for(const peer of peerRecall.hits){
          if(secondaryRows.length>=4)break
          const pk=key(peer)
          if(seenSecondary.has(pk))continue
          seenSecondary.add(pk)
          secondaryRows.push({...publicRow(peer),bindingRole:'secondary'})
        }

        return readAndSummarize(
          mem,
          read,
          signal,
          input,
          {kind:'read',query:primaryBinding.alias_display,agent:verifiedRow.agent,follow:false},
          [verifiedRow],
          null,
          'read',
          {
            totalHits:1,
            ctx,
            singlePageFastPath:true,
            secondarySources:secondaryRows,
            resolvedVia:'confirmed_binding',
            userMemory,
          },
        )
      }

      // 1.6 Strict positive-intent 1-Call Fast-Lane for strong L1+L2 SQLite hits (skips plan!)
      const fastBook=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(fastBook.rows)
      emit?.({stage:'searching',label:`已检索 ${fastBook.rows.length} 条线程`,count:fastBook.rows.length})
      if(v3.crawler){
        await v3.crawler.ingestDirtyPeers(read,fastBook,signal,{maxThreads:2,budgetMs:1200})
      }
      const fastTopic=parts(text).join(' ')||strip(text).trim()
      if(normal(fastTopic).length>=2){
        const l1l2=hybridRecall({
          store:v3.store,
          book:fastBook,
          query:fastTopic,
          rawText:text,
          agent:utterance.explicitAgent,
          excludedKeys:new Set(),
          allowLlmConcepts:true,
          appKey:ctx?.appKey||null,
        })
        if(l1l2.strongHit&&!l1l2.needsL3Expansion){
          const evidenceMap=new Map()
          for(const [k,ev] of l1l2.chunkEvidence)evidenceMap.set(k,{chunkEvidence:ev})
          const unsyncedScope=v3.crawler?v3.crawler.getUnsyncedScope(fastBook):''
          const suggestedAlias=suggestAliasFromTopic(fastTopic,text)
          const bindingSuggestion=suggestedAlias&&l1l2.hits.length
            ?{alias:suggestedAlias,project:l1l2.hits[0].project||'',candidates:l1l2.hits.slice(0,3).map(publicRow)}
            :null
          emit?.({stage:'matched',label:`命中「${cut(l1l2.hits[0].title,28)}」`,matchedTitle:l1l2.hits[0].title,count:l1l2.hits.length})
          return readAndSummarize(
            mem,
            read,
            signal,
            input,
            {kind:'read',query:fastTopic,agent:utterance.explicitAgent,follow:false},
            l1l2.hits,
            evidenceMap,
            'read',
            {
              totalHits:l1l2.hits.length,
              ctx,
              unsyncedScope,
              bindingSuggestion,
              resolvedVia:'fast_lane_l1_l2',
              userMemory,
            },
          )
        }
      }
    }

    // 2. Explicit intentHint for brief or read bypasses planner LLM
    let plan,book
    if(intentHint?.kind==='brief'){
      book=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      plan={kind:'brief',agent:agents.includes(intentHint.agent)?intentHint.agent:''}
    }else if(intentHint?.kind==='read'&&intentHint.target){
      book=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      plan={kind:'read',query:'',agent:intentHint.target.agent,follow:false}
    }else{
      const task=safeFlash({
        text,style,previous,
        ...(userMemory?{userMemory}:{}),
        ...(hasV3?{plannerGuards:{newDeliverableIsNotFollowUp:true,stopOnlyExactMatchedTask:true}}:{}),
        selected:!!(explicitPin||legacyPinned),
      },signal,'plan',images).catch(e=>{
        if(images?.length||e?.code==='dsh_missing')throw e
        if(progress.test(text)&&!send.test(text))return {kind:'read',query:strip(text)}
        throw e
      })
      ;[plan,book]=await Promise.all([task,lib.index(read)])
      if(signal.aborted)throw Error('cancelled')
    }

    if(hasV3&&v3.crawler){
      v3.crawler.syncCatalogue(book,signal)
    }

    let kind=plan.kind
    if(utterance.noSend&&kind==='draft'){
      kind=/(状态|在跑|运行|待处理)/.test(text)?'status':'read'
    }
    if(!images?.length&&progress.test(text)&&!send.test(text)&&kind!=='status'&&kind!=='list'&&kind!=='brief'&&(kind!=='reply'||parts(text).length)){
      kind='read'
    }
    if(kind==='reply'){
      return plainReply(bounded(plan.reply,2000)||'可以再说具体一点吗？')
    }

    mem.passages.prune(book.rows)
    const agent=utterance.explicitAgent||(agents.includes(plan.agent)?plan.agent:'')
    const query=bounded(plan.query)
    const planQueryTerms=Array.isArray(plan.queryTerms)
      ?plan.queryTerms.filter(v=>typeof v==='string'&&v.trim().length>=2).map(v=>v.trim().slice(0,40)).slice(0,6)
      :[]
    let all=book.rows.filter(r=>!agent||r.agent===agent)
    let partial=formatMissing(book.missing)

    // 3. Status & unfiltered list
    if(kind==='status'||(kind==='list'&&!query&&!utterance.targetPhrase)){
      if(kind==='list')return cardReply(mem,'list','查到 '+all.length+' 条会话。'+partial,all.slice(0,12))
      return renderStatus(mem,all,book.missing)
    }

    // 4. Cross-thread brief (caps at 6 threads, appends overflow count when > 6)
    if(kind==='brief'){
      const fgRunning=all.filter(r=>r.state==='running')
      const waiting=all.filter(r=>r.state==='waiting')
      const bgOnly=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isConfirmedBackground(r))
      const staleBg=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isStaleBackground(r))
      const activeRows=dedupeRows([...waiting,...fgRunning,...bgOnly,...staleBg])
      const briefPool=activeRows.length?activeRows:all
      if(!briefPool.length)return cardReply(mem,'brief','当前没有可概览的会话。'+partial,[])
      return readAndSummarize(mem,read,signal,input,plan,briefPool.slice(0,6),null,'brief',{totalActive:briefPool.length,ctx,userMemory})
    }

    // 5. Direct intentHint read target
    if(intentHint?.kind==='read'&&intentHint.target){
      let found=findExactRef(intentHint.target,book.rows)
      if(!found){
        book=await lib.index(read,{fresh:true})
        if(signal.aborted)throw Error('cancelled')
        mem.passages.prune(book.rows)
        found=findExactRef(intentHint.target,book.rows)
      }
      if(!found)return plainReply('指定的会话已不在当前网关列表，请重新选择。'+formatMissing(book.missing))
      return readAndSummarize(mem,read,signal,input,plan,[found],null,'read',{totalHits:1,ctx,userMemory})
    }

    // 6. Resolve explicitPin, legacyPinned, openedFrom
    let explicitPinRow=explicitPin?findExactRef(explicitPin,book.rows):undefined
    if(explicitPin&&!explicitPinRow){
      book=await lib.index(read,{fresh:true})
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(book.rows)
      all=book.rows.filter(r=>!agent||r.agent===agent)
      partial=formatMissing(book.missing)
      explicitPinRow=findExactRef(explicitPin,book.rows)
      if(!explicitPinRow)return plainReply('手动指定的会话已不在当前网关列表，请重新选择。'+partial)
    }

    let legacyPinnedRow=legacyPinned?findExactRef(legacyPinned,book.rows):undefined
    if(legacyPinned&&!legacyPinnedRow){
      book=await lib.index(read,{fresh:true})
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(book.rows)
      all=book.rows.filter(r=>!agent||r.agent===agent)
      partial=formatMissing(book.missing)
      legacyPinnedRow=findExactRef(legacyPinned,book.rows)
      if(!legacyPinnedRow&&(!agent||legacyPinned.agent===agent)){
        return plainReply('指定的会话已不在当前网关列表，请重新选择。'+partial)
      }
    }
    const excludedKeys=utterance.excludedTerms.length?matchExcludedKeys(book.rows,utterance.excludedTerms):new Set()
    const permitted=r=>r&&!excludedKeys.has(key(r))
    if(!permitted(explicitPinRow))explicitPinRow=undefined
    const activeLegacyPin=permitted(legacyPinnedRow)&&(!agent||legacyPinnedRow.agent===agent)?legacyPinnedRow:undefined
    const poolRows=all.filter(permitted)
    const openedRow=openedFrom?findExactRef(openedFrom,poolRows):undefined

    let resolved=null

    // 6A. Ordinal resolution against server-minted viewId
    if(utterance.ordinal!==null){
      const view=activeViewId?mem.views.get(activeViewId):undefined
      if(!view){
        return plainReply('当前列表视图已失效或不属于本会话，请重新查询后再按序号选择。')
      }
      const idx=utterance.ordinal>0?utterance.ordinal-1:view.refs.length+utterance.ordinal
      if(idx<0||idx>=view.refs.length){
        return plainReply(`序号超出当前列表范围（共 ${view.refs.length} 条），请重新确认。`)
      }
      const ref=view.refs[idx]
      const freshBook=await lib.index(read,{fresh:true})
      if(signal.aborted)throw Error('cancelled')
      book=freshBook
      mem.passages.prune(book.rows)
      partial=formatMissing(book.missing)
      const freshFound=findMatchingRefStrict(ref,book.rows)
      if(!freshFound){
        return plainReply(`第 ${idx+1} 条对应的会话已失效或不在当前列表，请重新查询后再选。`+partial)
      }
      if(excludedKeys.has(key(freshFound))||ordinalConflicts(utterance,freshFound,book.rows)){
        return plainReply('序号与指定目标不一致，请核对列表后重新指定会话。')
      }
      const pin=explicitPin||legacyPinned
      const freshPin=pin?findExactRef(pin,book.rows):undefined
      if(pin&&!freshPin)return plainReply('指定的会话已失效，请重新选择。')
      if(permitted(freshPin)&&key(freshPin)!==key(freshFound)){
        resolved={candidates:[freshFound,freshPin],matchReason:'conflict',conflict:'pin_vs_ordinal',freshVerified:true}
      }else{
        resolved={candidates:[freshFound],matchReason:'verified_ordinal',conflict:null,freshVerified:true}
      }
    }

    // 6B. Explicit deictics
    if(!resolved&&utterance.deictic){
      if(utterance.deictic==='opened'){
        const base=openedRow||activeLegacyPin
        if(!base){
          return plainReply('当前未关联来源会话，请先指定目标会话名称。')
        }
        if(explicitPinRow&&key(explicitPinRow)!==key(base)){
          resolved={candidates:[base,explicitPinRow],matchReason:'conflict',conflict:'pin_vs_deictic'}
        }else{
          resolved={candidates:[base],matchReason:'explicit_deictic',conflict:null}
        }
      }else if(utterance.deictic==='recent'){
        const view=activeViewId?mem.views.get(activeViewId):undefined
        let singleViewRow
        if(view&&view.refs.length===1){
          singleViewRow=findMatchingRefStrict(view.refs[0],book.rows)
        }
        if(openedFrom?.fresh===true&&openedRow){
          if(explicitPinRow&&key(explicitPinRow)!==key(openedRow)){
            resolved={candidates:[openedRow,explicitPinRow],matchReason:'conflict',conflict:'pin_vs_deictic'}
          }else{
            resolved={candidates:[openedRow],matchReason:'explicit_deictic',conflict:null}
          }
        }else if(openedFrom?.fresh===false&&singleViewRow){
          if(explicitPinRow&&key(explicitPinRow)!==key(singleViewRow)){
            resolved={candidates:[singleViewRow,explicitPinRow],matchReason:'conflict',conflict:'pin_vs_deictic'}
          }else{
            resolved={candidates:[singleViewRow],matchReason:'explicit_deictic',conflict:null}
          }
        }else if(singleViewRow&&openedRow&&key(singleViewRow)!==key(openedRow)){
          resolved={candidates:[singleViewRow,openedRow],matchReason:'conflict',conflict:'deictic_ambiguous'}
        }else if(singleViewRow){
          resolved={candidates:[singleViewRow],matchReason:'explicit_deictic',conflict:null}
        }else if(openedRow){
          resolved={candidates:[openedRow],matchReason:'explicit_deictic',conflict:null}
        }else{
          return plainReply('无法确定「这条」所指的会话，请先指定目标或重新查询列表。')
        }
      }
    }

    // 6C. Ambiguous bare pronoun
    if(!resolved&&utterance.barePronoun){
      if(explicitPinRow&&(!agent||explicitPinRow.agent===agent)){
        resolved={candidates:[explicitPinRow],matchReason:'explicit_pin',conflict:null}
      }else{
        const view=activeViewId?mem.views.get(activeViewId):undefined
        const viewRows=view?view.refs.map(ref=>findMatchingRefStrict(ref,poolRows)).filter(Boolean):[]
        const singleFocus=mem.focus.length===1?poolRows.find(r=>key(r)===mem.focus[0]):undefined
        if(kind==='read'){
          if(viewRows.length===1){
            resolved={candidates:viewRows,matchReason:'follow',conflict:null}
          }else if(singleFocus&&!viewRows.length){
            resolved={candidates:[singleFocus],matchReason:'follow',conflict:null}
          }else if(previous.length&&plan.follow===true){
            const prev=lastUserTurn(previous)
            const prevHits=prev?rankNames(poolRows,prev,prev,agent):[]
            if(prevHits.length===1){
              resolved={candidates:prevHits,matchReason:'follow',conflict:null}
            }
          }
          if(!resolved){
            const opts=viewRows.length?viewRows:poolRows.slice(0,8)
            return cardReply(mem,'disambiguate','不太确定「它」指哪条会话，请先指定名称或按序号选择。',opts)
          }
        }else{
          const opts=dedupeRows([...viewRows,...(openedRow?[openedRow]:[])]).slice(0,8)
          resolved={candidates:opts.length?opts:poolRows.slice(0,8),matchReason:'bare_pronoun',conflict:null}
        }
      }
    }

    // 6D. Explicit named target lookup
    if(!resolved){
      const hasNamedQuery=!!(utterance.targetPhrase||(query&&normal(query).length>=2))
      const namedSearch=hasNamedQuery
        ?rankNamesDetailed(poolRows,utterance.targetPhrase||query,utterance.targetPhrase||text,agent,{targetPhrase:utterance.targetPhrase})
        :{rows:[],matchReason:'none'}
      const isStrongNamed=namedSearch.matchReason==='named_exact'||namedSearch.matchReason==='exact_id_suffix'||namedSearch.matchReason==='multi_exact'

      if(namedSearch.rows.length){
        if(explicitPinRow&&!namedSearch.rows.some(r=>key(r)===key(explicitPinRow))){
          resolved={
            candidates:dedupeRows([...namedSearch.rows,explicitPinRow]),
            matchReason:'conflict',
            conflict:'pin_vs_named',
          }
        }else if(activeLegacyPin&&isStrongNamed&&!namedSearch.rows.some(r=>key(r)===key(activeLegacyPin))){
          if(kind==='draft'){
            resolved={
              candidates:dedupeRows([...namedSearch.rows,activeLegacyPin]),
              matchReason:'conflict',
              conflict:'legacy_pin_vs_named',
            }
          }else{
            resolved={candidates:namedSearch.rows,matchReason:namedSearch.matchReason,conflict:null}
          }
        }else if(activeLegacyPin&&!isStrongNamed&&!utterance.targetPhrase){
          resolved={candidates:[activeLegacyPin],matchReason:'explicit_pin',conflict:null}
        }else{
          resolved={candidates:namedSearch.rows,matchReason:namedSearch.matchReason,conflict:null}
        }
      }
    }

    const addressed=!!utterance.targetPhrase&&!utterance.barePronoun
    if(!resolved&&!addressed){
      if(explicitPinRow&&(!agent||explicitPinRow.agent===agent)){
        resolved={candidates:[explicitPinRow],matchReason:'explicit_pin',conflict:null}
      }else if(activeLegacyPin){
        resolved={candidates:[activeLegacyPin],matchReason:'explicit_pin',conflict:null}
      }
    }

    // 7. Handle DRAFT path (thread_bindings & llm_dossier concepts NEVER enter AUTO_SELECT_REASONS!)
    if(kind==='draft'){
      const message=bounded(plan.text,2001)
      if(!message||message.length>2000)return plainReply('请再说明要转达的原文。')

      const newDeliverable=isNewDeliverableIntent(text)
      const stopIntent=isStopIntent(text)
      const effectiveFollow=!newDeliverable&&plan.follow===true

      let candidates=resolved?.candidates||[]
      let matchReason=resolved?.matchReason||'none'
      let conflict=resolved?.conflict||null
      let boundTaskId=null

      // Tightened bound_task_followup (Phase 2 #198):
      // ONLY auto-select index 0 (still returning manual .bl-draft-card!) when:
      // - no exclusion/named/ordinal/deictic/explicitPin/legacyPin conflict, !openedFrom?.fresh
      // - not a new deliverable, not an unaddressed stop command, delivery_phase !== 'uncertain'
      // - AND either (a) activeViewId has 1 verified card matching bound task or confirmed primary read,
      //   OR (b) previous.length > 0 with an unambiguous confirmed task within 30 min and no multi-card activeViewId!
      const canTryBoundFollowup=hasV3&&ctx?.appKey&&!conflict&&!newDeliverable&&!stopIntent
        &&!utterance.excludedTerms.length&&utterance.ordinal===null&&!utterance.deictic
        &&!explicitPin&&!legacyPinned&&openedFrom?.fresh!==true
        &&!addressed
        &&(matchReason==='bare_pronoun'||(!AUTO_SELECT_REASONS.has(matchReason)&&(effectiveFollow||utterance.barePronoun)))

      let preFetchedFreshBook=null
      if(canTryBoundFollowup){
        const view=activeViewId?mem.views.get(activeViewId):undefined
        const hasMultiCardView=Boolean(view&&view.refs.length>1)
        const directNamedInRawText=rankNamesDetailed(poolRows,text,text,agent).matchReason==='named_exact'
        if(!hasMultiCardView&&!directNamedInRawText){
          preFetchedFreshBook=resolved?.freshVerified?book:await lib.index(read,{fresh:true})
          if(signal.aborted)throw Error('cancelled')
          mem.passages.prune(preFetchedFreshBook.rows)

          let boundCandidate=null
          const nowMs=Date.now()
          if(view&&view.refs.length===1){
            const ref=view.refs[0]
            if(!agent||ref.agent===agent){
              const taskRow=v3.store.findTaskByThread(ctx.appKey,ref.agent,ref.id,ref.scope||'')
              const taskOk=taskRow
                ?(taskRow.cancelled_at_ms==null&&taskRow.delivery_phase!=='uncertain')
                :(view.sourceKind==='read')
              if(taskOk){
                const verifiedRef=findMatchingRefStrict(ref,preFetchedFreshBook.rows)
                if(verifiedRef){
                  boundCandidate={row:verifiedRef,taskId:taskRow?.task_id||null}
                }
              }
            }
          }else if(previous.length>0){
            const recentConfirmed=v3.store.findRecentConfirmedTasks(ctx.appKey,{withinMs:30*60*1000,now:nowMs})
              .filter(t=>!agent||t.agent===agent)
            if(recentConfirmed.length===1){
              const taskRow=recentConfirmed[0]
              const ref={
                agent:taskRow.agent,
                id:taskRow.thread_id,
                ...(taskRow.scope?{scope:taskRow.scope}:{}),
                ...(taskRow.workspace?{workspace:taskRow.workspace}:{}),
              }
              const verifiedRef=findMatchingRefStrict(ref,preFetchedFreshBook.rows)
              if(verifiedRef){
                boundCandidate={row:verifiedRef,taskId:taskRow.task_id}
              }
            }
          }

          if(boundCandidate){
            candidates=[boundCandidate.row]
            matchReason='bound_task_followup'
            boundTaskId=boundCandidate.taskId
          }
        }
      }

      if(!candidates.length){
        const follow=!addressed&&previous.length&&effectiveFollow
        const focused=follow?mem.focus.map(k=>poolRows.find(r=>key(r)===k)).filter(Boolean):[]
        if(focused.length){
          candidates=focused
          matchReason='follow'
        }else{
          const draftTopic=utterance.targetPhrase||query||parts(text).join(' ')
          if(normal(draftTopic).length>=2){
            if(hasV3){
              // Never allow llm_dossier concepts in draft lookup, and NEVER auto-select index 0.
              const found=hybridRecall({
                store:v3.store,
                book,
                query:draftTopic,
                rawText:text,
                agent,
                excludedKeys,
                allowLlmConcepts:false,
                appKey:null,
              })
              candidates=found.hits
              matchReason='body_fallback'
            }
            if(!candidates.length){
              const found=await mem.passages.search(read,poolRows,draftTopic,text,signal,book.rows)
              candidates=found.hits
              matchReason=candidates.length&&found.tier2Keys?.has(key(candidates[0]))?'cjk_bigram':'body_fallback'
            }
          }
        }
        if(!candidates.length&&openedRow&&!excludedKeys.has(key(openedRow))&&!utterance.targetPhrase&&!query&&!stopIntent&&!newDeliverable){
          candidates=[openedRow]
          matchReason='opened_from_fallback'
        }
      }

      const freshBook=preFetchedFreshBook||(resolved?.freshVerified?book:await lib.index(read,{fresh:true}))
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(freshBook.rows)
      const freshExcluded=matchExcludedKeys(freshBook.rows,utterance.excludedTerms)
      const verified=candidates.map(c=>findMatchingRefStrict(c,freshBook.rows))
        .filter(r=>r&&!excludedKeys.has(key(r))&&!freshExcluded.has(key(r)))
      const hadDropped=verified.length<candidates.length

      // OpenBot planner guard: "stop only exact matched task, else stop nothing"!
      if(stopIntent&&!(!conflict&&!hadDropped&&verified.length===1&&STOP_EXACT_REASONS.has(matchReason))){
        return plainReply('未找到精确匹配的任务，未执行停止操作。请先明确指定目标会话名称或序号。')
      }

      if(!verified.length){
        return plainReply('目标会话已不在当前网关列表或未匹配到候选，请重新选择。'+formatMissing(freshBook.missing))
      }

      const autoSelect=!conflict&&!hadDropped&&verified.length===1&&AUTO_SELECT_REASONS.has(matchReason)
        &&(!utterance.explicitAgent||verified[0].agent===utterance.explicitAgent)
      return {
        kind:'draft',
        text:message,
        index:autoSelect?0:-1,
        options:verified.slice(0,8).map(publicRow),
        ...(autoSelect&&boundTaskId?{taskId:boundTaskId}:{}),
        ...(autoSelect&&matchReason==='bound_task_followup'?{resolvedVia:'bound_task_followup'}:{}),
        ...(conflict?{conflict}:{}),
        ...(images?.length?{attach:plan.attach,why:bounded(plan.why)}:{}),
      }
    }

    // 8. Handle conflict disambiguation on READ
    if(resolved?.conflict){
      return cardReply(
        mem,
        'disambiguate',
        '手动指定的会话与你提到的目标不一致，请选择要查看哪一条：',
        resolved.candidates.slice(0,8),
      )
    }

    // 9. Handle READ & filtered LIST path (V3 Deep Path L1+L2+L3 Hybrid RRF when store is present!)
    const topic=utterance.targetPhrase||query||parts(text).join(' ')
    const evidenceMap=new Map()
    let hits=[]
    let onlyStaleResearch=false
    const follow=previous.length&&plan.follow===true
    const focused=follow?mem.focus.map(k=>poolRows.find(r=>key(r)===k)).filter(Boolean):[]

    if(hasV3&&!['explicit_pin','verified_ordinal','explicit_deictic'].includes(resolved?.matchReason)){
      emit?.({stage:'searching',label:`已检索 ${book.rows.length} 条线程`,count:book.rows.length})
      if(v3.crawler){
        await v3.crawler.ingestDirtyPeers(read,book,signal,{maxThreads:2,budgetMs:1200})
      }
      const deep=hybridRecall({
        store:v3.store,
        book,
        query:topic,
        rawText:text,
        extraTerms:planQueryTerms,
        agent,
        excludedKeys,
        allowLlmConcepts:true,
        appKey:ctx?.appKey||null,
      })
      for(const [k,ev] of deep.chunkEvidence)evidenceMap.set(k,{chunkEvidence:ev})
      onlyStaleResearch=deep.onlyStaleResearch
      hits=dedupeRows([
        ...deep.hits,
        ...(resolved?.candidates||[]),
        ...(focused.length?focused:[]),
      ])
      if(!hits.length&&normal(topic).length>=2){
        const found=await mem.passages.search(read,poolRows,topic,text,signal,book.rows)
        for(const [k,blk] of found.matches)evidenceMap.set(k,{topic,block:blk})
        hits=found.hits
      }
      if(!hits.length)hits=rankNames(poolRows,topic,text,agent)
      if(!hits.length&&follow){
        const prev=lastUserTurn(previous)
        if(prev)hits=rankNames(poolRows,prev,prev,agent)
      }
      if(!hits.length&&openedRow&&!topic)hits=[openedRow]
      if(hits.length){
        onlyStaleResearch=hits.slice(0,3).every(r=>isStaleResearchRow(r))
      }
    }else if(resolved?.candidates?.length){
      hits=resolved.candidates
      if(!['explicit_pin','verified_ordinal','explicit_deictic'].includes(resolved.matchReason)&&normal(topic).length>=2){
        const found=await mem.passages.search(read,poolRows,topic,text,signal,book.rows)
        for(const [k,blk] of found.matches)evidenceMap.set(k,{topic,block:blk})
        hits=dedupeRows([...found.hits,...hits])
      }
    }else{
      const found=await mem.passages.search(read,poolRows,topic,text,signal,book.rows)
      for(const [k,blk] of found.matches)evidenceMap.set(k,{topic,block:blk})
      hits=found.hits
      if(focused.length)hits=dedupeRows([...focused,...hits])
      if(!hits.length)hits=rankNames(poolRows,topic,text,agent)
      if(!hits.length&&follow){
        const prev=lastUserTurn(previous)
        if(prev)hits=rankNames(poolRows,prev,prev,agent)
      }
      if(!hits.length&&openedRow&&!topic)hits=[openedRow]
    }

    if(!hits.length){
      return plainReply('已查找 '+poolRows.length+' 条会话的标题、项目和已索引的正文，暂未匹配。可以给我一个项目简称或指定会话。'+partial)
    }
    if(kind==='list'){
      return cardReply(mem,'list','找到 '+hits.length+' 条相关会话。'+partial,hits.slice(0,12))
    }

    let unverifiedPrimaryNotice=''
    let unsyncedScope=''
    let bindingSuggestion=null
    if(hasV3){
      unsyncedScope=v3.crawler?v3.crawler.getUnsyncedScope(book):''
      const hitKeys=new Set(hits.slice(0,3).map(key))
      const hasNewerUncheckedPeer=poolRows.some(r=>!hitKeys.has(key(r))&&!isStaleResearchRow(r))
      if(onlyStaleResearch&&(hasNewerUncheckedPeer||unsyncedScope)){
        unverifiedPrimaryNotice=buildUnverifiedPrimaryNotice(unsyncedScope)
      }
      const suggestedAlias=suggestAliasFromTopic(topic,text)
      if(suggestedAlias&&hits.length){
        bindingSuggestion={
          alias:suggestedAlias,
          project:hits[0].project||'',
          candidates:hits.slice(0,3).map(publicRow),
        }
      }
      emit?.({stage:'matched',label:`命中「${cut(hits[0].title,28)}」`,matchedTitle:hits[0].title,count:hits.length})
    }

    return readAndSummarize(mem,read,signal,input,plan,hits,evidenceMap,'read',{
      totalHits:hits.length,
      ctx,
      unverifiedPrimaryNotice,
      unsyncedScope,
      bindingSuggestion,
      resolvedVia:hasV3?(planQueryTerms.length?'deep_l3_expansion':'deep_l1_l2'):null,
      userMemory,
    })
  }

  return Object.assign(run,{
    verify,
    close(){clearInterval(cleanup);sessions.clear()},
    forget(sid){sessions.delete(sid)},
    forgetByHashes(hashes){
      const set=new Set(hashes||[])
      for(const [sid,mem] of sessions){
        if(set.has(mem.sidHash))sessions.delete(sid)
      }
    },
    forgetByAppKey(appKey){
      for(const [sid,mem] of sessions){
        if(mem.appKey===appKey)sessions.delete(sid)
      }
    },
    forgetAll(){sessions.clear()},
  })
}
