import {randomBytes} from 'node:crypto'
import {Library,key,agents,normal,pool,cut,keepRecent,sanitizeWorkspace,scrubForExternalModel,buildBlockerState,WAITING_DETAIL_UNAVAILABLE_TEXT} from './library.mjs'
import {PassageIndex,cjkBigrams} from './passages.mjs'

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
])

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

const TASK_VERB_RE=/^(?:请|帮我|麻烦|顺便|先|再|那就)?(?:让|叫|要|请|催一下|催|找)\s*(.+?)\s*(?:去|来|先|再|继续|帮我|帮忙|马上|立刻|把)(?:检查|查一下|查|改一下|修改|改|写|跑一下|跑|执行|运行|测试|修复|修|整理|总结|分析|看看|看下|看|核对|确认|重新|停止|暂停|取消|导出|生成|编译|构建|部署|同步|提交|合并|审稿|评审|发|说|问|做|处理|排查|更新|补齐|加上|删掉|删除|.*)|^(?:请|帮我|麻烦|顺便|先|再|那就)?(?:让|叫|要|请|催一下|催|找)\s*(.+?)\s*(?:检查|查一下|查|改一下|修改|改|写|跑一下|跑|执行|运行|测试|修复|修|整理|总结|分析|看看|看下|看|核对|确认|重新|停止|暂停|取消|导出|生成|编译|构建|部署|同步|提交|合并|审稿|评审|回复|发消息|做|处理|排查|更新|补齐|加上|删掉|删除)/

