import { registerPlugin } from '@capacitor/core'
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { conversationKey, sameConversation } from '../../conversation-ref'
import type { ThreadSummaryModel as Row } from '../types'
import type { DeskDuoUIProps } from '../DeskDuoUI'
import { AgentGlyph, ChevronLeft, ChevronRight, CloseIcon, FolderIcon, SearchIcon, SendIcon, SparkIcon } from '../icons'
import { blockReason, label, names } from './routing'
import './butler.css'
import { Pictures, preparePhotos, photoBlocks, pictureLimit, type Photo, pictureReason, usePictureImport } from './ButlerImages'
import {
  BUTLER_ROLES as roles,
  ButlerMascot,
  CompanionOrb,
  isProStyle,
  type MascotState,
  useButlerStyle,
  useDocumentHidden,
} from './ButlerMascot'
import {
  buildEffectiveButlerStyle,
  type ButlerAvatarId,
  type ButlerBackdropMode,
  type ButlerSceneId,
  type ButlerStageMode,
  type ButlerTalkStyle,
  compressLocalImage,
  type ComposerPetAvatarId,
  type ComposerPetSize,
  createEmptyButlerState,
  getButlerStyleBudget,
  isConfirmedBackgroundThread,
  pickButlerActiveThread,
  type ReplySpeechGuard,
  resetCompanionSettings,
  resolveButlerAvatar,
  resolveButlerDisplayName,
  resolveDefaultButlerName,
  saveCustomBackdrop,
  saveCustomPortrait,
  shouldSpeakButlerReply,
  toButlerPinned,
  useCompanionSettings,
  useCustomAsset,
  useReducedMotion,
} from './companion-settings'
import {
  ButlerStage,
  STAGE_ACTIONS,
  STAGE_EXPRESSIONS,
  type StageAction,
  type StageExpression,
} from './ButlerStage'
import { OPEN_BUTLER_SETTINGS_EVENT } from './ComposerPet'

type Source=Pick<Row,'agent'|'id'|'title'|'project'|'updatedAt'|'state'>&{scope?:string}
const bridge=registerPlugin<{
  ask(v:{mode:'status';gateway:string}):Promise<{available:boolean;reason?:string}>
  ask(v:{mode:'clear';gateway:string}):Promise<{ok:boolean}>
  ask(v:object):Promise<{kind:'draft';index:number;text:string;options:Source[];attach?:number[];why?:string}|{kind:'reply';reply:string;sources?:Source[]}|{kind:'sync';count:number;missing?:string[]}>
  prepare():Promise<void>
  release():Promise<void>
  listen(arg:{id:string}):Promise<{text:string}>
  finish(arg:{id:string;cancel:boolean}):Promise<void>
}>('RelayButler')

type Line={mine?:boolean;text:string;sources?:Row[];photos?:Photo[]}
export type ButlerState={photos:Photo[];choices?:Photo[];include?:number[];why?:string;open:boolean; lines:Line[]; input:string; busy:boolean; target?:Row; pinned?:Row; draft?:string; options?:Row[]; picker?:boolean; hint?:string}
export { shouldSpeakButlerReply, toButlerPinned, type ReplySpeechGuard }
export const emptyButlerState:ButlerState=createEmptyButlerState(false)
export function resetButlerState(open=false):ButlerState{
  return createEmptyButlerState(open)
}
const empty=emptyButlerState

const CAT_GREETINGS=[
  '直接问项目进度，我会查最近的对话；要转达指令时，会先拟稿给你确认。',
  '在呢～直接问我哪条线程在跑、卡在哪一步就行喵。',
  '截图或报错也可以直接发给我，我看完帮你整理成清晰的指令。',
  '先指定一条会话后，我可以一直帮你盯紧它的上下文。',
]
const PRO_GREETINGS=[
  '直接查询会话进度或起草转发指令，发出前可核对目标、正文与附图。',
  '已就绪，可直接询问当前运行中的线程或快速检索历史记录。',
  '支持带图提问与草稿核对，不会在未经确认前自动发送。',
  '可先指定目标会话，缩小检索范围并提升定位精度。',
]

const STAGE_MODE_OPTIONS: ReadonlyArray<{ id: ButlerStageMode; label: string }> = [
  { id: 'stage', label: '交互舞台' },
  { id: 'orb', label: '悬浮灵球' },
  { id: 'off', label: '关闭' },
]

const AVATAR_OPTIONS: ReadonlyArray<{ id: ButlerAvatarId; label: string; desc: string }> = [
  { id: 'xiao-li', label: '猫娘小璃', desc: '灵巧猫耳 · 视线互动' },
  { id: 'pro-butler', label: '星轨管家', desc: '几何星盘 · 沉稳聚焦' },
  { id: 'cloud-fox', label: '绒耳灵狐', desc: '蓬松狐耳 · 轻盈灵动' },
  { id: 'custom', label: '自定义立绘', desc: '本地 2.5D 倾斜呼吸' },
]

const SCENE_OPTIONS: ReadonlyArray<{ id: ButlerSceneId; label: string; desc: string }> = [
  { id: 'aurora', label: '极夜微光', desc: '微冷极光与静谧星雾' },
  { id: 'sunset', label: '暖屿暮霞', desc: '琥珀晚霞与柔和晚风' },
  { id: 'forest', label: '松间雾岚', desc: '青松薄雾与清润浅绿' },
  { id: 'sakura', label: '樱雪月夜', desc: '月下绯樱与淡紫星尘' },
]

const PET_AVATAR_OPTIONS: ReadonlyArray<{ id: ComposerPetAvatarId; label: string }> = [
  { id: 'none', label: '不显示' },
  { id: 'xiao-li', label: '猫娘小璃' },
  { id: 'pro-orb', label: '星轨灵核' },
  { id: 'cloud-fox', label: '绒耳灵狐' },
  { id: 'custom', label: '自定义' },
]

const PET_SIZE_OPTIONS: ReadonlyArray<{ id: ComposerPetSize; label: string }> = [
  { id: 'small', label: '小' },
  { id: 'medium', label: '标准' },
  { id: 'large', label: '大' },
  { id: 'custom', label: '自定义' },
]

export function useButler(origin?:string){
  const [data,set]=useState(()=>({origin,...resetButlerState(false)}))
  const epoch=useRef(0)
  useEffect(()=>{epoch.current++;set({origin,...resetButlerState(false)})},[origin])
  function patch(diff:Partial<ButlerState>){set(old=>old.origin===origin?{...old,...diff}:old)}
  return {origin,state:data.origin===origin?data:empty,patch,epoch}
}

function MicIcon({size=15}:{size?:number}){
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="3.5" width="6" height="11" rx="3"/>
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6"/>
  </svg>
}

function SwitchRow({label,desc,checked,onToggle}:{label:string;desc?:string;checked:boolean;onToggle:(next:boolean)=>void}){
  return <div className="bl-switch-row">
    <div className="bl-switch-copy">
      <strong>{label}</strong>
      {desc&&<small>{desc}</small>}
    </div>
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      className="bl-switch"
      onClick={()=>onToggle(!checked)}
    >
      <span className="bl-switch-thumb" aria-hidden="true"/>
    </button>
  </div>
}

