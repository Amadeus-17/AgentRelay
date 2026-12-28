import {isTaskThread} from '../../shared/thread-source.js'

export const agents=['codex','claude','antigravity']
export const key=r=>JSON.stringify([r.agent,r.id,r.scope||''])
export const normal=v=>String(v||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
export const WAITING_DETAIL_UNAVAILABLE_TEXT='有待处理事项，详情未获取，请打开原会话核对'

const safeId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,180}$/.test(id)
const stamp=v=>typeof v==='number'?(v<1e12?v*1000:v):Date.parse(v)||0
const scope=r=>JSON.stringify([r?.kind??'native',r?.distribution,r?.user,r?.storageKey??r?.key])

export class ButlerError extends Error{
  constructor(code,status,message=code){
    super(message)
    this.name='ButlerError'
    this.code=code
    this.status=status
  }
}
export const createButlerError=(code,status,message=code)=>new ButlerError(code,status,message)

const SECRET_FLAG_NAMES='(?:password|passwd|pwd|pass|token|api[-_]?key|apikey|secret|auth[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|bearer|authorization|credential|cookie|session[-_]?id|pat)'
const SECRET_KEY_NAMES='[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|password|passwd|pwd|secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?token|bearer[_-]?token|webhook[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|tokens?)'
const NUMERIC_TOKEN_METRIC=/^(?:(?:max|total|prompt|completion|input|output|cached|context|used|remaining|budget|limit|count|num|avg|min)[_-]?)tokens?$/i