function analyzeUtterance(text){
  const raw=String(text||'').trim()
  const noSend=parseNegativeSend(raw)
  const explicitAgent=extractExplicitAgent(raw)

  // 1. Extract negated target clauses: e.g. "不要发给 A，转给 B" / "别发给「论文主会话」，转给 B"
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

  // 2. Clause splitting: isolate target clause from payload/task clause WITHOUT relying on plan.text!
  let targetPhrase=''
  let hasClauseSplit=false

  // Pattern A: Explicit address + comma/colon payload: "告诉 B，第一条先不改", "改发第二条：请先修图", "发给图表排版：检查第六章"
  const delimMatch=positiveText.match(/^(?:请|帮我|麻烦|顺便|先|再|改|还是)?(?:发消息给|发给|转给|改发给?|改转给?|告诉|通知|交代|回复|联系|问一下|问|向|给)\s*([^，,：:；;。.\n]{1,60}?)(?:发消息|发个消息|发一句|传话|转达|说|问)?\s*[，,：:]/)
  if(delimMatch){
    targetPhrase=delimMatch[1].trim()
    hasClauseSplit=true
  }

  // Pattern B: Causative / task verb clause: "让第一个检查第六章", "请让图表排版检查第六章", "让做xxx的那个把yyy导成表格"
  if(!targetPhrase){
    const taskMatch=positiveText.match(TASK_VERB_RE)
    if(taskMatch){
      targetPhrase=(taskMatch[1]||taskMatch[2]||'').trim()
      hasClauseSplit=true
    }
  }

  // Pattern C: "给 <target> 发消息/传话..." without comma
  if(!targetPhrase){
    const giveMatch=positiveText.match(/^(?:请|帮我|麻烦|顺便|先|再|改|还是)?(?:给|向)\s*(.+?)\s*(?:发消息|发个消息|发一句|传话|转达)/)
    if(giveMatch){
      targetPhrase=giveMatch[1].trim()
      hasClauseSplit=true
    }
  }

  // Pattern D: Simple target-at-end address: "转给 B", "改发第二条", "把xxx发给采样精度", "问一下它"
  if(!targetPhrase){
    const tailMatch=positiveText.match(/(?:发消息给|改发给?|改转给?|转给|发给|告诉|问一下|通知|催一下)\s*(?:「([^」]{1,60})」|([^，,：:；;。.\n]{1,60}))$/)
    if(tailMatch){
      targetPhrase=(tailMatch[1]||tailMatch[2]||'').trim()
      hasClauseSplit=true
    }
  }

  // Pattern E: Subject ordinal at start for read queries: "第 2 条卡在哪？", "看看第一个的进展"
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

  // 3. Parse ordinal ONLY within targetPhrase (or positiveText when no clause split AND no payload delimiter before ordinal)
  const ordinalScope=hasClauseSplit
    ? cleanTargetPhrase
    : positiveText.split(/[，,：:]/)[0]
  const ordinal=parseOrdinalFromPhrase(ordinalScope)

  // 4. Parse deictics and bare pronouns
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

// Anchored whole-utterance zero-LLM fast-path for pure status/list queries.
// Strictly rejects compound/send/brief/topic utterances.
function matchLocalFastPath(text,intentHint,hasImages){
  if(intentHint?.kind==='status'){
    return {kind:'status',agent:agents.includes(intentHint.agent)?intentHint.agent:'',filter:bounded(intentHint.filter,32)}
  }
  if(hasImages)return null
  const raw=String(text||'').trim()
  if(!raw||raw.length>48)return null
  if(/(?:顺便|另外|再把|并且|然后|接着|同时|帮我问|问一下|告诉|转给|发给|发消息|交代|通知|催一下|让.+[做去查跑改写看发]|简报|概览|总结|汇总|进展|进度|详情|为什么|卡在哪|具体|正文)/.test(raw)){
    return null
  }
  const explicitAgent=extractExplicitAgent(raw)
  let s=raw
    .replace(/[？?。.!！\s]+$/g,'')
    .replace(/[，,\s]*(?:别发|不要发|不发|不用发|别转|不要转|不发送)$/,'')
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

  // Check exact ID or >=6 char ID suffix match first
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
    // Longest contiguous match for unsegmented Chinese, excluding filler words.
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

  // Prefer exactComposite (workspace/project + title) when user disambiguated by workspace/project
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
    // Update focus cleanly: single card sets focus, otherwise clears stale earlier focus A!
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

// Only inspect the address, never the task payload or the planner's rewritten query.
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

export function createOrchestra(flash){
  const sessions=new Map()
  const cleanup=setInterval(()=>{
    for(const [id,s] of sessions)if(Date.now()-s.used>30*60e3)sessions.delete(id)
  },60000).unref()

  const getSession=sid=>{
    let mem=sessions.get(sid)
    if(!mem){
      mem={library:new Library(),passages:new PassageIndex(),focus:[],views:new Map(),latestViewId:null,used:Date.now()}
      sessions.set(sid,mem)
    }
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
    const mem=getSession(sid)
    const book=await mem.library.index(read,{fresh:true})
    if(signal.aborted)throw Error('cancelled')
    mem.passages.prune(book.rows)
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

  async function readAndSummarize(mem,read,signal,input,plan,selectedRows,evidenceMap,sourceKind,{totalActive=0,totalHits=0}={}){
    const {text,style,previous,images}=input
    const data=new Map(),blockersMap=new Map(),waitingStatusMap=new Map()
    const picked=[]
    const maxRead=sourceKind==='brief'?6:8
    for(let offset=0;offset<selectedRows.length&&offset<12&&data.size<maxRead;){
      const batch=selectedRows.slice(offset,offset+Math.min(maxRead-data.size,12-offset))
      offset+=batch.length
      picked.push(...batch)
      await pool(batch,2,async r=>{
        try{
          signal.throwIfAborted()
          const id=key(r)
          const [blockerSnapshot,refreshed]=await Promise.all([
            read.blockers?read.blockers(r.agent,r.id,{scope:r.scope,state:r.state}).catch(()=>null):Promise.resolve(null),
            mem.library.refreshWithBlockers(read,r,null).catch(()=>null),
          ])
          if(!refreshed)return
          const {blockers,waitingDetailStatus}=blockerSnapshot
            ?buildBlockerState(r,refreshed.newestPage,blockerSnapshot)
            :refreshed
          const turns=refreshed.messages
          const match=evidenceMap?.get(id)
          if(match){
            const excerpt=await mem.passages.evidence(read,r,match.topic,match.block,signal)
            if(!excerpt)return
            match.excerpt=excerpt
          }
          if(turns.length||match?.excerpt||blockers.length||r.state==='waiting'){
            data.set(id,turns)
            blockersMap.set(id,blockers)
            if(waitingDetailStatus)waitingStatusMap.set(id,waitingDetailStatus)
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
    const sources=rows.map((r,i)=>{
      const id=key(r)
      const excerpt=evidenceMap?.get(id)?.excerpt
      const messages=keepRecent(data.get(id),5).map(m=>({...m,text:cut(m.text,perTurn)}))
      const blockers=blockersMap.get(id)||[]
      const waitingDetailStatus=waitingStatusMap.get(id)
      if(r.state==='waiting'&&waitingDetailStatus==='unavailable')hasUnavailableWaiting=true
      return {
        source:i+1,agent:r.agent,project:r.project,
        ...(r.workspace?{workspace:r.workspace}:{}),
        title:r.title,updated:time(r.updatedAt),state:r.state,
        ...(isConfirmedBackground(r)?{backgroundRunning:true,backgroundState:'active'}:isStaleBackground(r)?{backgroundRunning:false,backgroundState:'stale'}:{}),
        ...(r.backgroundUpdatedAt?{backgroundUpdatedAt:time(r.backgroundUpdatedAt)}:{}),
        messages,
        blockers,
        ...(waitingDetailStatus?{waitingDetailStatus}:{}),
        ...(excerpt&&!messages.some(m=>m.text.includes(excerpt.text))?{topicEvidence:excerpt}:{}),
      }
    })
    let reply
    try{
      reply=await safeFlash({
        text:text||(sourceKind==='brief'?'请概览当前活跃线程的进展':'请总结进展'),
        style,
        previous,
        asOf:time(Date.now()),
        sources,
        ...(images?.length?{imageObservation:bounded(plan?.visual,1200)}:{})
      },signal,'summarize')
    }catch(err){
      // Propagate dsh_missing when summarize is required for brief/read and DSH isn't installed
      if(err?.code==='dsh_missing')throw err
      const excerpt=sources.flatMap(s=>{
        const last=s.messages.findLast(m=>m.role==='assistant')
        return last?['['+s.source+'] '+last.text.slice(0,220)]:[]
      })
      reply=excerpt.length?'总结暂不可用。最近的回复摘录如下。\n'+excerpt.join('\n'):'暂未读到助手回复。'
    }
    if(hasUnavailableWaiting&&!reply.includes(WAITING_DETAIL_UNAVAILABLE_TEXT)){
      reply+='\n'+WAITING_DETAIL_UNAVAILABLE_TEXT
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
    return cardReply(mem,sourceKind,reply+formatMissing(mem.library.book?.missing||[]),rows)
  }

  async function run(input,read,sid,signal){
    const mem=getSession(sid)
    const lib=mem.library
    if(input.mode==='sync'){
      const book=await lib.index(read)
      mem.passages.prune(book.rows)
      await mem.passages.warm(read,book.rows,signal)
      return {kind:'sync',count:book.rows.length,missing:book.missing}
    }

    const {text='',style='',previous=[],images,openedFrom,explicitPin,pinned:legacyPinnedRaw,activeViewId,intentHint}=input
    const legacyPinned=!openedFrom&&!explicitPin?legacyPinnedRaw:undefined
    const utterance=analyzeUtterance(text)

    // 1. Zero-LLM local fast-path for pure status/list or explicit status intentHint
    const fastPath=matchLocalFastPath(text,intentHint,!!images?.length)
    if(fastPath){
      const book=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(book.rows)
      const all=book.rows.filter(r=>!fastPath.agent||r.agent===fastPath.agent)
      if(fastPath.kind==='list'){
        return cardReply(mem,'list','查到 '+all.length+' 条会话。'+formatMissing(book.missing),all.slice(0,12))
      }
      return renderStatus(mem,all,book.missing)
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
      const task=safeFlash({text,style,previous,selected:!!(explicitPin||legacyPinned)},signal,'plan',images).catch(e=>{
        if(images?.length||e?.code==='dsh_missing')throw e
        if(progress.test(text)&&!send.test(text))return {kind:'read',query:strip(text)}
        throw e
      })
      ;[plan,book]=await Promise.all([task,lib.index(read)])
      if(signal.aborted)throw Error('cancelled')
    }

    let kind=plan.kind
    // Guard: explicit negative send ("只查状态，别发") MUST NEVER produce draft!
    if(utterance.noSend&&kind==='draft'){
      kind=/(状态|在跑|运行|待处理)/.test(text)?'status':'read'
    }
    // Exclude brief/status/list from progress.test hijack
    if(!images?.length&&progress.test(text)&&!send.test(text)&&kind!=='status'&&kind!=='list'&&kind!=='brief'&&(kind!=='reply'||parts(text).length)){
      kind='read'
    }
    // Casual cardless reply preserves activeViewId / mem.views untouched!
    if(kind==='reply'){
      return plainReply(bounded(plan.reply,2000)||'可以再说具体一点吗？')
    }

    mem.passages.prune(book.rows)
    const agent=utterance.explicitAgent||(agents.includes(plan.agent)?plan.agent:'')
    const query=bounded(plan.query)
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
      return readAndSummarize(mem,read,signal,input,plan,briefPool.slice(0,6),null,'brief',{totalActive:briefPool.length})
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
      return readAndSummarize(mem,read,signal,input,plan,[found],null,'read',{totalHits:1})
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

    // Deterministic target resolution
    let resolved=null // { candidates, matchReason, conflict, hardStopReply?, disambiguateReply?, freshVerified? }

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
      // ALWAYS verify ordinal ref against a FRESH catalog!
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

    // 6B. Explicit deictics ("这里"/"当前对话", "这条"/"刚才这个")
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

    // 6C. Ambiguous bare pronoun ("问一下它" / "它现在卡在哪")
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
          // For draft, bare pronoun MUST NEVER auto-select index: 0!
          const opts=dedupeRows([...viewRows,...(openedRow?[openedRow]:[])]).slice(0,8)
          resolved={candidates:opts.length?opts:poolRows.slice(0,8),matchReason:'bare_pronoun',conflict:null}
        }
      }
    }

    // 6D. Explicit named target lookup (beats openedFrom, detects explicitPin & legacyPinned conflicts)
    if(!resolved){
      const hasNamedQuery=!!(utterance.targetPhrase||(query&&normal(query).length>=2))
      const namedSearch=hasNamedQuery
        ?rankNamesDetailed(poolRows,utterance.targetPhrase||query,utterance.targetPhrase||text,agent,{targetPhrase:utterance.targetPhrase})
        :{rows:[],matchReason:'none'}
      const isStrongNamed=namedSearch.matchReason==='named_exact'||namedSearch.matchReason==='exact_id_suffix'||namedSearch.matchReason==='multi_exact'

      if(namedSearch.rows.length){
        // Check explicitPin conflict
        if(explicitPinRow&&!namedSearch.rows.some(r=>key(r)===key(explicitPinRow))){
          resolved={
            candidates:dedupeRows([...namedSearch.rows,explicitPinRow]),
            matchReason:'conflict',
            conflict:'pin_vs_named',
          }
        }else if(activeLegacyPin&&isStrongNamed&&!namedSearch.rows.some(r=>key(r)===key(activeLegacyPin))){
          // Legacy pinned vs explicit named B:
          // On draft -> NEVER force-select A, return [B, A] with index -1 and conflict 'legacy_pin_vs_named'
          // On read -> follow named B cleanly!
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
          // Non-exact query when legacy pinned is set (e.g. "采样精度那边进展如何" pinned to duplicate) -> honor legacy pin
          resolved={candidates:[activeLegacyPin],matchReason:'explicit_pin',conflict:null}
        }else{
          resolved={candidates:namedSearch.rows,matchReason:namedSearch.matchReason,conflict:null}
        }
      }
    }

    // Never fall back to a pinned thread when a different addressee was requested.
    const addressed=!!utterance.targetPhrase&&!utterance.barePronoun
    if(!resolved&&!addressed){
      if(explicitPinRow&&(!agent||explicitPinRow.agent===agent)){
        resolved={candidates:[explicitPinRow],matchReason:'explicit_pin',conflict:null}
      }else if(activeLegacyPin){
        resolved={candidates:[activeLegacyPin],matchReason:'explicit_pin',conflict:null}
      }
    }

    // 7. Handle DRAFT path with fresh pre-confirm re-verification & strict index:0 allowlist
    if(kind==='draft'){
      const message=bounded(plan.text,2001)
      if(!message||message.length>2000)return plainReply('请再说明要转达的原文。')

      let candidates=resolved?.candidates||[]
      let matchReason=resolved?.matchReason||'none'
      let conflict=resolved?.conflict||null

      if(!candidates.length){
        const follow=!addressed&&previous.length&&plan.follow===true
        const focused=follow?mem.focus.map(k=>poolRows.find(r=>key(r)===k)).filter(Boolean):[]
        if(focused.length){
          candidates=focused
          matchReason='follow'
        }else{
          const draftTopic=utterance.targetPhrase||query||parts(text).join(' ')
          if(normal(draftTopic).length>=2){
            const found=await mem.passages.search(read,poolRows,draftTopic,text,signal,book.rows)
            candidates=found.hits
            matchReason=candidates.length&&found.tier2Keys?.has(key(candidates[0]))?'cjk_bigram':'body_fallback'
          }
        }
        if(!candidates.length&&openedRow&&!excludedKeys.has(key(openedRow))&&!utterance.targetPhrase&&!query){
          candidates=[openedRow]
          matchReason='opened_from_fallback'
        }
      }

      // Fresh pre-confirm re-verification: ALWAYS bypass 15s cache before returning draft!
      const freshBook=resolved?.freshVerified?book:await lib.index(read,{fresh:true})
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(freshBook.rows)
      const freshExcluded=matchExcludedKeys(freshBook.rows,utterance.excludedTerms)
      const verified=candidates.map(c=>findMatchingRefStrict(c,freshBook.rows))
        .filter(r=>r&&!excludedKeys.has(key(r))&&!freshExcluded.has(key(r)))
      const hadDropped=verified.length<candidates.length

      if(!verified.length){
        return plainReply('目标会话已不在当前网关列表或未匹配到候选，请重新选择。'+formatMissing(freshBook.missing))
      }

      const autoSelect=!conflict&&!hadDropped&&verified.length===1&&AUTO_SELECT_REASONS.has(matchReason)
        &&(!utterance.explicitAgent||verified[0].agent===utterance.explicitAgent)
      // CRITICAL: draft NEVER mints or overwrites viewId / mem.views!
      return {
        kind:'draft',
        text:message,
        index:autoSelect?0:-1,
        options:verified.slice(0,8).map(publicRow),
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

    // 9. Handle READ & filtered LIST path
    const topic=utterance.targetPhrase||query||parts(text).join(' ')
    const evidenceMap=new Map()
    let hits=[]
    const follow=previous.length&&plan.follow===true
    const focused=follow?mem.focus.map(k=>poolRows.find(r=>key(r)===k)).filter(Boolean):[]

    if(resolved?.candidates?.length){
      hits=resolved.candidates
      // If a read query matched by title/project (not explicit pin/ordinal/deictic), still run passage search to include deep peer hits like passages.test.ts!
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

    return readAndSummarize(mem,read,signal,input,plan,hits,evidenceMap,'read',{totalHits:hits.length})
  }

  return Object.assign(run,{
    verify,
    close(){clearInterval(cleanup);sessions.clear()},
    forget(sid){sessions.delete(sid)},
  })
}