// Tiny safe inline Markdown formatter (React elements only, zero dangerouslySetInnerHTML).
// Handles **bold**, `inline code`, and preserves exact text content + line breaks.
function renderInlineMarkdown(text:string):ReactNode{
  if(!text.includes('**')&&!text.includes('`'))return text
  const token=/(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g
  const nodes:ReactNode[]=[]
  let last=0
  let key=0
  for(const match of text.matchAll(token)){
    const idx=match.index??0
    if(idx>last)nodes.push(text.slice(last,idx))
    const raw=match[0]
    if(raw.startsWith('`')){
      nodes.push(<code className="bl-inline-code" key={key++}>{raw.slice(1,-1)}</code>)
    }else{
      nodes.push(<strong key={key++}>{raw.slice(2,-2)}</strong>)
    }
    last=idx+raw.length
  }
  if(last<text.length)nodes.push(text.slice(last))
  return nodes.length?nodes.map((n,i)=><Fragment key={i}>{n}</Fragment>):text
}

function stripMarkdownForSpeech(text:string):string{
  return text.replace(/`([^`]+)`/g,'$1').replace(/\*\*([^*]+)\*\*/g,'$1').replace(/\[\d+\]/g,'').trim()
}

// Keep the identifier outside any truncated label. In the rare case where two
// different IDs share their suffix, show enough of each to tell them apart.
function sessionNumbers(rows: Row[]){
  const groups=new Map<string,Set<string>>()
  for(const row of rows){
    const suffix=row.id.slice(-6)
    const group=groups.get(suffix)??new Set<string>()
    group.add(row.id)
    groups.set(suffix,group)
  }
  return (id:string)=>{
    const suffix=id.slice(-6), group=groups.get(suffix)
    if(!group || group.size<2)return suffix
    let length=1
    const others=[...group].filter(v=>v!==id)
    while(length<id.length && others.some(v=>v.slice(0,length)===id.slice(0,length)))length++
    return length+7>=id.length?id:id.slice(0,length)+'…'+suffix
  }
}

function SessionMeta({row,number}:{row:Row;number:string}){
  return <small className="bl-session-meta">
    <span className="bl-agent-label">{names[row.agent]}</span>
    <span className="bl-meta-sep" aria-hidden="true">·</span>
    <span className="bl-project-label">{row.project||'未分组'}</span>
    <bdi className="bl-session-number" dir="ltr">#{number}</bdi>
  </small>
}

function formatSourceTime(ts?:number){
  if(!ts||!Number.isFinite(ts)||ts<946684800000)return ''
  const diff=Date.now()-ts
  if(diff>=0&&diff<60_000)return '刚刚'
  if(diff>=60_000&&diff<3600_000)return Math.floor(diff/60_000)+' 分钟前'
  if(diff>=3600_000&&diff<86400_000)return Math.floor(diff/3600_000)+' 小时前'
  const d=new Date(ts)
  const pad=(n:number)=>String(n).padStart(2,'0')
  return `${d.getMonth()+1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function ButlerButton({onOpen,online=true,hasActive=false}:{onOpen:()=>void;online?:boolean;hasActive?:boolean}){
  const [style]=useButlerStyle()
  const [companion]=useCompanionSettings()
  const portraitUrl=useCustomAsset('portrait')
  const hidden=useDocumentHidden()
  const reducedMotion=useReducedMotion()
  const pro=isProStyle(style)
  const avatar=resolveButlerAvatar(companion,pro)
  return <button type="button" className="bl-fab" data-online={online} data-active={hasActive?'true':undefined} onClick={onOpen}>
    <span className="bl-fab-icon">
      <ButlerMascot
        size={26}
        avatar={avatar}
        portraitUrl={portraitUrl}
        pro={pro}
        state={online?'idle':'offline'}
        compact
        paused={hidden||companion.lowPower||reducedMotion}
        breathingBlink={companion.motionBreathingBlink}
      />
      {online&&hasActive&&<span className="bl-fab-live" aria-hidden="true"/>}
    </span>
    <span className="bl-fab-label">管家</span>
  </button>
}

export function Butler({controller,app}:{controller:ReturnType<typeof useButler>;app:DeskDuoUIProps}){
  const {state:s,patch,origin,epoch}=controller
  const {threads,chat,chatActions:actions}=app
  const [style,setStyle]=useButlerStyle()
  const [companion,patchCompanion,patchPet]=useCompanionSettings()
  const portraitUrl=useCustomAsset('portrait')
  const backdropUrl=useCustomAsset('backdrop')
  const hidden=useDocumentHidden()
  const reducedMotion=useReducedMotion()
  const [settings,toggle]=useState(false)
  const [search,filter]=useState('')
  const [limit,expand]=useState(60)
  const [index,report]=useState<{count:number;missing?:string[]}>()
  const consentKey='agentrelay.butler.enabled:'+origin
  const [enabled,setEnabled]=useState(()=>{try{return localStorage.getItem(consentKey)==='yes'}catch{return false}})
  const [unavailable,explain]=useState('')
  const [attempt,recheck]=useState(0)
  const [probed,markReady]=useState(false)
  const [greetIndex,setGreetIndex]=useState(0)
  const [stageNote,setStageNote]=useState('')
  const [transient,setTransient]=useState<'speaking'|'warn'|'happy'|null>(null)
  const transientTimer=useRef<number|undefined>(undefined)
  const prevLineCount=useRef(0)
  const prevHint=useRef<string|undefined>(undefined)

  // Settings live preview states & local image upload feedback
  const [previewExpr,setPreviewExpr]=useState<StageExpression|null>(null)
  const previewExprTimer=useRef<number|undefined>(undefined)
  const [previewAction,setPreviewAction]=useState<{action:StageAction;seq:number}|null>(null)
  const previewActionSeq=useRef(1)
  const portraitInput=useRef<HTMLInputElement>(null)
  const backdropInput=useRef<HTMLInputElement>(null)
  const [portraitBusy,setPortraitBusy]=useState(false)
  const [portraitMsg,setPortraitMsg]=useState('')
  const [backdropBusy,setBackdropBusy]=useState(false)
  const [backdropMsg,setBackdropMsg]=useState('')
  const pendingSettingsOpen=useRef(false)
  const mountedRef=useRef(true)
  const latestOpenRef=useRef(s.open)
  const latestOriginRef=useRef(origin)
  const latestEnabledRef=useRef(enabled)
  const latestCompanionRef=useRef(companion)
  latestOpenRef.current=s.open
  latestOriginRef.current=origin
  latestEnabledRef.current=enabled
  latestCompanionRef.current=companion

  const ttsSupported=typeof window!=='undefined'&&Boolean(window.speechSynthesis)&&typeof SpeechSynthesisUtterance!=='undefined'

  function cancelSpeech(){
    if(!ttsSupported)return
    try{window.speechSynthesis.cancel()}catch{/* ignore */}
  }

  function speakText(text:string,rate=latestCompanionRef.current.voiceRate,pitch=latestCompanionRef.current.voicePitch){
    if(!ttsSupported)return
    if(typeof document!=='undefined'&&(document.hidden||document.visibilityState!=='visible'))return
    const clean=stripMarkdownForSpeech(text)
    if(!clean)return
    try{
      window.speechSynthesis.cancel()
      const utter=new SpeechSynthesisUtterance(clean.slice(0,400))
      utter.lang='zh-CN'
      utter.rate=rate
      utter.pitch=pitch
      window.speechSynthesis.speak(utter)
    }catch{/* ignore speech synthesis errors */}
  }

  function triggerTransient(kind:'speaking'|'warn'|'happy',ms:number){
    if(transientTimer.current!==undefined)window.clearTimeout(transientTimer.current)
    setTransient(kind)
    transientTimer.current=window.setTimeout(()=>{
      transientTimer.current=undefined
      setTransient(null)
    },ms)
  }

  function triggerPreviewExpr(expr:StageExpression){
    if(previewExprTimer.current!==undefined)window.clearTimeout(previewExprTimer.current)
    setPreviewExpr(expr)
    if(expr!=='idle'){
      previewExprTimer.current=window.setTimeout(()=>{
        previewExprTimer.current=undefined
        setPreviewExpr(null)
      },2200)
    }
  }

  function triggerPreviewAction(action:StageAction){
    setPreviewAction({action,seq:previewActionSeq.current++})
  }

  useEffect(()=>{
    mountedRef.current=true
    return ()=>{
      mountedRef.current=false
      if(transientTimer.current!==undefined)window.clearTimeout(transientTimer.current)
      if(previewExprTimer.current!==undefined)window.clearTimeout(previewExprTimer.current)
      cancelSpeech()
    }
  },[])

  useEffect(()=>{
    if(!s.open||!companion.voiceTts||!enabled||hidden){
      cancelSpeech()
    }
  },[s.open,companion.voiceTts,enabled,hidden,origin])

  // Allow ComposerPet "打开管家设置" to jump directly into the 角色 settings panel
  useEffect(()=>{
    const onOpenSettings=()=>{
      pendingSettingsOpen.current=true
      if(s.open&&enabled&&probed&&!unavailable){
        pendingSettingsOpen.current=false
        patch({picker:false})
        toggle(true)
      }
    }
    window.addEventListener(OPEN_BUTLER_SETTINGS_EVENT,onOpenSettings)
    return ()=>window.removeEventListener(OPEN_BUTLER_SETTINGS_EVENT,onOpenSettings)
  },[s.open,enabled,probed,unavailable])

  useEffect(()=>{
    if(pendingSettingsOpen.current&&s.open&&enabled&&probed&&!unavailable){
      pendingSettingsOpen.current=false
      patch({picker:false})
      toggle(true)
    }
  },[s.open,enabled,probed,unavailable])

  useEffect(()=>{
    const count=s.lines.length
    const last=s.lines[count-1]
    if(s.open&&count>prevLineCount.current&&last&&!last.mine&&s.draft===undefined){
      triggerTransient('speaking',1800)
    }
    prevLineCount.current=count
  },[s.lines,s.open,s.draft])

  useEffect(()=>{
    if(s.open&&s.hint&&s.hint!==prevHint.current&&!/转写/.test(s.hint)){
      triggerTransient('warn',600)
    }
    prevHint.current=s.hint
  },[s.hint,s.open])

  function enable(value:boolean){
    try{if(value)localStorage.setItem(consentKey,'yes');else localStorage.removeItem(consentKey)}catch{}
    setEnabled(value)
    if(!value)reset()
  }
  function reset(){
    cancelSpeech()
    stop(true)
    if(transientTimer.current!==undefined){window.clearTimeout(transientTimer.current);transientTimer.current=undefined}
    if(previewExprTimer.current!==undefined){window.clearTimeout(previewExprTimer.current);previewExprTimer.current=undefined}
    setTransient(null)
    setPreviewExpr(null)
    prevLineCount.current=0
    prevHint.current=undefined
    epoch.current++
    patch(resetButlerState(true))
    toggle(false)
    filter('')
    expand(60)
    report(undefined)
    setGreetIndex(0)
    setStageNote('')
    if(origin)void bridge.ask({gateway:origin,mode:'clear'}).catch(()=>{})
  }
  useEffect(()=>{
    if(!origin||!s.open||app.link.phase!=='connected')return
    let live=true
    explain('')
    bridge.ask({gateway:origin,mode:'status'}).then(result=>{
      if(!live)return
      markReady(result.available)
      if(!result.available)explain(result.reason==='disabled'?'这台电脑已关闭管家。':'请在电脑安装 DeepSeek Harness，添加 WorkBuddy 插件并登录。')
    }).catch(e=>{if(live){markReady(false);explain(e?.message||'暂时无法连接电脑管家。')}})
    return ()=>{live=false}
  },[s.open,origin,app.link.phase,attempt])
  useEffect(()=>{
    if(!enabled||!probed||!origin||!s.open||app.link.phase!=='connected')return
    let live=true
    async function sync(){
      if(document.hidden)return
      try{
        const result=await bridge.ask({gateway:origin,mode:'sync'})
        if(live&&result.kind==='sync')report(result)
      }catch{ /* foreground queries retry independently */ }
    }
    void sync()
    const timer=setInterval(sync,60000)
    return ()=>{live=false;clearInterval(timer)}
  },[s.open,origin,app.link.phase,enabled,probed,attempt])
  const [voice,setVoice]=useState('准备中')
  const pressed=useRef<{id:string;y:number;cancel:boolean}|undefined>(undefined)
  const [cancel,setCancel]=useState(false)
  const feed=useRef<HTMLDivElement>(null)
  const sending=useRef(false)
  const picking=useRef(false)
  const chooser=useRef<HTMLInputElement>(null)
  const [preparing,setPreparing]=useState(false)
  const importForSend=usePictureImport(app)
  const attached=(s.choices||[]).filter((_,i)=>s.include?.includes(i+1))
  const numberFor=useMemo(()=>sessionNumbers([
    ...threads,...(s.options??[]),...s.lines.flatMap(line=>line.sources??[]),
    ...(s.pinned?[s.pinned]:[]),...(s.target?[s.target]:[]),
  ]),[threads,s.options,s.lines,s.pinned,s.target])
  const online=app.link.phase==='connected' && !!origin
  const isPro=isProStyle(style)
  const resolvedAvatar=resolveButlerAvatar(companion,isPro)
  const defaultHeaderName=resolveDefaultButlerName(companion,isPro)
  const displayName=resolveButlerDisplayName(companion,isPro)
  const companionName=companion.customName.trim()||(resolvedAvatar==='cloud-fox'?'灵狐':isPro?'管家':'小璃')
  const styleBudget=useMemo(()=>getButlerStyleBudget(style,companion),[style,companion.customName,companion.callMe])
  const activeThread=useMemo(()=>pickButlerActiveThread(threads),[threads])
  const activeThreadBackground=Boolean(activeThread&&activeThread.state!=='waiting'&&activeThread.state!=='running'&&isConfirmedBackgroundThread(activeThread))
  const activeThreadChipLabel=activeThread
    ?(activeThread.state==='waiting'
      ?`查看待处理的 ${names[activeThread.agent]}`
      :activeThreadBackground
        ?`查看后台运行中的 ${names[activeThread.agent]}`
        :`查看运行中的 ${names[activeThread.agent]}`)
    :''
  const activeThreadPrompt=activeThread
    ?(activeThread.state==='waiting'
      ?`看看「${activeThread.title}」在等什么处理`
      :activeThreadBackground
        ?`查看「${activeThread.title}」的后台任务进展`
        :`查看「${activeThread.title}」的最新进展`)
    :''
  const activeThreadDotState=activeThread?(activeThreadBackground?'background':activeThread.state):undefined
  function stop(abort:boolean){
    const hold=pressed.current
    if(!hold)return
    hold.cancel ||= abort
    void bridge.finish({id:hold.id,cancel:hold.cancel}).catch(()=>{})
  }
  function close(){if(sending.current)return;cancelSpeech();stop(true);patch({open:false,picker:false});toggle(false)}
  useEffect(()=>{
    if(!s.open)return
    let live=true
    if(enabled&&probed){
      setVoice('准备中')
      bridge.prepare().then(()=>{if(live)setVoice('')},()=>{if(live)setVoice('语音不可用')})
    }
    return ()=>{live=false;stop(true);if(enabled&&probed)void bridge.release().catch(()=>{})}
  },[s.open,enabled,probed])
  useEffect(()=>{
    if(!s.open)return
    function back(e:Event){
      const d=(e as CustomEvent).detail
      if(d)d.handled=true
      if(settings)toggle(false)
      else if(s.picker)patch({picker:false})
      else close()
    }
    function pause(){if(document.hidden||document.visibilityState!=='visible'){cancelSpeech();stop(true)}}
    window.addEventListener('dd-back',back,true)
    document.addEventListener('visibilitychange',pause)
    return ()=>{stop(true);window.removeEventListener('dd-back',back,true);document.removeEventListener('visibilitychange',pause)}
  },[s.open,settings,s.picker])
  useEffect(()=>{if(feed.current)feed.current.scrollTop=feed.current.scrollHeight},[s.lines,s.busy,s.target,s.hint,s.open])
  if(!s.open)return null
  const selected=s.target && sameConversation(app.selected,s.target.ref)
  const handling=voice==='听你说'
  const locked=handling||s.busy||preparing
  const reason=s.target ? blockReason(s.target,chat,!!app.butlerReady && online)||pictureReason(app,attached.length):''
  const lines=s.lines
  const paused=hidden||!s.open
  const motionPaused=paused||companion.lowPower||reducedMotion
  const introState:MascotState=!online||!!unavailable?'offline':!probed?'thinking':'idle'
  const mascotState:MascotState=
    !online||!probed||!!unavailable?'offline'
    :handling?'listening'
    :s.busy?'thinking'
    :transient==='warn'?'warn'
    :s.draft!==undefined?'drafting'
    :transient==='speaking'?'speaking'
    :transient==='happy'?'happy'
    :'idle'

  function pokeStage(kind:'tap'|'pat'|'dizzy'='tap'){
    const bank=isPro?PRO_GREETINGS:CAT_GREETINGS
    if(kind==='pat'){
      setStageNote(isPro?'收到致意，随时准备协助。':'呼噜呼噜…摸头好舒服喵 ♥')
      return
    }
    if(kind==='dizzy'){
      setStageNote(isPro?'请慢一点，我一直都在。':'呜哇～戳得有点晕啦～')
      return
    }
    setStageNote('')
    setGreetIndex(i=>(i+1)%bank.length)
    if(online&&!handling&&!s.busy)triggerTransient('happy',1400)
  }

  async function onUploadPortrait(file?:File){
    if(!file||portraitBusy)return
    setPortraitBusy(true)
    setPortraitMsg('')
    try{
      const url=await compressLocalImage(file,{maxEdge:512,preserveAlpha:true})
      const saved=saveCustomPortrait(url)
      if(!saved)throw Error('浏览器存储空间不足，无法保存立绘。')
      setPortraitMsg('已本地压缩保存，仅存在当前设备。')
    }catch(e){
      setPortraitMsg((e as Error).message||'立绘处理失败，请换一张图片。')
    }finally{
      setPortraitBusy(false)
    }
  }

  async function onUploadBackdrop(file?:File){
    if(!file||backdropBusy)return
    setBackdropBusy(true)
    setBackdropMsg('')
    try{
      const url=await compressLocalImage(file,{maxEdge:720,preserveAlpha:false})
      const saved=saveCustomBackdrop(url)
      if(!saved)throw Error('浏览器存储空间不足，无法保存背景图。')
      setBackdropMsg('已本地压缩保存，仅存在当前设备。')
    }catch(e){
      setBackdropMsg((e as Error).message||'背景图处理失败，请换一张图片。')
    }finally{
      setBackdropBusy(false)
    }
  }

  function source(r:Source):Row{
    if(!origin||!r?.id||!(r.agent in names))throw Error('会话信息有误，请重新查询')
    const ref={gateway:origin,provider:r.agent,conversationId:r.id,scope:r.scope}
    return threads.find(t=>sameConversation(t.ref,ref))||{...r,ref}
  }
  function pick(row:Row){
    filter('')
    if(s.draft!==undefined){
      patch({target:row,picker:false,hint:''})
      app.onSelect(row.ref)
    }else patch({pinned:row,picker:false})
  }
  async function choose(files:File[]){
    if(!files.length||s.busy||picking.current||pressed.current)return
    const ticket=epoch.current
    picking.current=true
    setPreparing(true)
    patch({hint:''})
    try{
      const added=await preparePhotos(files,pictureLimit-s.photos.length)
      if(epoch.current!==ticket)return
      patch({photos:[...s.photos,...added]})
    }catch(e){if(epoch.current===ticket)patch({hint:(e as Error).message||'图片处理失败，请重选。'})}
    finally{picking.current=false;setPreparing(false)}
  }
  async function ask(value:string,options?:{pinned?:Row|null;preserveInput?:boolean}){
    const preserveInput=Boolean(options?.preserveInput)
    const hasPinnedOverride=Boolean(options&&'pinned' in options)
    const prevPinned=s.pinned
    const requestPinned=hasPinnedOverride?(options?.pinned??undefined):s.pinned
    const photos=preserveInput?[]:s.photos
    const text=value.trim()||(photos.length?'请帮我看看图片，解释一下图里的重要信息。':'')
    if(!text||s.busy||!online||pressed.current||picking.current)return
    cancelSpeech()
    const ticket=++epoch.current
    const requestOrigin=origin
    const next=[...lines,{mine:true,text,photos}].slice(-40)
    const optimistic:Partial<ButlerState>={
      busy:true,
      lines:next,
      hint:'',
      ...(!preserveInput?{input:'',photos:[]}:{}),
      ...(options?.pinned?{pinned:options.pinned}:{}),
    }
    patch(optimistic)
    try{
      const images=photos.length?await photoBlocks(photos):undefined
      const effectiveStyle=buildEffectiveButlerStyle(style,companion)
      const result=await bridge.ask({gateway:requestOrigin,text,style:effectiveStyle,images,
        previous:lines.filter(l=>l.mine).slice(-3).map(l=>l.text.slice(0,400)),
        pinned:toButlerPinned(requestPinned)})
      if(epoch.current!==ticket||latestOriginRef.current!==requestOrigin)return
      if(result.kind==='draft'){
        const rows=result.options.map(source)
        const target=rows.length===1&&result.index===0?rows[0]:undefined
        patch({busy:false,draft:result.text,options:rows,target,choices:photos,include:result.attach||[],why:result.why,lines:[...next,{text:target?'拟好了，请核对会话和内容。':'请选一下要发到哪条会话。'}]})
      }else if(result.kind==='reply'){
        patch({busy:false,lines:[...next,{text:result.reply,sources:result.sources?.map(source)}]})
        const liveCompanion=latestCompanionRef.current
        if(shouldSpeakButlerReply({
          mounted:mountedRef.current,
          epochMatches:epoch.current===ticket,
          isOpen:latestOpenRef.current,
          isEnabled:latestEnabledRef.current,
          visibilityState:typeof document!=='undefined'?document.visibilityState:undefined,
          documentHidden:typeof document!=='undefined'?document.hidden:false,
          voiceTts:liveCompanion.voiceTts,
          originMatches:Boolean(requestOrigin)&&latestOriginRef.current===requestOrigin,
          ttsSupported,
        })){
          speakText(result.reply,liveCompanion.voiceRate,liveCompanion.voicePitch)
        }
      }else throw Error('管家返回格式不正确')
    }catch(e){
      if(epoch.current===ticket&&latestOriginRef.current===requestOrigin){
        patch({
          busy:false,
          lines,
          hint:(e as Error).message||'没有收到回复，请稍后再试。',
          ...(!preserveInput?{input:value,photos}:{}),
          ...(options?.pinned?{pinned:prevPinned}:{}),
        })
      }
    }
  }
  async function deliver(){
    if(!s.target||!s.draft?.trim()||!selected||!actions||!chat||reason||sending.current)return
    sending.current=true
    const content=s.draft.trim()
    const detail=attached.length?'（附 '+attached.length+' 张图片）':''
    const next=[...lines,{text:'已请求向「'+s.target.title+'」发送'+detail+'。请在原会话查看回执。'}]
    patch({busy:true,hint:''})
    try{
      const a=attached.length?await importForSend(attached):actions
      a.draftChanged?.(content)
      patch({open:false,busy:false,lines:next,target:undefined,draft:undefined,pinned:undefined,options:undefined,
        choices:undefined,include:undefined,why:'',hint:''})
      await a.send(content,chat.running?'steer':'idle')
    }catch(e){
      patch({busy:false,hint:(e as Error).message||'请在原会话检查发送结果。'})
      actions.reportError?.(e)
    }
    finally{sending.current=false}
  }
  async function record(e:React.PointerEvent<HTMLButtonElement>){
    if(voice||pressed.current||picking.current||s.busy||!e.isPrimary)return
    cancelSpeech()
    const ticket=epoch.current
    e.currentTarget.setPointerCapture(e.pointerId)
    const hold={id:String(Date.now()),y:e.clientY,cancel:false}
    pressed.current=hold
    setCancel(false);setVoice('听你说');patch({hint:''})
    try {
      const {text}=await bridge.listen({id:hold.id})
      if(!hold.cancel&&epoch.current===ticket)patch(text?{input:(s.input+text).slice(0,2000),hint:'已在本机转写，可以修改后再发。'}:{hint:'没听清，请按住再说一次。'})
    }catch(e){if(!hold.cancel&&epoch.current===ticket)patch({hint:(e as Error).message})}
    finally{pressed.current=undefined;setVoice('')}
  }
  const list=(search?threads.filter(r=>(names[r.agent]+label(r)+' #'+numberFor(r.id)+' '+r.id).toLowerCase().includes(search.toLowerCase())):threads).slice(0,limit)
  const rowButton=(r:Row)=><button type="button" className="bl-row" key={conversationKey(r.ref)} disabled={s.busy} onClick={()=>pick(r)}>
    <span className="bl-row-icon" data-agent={r.agent}><AgentGlyph agent={r.agent} size={15}/></span>
    <span className="bl-row-body">
      <SessionMeta row={r} number={numberFor(r.id)}/>
      <span className="bl-row-title">{r.title}</span>
    </span>
    <ChevronRight size={15} className="bl-row-chevron"/>
  </button>

  const roomBackdropNode=<div className="bl-room-bg" aria-hidden="true">
    {companion.backdrop==='image'&&backdropUrl&&<>
      <img
        src={backdropUrl}
        alt=""
        className="bl-room-bg-img"
        style={{filter:`blur(${companion.backdropBlur}px)`}}
        draggable={false}
      />
      <span className="bl-room-bg-veil" style={{opacity:companion.backdropDim}}/>
    </>}
  </div>

  if(!enabled||!probed||unavailable)return <section
    className="bl"
    role="dialog"
    aria-label="管家"
    data-backdrop={companion.backdrop}
    data-scene={companion.backdrop==='scene'?companion.scene:undefined}
  >
    {roomBackdropNode}
    <header className="bl-header">
      <button type="button" className="bl-icon-btn" onClick={close} aria-label="返回"><ChevronLeft size={19}/></button>
      <span className="bl-avatar" data-state={introState}>
        <ButlerMascot size={32} avatar={resolvedAvatar} portraitUrl={portraitUrl} pro={isPro} state={introState} compact paused={motionPaused} breathingBlink={companion.motionBreathingBlink}/>
      </span>
      <div className="bl-head-title"><b>{displayName}</b><small>AgentRelay 智能协同</small></div>
    </header>
    <main className="bl-intro">
      <CompanionOrb size={76} avatar={resolvedAvatar} portraitUrl={portraitUrl} pro={isPro} state={introState} paused={motionPaused} breathingBlink={companion.motionBreathingBlink}/>
      <h2>让{companionName}帮你跟进工作</h2>
      <p className="bl-intro-sub">问进度、看图片，或让{companionName}向原会话传话。转发前可以核对文字、目标和附图。</p>
      <div className="bl-card bl-intro-card">
        <div className="bl-card-kicker"><span className="bl-spark-dot"/><b>WorkBuddy · DeepSeek Flash</b></div>
        <p>电脑会把你的提问、角色、最近三次提问和选中的图片交给外部模型。查进度时，还会发送匹配会话的近期对话片段。</p>
        <small>语音在手机上转写。可在「角色」中停用管家，其他智能体不受影响。</small>
      </div>
      <p className="bl-status-line" role="status">{!online?'请先连接已配对的电脑。':unavailable||(!probed?'正在检查电脑上的管家服务…':'')}</p>
      {unavailable
        ?<button type="button" className="bl-btn bl-full" onClick={()=>recheck(v=>v+1)}>重新检查</button>
        :<button type="button" className="bl-btn bl-primary bl-full" disabled={!online||!probed} onClick={()=>enable(true)}>在这台手机上启用</button>}
    </main>
  </section>

  const canSend=online&&!locked&&(Boolean(s.input.trim())||s.photos.length>0)
  const greetings=isPro?PRO_GREETINGS:CAT_GREETINGS
  const greetingText=stageNote||greetings[greetIndex%greetings.length]
  const indexSummary=online
    ?(index?`已连接 · ${index.count} 条会话索引${index.missing?.length?'（部分）':''}`:`已连接 · ${threads.length} 条会话就绪`)
    :'等待电脑连接'
  const petSnoozed=Boolean(companion.pet.hiddenUntil&&companion.pet.hiddenUntil>Date.now())
  const isRoomWelcome=!settings&&!s.picker&&!lines.length&&companion.stageMode==='stage'

  return <section
    className="bl"
    role="dialog"
    aria-label="管家"
    data-room={isRoomWelcome?'true':undefined}
    data-backdrop={companion.backdrop}
    data-scene={companion.backdrop==='scene'?companion.scene:undefined}
    data-talk={companion.talkStyle}
  >
    {roomBackdropNode}
    <header className="bl-header" data-room={isRoomWelcome?'true':undefined}>
      <button type="button" className="bl-icon-btn" onClick={close} aria-label="返回"><ChevronLeft size={19}/></button>
      <span className="bl-avatar" data-state={mascotState}>
        <ButlerMascot size={32} avatar={resolvedAvatar} portraitUrl={portraitUrl} pro={isPro} state={mascotState} compact paused={motionPaused} breathingBlink={companion.motionBreathingBlink}/>
      </span>
      <div className="bl-head-title">
        <span className="bl-head-name"><b>{displayName}</b><span className="bl-live-dot" data-online={online}/></span>
        <small>{online?'DeepSeek Flash'+(index?' · '+index.count+' 条'+(index.missing?.length?'（部分）':''):''):'等待电脑连接'}</small>
      </div>
      <button type="button" className={'bl-head-action'+(settings?' active':'')} disabled={locked} onClick={()=>{patch({picker:false});toggle(!settings)}}>{settings?'完成':'角色'}</button>
    </header>
    {settings?<main className="bl-settings">
      {/* 0. Live Interactive Stage Preview + Expression/Action Test Strip */}
      <div className="bl-panel bl-stage-preview-panel">
        <div className="bl-panel-head">
          <h3>实时互动预览</h3>
          <small>{companion.stageMode==='off'?'舞台已关闭（仅预览）':companion.lowPower?'低功耗模式':'轻点 · 摸头 · 滑动视线'}</small>
        </div>
        <ButlerStage
          settings={companion}
          avatar={resolvedAvatar}
          state={mascotState}
          portraitUrl={portraitUrl}
          backdropUrl={backdropUrl}
          paused={paused}
          variant="preview"
          previewExpression={previewExpr}
          actionTrigger={previewAction}
          ariaLabel={`预览 ${displayName} 互动舞台`}
        />
        <div className="bl-test-strip">
          <div className="bl-test-head">
            <span>动作与表情 · 试一下</span>
            {previewExpr&&previewExpr!=='idle'&&<button type="button" className="bl-mini-reset" onClick={()=>triggerPreviewExpr('idle')}>恢复平静</button>}
          </div>
          <div className="bl-chip-row" role="group" aria-label="表情试看">
            {STAGE_EXPRESSIONS.map(exp=>(
              <button
                type="button"
                key={exp.id}
                className={'bl-test-chip'+(previewExpr===exp.id?' active':'')}
                aria-pressed={previewExpr===exp.id}
                onClick={()=>triggerPreviewExpr(exp.id)}
              >{exp.label}</button>
            ))}
          </div>
          <div className="bl-chip-row" role="group" aria-label="动作试看">
            {STAGE_ACTIONS.map(act=>(
              <button
                type="button"
                key={act.id}
                className="bl-test-chip bl-test-action"
                onClick={()=>triggerPreviewAction(act.id)}
              >{act.label}</button>
            ))}
          </div>
        </div>
      </div>

      {/* 1. 形象与舞台 */}
      <div className="bl-panel bl-group-stack">
        <h3>形象与舞台</h3>
        <div className="bl-seg-group" role="radiogroup" aria-label="舞台模式">
          {STAGE_MODE_OPTIONS.map(opt=>(
            <button
              type="button"
              key={opt.id}
              role="radio"
              aria-checked={companion.stageMode===opt.id}
              className={'bl-seg-btn'+(companion.stageMode===opt.id?' active':'')}
              onClick={()=>patchCompanion({stageMode:opt.id})}
            >{opt.label}</button>
          ))}
        </div>

        <div className="bl-avatar-grid" role="radiogroup" aria-label="角色形象">
          {AVATAR_OPTIONS.map(opt=>{
            const active=resolvedAvatar===opt.id
            return <button
              type="button"
              key={opt.id}
              role="radio"
              aria-checked={active}
              className={'bl-avatar-card'+(active?' active':'')}
              onClick={()=>patchCompanion({avatar:opt.id,avatarLocked:true})}
            >
              <span className="bl-avatar-thumb">
                {opt.id==='custom'&&!portraitUrl
                  ?<span className="bl-avatar-upload-mark" aria-hidden="true">+</span>
                  :<ButlerMascot size={34} avatar={opt.id} portraitUrl={portraitUrl} state={active?'happy':'idle'} compact paused={motionPaused} breathingBlink={companion.motionBreathingBlink}/>}
              </span>
              <span className="bl-avatar-copy">
                <b>{opt.label}</b>
                <small>{opt.desc}</small>
              </span>
              {active&&<span className="bl-role-check" aria-hidden="true">✓</span>}
            </button>
          })}
        </div>

        {(resolvedAvatar==='custom'||portraitUrl)&&<div className="bl-upload-box">
          <input
            ref={portraitInput}
            type="file"
            accept="image/*"
            hidden
            onChange={e=>{
              const file=e.currentTarget.files?.[0]
              e.currentTarget.value=''
              void onUploadPortrait(file)
            }}
          />
          <div className="bl-upload-actions">
            <button
              type="button"
              className="bl-btn bl-upload-btn"
              disabled={portraitBusy}
              onClick={()=>portraitInput.current?.click()}
            >{portraitBusy?'压缩中…':portraitUrl?'更换立绘':'上传立绘照片'}</button>
            {portraitUrl&&<button
              type="button"
              className="bl-btn bl-ghost"
              disabled={portraitBusy}
              onClick={()=>{saveCustomPortrait(null);setPortraitMsg('已移除自定义立绘。')}}
            >移除立绘</button>}
          </div>
          <small className="bl-upload-note">{portraitMsg||'仅在手机本地压缩为 <=120 KB 保存，不上传云端。'}</small>
        </div>}

        {companion.stageMode!=='off'&&<div className="bl-sliders">
          <div className="bl-slider-head">
            <span>取景与缩放</span>
            <button
              type="button"
              className="bl-mini-reset"
              onClick={()=>patchCompanion({scale:1,offsetX:0,offsetY:0})}
            >复位取景</button>
          </div>
          <label className="bl-slider-row">
            <span>缩放</span>
            <input
              type="range"
              min={60}
              max={160}
              step={5}
              value={Math.round(companion.scale*100)}
              onChange={e=>patchCompanion({scale:Number(e.target.value)/100})}
            />
            <b>{Math.round(companion.scale*100)}%</b>
          </label>
          <label className="bl-slider-row">
            <span>横向偏移</span>
            <input
              type="range"
              min={-30}
              max={30}
              step={2}
              value={companion.offsetX}
              onChange={e=>patchCompanion({offsetX:Number(e.target.value)})}
            />
            <b>{companion.offsetX>0?`+${companion.offsetX}%`:`${companion.offsetX}%`}</b>
          </label>
          <label className="bl-slider-row">
            <span>纵向偏移</span>
            <input
              type="range"
              min={-40}
              max={40}
              step={2}
              value={companion.offsetY}
              onChange={e=>patchCompanion({offsetY:Number(e.target.value)})}
            />
            <b>{companion.offsetY>0?`+${companion.offsetY}%`:`${companion.offsetY}%`}</b>
          </label>
        </div>}
      </div>

      {/* 2. 互动与性能 */}
      <div className="bl-panel bl-switch-list">
        <h3>互动与性能</h3>
        <SwitchRow
          label="呼吸与眨眼"
          desc="待机时轻柔起伏与自然眨眼"
          checked={companion.motionBreathingBlink}
          onToggle={v=>patchCompanion({motionBreathingBlink:v})}
        />
        <SwitchRow
          label="视线跟随"
          desc="眼神与 2.5D 立绘随指尖方向轻转"
          checked={companion.gazeTracking}
          onToggle={v=>patchCompanion({gazeTracking:v})}
        />
        <SwitchRow
          label="触摸互动"
          desc="摸头害羞、轻点跳跃、连点三下微晕"
          checked={companion.touchReactions}
          onToggle={v=>patchCompanion({touchReactions:v})}
        />
        <SwitchRow
          label="低功耗模式"
          desc="暂停连续动画与 3D 倾斜以省电"
          checked={companion.lowPower}
          onToggle={v=>patchCompanion({lowPower:v})}
        />
      </div>

      {/* 3. 小屋外观 */}
      <div className="bl-panel bl-group-stack">
        <h3>小屋外观</h3>
        <div className="bl-sub-label">聊天样式</div>
        <div className="bl-seg-group" role="radiogroup" aria-label="聊天样式">
          {([['bubbles','气泡'],['page','纯文字']] as ReadonlyArray<[ButlerTalkStyle,string]>).map(([id,text])=>(
            <button
              type="button"
              key={id}
              role="radio"
              aria-checked={companion.talkStyle===id}
              className={'bl-seg-btn'+(companion.talkStyle===id?' active':'')}
              onClick={()=>patchCompanion({talkStyle:id})}
            >{text}</button>
          ))}
        </div>

        <div className="bl-sub-label">房间背景</div>
        <div className="bl-seg-group" role="radiogroup" aria-label="房间背景">
          {([['theme','跟随主题'],['scene','精选景致'],['image','自定义背景图']] as ReadonlyArray<[ButlerBackdropMode,string]>).map(([id,text])=>(
            <button
              type="button"
              key={id}
              role="radio"
              aria-checked={companion.backdrop===id}
              className={'bl-seg-btn'+(companion.backdrop===id?' active':'')}
              onClick={()=>patchCompanion({backdrop:id})}
            >{text}</button>
          ))}
        </div>

        {companion.backdrop==='scene'&&<div className="bl-scene-grid" role="radiogroup" aria-label="精选景致">
          {SCENE_OPTIONS.map(sc=>{
            const active=companion.scene===sc.id
            return <button
              type="button"
              key={sc.id}
              role="radio"
              aria-checked={active}
              className={'bl-scene-card'+(active?' active':'')}
              data-scene={sc.id}
              onClick={()=>patchCompanion({scene:sc.id,backdrop:'scene'})}
            >
              <span className="bl-scene-swatch" data-scene={sc.id} aria-hidden="true"/>
              <span className="bl-scene-copy">
                <b>{sc.label}</b>
                <small>{sc.desc}</small>
              </span>
            </button>
          })}
        </div>}

        {companion.backdrop==='image'&&<div className="bl-upload-box">
          <input
            ref={backdropInput}
            type="file"
            accept="image/*"
            hidden
            onChange={e=>{
              const file=e.currentTarget.files?.[0]
              e.currentTarget.value=''
              void onUploadBackdrop(file)
            }}
          />
          <div className="bl-upload-actions">
            <button
              type="button"
              className="bl-btn bl-upload-btn"
              disabled={backdropBusy}
              onClick={()=>backdropInput.current?.click()}
            >{backdropBusy?'压缩中…':backdropUrl?'更换背景图':'上传背景图'}</button>
            {backdropUrl&&<button
              type="button"
              className="bl-btn bl-ghost"
              disabled={backdropBusy}
              onClick={()=>{saveCustomBackdrop(null);setBackdropMsg('已清除自定义背景图。')}}
            >移除背景</button>}
          </div>
          <small className="bl-upload-note">{backdropMsg||'本地压缩为 <=120 KB，可调节模糊与暗色遮罩。'}</small>
          {backdropUrl&&<div className="bl-sliders">
            <label className="bl-slider-row">
              <span>模糊</span>
              <input
                type="range"
                min={0}
                max={24}
                step={1}
                value={companion.backdropBlur}
                onChange={e=>patchCompanion({backdropBlur:Number(e.target.value)})}
              />
              <b>{companion.backdropBlur}px</b>
            </label>
            <label className="bl-slider-row">
              <span>遮罩</span>
              <input
                type="range"
                min={0}
                max={68}
                step={2}
                value={Math.round(companion.backdropDim*100)}
                onChange={e=>patchCompanion({backdropDim:Number(e.target.value)/100})}
              />
              <b>{Math.round(companion.backdropDim*100)}%</b>
            </label>
          </div>}
        </div>}
      </div>

      {/* 4. 输入框小宠 */}
      <div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>输入框小宠</h3>
          {petSnoozed&&<button type="button" className="bl-mini-reset" onClick={()=>patchPet({hiddenUntil:undefined})}>立即显示</button>}
        </div>
        <div className="bl-pet-card-grid" role="radiogroup" aria-label="输入框小宠形象">
          {PET_AVATAR_OPTIONS.map(opt=>{
            const active=companion.pet.avatar===opt.id&&!petSnoozed
            const isChibiOpt=opt.id==='xiao-li'||opt.id==='cloud-fox'
            const optAvatar:ButlerAvatarId=opt.id==='pro-orb'?'pro-butler':opt.id==='cloud-fox'?'cloud-fox':opt.id==='custom'?'custom':'xiao-li'
            return <button
              type="button"
              key={opt.id}
              role="radio"
              aria-checked={active}
              className={'bl-pet-card'+(active?' active':'')}
              onClick={()=>patchPet({avatar:opt.id,hiddenUntil:undefined})}
            >
              <span className="bl-pet-card-stage" aria-hidden="true">
                {opt.id==='none'?(
                  <span className="bl-pet-card-none">∅</span>
                ):opt.id==='custom'&&!portraitUrl?(
                  <span className="bl-pet-card-none">+</span>
                ):(
                  <span className={isChibiOpt?'bl-pet-card-perch is-chibi':'bl-pet-card-perch'}>
                    <ButlerMascot
                      size={isChibiOpt?42:28}
                      avatar={optAvatar}
                      portraitUrl={portraitUrl}
                      state={active?'happy':'idle'}
                      variant={isChibiOpt?'chibi':'badge'}
                      compact={!isChibiOpt}
                      paused={motionPaused}
                      breathingBlink={companion.motionBreathingBlink}
                    />
                  </span>
                )}
                <span className="bl-pet-card-bar"/>
              </span>
              <span className="bl-pet-card-label">{opt.label}</span>
            </button>
          })}
        </div>
        {companion.pet.avatar!=='none'&&<>
          <div className="bl-sub-label">小宠尺寸</div>
          <div className="bl-seg-group" role="radiogroup" aria-label="小宠尺寸">
            {PET_SIZE_OPTIONS.map(opt=>(
              <button
                type="button"
                key={opt.id}
                role="radio"
                aria-checked={companion.pet.size===opt.id}
                className={'bl-seg-btn'+(companion.pet.size===opt.id?' active':'')}
                onClick={()=>patchPet({size:opt.id})}
              >{opt.label}</button>
            ))}
          </div>
          {companion.pet.size==='custom'&&<label className="bl-slider-row">
            <span>自定义大小</span>
            <input
              type="range"
              min={32}
              max={80}
              step={2}
              value={companion.pet.customPx}
              onChange={e=>patchPet({customPx:Number(e.target.value)})}
            />
            <b>{companion.pet.customPx}px</b>
          </label>}
          <div className="bl-switch-list bl-switch-list-tight">
            <SwitchRow
              label="安静模式"
              desc="点击小宠时不弹出状态小气泡"
              checked={companion.pet.quiet}
              onToggle={v=>patchPet({quiet:v})}
            />
            <SwitchRow
              label="闲着时变淡"
              desc="空闲 10 秒后自动柔和半透明"
              checked={companion.pet.fadeIdle}
              onToggle={v=>patchPet({fadeIdle:v})}
            />
          </div>
        </>}
      </div>

      {/* 5. 人设与称呼 */}
      <div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>人设与称呼</h3>
          <button
            type="button"
            className="bl-mini-reset"
            onClick={()=>{
              setStyle(roles[0])
              resetCompanionSettings()
              setPreviewExpr(null)
              setGreetIndex(0)
              setStageNote('')
            }}
          >恢复默认</button>
        </div>
        <div className="bl-role-grid">
          {roles.map((r,i)=>{
            const active=r===style
            return <button type="button" className={'bl-role-card'+(active?' active':'')} key={r} onClick={()=>{
              setStyle(r)
              setGreetIndex(0)
              setStageNote('')
              if(!companion.avatarLocked||companion.avatar==='xiao-li'||companion.avatar==='pro-butler'){
                patchCompanion({avatar:i===1?'pro-butler':'xiao-li',avatarLocked:false})
              }
            }}>
              <span className="bl-avatar"><ButlerMascot size={32} pro={i===1} state={active?'happy':'idle'} compact paused={motionPaused}/></span>
              <span className="bl-role-text">
                <b>{i?'简洁管家':'猫娘小璃'}</b>
                <small>{i?'简洁直接，先说结论':'灵巧温柔，言简意赅'}</small>
              </span>
              {active&&<span className="bl-role-check" aria-hidden="true">✓</span>}
            </button>
          })}
        </div>

        <div className="bl-name-grid">
          <label className="bl-input-field">
            <span>伙伴名字</span>
            <input
              className="bl-field bl-single-input"
              maxLength={16}
              placeholder={defaultHeaderName}
              value={companion.customName}
              onChange={e=>patchCompanion({customName:e.target.value})}
            />
          </label>
          <label className="bl-input-field">
            <span>她怎么叫你</span>
            <input
              className="bl-field bl-single-input"
              maxLength={16}
              placeholder="如：小周、老板"
              value={companion.callMe}
              onChange={e=>patchCompanion({callMe:e.target.value})}
            />
          </label>
        </div>

        <div className="bl-panel-head bl-sub-head">
          <h3>自定义名字和语气</h3>
          <small className={'bl-style-count'+(styleBudget.overLimit?' warn':'')}>{styleBudget.rawLength}/{styleBudget.maxTotal}</small>
        </div>
        <textarea className="bl-field" rows={3} maxLength={styleBudget.maxBase} value={style} onChange={e=>setStyle(e.target.value)}/>
        <small className={'bl-style-hint'+(styleBudget.overLimit?' warn':'')}>
          {styleBudget.overLimit
            ?`已超出合成上限 ${styleBudget.rawLength-styleBudget.maxTotal} 字，发送时将完整保留名字与称呼并截断说明末尾。`
            :styleBudget.suffixLength>0
              ?`含名字/称呼共 ${styleBudget.rawLength}/${styleBudget.maxTotal} 字，说明还可输入 ${styleBudget.remaining} 字。`
              :`还可输入 ${styleBudget.remaining} 字（含名字与称呼总计不超过 ${styleBudget.maxTotal} 字）。`}
        </small>
      </div>

      {/* 6. 语音播报 (TTS, optional when Web Speech API is supported) */}
      {ttsSupported&&<div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>语音播报</h3>
          <button
            type="button"
            className="bl-mini-reset"
            onClick={()=>speakText(`你好呀，我是${displayName}，随时为你跟进工作进度。`)}
          >试听</button>
        </div>
        <SwitchRow
          label="语音播报回复"
          desc="收到管家回复时自动用系统语音朗读"
          checked={companion.voiceTts}
          onToggle={v=>{
            if(!v)cancelSpeech()
            patchCompanion({voiceTts:v})
          }}
        />
        <div className="bl-sliders">
          <label className="bl-slider-row">
            <span>语速</span>
            <input
              type="range"
              min={75}
              max={135}
              step={5}
              value={Math.round(companion.voiceRate*100)}
              onChange={e=>patchCompanion({voiceRate:Number(e.target.value)/100})}
            />
            <b>{companion.voiceRate.toFixed(2)}×</b>
          </label>
          <label className="bl-slider-row">
            <span>音调</span>
            <input
              type="range"
              min={80}
              max={130}
              step={5}
              value={Math.round(companion.voicePitch*100)}
              onChange={e=>patchCompanion({voicePitch:Number(e.target.value)/100})}
            />
            <b>{companion.voicePitch.toFixed(2)}</b>
          </label>
        </div>
      </div>}

      <div className="bl-panel bl-privacy-box">
        <small>角色只影响聊天。语音在手机转写。WorkBuddy 会收到你的文字、角色设定和最近三次提问，查进度时还会收到相关会话最近的对话片段。带图提问时，所选图片会交给 WorkBuddy 看图。转发给工作线程前可修改附图。</small>
      </div>
      <div className="bl-panel bl-danger-group">
        <button type="button" className="bl-btn bl-full" disabled={locked} onClick={reset}>清空本次管家对话</button>
        <button type="button" className="bl-btn bl-danger bl-full" disabled={locked} onClick={()=>enable(false)}>停用管家并清空本次对话</button>
      </div>
    </main>:s.picker?<main className="bl-picker">
      <div className="bl-picker-bar">
        <button type="button" className="bl-chip-btn" onClick={()=>patch({picker:false})}><ChevronLeft size={15}/>返回管家</button>
        <span className="bl-picker-count">{list.length} 条会话</span>
      </div>
      <label className="bl-search-box">
        <SearchIcon size={16}/>
        <input placeholder="搜索项目、会话或智能体" value={search} onChange={e=>filter(e.target.value)}/>
        {search&&<button type="button" className="bl-search-clear" aria-label="清空搜索" onClick={()=>filter('')}><CloseIcon size={14}/></button>}
      </label>
      <div className="bl-picker-list">
        {list.map(rowButton)}
        {!list.length&&<p className="bl-empty">没有匹配的会话</p>}
      </div>
      {list.length===limit
        ?<button type="button" className="bl-btn bl-full" onClick={()=>expand(limit+60)}>显示更多</button>
        :app.hasMoreThreads&&<button type="button" className="bl-btn bl-full" onClick={app.onLoadMoreThreads}>加载更早的会话</button>}
    </main>:<>
    <main ref={feed} className={'bl-feed'+(isRoomWelcome?' bl-feed-room':'')} data-talk={companion.talkStyle}>
      {!lines.length&&(isRoomWelcome?(
        <div className="bl-welcome bl-welcome-room" data-stage-mode="stage">
          <ButlerStage
            settings={companion}
            avatar={resolvedAvatar}
            state={mascotState}
            portraitUrl={portraitUrl}
            backdropUrl={backdropUrl}
            paused={paused}
            variant="welcome"
            onInteract={pokeStage}
            ariaLabel={isPro?`和${companionName}打个招呼`:`摸摸${companionName}`}
          />
          <div className="bl-room-overlay">
            <span className="bl-status-pill bl-room-pill" data-online={online}>
              <span className="bl-live-dot" data-online={online} aria-hidden="true"/>
              <span>{indexSummary}</span>
            </span>
            <p className="bl-room-caption">{greetingText}</p>
            <div className="bl-quick-chips">
              <button type="button" className="bl-quick-btn" disabled={!online||locked||!!s.photos.length} onClick={()=>void ask('哪些线程在跑？',{pinned:null,preserveInput:true})}><SparkIcon size={14}/>哪些线程在跑？</button>
              <button type="button" className="bl-quick-btn" disabled={locked} onClick={()=>patch({picker:true})}><FolderIcon size={14}/>选一条会话</button>
              {activeThread&&<button type="button" className="bl-quick-btn bl-quick-live" disabled={!online||locked||!!s.photos.length}
                onClick={()=>void ask(activeThreadPrompt,{pinned:activeThread,preserveInput:true})}>
                <span className="bl-quick-dot" data-state={activeThreadDotState} aria-hidden="true"/>
                {activeThreadChipLabel}
              </button>}
            </div>
          </div>
        </div>
      ):(
        <div className="bl-welcome" data-stage-mode={companion.stageMode}>
          {companion.stageMode==='orb'&&(
            <CompanionOrb
              size={80}
              avatar={resolvedAvatar}
              portraitUrl={portraitUrl}
              pro={isPro}
              state={mascotState}
              paused={motionPaused}
              breathingBlink={companion.motionBreathingBlink}
              interactive
              onClick={()=>pokeStage('tap')}
              ariaLabel={isPro?`和${companionName}打个招呼`:`摸摸${companionName}`}
            />
          )}
          <span className="bl-status-pill" data-online={online}>
            <span className="bl-live-dot" data-online={online} aria-hidden="true"/>
            <span>{indexSummary}</span>
          </span>
          <h2>{isPro?'需要跟进哪项工作？':'今天想安排什么？'}</h2>
          <p className="bl-welcome-sub">{greetingText}</p>
          <div className="bl-quick-chips">
            <button type="button" className="bl-quick-btn" disabled={!online||locked||!!s.photos.length} onClick={()=>void ask('哪些线程在跑？',{pinned:null,preserveInput:true})}><SparkIcon size={14}/>哪些线程在跑？</button>
            <button type="button" className="bl-quick-btn" disabled={locked} onClick={()=>patch({picker:true})}><FolderIcon size={14}/>选一条会话</button>
            {activeThread&&<button type="button" className="bl-quick-btn bl-quick-live" disabled={!online||locked||!!s.photos.length}
              onClick={()=>void ask(activeThreadPrompt,{pinned:activeThread,preserveInput:true})}>
              <span className="bl-quick-dot" data-state={activeThreadDotState} aria-hidden="true"/>
              {activeThreadChipLabel}
            </button>}
          </div>
        </div>
      ))}
      {lines.map((l,i)=>{
        const prevSame=i>0&&Boolean(lines[i-1]?.mine)===Boolean(l.mine)
        const nextSame=i<lines.length-1&&Boolean(lines[i+1]?.mine)===Boolean(l.mine)
        const cls='bl-msg'+(l.mine?' mine':'')+(prevSame?' prev-same':'')+(nextSame?' next-same':'')
        return <div key={i} className={cls}>
          {!l.mine&&companion.talkStyle==='page'&&!prevSame&&<span className="bl-msg-speaker" aria-hidden="true">{displayName}</span>}
          {!!l.photos?.length&&<div className="bl-msg-media"><Pictures photos={l.photos}/>
            {s.draft===undefined&&<button type="button" className="bl-reuse" disabled={locked||!!s.photos.length}
              onClick={()=>patch({photos:l.photos!,hint:''})}>再用这组图</button>}</div>}
          <span className="bl-msg-text">{l.mine?l.text:renderInlineMarkdown(l.text)}</span>
          {!!l.sources?.length&&<div className="bl-sources">{l.sources.map((row,j)=>{
            const ts=formatSourceTime(row.updatedAt)
            return <button type="button" key={conversationKey(row.ref)} className="bl-source" disabled={locked}
              onClick={()=>{close();app.onSelect(row.ref)}}>
              <span className="bl-source-top">
                <span className="bl-source-idx">{j+1}</span>
                <AgentGlyph agent={row.agent} size={13}/>
                <SessionMeta row={row} number={numberFor(row.id)}/>
              </span>
              <span className="bl-source-title">{row.title}</span>
              <span className="bl-source-foot"><small>{ts?ts+' · ':''}查看原会话</small><ChevronRight size={13}/></span>
            </button>
          })}</div>}
        </div>
      })}
      {s.busy&&<div className="bl-thinking" role="status">
        <span className="bl-dots" aria-hidden="true"><i/><i/><i/></span>
        <span>{s.draft!==undefined?'正在核对附件…':lines.at(-1)?.photos?.length?`${companionName}正在看图…`:isPro?'正在检索会话与进度…':`${companionName}正在理解问题、核对会话…`}</span>
      </div>}
      {s.draft!==undefined&&<div className="bl-card bl-draft-card">
        <div className="bl-card-head">
          <span className="bl-card-badge"><span className="bl-card-dot"/>待确认 · 尚未发送</span>
          <button type="button" className="bl-link-chip" disabled={s.busy} onClick={()=>patch({picker:true})}>{s.target?'换一条会话':'搜索全部会话'}</button>
        </div>
        <div className="bl-target-group">{s.target?rowButton(s.target):s.options?.map(rowButton)}</div>
        {!!s.choices?.length&&<div className="bl-draft-media">
          <p className="bl-suggestion">{s.why?(isPro?'管家建议 · ':`${companionName}的建议 · `)+s.why:'点选下方要转发的图片'}</p>
          <Pictures photos={s.choices} selected={s.include||[]} disabled={s.busy} toggle={n=>{
            const chosen=s.include||[]
            patch({include:chosen.includes(n)?chosen.filter(i=>i!==n):[...chosen,n],hint:''})
          }}/>
          <small className="bl-media-note">{attached.length?'将转发 '+attached.length+' 张图片，可点选调整':'只转发文字，未勾选图片'}</small>
        </div>}
        {s.hint&&<p className="bl-error">{s.hint}</p>}
        <textarea className="bl-field bl-draft-input" disabled={s.busy} rows={3} value={s.draft} maxLength={2000} onChange={e=>patch({draft:e.target.value})}/>
        {selected&&chat?.claude&&<div className="bl-route-strip">
          <small>{chat.claude.route==='desktop'?'Claude 桌面直连':chat.claude.routeChoices&&!chat.claude.route?'未选择模式':'Claude WSL CLI'}</small>
          {chat.claude.routeChoices&&!chat.claude.route&&<button type="button" className="bl-chip-btn bl-accent-chip" onClick={()=>actions?.chooseClaudeRoute?.('desktop')}>选择桌面直连</button>}
        </div>}
        {selected&&reason&&<div className="bl-block-note"><span>{reason}</span><button type="button" className="bl-link-chip" onClick={close}>查看原会话</button></div>}
        <div className="bl-actions bl-card-actions">
          <button type="button" className="bl-btn bl-ghost" disabled={s.busy} onClick={()=>patch({draft:undefined,target:undefined,options:undefined,choices:undefined,include:undefined,why:undefined,hint:undefined})}>取消</button>
          {s.target&&(!selected
            ?<button type="button" className="bl-btn bl-primary" onClick={()=>pick(s.target!)}>核对原会话</button>
            :<button type="button" className="bl-btn bl-primary" disabled={s.busy||!!reason||!s.draft.trim()} onClick={deliver}>{chat?.running?'确认追加':'确认发送'}{attached.length?' · '+attached.length+' 图':''}</button>)}
        </div>
      </div>}
    </main>
    {s.draft===undefined&&<footer className="bl-dock">
      {s.pinned&&<div className="bl-pinned-bar">
        <span className="bl-pinned-pill">
          <AgentGlyph agent={s.pinned.agent} size={13}/>
          <span>已指定 {names[s.pinned.agent]} · {s.pinned.title}</span>
          <bdi className="bl-session-number" dir="ltr">#{numberFor(s.pinned.id)}</bdi>
        </span>
      </div>}
      {(s.hint||preparing||s.photos.length>0)&&<small className={'bl-dock-hint'+(s.hint&&!/转写/.test(s.hint)?' warn':'')}>
        {s.hint||(preparing?'正在处理图片…':'点提问后，'+s.photos.length+' 张图将交给 WorkBuddy · Flash')}
      </small>}
      <Pictures photos={s.photos} disabled={locked} remove={i=>patch({photos:s.photos.filter((_,j)=>i!==j),hint:''})}/>
      <div className="bl-composer" data-recording={handling?'true':undefined} data-cancel={handling&&cancel?'true':undefined}>
        <textarea rows={1} onPaste={e=>{const files=Array.from(e.clipboardData.files).filter(f=>f.type.startsWith('image/'));if(files.length){e.preventDefault();void choose(files)}}} maxLength={2000} disabled={locked} placeholder={isPro?'向管家提问或起草指令…':`和${companionName}说点什么…`} value={s.input} onChange={e=>patch({input:e.target.value})}/>
        <div className="bl-toolbar" data-recording={handling}>
          <input ref={chooser} type="file" accept="image/*" hidden multiple onChange={e=>{
            const files=Array.from(e.currentTarget.files||[]);e.currentTarget.value='';void choose(files)
          }}/>
          <button className="bl-add-photo" type="button" aria-label="给管家添加图片" disabled={locked||s.photos.length>=pictureLimit}
            onClick={()=>chooser.current?.click()}>
            <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
              <path d="M12 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-6M3 17l5-5 4 4 3-3 6 6M18 2v7M14.5 5.5h7"/><circle cx="8" cy="8" r="1"/>
            </svg>
          </button>
          <button type="button" className={'bl-pin-btn'+(s.pinned?' active':'')} disabled={locked} onClick={()=>s.pinned?patch({pinned:undefined}):patch({picker:true})}>
            {s.pinned?'取消指定':'指定会话'}
          </button>
          <button type="button" className={'bl-talk'+(handling?(cancel?' cancel':' active'):'')} disabled={s.busy||!!voice&&!handling} onPointerDown={record}
            onPointerMove={e=>{if(pressed.current){pressed.current.cancel=pressed.current.y-e.clientY>55;setCancel(pressed.current.cancel)}}}
            onPointerUp={()=>stop(false)} onPointerCancel={()=>stop(true)} onContextMenu={e=>e.preventDefault()}>
            <MicIcon size={16}/>
            <span aria-live="polite">{handling?(cancel?'松开取消':'松开转写 · 上滑取消'):voice||'按住说话'}</span>
            {handling&&!cancel&&<b className="bl-wave" aria-hidden="true"><i/><i/><i/></b>}
          </button>
          <button type="button" className="bl-send bl-primary" aria-label="提问" data-ready={canSend} disabled={!canSend} onClick={()=>void ask(s.input)}>
            <SendIcon size={17}/>
          </button>
        </div>
      </div>
      {!s.photos.length&&s.pinned&&s.input.trim()&&<button type="button" className="bl-chip-btn bl-direct-draft" disabled={locked} onClick={()=>patch({target:s.pinned,draft:s.input.trim(),input:'',hint:''})}>按原话拟稿</button>}
    </footer>}
    </>}
  </section>
}