const RE_ESCAPED_JSON_FLAG=new RegExp(`(\\\\"(?:--${SECRET_FLAG_NAMES}|-[pa])\\\\"\\s*,\\s*\\\\")([^\\\\"]*(?:\\\\(?!")[^\\\\"]*)*)(\\\\"|$)`,'gi')
const RE_ESCAPED_JSON_USER=new RegExp(`(\\\\"(?:--user|-u)\\\\"\\s*,\\s*\\\\"[^":\\\\\\s]+:)([^\\\\"]*(?:\\\\(?!")[^\\\\"]*)*)(\\\\"|$)`,'gi')
const RE_ESCAPED_JSON_KV=new RegExp(`(\\\\"${SECRET_KEY_NAMES}\\\\"\\s*:\\s*\\\\")([^\\\\"]*(?:\\\\(?!")[^\\\\"]*)*)(\\\\"|$)`,'gi')
const RE_JSON_FLAG=new RegExp(`("(?:--${SECRET_FLAG_NAMES}|-[pa])"\\s*,\\s*")([^"\\\\]*(?:\\\\.[^"\\\\]*)*)("|$)`,'gi')
const RE_JSON_USER=new RegExp(`("(?:--user|-u)"\\s*,\\s*"[^":\\s]+:)([^"\\\\]*(?:\\\\.[^"\\\\]*)*)("|$)`,'gi')
const RE_CLI_USER_QUOTED=/((?:^|[\s"'(\[;,])(?:--user|-u)(?:=|\s+)(?:"|')[^\s:"'`=]+:)([^"'\\\r\n]*(?:\\.[^"'\\\r\n]*)*)(["']|$)/gi
const RE_CLI_USER_UNQUOTED=/((?:^|[\s"'(\[;,])(?:--user|-u)(?:=|\s+)[^\s:"'`=]+:)([^\s"'`,;\]})]+)/gi
const RE_CLI_LONG_FLAG=new RegExp(`((?:^|[\\s"'(\\[;,])--${SECRET_FLAG_NAMES}(?:=|\\s+))(\\\\"(?:[^"\\\\]|\\\\(?!"))*(?:\\\\"|$)|"(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|[^\\s"'\`,;\\]})]+)`,'gi')
const RE_CLI_SHORT_SPACED=/((?:^|[\s"'(\[;,])-[pa]\s+)(\\"(?:[^"\\]|\\(?!"))*(?:\\"|$)|"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|(?!--?[A-Za-z0-9])[^\s"'`,;\]})]+)/g
const RE_CLI_SHORT_ATTACHED=/((?:^|[\s"'(\[;,])-p)([^\s"'`,;\]})=-][^\s"'`,;\]})]*)/g
const RE_KV_SECRET=new RegExp(`(["']?)(\\b${SECRET_KEY_NAMES})(\\1)(\\s*[:=]\\s*|\\s*:\\s*\\r?\\n[ \\t]+)(\\\\"(?:[^"\\\\]|\\\\(?!"))*(?:\\\\"|$)|"(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|[^\\s"'\`,;\\]})]+)`,'gi')

export function clean(s){
  let out=String(s||'')
  if(!out)return ''
  out=out
    .replace(/data:[^;, \n"']+;base64,[A-Za-z0-9+/=]+/gi,'[附件]')
    .replace(/-----BEGIN [A-Z0-9 _-]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]{0,30}PRIVATE KEY-----|$)/g,'[已隐藏]')
    .replace(/([a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`]+:)([^/\s@"'`]+)(@)/gi,'$1[已隐藏]$3')
    .replace(RE_ESCAPED_JSON_FLAG,'$1[已隐藏]$3')
    .replace(RE_ESCAPED_JSON_USER,'$1[已隐藏]$3')
    .replace(RE_ESCAPED_JSON_KV,(full,p1,val,p3)=>{
      const keyMatch=p1.match(/\\"([^\\"]+)\\"/)
      if(keyMatch&&NUMERIC_TOKEN_METRIC.test(keyMatch[1])&&/^\d+(?:[.,_]\d+)?$/.test(val))return full
      return `${p1}[已隐藏]${p3}`
    })
    .replace(RE_JSON_FLAG,'$1[已隐藏]$3')
    .replace(RE_JSON_USER,'$1[已隐藏]$3')
    .replace(RE_CLI_USER_QUOTED,'$1[已隐藏]$3')
    .replace(RE_CLI_USER_UNQUOTED,'$1[已隐藏]')
    .replace(RE_CLI_LONG_FLAG,'$1[已隐藏]')
    .replace(RE_CLI_SHORT_SPACED,'$1[已隐藏]')
    .replace(RE_CLI_SHORT_ATTACHED,'$1[已隐藏]')
    .replace(/\b(Bearer|Basic)\s+([^\s"',;\]})]+)/gi,'$1 [已隐藏]')
    .replace(RE_KV_SECRET,(full,q1,keyName,q2,sep,val)=>{
      if(val==='[已隐藏]')return full
      const bare=val.replace(/^\\?"|^'|\\?"$|'$/g,'')
      if(NUMERIC_TOKEN_METRIC.test(keyName)&&/^\d+(?:[.,_]\d+)?$/.test(bare))return full
      return `${q1}${keyName}${q2}${sep}[已隐藏]`
    })
    .replace(/(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/g,'[已隐藏]')
  return out.trim()
}

export const cut=(s,n)=>s.length>n?s.slice(0,Math.floor(n/3))+' … '+s.slice(-Math.floor(2*n/3)):s

const SYSTEM_ROOTS=/^(?:windows|program files(?: \(x86\))?|programdata|system32|syswow64|appdata|etc|usr|var|bin|sbin|lib|lib64|opt|tmp|temp|private|system|library|applications|proc|sys|dev|boot|run|srv|volumes)$/i
const SAFE_SEGMENT=/^[\p{L}\p{N}._ -]{1,64}$/u
const ALREADY_WSL=/^WSL:([A-Za-z0-9._-]{1,40})\s*·\s*([\p{L}\p{N}._ -]{1,64}(?:\/[\p{L}\p{N}._ -]{1,64})?)$/u

export function sanitizeWorkspace(raw,runtime){
  if(typeof raw!=='string')return ''
  const trimmed=raw.trim()
  if(!trimmed)return ''
  const existingWsl=trimmed.match(ALREADY_WSL)
  if(existingWsl){
    const segs=existingWsl[2].split('/').filter(s=>s&&s!=='.'&&s!=='..'&&!s.startsWith('.')&&SAFE_SEGMENT.test(s))
    return segs.length?`WSL:${existingWsl[1]} · ${segs.slice(-2).join('/')}`.slice(0,80):''
  }
  const cleaned=clean(trimmed)
  if(!cleaned||cleaned.includes('[已隐藏]')||cleaned.includes('[附件]'))return ''
  let distro=''
  let pathPart=cleaned
  const unc=cleaned.match(/^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]([^\\/]+)[\\/](.*)$/i)
  if(unc){
    const d=unc[1].replace(/[^A-Za-z0-9._-]/g,'').slice(0,40)
    if(!d)return ''
    distro=d
    pathPart=unc[2]
  }else if(runtime?.kind==='wsl'&&typeof runtime.distribution==='string'){
    distro=runtime.distribution.replace(/[^A-Za-z0-9._-]/g,'').slice(0,40)
  }
  const norm=pathPart.replaceAll('\\','/').replace(/^\/+|\/+$/g,'')
  if(!norm)return ''
  const segs=norm.split('/').map(s=>s.trim()).filter(s=>s&&s!=='.'&&s!=='..')
  // Iteratively strip drive roots, /mnt/<d>, home/<user>, Users/<user>, root
  let stripped=true
  while(stripped&&segs.length){
    stripped=false
    const first=segs[0]
    if(/^[a-zA-Z]:$/.test(first)){segs.shift();stripped=true;continue}
    if(first.toLowerCase()==='mnt'&&segs.length>=2&&/^[a-zA-Z]$/.test(segs[1])){segs.splice(0,2);stripped=true;continue}
    if(first.toLowerCase()==='users'||first.toLowerCase()==='home'){
      // Strip BOTH the home root AND the username segment (fail-closed if nothing remains).
      segs.splice(0,Math.min(2,segs.length))
      stripped=true
      continue
    }
    if(first.toLowerCase()==='root'){segs.shift();stripped=true;continue}
  }
  if(!segs.length)return ''
  if(SYSTEM_ROOTS.test(segs[0]))return ''
  const safeSegs=segs.filter(s=>!s.startsWith('.')&&!s.includes(':')&&!s.includes('@')&&SAFE_SEGMENT.test(s)&&!SYSTEM_ROOTS.test(s))
  if(!safeSegs.length)return ''
  const tail=safeSegs.slice(-2).join('/')
  const result=distro?`WSL:${distro} · ${tail}`:tail
  return result.slice(0,80)
}

const SCRUB_SKIP_KEYS=new Set([
  'id','agent','state','kind','toolCategory','safeReasonTag','turnScope',
  'at','updated','asOf','backgroundState','waitingDetailStatus','role',
  'source','exitCode','count','backgroundRunning','backgroundUpdatedAt','selected',
])
const SCRUB_DROP_KEYS=new Set(['scope','runtime','command','commandLine','detailText','aggregatedOutput','stderr','stdout'])

export function scrubForExternalModel(value,parentKey=''){
  if(value==null)return value
  if(typeof value==='string'){
    if(SCRUB_SKIP_KEYS.has(parentKey))return value
    if(parentKey==='workspace')return sanitizeWorkspace(value)
    return clean(value)
  }
  if(typeof value==='number'||typeof value==='boolean')return value
  if(Array.isArray(value))return value.map(item=>scrubForExternalModel(item,parentKey))
  if(typeof value==='object'){
    const out={}
    for(const [k,v] of Object.entries(value)){
      if(SCRUB_DROP_KEYS.has(k))continue
      if(k==='blockers'&&Array.isArray(v)){
        out[k]=v.map(sanitizeSafeBlocker).filter(Boolean)
        continue
      }
      out[k]=scrubForExternalModel(v,k)
    }
    return out
  }
  return undefined
}

const BLOCKER_KINDS=new Set(['command_failed','tool_failed','turn_failed','turn_cancelled','approval_required','question_pending'])
const TOOL_CATEGORIES=new Set(['shell','file_edit','search','mcp','user_input','permission','other'])
const REASON_TAGS=new Set([
  'nonzero_exit','permission_denied','auth_error','network_or_port','timeout',
  'command_not_found','file_not_found','syntax_or_compile','test_failed',
  'rate_limited','canceled','tool_error','unknown',
])
const TURN_SCOPES=new Set(['current_turn','live_pending'])
const BLOCKER_TURN_CHECKS=Symbol.for('agentrelay.butler.blockerTurnChecks')

function sanitizeSafeBlocker(raw){
  if(!raw||typeof raw!=='object')return null
  if(!BLOCKER_KINDS.has(raw.kind)||!TOOL_CATEGORIES.has(raw.toolCategory)||!TURN_SCOPES.has(raw.turnScope))return null
  const out={kind:raw.kind,toolCategory:raw.toolCategory,turnScope:raw.turnScope}
  if(typeof raw.exitCode==='number'&&Number.isInteger(raw.exitCode))out.exitCode=raw.exitCode
  if(REASON_TAGS.has(raw.safeReasonTag))out.safeReasonTag=raw.safeReasonTag
  if(typeof raw.count==='number'&&Number.isInteger(raw.count)&&raw.count>1)out.count=raw.count
  if(typeof raw.at==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(raw.at))out.at=raw.at.slice(0,32)
  return out
}

function classifyToolName(name){
  const s=String(name||'').trim()
  if(!s)return ''
  if(/AskUserQuestion|requestUserInput|askUser|question/i.test(s))return 'user_input'
  if(/^(?:mcp__|mcp\b)|\bmcp\b/i.test(s))return 'mcp'
  if(/\b(?:bash|shell|exec|command|terminal|pwsh|powershell|run_command|cmd)\b|命令/i.test(s))return 'shell'
  if(/\b(?:edit|write|patch|apply_patch|replace|create_file|multi_edit|multiedit|notebookedit|str_replace|file_edit|filechange)\b|修改|写入/i.test(s))return 'file_edit'
  if(/\b(?:read|grep|glob|find|search|ripgrep|ls|list_dir|read_file|view_file|websearch|webfetch)\b|搜索|查找|读取/i.test(s))return 'search'
  if(/\b(?:perm|approv|sandbox)\b|审批|权限/i.test(s))return 'permission'
  return ''
}

function classifyToolCategory(obj){
  if(!obj||typeof obj!=='object')return 'other'
  const method=String(obj.method||obj.type||'')
  const explicitTool=typeof obj.toolName==='string'?classifyToolName(obj.toolName):''
  if(explicitTool)return explicitTool
  if(/requestUserInput|askUser|AskUserQuestion|question/i.test(method)||Array.isArray(obj.questions)||Array.isArray(obj.params?.questions)||Array.isArray(obj.input?.questions)||obj.question)return 'user_input'
  if(/fileChange|file_change|applyPatch|apply_patch/i.test(method))return 'file_edit'
  if(/commandExecution|exec|shell|bash|terminal/i.test(method)||obj.command||obj.commandLine||obj.params?.command||obj.params?.commandLine||obj.input?.command||obj.input?.cmd)return 'shell'
  if(/mcpToolCall|\bmcp\b/i.test(method))return 'mcp'
  if(/permission|approval/i.test(method)||obj.params?.permissions)return 'permission'
  const hint=[obj.toolName,obj.tool,obj.label,obj.title,obj.kind].filter(v=>typeof v==='string').join(' ')
  return classifyToolName(hint)||'other'
}

function classifyReasonTag(rawText,exitCode,status,fallback='unknown'){
  if(status==='cancelled'||status==='canceled')return 'canceled'
  const s=String(rawText||'')
  if(/permission denied|eacces|eperm|access is denied|forbidden/i.test(s))return 'permission_denied'
  if(/unauthori[sz]ed|invalid[_ -]?api[_ -]?key|auth(?:entication)?\s*fail|not logged in|\b401\b|license\s*error/i.test(s))return 'auth_error'
  if(/econnrefused|econnreset|enotfound|eaddrinuse|socket hang up|connection refused|network|port\s+\d+/i.test(s))return 'network_or_port'
  if(/timed?\s*out|etimedout|deadline|timeout/i.test(s))return 'timeout'
  if(/command not found|not recognized as an internal or external|enoent.*spawn/i.test(s)||exitCode===127)return 'command_not_found'
  if(/no such file or directory|cannot find the path|file not found|enoent/i.test(s))return 'file_not_found'
  if(/syntaxerror|typeerror|compile|tsc|build failed|cannot find module|parse error|编译失败/i.test(s))return 'syntax_or_compile'
  if(/test.*fail|assertionerror|vitest|jest|pytest|expect\(/i.test(s))return 'test_failed'
  if(/\b429\b|rate[_ -]?limit|too many requests|quota/i.test(s))return 'rate_limited'
  if(/cancel|abort|sigint|sigterm/i.test(s))return 'canceled'
  if(typeof exitCode==='number'&&exitCode!==0)return 'nonzero_exit'
  return fallback
}

function mergeBlockers(list){
  const merged=new Map()
  for(const raw of list){
    const b=sanitizeSafeBlocker(raw)
    if(!b)continue
    const sig=JSON.stringify([b.kind,b.toolCategory,b.exitCode??null,b.safeReasonTag??null,b.turnScope])
    const prev=merged.get(sig)
    if(prev){
      prev.count=(prev.count||1)+(b.count||1)
      if(b.at&&(!prev.at||b.at>prev.at))prev.at=b.at
    }else{
      merged.set(sig,{...b})
    }
  }
  const all=[...merged.values()]
  all.sort((a,b)=>{
    const liveDiff=Number(b.turnScope==='live_pending')-Number(a.turnScope==='live_pending')
    if(liveDiff)return liveDiff
    return String(b.at||'').localeCompare(String(a.at||''))
  })
  return all.slice(0,6)
}

function currentTurnSlice(r,pageOrItems){
  const p=Array.isArray(pageOrItems)?{items:pageOrItems}:pageOrItems
  const items=p?.items
  if(!Array.isArray(items)||!items.length)return []
  // When Codex supplies an explicit activeTurnId and items carry turnId, restrict strictly to activeTurnId.
  if(r.agent==='codex'&&typeof p?.activeTurnId==='string'&&p.activeTurnId){
    const hasTurnIds=items.some(m=>typeof (m?.turnId??m?.item?.turnId)==='string'&&Boolean(m?.turnId??m?.item?.turnId))
    if(hasTurnIds){
      return items.filter(m=>(m?.turnId??m?.item?.turnId)===p.activeTurnId)
    }
  }
  // Prefer explicit turnId grouping if present on the trailing items.
  let latestTurnId=null
  for(let i=items.length-1;i>=0;i--){
    const tid=items[i]?.turnId??items[i]?.item?.turnId
    if(typeof tid==='string'&&tid){latestTurnId=tid;break}
  }
  if(latestTurnId){
    return items.filter(m=>(m?.turnId??m?.item?.turnId)===latestTurnId)
  }
  // Otherwise slice from the latest user message onward (current turn only).
  let lastUser=-1
  for(let i=items.length-1;i>=0;i--){
    const m=items[i]
    const isUser=r.agent==='codex'?m?.item?.type==='userMessage':m?.kind==='user'
    if(isUser){lastUser=i;break}
  }
  return lastUser>=0?items.slice(lastUser):items
}

function isResolvedRequest(req,now=Date.now()){
  if(!req||typeof req!=='object')return false
  if(req.resolved===true||req.handled===true||req.expired===true)return true
  if(typeof req.status==='string'&&/^(?:resolved|completed|approved|denied|cancelled|canceled|expired|closed)$/i.test(req.status))return true
  if(req.expiresAt!=null){
    const exp=stamp(req.expiresAt)
    if(!exp||exp<=now)return true
  }
  return false
}

function isAntigravityCompletionSuperseded(p,endedAtMs){
  if(!p||typeof p!=='object')return false
  if(p.status==='running'||p.status==='waiting')return true
  if(endedAtMs>0){
    const lastEvt=p.runtime?.lastEvent
    if(lastEvt&&lastEvt.kind&&lastEvt.kind!=='stopped'&&stamp(lastEvt.at)>=endedAtMs)return true
    if(Array.isArray(p.items)){
      for(const item of p.items){
        const itemMs=stamp(item?.createdAt)
        if(!itemMs)continue
        if(item.kind==='user'&&itemMs>endedAtMs)return true
        if(item.kind==='assistant'&&itemMs>endedAtMs+2000)return true
      }
    }
  }
  return false
}

function isStaleCodexTurn(turnId,p){
  if(!turnId||typeof turnId!=='string'||!p||typeof p!=='object')return false
  if(typeof p.activeTurnId==='string'&&p.activeTurnId){
    return turnId!==p.activeTurnId
  }
  if(p.activeTurnId===null&&Array.isArray(p.turns)){
    return p.turns.some(t=>t?.id===turnId&&typeof t?.status==='string'&&t.status!=='inProgress')
  }
  return false
}

/**
 * Real read-only Codex blocker adapter: strictly in-memory pendingServerRequests + QuestionTracker (0ms, 0 RPCs).
 * Projects strictly into allowlisted SafeBlocker objects with ZERO raw command/path/question text.
 * @param {string} threadId
 * @param {Array<{ requestId: number | string; method: string; params: unknown }> | null | undefined} pendingServerRequests
 * @param {Set<string> | string[] | number | null | undefined} pendingQuestionIds
 * @param {{ scope?: string; state?: string; activeTurnId?: string | null }} [hint]
 */
export function buildCodexBlockerSnapshot(threadId,pendingServerRequests,pendingQuestionIds,hint={}){
  const entries=[]
  const activeTurnId=typeof hint?.activeTurnId==='string'&&hint.activeTurnId?hint.activeTurnId:null
  if(Array.isArray(pendingServerRequests)){
    for(const req of pendingServerRequests){
      if(!req||typeof req!=='object')continue
      const params=req.params&&typeof req.params==='object'&&!Array.isArray(req.params)?req.params:null
      if(!params)continue
      const reqThreadId=typeof params.threadId==='string'?params.threadId:(typeof params.conversationId==='string'?params.conversationId:'')
      if(reqThreadId!==threadId)continue
      const turnId=typeof params.turnId==='string'&&params.turnId?params.turnId:null
      if(activeTurnId&&turnId&&turnId!==activeTurnId)continue
      const method=String(req.method||'')
      const isQuestion=/requestUserInput|askUser|question/i.test(method)||Array.isArray(params.questions)
      let kind='approval_required'
      let toolCategory='user_input'
      if(isQuestion){
        kind='question_pending'
        toolCategory='user_input'
      }else if(/commandExecution/i.test(method)){
        toolCategory='shell'
      }else if(/fileChange|file_change|applyPatch/i.test(method)){
        toolCategory='file_edit'
      }else if(/permissions?/i.test(method)){
        toolCategory='permission'
      }
      const atMs=stamp(req.createdAt||params.createdAt)
      const blocker={
        kind,
        toolCategory,
        turnScope:'live_pending',
        ...(atMs?{at:new Date(atMs).toISOString()}:{}),
      }
      entries.push({blocker,turnId})
    }
  }
  const qCount=pendingQuestionIds instanceof Set
    ?pendingQuestionIds.size
    :Array.isArray(pendingQuestionIds)
      ?pendingQuestionIds.length
      :(typeof pendingQuestionIds==='number'&&Number.isFinite(pendingQuestionIds)&&pendingQuestionIds>0?Math.floor(pendingQuestionIds):0)
  if(qCount>0){
    entries.push({
      blocker:{
        kind:'question_pending',
        toolCategory:'user_input',
        turnScope:'live_pending',
        ...(qCount>1?{count:qCount}:{}),
      },
      turnId:null,
    })
  }
  const blockers=mergeBlockers(entries.map(e=>e.blocker))
  const out={
    blockers,
    ...(blockers.length
      ?{waitingDetailStatus:'verified'}
      :hint?.state==='waiting'
        ?{detailUnavailable:true,waitingDetailStatus:'unavailable'}
        :{}),
  }
  out[BLOCKER_TURN_CHECKS]=entries
  return out
}

/**
 * Real read-only Claude blocker adapter: extracts live non-expired requests directly from head history page.
 * Validates conversation.id and runtime scope; strictly ignores detailText/input/raw args; NEVER puts scope in SafeBlocker.
 * @param {string} id
 * @param {any} headPage
 * @param {{ scope?: string; state?: string }} [hint]
 * @param {number} [now]
 */
export function buildClaudeBlockerSnapshot(id,headPage,hint={},now=Date.now()){
  const waitingFromHint=hint?.state==='waiting'
  const failClosed=(waiting=waitingFromHint)=>({
    blockers:[],
    detailUnavailable:true,
    ...(waiting?{waitingDetailStatus:'unavailable'}:{}),
  })
  if(!headPage||typeof headPage!=='object')return failClosed()
  if(headPage.provider!=='claude'||headPage.conversationId!==id||headPage.conversation?.id!==id){
    return failClosed()
  }
  if(typeof hint?.scope==='string'&&hint.scope){
    if(scope(headPage.conversation?.runtime)!==hint.scope)return failClosed()
  }
  const rawRequests=[]
  const seenIds=new Set()
  for(const list of [headPage.requests,headPage.conversation?.desktop?.requests]){
    if(!Array.isArray(list))continue
    for(const req of list){
      if(!req||typeof req!=='object')continue
      if(typeof req.id==='string'&&req.id){
        if(seenIds.has(req.id))continue
        seenIds.add(req.id)
      }
      if(isResolvedRequest(req,now))continue
      const toolName=typeof req.toolName==='string'?req.toolName:''
      const isQ=classifyToolName(toolName)==='user_input'||Array.isArray(req.questions)
      const toolCategory=isQ?'user_input':(classifyToolName(toolName)||'other')
      const atMs=stamp(req.createdAt||req.updatedAt)
      rawRequests.push({
        kind:isQ?'question_pending':'approval_required',
        toolCategory,
        turnScope:'live_pending',
        ...(atMs?{at:new Date(atMs).toISOString()}:{}),
      })
    }
  }
  const blockers=mergeBlockers(rawRequests)
  const effectiveWaiting=waitingFromHint
    ||headPage.conversation?.status==='waiting'
    ||headPage.conversation?.desktop?.status==='waiting'
  return {
    blockers,
    ...(blockers.length
      ?{waitingDetailStatus:'verified'}
      :effectiveWaiting
        ?{detailUnavailable:true,waitingDetailStatus:'unavailable'}
        :{}),
  }
}

export function extractSafeBlockers(r,p,blockerSnapshot=null,now=Date.now()){
  const collected=[]
  // 1. Live pending blockers from explicit read.blockers snapshot
  const snapshotProvidedLive=Boolean(
    blockerSnapshot&&typeof blockerSnapshot==='object'&&(
      Array.isArray(blockerSnapshot.blockers)
      ||Array.isArray(blockerSnapshot.requests)
      ||Array.isArray(blockerSnapshot.pendingRequests)
      ||Array.isArray(blockerSnapshot.asyncQuestions)
      ||blockerSnapshot.detailUnavailable===true
      ||typeof blockerSnapshot.waitingDetailStatus==='string'
    )
  )
  if(blockerSnapshot&&typeof blockerSnapshot==='object'){
    const turnChecks=blockerSnapshot[BLOCKER_TURN_CHECKS]
    if(Array.isArray(turnChecks)){
      for(const entry of turnChecks){
        if(r.agent==='codex'&&isStaleCodexTurn(entry?.turnId,p))continue
        const safe=sanitizeSafeBlocker(entry?.blocker)
        if(safe)collected.push(safe)
      }
    }else if(Array.isArray(blockerSnapshot.blockers)){
      for(const b of blockerSnapshot.blockers){
        const safe=sanitizeSafeBlocker(b)
        if(!safe)continue
        if(r.agent==='antigravity'&&safe.turnScope==='current_turn'&&(safe.kind==='turn_failed'||safe.kind==='turn_cancelled')){
          const endedAtMs=stamp(safe.at||p?.completion?.endedAt)
          if(isAntigravityCompletionSuperseded(p,endedAtMs))continue
        }
        collected.push(safe)
      }
    }
    for(const list of [blockerSnapshot.requests,blockerSnapshot.pendingRequests,blockerSnapshot.asyncQuestions]){
      if(!Array.isArray(list))continue
      for(const req of list){
        if(isResolvedRequest(req,now))continue
        const isQ=list===blockerSnapshot.asyncQuestions||classifyToolCategory(req)==='user_input'
        const atMs=stamp(req?.createdAt||req?.updatedAt)
        collected.push({
          kind:isQ?'question_pending':'approval_required',
          toolCategory:isQ?'user_input':classifyToolCategory(req),
          turnScope:'live_pending',
          ...(atMs?{at:new Date(atMs).toISOString()}:{}),
        })
      }
    }
  }
  // 2. Live pending requests attached to page (ONLY if not already extracted by blockerSnapshot)
  const validPage=Boolean(p&&typeof p==='object'&&(
    r.agent!=='claude'||(
      (!p.provider||p.provider==='claude')
      &&(!p.conversationId||p.conversationId===r.id)
      &&(!p.conversation||p.conversation.id===r.id)
      &&(!r.scope||!p.conversation||scope(p.conversation.runtime)===r.scope)
    )
  ))
  if(validPage){
    if(!snapshotProvidedLive){
      const seenReqIds=new Set()
      const pagePendingSources=[
        {list:p.requests,forceQ:false},
        {list:p.pendingRequests,forceQ:false},
        {list:p.control?.requests,forceQ:false},
        {list:p.conversation?.desktop?.requests,forceQ:false},
        {list:p.asyncQuestions,forceQ:true},
      ]
      for(const {list,forceQ} of pagePendingSources){
        if(!Array.isArray(list))continue
        for(const req of list){
          if(!req||typeof req!=='object')continue
          if(typeof req.id==='string'&&req.id){
            if(seenReqIds.has(req.id))continue
            seenReqIds.add(req.id)
          }
          if(isResolvedRequest(req,now))continue
          const cat=forceQ?'user_input':classifyToolCategory(req)
          const isQ=forceQ||cat==='user_input'
          const atMs=stamp(req?.createdAt||req?.updatedAt)
          collected.push({
            kind:isQ?'question_pending':'approval_required',
            toolCategory:isQ?'user_input':cat,
            turnScope:'live_pending',
            ...(atMs?{at:new Date(atMs).toISOString()}:{}),
          })
        }
      }
    }
    // 2b. Antigravity real completion failure ONLY if current and unreplaced by a newer turn
    if(r.agent==='antigravity'&&p.completion&&(p.completion.outcome==='failed'||p.completion.outcome==='cancelled')){
      const endedAtMs=stamp(p.completion.endedAt)
      if(!isAntigravityCompletionSuperseded(p,endedAtMs)){
        const kind=p.completion.outcome==='cancelled'?'turn_cancelled':'turn_failed'
        const alreadyHas=collected.some(b=>b.turnScope==='current_turn'&&b.kind===kind)
        if(!alreadyHas){
          collected.push({
            kind,
            toolCategory:'other',
            safeReasonTag:kind==='turn_cancelled'?'canceled':'unknown',
            turnScope:'current_turn',
            ...(endedAtMs?{at:new Date(endedAtMs).toISOString()}:{}),
          })
        }
      }
    }
    // 3. Current-turn failures ONLY (never ancient turn failures)
    const slice=currentTurnSlice(r,p)
    const claudeToolNames=new Map()
    if(r.agent==='claude'){
      for(const m of slice){
        if(m?.kind==='tool'&&typeof m.id==='string'&&m.id.startsWith('tool:')){
          const useId=m.id.slice(5)
          const name=typeof m.label==='string'&&m.label?m.label:(typeof m.text==='string'?m.text:'')
          if(useId&&name)claudeToolNames.set(useId,name)
        }
      }
    }
    for(const m of slice){
      if(r.agent==='codex'){
        const i=m?.item
        const atMs=stamp(m?.completedAtMs||m?.startedAtMs||i?.completedAtMs)
        const at=atMs?new Date(atMs).toISOString():undefined
        if(i?.type==='commandExecution'){
          const failed=i.status==='failed'||i.status==='cancelled'||(typeof i.exitCode==='number'&&i.exitCode!==0)
          if(failed){
            const code=typeof i.exitCode==='number'&&Number.isInteger(i.exitCode)?i.exitCode:undefined
            const rawErr=i.aggregatedOutput||i.output||i.stderr||i.error||i.text||''
            collected.push({
              kind:i.status==='cancelled'?'turn_cancelled':'command_failed',
              toolCategory:'shell',
              ...(code!==undefined?{exitCode:code}:{}),
              safeReasonTag:classifyReasonTag(rawErr,code,i.status,'nonzero_exit'),
              turnScope:'current_turn',
              ...(at?{at}:{}),
            })
          }
        }else if((i?.type==='mcpToolCall'||i?.type==='dynamicToolCall')&&(i.status==='failed'||i.status==='error'||i.status==='cancelled')){
          collected.push({
            kind:i.status==='cancelled'?'turn_cancelled':'tool_failed',
            toolCategory:i.type==='mcpToolCall'?'mcp':classifyToolCategory(i),
            safeReasonTag:classifyReasonTag(i.error||i.text||'',undefined,i.status,'tool_error'),
            turnScope:'current_turn',
            ...(at?{at}:{}),
          })
        }else if(i?.type==='turnFailed'||i?.type==='turnCancelled'){
          collected.push({
            kind:i.type==='turnCancelled'?'turn_cancelled':'turn_failed',
            toolCategory:'other',
            safeReasonTag:i.type==='turnCancelled'?'canceled':classifyReasonTag(i.error||i.message||'',undefined,i.status,'unknown'),
            turnScope:'current_turn',
            ...(at?{at}:{}),
          })
        }
      }else{
        const atMs=stamp(m?.createdAt||m?.updatedAt)
        const at=atMs?new Date(atMs).toISOString():undefined
        if((m?.kind==='activity'||m?.kind==='tool')&&(m.status==='failed'||m.status==='error'||m.status==='cancelled')){
          let cat
          if(r.agent==='claude'&&typeof m.id==='string'&&m.id.startsWith('tool-result:')){
            const pairedName=claudeToolNames.get(m.id.slice('tool-result:'.length))
            cat=(pairedName?classifyToolName(pairedName):'')||classifyToolCategory({toolName:m.toolName,tool:m.tool})
          }else{
            cat=classifyToolCategory(m)
          }
          const code=typeof m.exitCode==='number'&&Number.isInteger(m.exitCode)?m.exitCode:undefined
          // Strictly ignore detailText for Claude so raw tool output/args are never even inspected.
          const rawErr=r.agent==='claude'?(m.error||''):(m.error||m.text||'')
          collected.push({
            kind:m.status==='cancelled'?'turn_cancelled':(cat==='shell'&&code!==undefined?'command_failed':'tool_failed'),
            toolCategory:cat,
            ...(code!==undefined?{exitCode:code}:{}),
            safeReasonTag:classifyReasonTag(rawErr,code,m.status,'tool_error'),
            turnScope:'current_turn',
            ...(at?{at}:{}),
          })
        }else if(m?.kind==='turn_failed'||m?.kind==='turn_cancelled'){
          collected.push({
            kind:m.kind,
            toolCategory:'other',
            safeReasonTag:m.kind==='turn_cancelled'?'canceled':'unknown',
            turnScope:'current_turn',
            ...(at?{at}:{}),
          })
        }
      }
    }
  }
  return mergeBlockers(collected)
}

function row(agent,v){
  if(!safeId(v?.id)||!isTaskThread(v))return
  const codex=agent==='codex'
  const title=clean(codex?v.name||v.preview:v.title).slice(0,220)||'未命名对话'
  const project=clean(v.projectName||v.project?.name||v.cwd?.split(/[\\/]/).pop()).slice(0,100)
  // The Antigravity catalogue nests workspace(s) in project. Never guess a root
  // in a multi-root project. The Android thread row uses the same boundary.
  const roots=Array.isArray(v.project?.workspaces)?v.project.workspaces:[]
  const projectRoot=roots.length<=1?(v.project?.workspace||roots[0]):undefined
  const rawWs=v.workspace||v.cwd||projectRoot||v.project?.path||v.project?.cwd||v.projectPath||v.workspacePath||''
  const workspace=sanitizeWorkspace(rawWs,v.runtime)
  const state=codex?(v.status?.activeFlags?.some(x=>x.type==='waitingOnUserInput')?'waiting':
    ({active:'running',idle:'idle',systemError:'error'})[v.status?.type]||'unknown'):v.desktop?.status||v.status||'unknown'
  const backgroundState=v.backgroundState==='active'||v.backgroundState==='stale'
    ?v.backgroundState
    :(v.backgroundRunning===true?'active':null)
  const backgroundRunning=v.backgroundRunning===true&&backgroundState!=='stale'
  const backgroundUpdatedAt=stamp(v.backgroundUpdatedAt)
  return {
    agent,id:v.id,title,project,state,updatedAt:stamp(v.updatedAt),
    ...(workspace?{workspace}:{}),
    ...(agent==='claude'?{scope:scope(v.runtime)}:{}),
    ...(backgroundRunning?{backgroundRunning:true}:{}),
    ...(backgroundState?{backgroundState}:{}),
    ...(backgroundUpdatedAt?{backgroundUpdatedAt}:{}),
  }
}

export async function catalogue(read,opts={}){
  const requested=Array.isArray(opts?.agents)&&opts.agents.length
    ?[...new Set(opts.agents.filter(a=>agents.includes(a)))]
    :agents
  const rows=new Map(),missing=[],agentIssues={}
  await Promise.all(requested.map(async agent=>{
    const cursors=new Set()
    let issue=null
    try{
      let cursor
      do{
        const answer=await read.list(agent,cursor)
        if(!answer||typeof answer!=='object'||!Array.isArray(answer.data)||(agent!=='codex'&&answer.provider!==agent)){
          issue='provider_error'
          missing.push(agent)
          break
        }
        for(const v of answer.data){
          const r=row(agent,v)
          if(r&&!rows.has(key(r)))rows.set(key(r),r)
        }
        if(answer.snapshot?.stale===true){
          if(!issue)issue='stale'
          missing.push(agent)
        }
        if(answer.indexing===true){
          if(!issue)issue='indexing'
          missing.push(agent)
        }
        cursor=answer.nextCursor
        if(cursor){
          if(cursors.has(cursor)){
            issue='cyclic_cursor'
            missing.push(agent)
            break
          }
          if(cursors.size>=199){
            issue='truncated'
            missing.push(agent)
            break
          }
          cursors.add(cursor)
        }
      }while(cursor)
    }catch{
      issue='provider_error'
      missing.push(agent)
    }
    if(issue)agentIssues[agent]=issue
  }))
  return {rows:[...rows.values()].sort((a,b)=>b.updatedAt-a.updatedAt),missing:[...new Set(missing)],agentIssues}
}

export function keepRecent(all,max=8){
  const convo=all.filter(m=>m.role==='user'||m.role==='assistant')
  return convo.length<=max?convo:convo.slice(-max)
}

// Structural allowlist: ONLY user and assistant prose.
// NEVER embed raw commands, executable names, CLI args, stdout/stderr, detailText, or approval text.
export function transcript(r,p,full=false){
  if(!Array.isArray(p?.items))throw Error('wrong page')
  if(r.agent!=='codex'&&(p.provider!==r.agent||p.conversationId!==r.id))throw Error('wrong session')
  if(r.agent==='claude'&&(p.conversation?.id!==r.id||scope(p.conversation.runtime)!==r.scope))throw Error('wrong runtime')
  const out=[]
  for(const m of p.items){
    let role=m.kind,text=m.text,time=stamp(m.createdAt)
    if(r.agent==='codex'){
      const i=m.item
      time=stamp(m.completedAtMs||m.startedAtMs||i?.completedAtMs)
      if(i?.type==='agentMessage'){role='assistant';text=i.text}
      else if(i?.type==='userMessage'){role='user';text=(i.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n')}
      else continue
    }
    if(!['user','assistant'].includes(role)||typeof text!=='string'||!text.trim()||
       /^\s*(?:<system-reminder>|<local-command-|This session is being continued|<task-notification>|<heartbeat)/i.test(text))continue
    // CRITICAL: Always clean() BEFORE cut() so truncated quotes/flags never survive!
    const scrubbed=clean(text)
    if(!scrubbed)continue
    out.push({role,text:full?scrubbed:cut(scrubbed,1600),...(time?{time:new Date(time).toISOString()}:{})})
  }
  return out
}

export async function latest(read,r){
  const {messages}=await latestWithBlockers(read,r,null)
  return messages
}

export function buildBlockerState(r,newestPage,blockerSnapshot=null){
  const blockers=extractSafeBlockers(r,newestPage,blockerSnapshot)
  let waitingDetailStatus
  const hasVerifiedLive=blockers.some(b=>b.turnScope==='live_pending'&&(b.kind==='approval_required'||b.kind==='question_pending'))
  const isWaiting=r.state==='waiting'
    ||newestPage?.conversation?.status==='waiting'
    ||newestPage?.conversation?.desktop?.status==='waiting'
    ||newestPage?.status==='waiting'
  if(isWaiting){
    waitingDetailStatus=hasVerifiedLive?'verified':'unavailable'
  }else if(blockerSnapshot?.waitingDetailStatus==='verified'||blockerSnapshot?.waitingDetailStatus==='unavailable'){
    waitingDetailStatus=blockerSnapshot.waitingDetailStatus
  }
  return {blockers,waitingDetailStatus}
}

export async function latestWithBlockers(read,r,blockerSnapshot=null){
  if(!agents.includes(r.agent)||!safeId(r.id))throw Error('invalid handle')
  let all=[],before,newestPage=null
  for(let n=0;n<3;n++){
    const p=await read.history(r.agent,r.id,before)
    if(n===0)newestPage=p
    all=[...transcript(r,p,false),...all]
    before=p.nextCursor
    if(!before||all.filter(m=>m.role==='assistant').length>=2)break
  }
  const {blockers,waitingDetailStatus}=buildBlockerState(r,newestPage,blockerSnapshot)
  return {messages:keepRecent(all,8),blockers,waitingDetailStatus,newestPage}
}

export async function pool(items,concurrency,fn){
  let index=0
  await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{
    while(index<items.length)await fn(items[index++])
  }))
}

export class Library{
  constructor(){this.last=0}
  async index(read,{fresh=false}={}){
    if(!fresh&&this.book&&!this.book.missing.length&&Date.now()-this.last<15000)return this.book
    const book=await catalogue(read)
    this.last=Date.now()
    this.book=book
    return book
  }
  async refresh(read,r){
    return latest(read,r)
  }
  async refreshWithBlockers(read,r,blockerSnapshot=null){
    return latestWithBlockers(read,r,blockerSnapshot)
  }
}
