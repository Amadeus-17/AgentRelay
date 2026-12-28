import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CopyButton } from '../CopyButton'
import { COMPANION_SKINS } from '../../assets/companions'
import { COMPANION_SKIN_META } from '../../assets/companions/skins'
import { conversationKey, sameConversation } from '../../conversation-ref'
import {
  butlerAsk,
  butlerClear,
  butlerMemory,
  butlerMemoryAlias,
  butlerMemoryClear,
  butlerMemoryFact,
  butlerRadar,
  butlerStatus,
  butlerSync,
  butlerWatch,
  butlerWatchAck,
  butlerWatchMute,
  butlerWatchRemove,
  relayButler as bridge,
  subscribeButlerProgress,
  subscribeButlerWatch,
  verifyButlerTarget,
  type ButlerBridgeSource as Source,
  type ButlerMemoryClearScope,
  type ButlerMemoryFactCategory,
  type ButlerMemorySnapshot,
  type ButlerRadarItem,
  type ButlerRadarSnapshot,
  type ButlerVerifyTarget,
} from '../../gateway'
import { getOutboxDeliveryState } from '../../outbox'
import { getAntigravityDeliveryState } from '../../antigravity'
import { getClaudeDeliveryState } from '../../claude-operations'
import type { SendMode, ThreadSummaryModel as Row } from '../types'
import type { DeskDuoUIProps } from '../DeskDuoUI'
import { AgentGlyph, BrainIcon, ChevronLeft, ChevronRight, CloseIcon, FolderIcon, RefreshIcon, SearchIcon, SendIcon, SparkIcon } from '../icons'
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
  type BuiltinCompanionSkinId,
  buildButlerPreviousHistory,
  buildEffectiveButlerStyle,
  type ButlerAvatarId,
  type ButlerBackdropMode,
  type ButlerLineKind,
  type ButlerSceneId,
  type ButlerStageMode,
  type ButlerTalkStyle,
  compressLocalImage,
  type ComposerPetAvatarId,
  type ComposerPetSize,
  createEmptyButlerState,
  describePersonaCombo,
  getButlerStyleBudget,
  isConfirmedBackgroundThread,
  pickButlerActiveThread,
  type ReplySpeechGuard,
  resetCompanionSettings,
  resolveButlerAvatar,
  resolveButlerDisplayName,
  resolveDefaultButlerName,
  resolveSkinSwitchStyle,
  saveCustomBackdrop,
  saveCustomPortrait,
  shouldSpeakButlerReply,
  SKIN_PERSONA_PRESETS,
  toButlerPinned,
  useCompanionSettings,
  useCustomAsset,
  useReducedMotion,
} from './companion-settings'
import {
  applyButlerWatchFrameToRadar,
  BUTLER_LIFECYCLE_LABELS,
  BUTLER_NEEDS_ME_CATEGORY_LABELS,
  buildButlerAskPayload,
  createButlerRequestId,
  DEFAULT_BUTLER_WATCH_TRIGGERS,
  filterTodayDecisions,
  formatButlerError,
  formatButlerProgressStep,
  matchesActiveButlerProgress,
  negotiateButlerCapabilities,
  normalizeButlerAmbiguousCandidates,
  normalizeButlerBindingSuggestion,
  normalizeButlerMemoryConfirm,
  normalizeButlerUnsyncedScope,
  normalizeButlerUnverifiedNotice,
  normalizeButlerWatchSuggestion,
  shouldApplyActiveViewId,
  type ButlerAmbiguousCandidate,
  type ButlerIntentHint,
  type ButlerOpenedFromState,
  type ButlerSourceLike,
  type NegotiatedButlerCapabilities,
  type NormalizedButlerBindingSuggestion,
  type NormalizedButlerMemoryConfirm,
  type NormalizedButlerWatchSuggestion,
} from './protocol'
import { ButlerDeliveryTracker, DELIVERY_PHASE_LABELS } from './delivery-tracker'
import {
  ButlerStage,
  STAGE_ACTIONS,
  STAGE_EXPRESSIONS,
  type StageAction,
  type StageExpression,
} from './ButlerStage'
import { OPEN_BUTLER_SETTINGS_EVENT } from './ComposerPet'

type SavedBindingState = {
  alias: string
  project?: string
  target: ButlerVerifyTarget
  targetTitle: string
  bindingId?: string
}

type LiveProgressState = {
  requestId: string
  startedAt: number
  stage: string
  label: string
  steps: string[]
  count?: number
  matchedTitle?: string
}

const FACT_CATEGORY_LABELS: Record<ButlerMemoryFactCategory, string> = {
  preference: '偏好',
  focus: '关注',
  fact: '事实',
}

const FACT_CATEGORY_OPTIONS: ReadonlyArray<{ id: ButlerMemoryFactCategory; label: string }> = [
  { id: 'preference', label: '偏好' },
  { id: 'focus', label: '关注' },
  { id: 'fact', label: '事实' },
]

type Line = {
  kind?: ButlerLineKind
  mine?: boolean
  text: string
  replyCode?: string
  sources?: Row[]
  secondarySources?: Row[]
  ambiguousCandidates?: ButlerAmbiguousCandidate[]
  unverifiedPrimaryNotice?: string
  unsyncedScope?: string
  bindingSuggestion?: NormalizedButlerBindingSuggestion
  bindingSaved?: SavedBindingState
  bindingError?: string
  memoryConfirm?: NormalizedButlerMemoryConfirm
  memoryConfirmState?: 'pending' | 'saving' | 'saved' | 'dismissed'
  memoryConfirmError?: string
  watchSuggestion?: NormalizedButlerWatchSuggestion
  watchConfirmState?: 'pending' | 'saving' | 'saved' | 'dismissed'
  watchConfirmError?: string
  watchSavedId?: string
  watchSavedTarget?: ButlerSourceLike
  viewId?: string
  photos?: Photo[]
  error?: boolean
  opId?: string
  targetRef?: Row['ref']
  targetTitle?: string
  targetAgent?: Row['agent']
  targetId?: string
}
export type ButlerState = {
  photos: Photo[]
  choices?: Photo[]
  include?: number[]
  why?: string
  open: boolean
  lines: Line[]
  input: string
  busy: boolean
  target?: Row
  pinned?: Row
  openedFrom?: ButlerOpenedFromState<Row>
  explicitPin?: Row
  activeViewId?: string
  draft?: string
  draftTaskId?: string
  draftBindingReason?: string
  options?: Row[]
  picker?: boolean
  hint?: string
}
export { shouldSpeakButlerReply, toButlerPinned, type ReplySpeechGuard }
export const emptyButlerState: ButlerState = createEmptyButlerState(false)
export function resetButlerState(open = false): ButlerState {
  return createEmptyButlerState(open)
}
const empty = emptyButlerState

const STAGE_MODE_OPTIONS: ReadonlyArray<{ id: ButlerStageMode; label: string }> = [
  { id: 'stage', label: '交互舞台' },
  { id: 'orb', label: '悬浮灵球' },
  { id: 'off', label: '关闭' },
]

const AVATAR_OPTIONS: ReadonlyArray<{ id: ButlerAvatarId; label: string; desc: string }> = [
  { id: 'xiao-li', label: COMPANION_SKINS['xiao-li'].label, desc: COMPANION_SKINS['xiao-li'].shortDesc },
  { id: 'da-fei-yu', label: COMPANION_SKINS['da-fei-yu'].label, desc: COMPANION_SKINS['da-fei-yu'].shortDesc },
  { id: 'pro-butler', label: COMPANION_SKINS['pro-butler'].label, desc: COMPANION_SKINS['pro-butler'].shortDesc },
  { id: 'cloud-fox', label: COMPANION_SKINS['cloud-fox'].label, desc: COMPANION_SKINS['cloud-fox'].shortDesc },
  { id: 'custom', label: COMPANION_SKINS.custom.label, desc: COMPANION_SKINS.custom.shortDesc },
]

const SCENE_OPTIONS: ReadonlyArray<{ id: ButlerSceneId; label: string; desc: string }> = [
  { id: 'aurora', label: '极夜微光', desc: '微冷极光与静谧星雾' },
  { id: 'sunset', label: '暖屿暮霞', desc: '琥珀晚霞与柔和晚风' },
  { id: 'forest', label: '松间雾岚', desc: '青松薄雾与清润浅绿' },
  { id: 'sakura', label: '樱雪月夜', desc: '月下绯樱与淡紫星尘' },
]

const PET_AVATAR_OPTIONS: ReadonlyArray<{ id: ComposerPetAvatarId; label: string }> = [
  { id: 'none', label: '不显示' },
  { id: 'xiao-li', label: COMPANION_SKINS['xiao-li'].petLabel },
  { id: 'da-fei-yu', label: COMPANION_SKINS['da-fei-yu'].petLabel },
  { id: 'pro-orb', label: COMPANION_SKINS['pro-butler'].petLabel },
  { id: 'cloud-fox', label: COMPANION_SKINS['cloud-fox'].petLabel },
  { id: 'custom', label: COMPANION_SKINS.custom.petLabel },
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
  const trackerRef=useRef<ButlerDeliveryTracker|null>(null)
  if(!trackerRef.current)trackerRef.current=new ButlerDeliveryTracker(origin)
  useEffect(()=>{
    epoch.current++
    trackerRef.current!.setGateway(origin)
    publishSharedNeedsMe(origin,0)
    set({origin,...resetButlerState(false)})
  },[origin])
  useEffect(()=>{
    const onForget=()=>{
      epoch.current++
      trackerRef.current!.clear()
      publishSharedNeedsMe(origin,0)
      set({origin,...resetButlerState(false)})
    }
    window.addEventListener('agentrelay-forget',onForget)
    return ()=>window.removeEventListener('agentrelay-forget',onForget)
  },[origin])
  function patch(diff:Partial<ButlerState>|((old:ButlerState)=>Partial<ButlerState>)){
    set(old=>{
      if(old.origin!==origin)return old
      const next=typeof diff==='function'?diff(old):diff
      return {...old,...next}
    })
  }
  return {origin,state:data.origin===origin?data:empty,patch,epoch,tracker:trackerRef.current}
}

function MicIcon({size=15}:{size?:number}){
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="3.5" width="6" height="11" rx="3"/>
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6"/>
  </svg>
}

function RadarIcon({size=18}:{size?:number}){
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5"/>
    <circle cx="12" cy="12" r="4.5"/>
    <path d="M12 12l5.2-5.2"/>
    <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>
  </svg>
}

let sharedNeedsMeCount=0
let sharedNeedsMeOrigin:string|undefined
const needsMeListeners=new Set<()=>void>()
function publishSharedNeedsMe(origin:string|undefined,count:number){
  const clean=Math.max(0,Math.floor(Number.isFinite(count)?count:0))
  if(sharedNeedsMeOrigin===origin&&sharedNeedsMeCount===clean)return
  sharedNeedsMeOrigin=origin
  sharedNeedsMeCount=clean
  for(const cb of needsMeListeners){
    try{cb()}catch{/* ignore */}
  }
}
function subscribeSharedNeedsMe(cb:()=>void){
  needsMeListeners.add(cb)
  return ()=>{needsMeListeners.delete(cb)}
}
function getSharedNeedsMeCount(){return sharedNeedsMeCount}

function formatClockTime(ts?:number){
  if(!ts||!Number.isFinite(ts)||ts<946684800000)return ''
  const d=new Date(ts)
  const pad=(n:number)=>String(n).padStart(2,'0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function msUntilEndOfLocalDay(now=Date.now()){
  const end=new Date(now)
  end.setHours(23,59,59,999)
  return Math.max(60_000,end.getTime()-now)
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
function sessionNumbers(rows: ReadonlyArray<{ id: string }>){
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

export function ButlerButton({onOpen,online=true,hasActive=false,needsMeCount}:{onOpen:()=>void;online?:boolean;hasActive?:boolean;needsMeCount?:number}){
  const [style]=useButlerStyle()
  const [companion]=useCompanionSettings()
  const portraitUrl=useCustomAsset('portrait')
  const hidden=useDocumentHidden()
  const reducedMotion=useReducedMotion()
  const storeNeedsMe=useSyncExternalStore(subscribeSharedNeedsMe,getSharedNeedsMeCount,()=>0)
  const effectiveNeedsMe=needsMeCount!==undefined?needsMeCount:storeNeedsMe
  const hasNeedsMe=online&&effectiveNeedsMe>0
  const pro=isProStyle(style)
  const avatar=resolveButlerAvatar(companion,pro)
  return <button type="button" className="bl-fab" data-online={online} data-active={hasActive||hasNeedsMe?'true':undefined} data-needs-me={hasNeedsMe?'true':undefined} onClick={onOpen}>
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
      {online&&(hasActive||hasNeedsMe)&&<span className="bl-fab-live" data-needs-me={hasNeedsMe?'true':undefined} aria-hidden="true"/>}
    </span>
    <span className="bl-fab-label">管家</span>
  </button>
}

export function Butler({controller,app}:{controller:ReturnType<typeof useButler>;app:DeskDuoUIProps}){
  const {state:s,patch,origin,epoch,tracker}=controller
  const {threads,chat,chatActions:actions}=app
  useSyncExternalStore(cb=>tracker.subscribe(cb),()=>tracker.getVersion())
  const [style,setStyle]=useButlerStyle()
  const [companion,patchCompanion,patchPet]=useCompanionSettings()
  const portraitUrl=useCustomAsset('portrait')
  const backdropUrl=useCustomAsset('backdrop')
  const hidden=useDocumentHidden()
  const reducedMotion=useReducedMotion()
  const [settings,toggle]=useState(false)
  const [memoryOpen,setMemoryOpen]=useState(false)
  const [radarOpen,setRadarOpen]=useState(false)
  const [radarTodayOnly,setRadarTodayOnly]=useState(false)
  const [radarData,setRadarData]=useState<ButlerRadarSnapshot|null>(null)
  const [radarLoading,setRadarLoading]=useState(false)
  const [radarBusyKey,setRadarBusyKey]=useState<string|null>(null)
  const [radarError,setRadarError]=useState('')
  const [radarNotice,setRadarNotice]=useState('')
  const [watchingOpKey,setWatchingOpKey]=useState<string|null>(null)
  const [liveProgress,setLiveProgress]=useState<LiveProgressState|null>(null)
  const [elapsedMs,setElapsedMs]=useState(0)
  const activeRequestIdRef=useRef<string|undefined>(undefined)
  const [savingBindingKey,setSavingBindingKey]=useState<string|null>(null)
  const [savingWatchCandidateKey,setSavingWatchCandidateKey]=useState<string|null>(null)
  const [memoryData,setMemoryData]=useState<ButlerMemorySnapshot|null>(null)
  const [memoryLoading,setMemoryLoading]=useState(false)
  const [memoryBusy,setMemoryBusy]=useState(false)
  const [memoryError,setMemoryError]=useState('')
  const [memoryNotice,setMemoryNotice]=useState('')
  const [clearConfirmScope,setClearConfirmScope]=useState<ButlerMemoryClearScope|null>(null)
  const [addingBinding,setAddingBinding]=useState(false)
  const [bindAlias,setBindAlias]=useState('')
  const [bindProject,setBindProject]=useState('')
  const [bindThreadKey,setBindThreadKey]=useState('')
  const [editingFactId,setEditingFactId]=useState<string|null>(null)
  const [factCategory,setFactCategory]=useState<ButlerMemoryFactCategory>('preference')
  const [factKey,setFactKey]=useState('')
  const [factValue,setFactValue]=useState('')
  const [search,filter]=useState('')
  const [limit,expand]=useState(60)
  const [index,report]=useState<{count:number;missing?:string[]}>()
  const consentKey='agentrelay.butler.enabled:'+origin
  const [enabled,setEnabled]=useState(()=>{try{return localStorage.getItem(consentKey)==='yes'}catch{return false}})
  const [unavailable,explain]=useState('')
  const [attempt,recheck]=useState(0)
  const [probed,markReady]=useState(false)
  const [negotiated,setNegotiated]=useState<NegotiatedButlerCapabilities>(()=>negotiateButlerCapabilities(null))
  const [syncOfferAvatar,setSyncOfferAvatar]=useState<BuiltinCompanionSkinId|null>(null)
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
  const latestApp=useRef(app)
  latestApp.current=app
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
        setMemoryOpen(false)
        setRadarOpen(false)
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
      setMemoryOpen(false)
      setRadarOpen(false)
      toggle(true)
    }
  },[s.open,enabled,probed,unavailable])

  useEffect(()=>{
    activeRequestIdRef.current=undefined
    setLiveProgress(null)
    setElapsedMs(0)
    setMemoryOpen(false)
    setRadarOpen(false)
    setRadarTodayOnly(false)
    setRadarData(null)
    setRadarError('')
    setRadarNotice('')
    if(sharedNeedsMeOrigin&&sharedNeedsMeOrigin!==origin)publishSharedNeedsMe(origin,0)
    setMemoryData(null)
    setMemoryError('')
    setMemoryNotice('')
    setClearConfirmScope(null)
    setAddingBinding(false)
    setEditingFactId(null)
  },[origin])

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
    activeRequestIdRef.current=undefined
    setLiveProgress(null)
    setElapsedMs(0)
    tracker.clear()
    patch(resetButlerState(true))
    toggle(false)
    setMemoryOpen(false)
    setRadarOpen(false)
    setRadarTodayOnly(false)
    setRadarData(null)
    setRadarError('')
    setRadarNotice('')
    if(sharedNeedsMeOrigin&&sharedNeedsMeOrigin!==origin)publishSharedNeedsMe(origin,0)
    setMemoryData(null)
    setMemoryError('')
    setMemoryNotice('')
    setClearConfirmScope(null)
    setAddingBinding(false)
    setEditingFactId(null)
    filter('')
    expand(60)
    report(undefined)
    setGreetIndex(0)
    setStageNote('')
    if(origin)void butlerClear(origin).catch(()=>{})
  }
  useEffect(()=>{
    if(!origin||!s.open||app.link.phase!=='connected')return
    let live=true
    explain('')
    butlerStatus(origin).then(result=>{
      if(!live)return
      const next=negotiateButlerCapabilities(result)
      setNegotiated(next)
      const usable=next.canModel||next.canLocalStatus
      markReady(usable)
      if(!usable){
        explain(result.reason==='disabled'?'这台电脑已关闭管家。':'请在电脑安装 DeepSeek Harness，添加 WorkBuddy 插件并登录。')
      }
    }).catch(e=>{
      if(live){
        setNegotiated(negotiateButlerCapabilities(null))
        markReady(false)
        explain(formatButlerError(e,'暂时无法连接电脑管家。'))
      }
    })
    return ()=>{live=false}
  },[s.open,origin,app.link.phase,attempt])
  useEffect(()=>{
    if(!s.open||!origin)return
    tracker.reconcile(rec=>{
      const ref={gateway:rec.gateway,provider:rec.agent,conversationId:rec.threadId,...(rec.scope!==undefined?{scope:rec.scope}:{})}
      if(rec.agent==='codex')return getOutboxDeliveryState(rec.opId,ref)
      if(rec.agent==='antigravity')return getOutboxDeliveryState(rec.opId,ref)??getAntigravityDeliveryState(rec.opId,ref)
      if(rec.agent==='claude')return getClaudeDeliveryState(rec.opId,ref)
      return undefined
    })
  },[s.open,origin,app.link.phase,tracker])
  const negotiatedCanProgressRef=useRef(false)
  negotiatedCanProgressRef.current=negotiated.canProgress
  useEffect(()=>{
    if(!enabled||!probed||!origin||!s.open||app.link.phase!=='connected')return
    let live=true
    async function sync(){
      if(document.hidden)return
      try{
        const reqId=negotiatedCanProgressRef.current?createButlerRequestId():undefined
        const result=await butlerSync(origin!,reqId)
        if(live&&result.kind==='sync')report(result)
      }catch{ /* foreground queries retry independently */ }
    }
    void sync()
    const timer=setInterval(sync,60000)
    return ()=>{live=false;clearInterval(timer)}
  },[s.open,origin,app.link.phase,enabled,probed,attempt])
  useEffect(()=>{
    if(!s.open||!enabled||!origin||app.link.phase!=='connected')return
    return subscribeButlerProgress(frame=>{
      if(!matchesActiveButlerProgress(frame,activeRequestIdRef.current))return
      const step=formatButlerProgressStep(frame)
      setLiveProgress(prev=>{
        if(!prev||prev.requestId!==frame.requestId){
          return {
            requestId:frame.requestId,
            startedAt:Date.now()-(frame.elapsedMs??0),
            stage:frame.stage,
            label:step,
            steps:step?[step]:[],
            ...(frame.count!==undefined?{count:frame.count}:{}),
            ...(frame.matchedTitle?{matchedTitle:frame.matchedTitle}:{}),
          }
        }
        const nextSteps=step&&prev.steps[prev.steps.length-1]!==step
          ?[...prev.steps,step].slice(-3)
          :prev.steps
        return {
          ...prev,
          stage:frame.stage,
          label:step||prev.label,
          steps:nextSteps,
          ...(frame.count!==undefined?{count:frame.count}:{}),
          ...(frame.matchedTitle?{matchedTitle:frame.matchedTitle}:{}),
        }
      })
    })
  },[s.open,enabled,origin,app.link.phase])
  useEffect(()=>{
    if(!s.busy||!liveProgress||!s.open){
      setElapsedMs(0)
      return
    }
    setElapsedMs(Math.max(0,Date.now()-liveProgress.startedAt))
    const timer=window.setInterval(()=>{
      setElapsedMs(Math.max(0,Date.now()-liveProgress.startedAt))
    },200)
    return ()=>window.clearInterval(timer)
  },[s.busy,liveProgress?.requestId,liveProgress?.startedAt,s.open])
  async function loadRadar(showSpinner=false){
    if(!enabled||!probed||!origin||app.link.phase!=='connected'||!negotiated.canRadar)return
    const requestOrigin=origin
    if(showSpinner)setRadarLoading(true)
    setRadarError('')
    try{
      const snap=await butlerRadar(requestOrigin)
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setRadarData(snap)
        publishSharedNeedsMe(requestOrigin,snap.digest.needsMeCount)
      }
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setRadarError(formatButlerError(err,'无法读取工作雷达，请稍后重试。'))
      }
    }finally{
      if(mountedRef.current&&showSpinner)setRadarLoading(false)
    }
  }
  useEffect(()=>{
    if(!enabled||!probed||!origin||app.link.phase!=='connected'||!negotiated.canRadar)return
    if(!s.open&&!radarOpen)return
    void loadRadar(radarOpen)
  },[s.open,radarOpen,enabled,probed,origin,app.link.phase,negotiated.canRadar])
  useEffect(()=>{
    if(!enabled||!probed||!origin||app.link.phase!=='connected'||(!negotiated.canRadar&&!negotiated.canWatch))return
    const subOrigin=origin
    return subscribeButlerWatch(frame=>{
      if(!mountedRef.current||latestOriginRef.current!==subOrigin)return
      tracker.applyWatchFrame(frame)
      setRadarData(prev=>{
        const next=applyButlerWatchFrameToRadar(prev,frame)
        if(next)publishSharedNeedsMe(subOrigin,next.digest.needsMeCount)
        return next
      })
    })
  },[enabled,probed,origin,app.link.phase,negotiated.canRadar,negotiated.canWatch,tracker])
  async function loadMemory(showSpinner=true){
    if(!enabled||!probed||!origin||app.link.phase!=='connected'||!negotiated.canMemory)return
    const requestOrigin=origin
    if(showSpinner)setMemoryLoading(true)
    setMemoryError('')
    try{
      const snap=await butlerMemory(requestOrigin)
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setMemoryData(snap)
      }
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setMemoryError(formatButlerError(err,'无法读取管家记忆，请稍后重试。'))
      }
    }finally{
      if(mountedRef.current&&showSpinner)setMemoryLoading(false)
    }
  }
  useEffect(()=>{
    if(!memoryOpen||!s.open||!enabled||!probed||!origin||app.link.phase!=='connected'||!negotiated.canMemory)return
    void loadMemory(true)
  },[memoryOpen,s.open,enabled,probed,origin,app.link.phase,negotiated.canMemory])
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
  const explicitPin=s.explicitPin??s.pinned
  const openedFrom=s.openedFrom
  const numberFor=useMemo(()=>sessionNumbers([
    ...threads,...(s.options??[]),
    ...s.lines.flatMap(line=>[
      ...(line.sources??[]),
      ...(line.secondarySources??[]),
      ...(line.watchSuggestion?.candidates??[]),
    ]),
    ...(explicitPin?[explicitPin]:[]),...(openedFrom?[openedFrom.row]:[]),...(s.target?[s.target]:[]),
  ]),[threads,s.options,s.lines,explicitPin,openedFrom,s.target])
  const online=app.link.phase==='connected' && !!origin
  const isPro=isProStyle(style)
  const resolvedAvatar=resolveButlerAvatar(companion,isPro)
  const effectivePro=resolvedAvatar==='pro-butler'||(resolvedAvatar==='custom'&&isPro)
  const activeSkin=COMPANION_SKINS[effectivePro?'pro-butler':resolvedAvatar]
  const personaCombo=useMemo(()=>describePersonaCombo(resolvedAvatar,style),[resolvedAvatar,style])
  const defaultHeaderName=resolveDefaultButlerName(companion,isPro)
  const displayName=resolveButlerDisplayName(companion,isPro)
  const companionName=companion.customName.trim()||activeSkin.shortName
  const localOnly=probed&&!negotiated.canModel&&negotiated.canLocalStatus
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
  function close(){if(sending.current)return;cancelSpeech();stop(true);patch({open:false,picker:false});toggle(false);setMemoryOpen(false);setRadarOpen(false)}
  function openMemoryView(){
    if(!negotiated.canMemory)return
    patch({picker:false})
    toggle(false)
    setRadarOpen(false)
    setClearConfirmScope(null)
    setMemoryNotice('')
    setMemoryError('')
    setMemoryOpen(true)
  }
  function openRadarView(todayOnly=false){
    if(!negotiated.canRadar)return
    patch({picker:false})
    toggle(false)
    setMemoryOpen(false)
    setRadarTodayOnly(todayOnly)
    setRadarNotice('')
    setRadarError('')
    setRadarOpen(true)
  }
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
      if(radarOpen)setRadarOpen(false)
      else if(memoryOpen)setMemoryOpen(false)
      else if(settings)toggle(false)
      else if(s.picker)patch({picker:false})
      else close()
    }
    function pause(){if(document.hidden||document.visibilityState!=='visible'){cancelSpeech();stop(true)}}
    window.addEventListener('dd-back',back,true)
    document.addEventListener('visibilitychange',pause)
    return ()=>{stop(true);window.removeEventListener('dd-back',back,true);document.removeEventListener('visibilitychange',pause)}
  },[s.open,settings,memoryOpen,radarOpen,s.picker])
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
    const bank=activeSkin.greetings
    if(kind==='pat'){
      setStageNote(activeSkin.patLine)
      return
    }
    if(kind==='dizzy'){
      setStageNote(activeSkin.dizzyLine)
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
    const local=threads.find(t=>sameConversation(t.ref,ref))
    return local||{...r,ref,cwd:r.workspace}
  }
  function pick(row:Row){
    filter('')
    if(s.draft!==undefined){
      patch({target:row,picker:false,hint:''})
      app.onSelect(row.ref)
    }else patch({explicitPin:row,pinned:row,picker:false})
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
  async function ask(value:string,options?:{explicitPin?:Row|null;preserveInput?:boolean;intentHint?:ButlerIntentHint}){
    const preserveInput=Boolean(options?.preserveInput)
    const hasPinOverride=Boolean(options&&'explicitPin' in options)
    const prevPin=explicitPin
    const requestPin=hasPinOverride?(options?.explicitPin??undefined):explicitPin
    const requestOpenedFrom=openedFrom
    const photos=preserveInput?[]:s.photos
    const text=value.trim()||(photos.length?'请帮我看看图片，解释一下图里的重要信息。':'')
    if(!text||s.busy||!online||pressed.current||picking.current)return
    if(localOnly&&options?.intentHint?.kind!=='status'){
      patch({hint:formatButlerError({code:'dsh_missing'})})
      return
    }
    cancelSpeech()
    const ticket=++epoch.current
    const requestOrigin=origin!
    const requestId=createButlerRequestId()
    activeRequestIdRef.current=requestId
    const optimisticStep=photos.length
      ?`${companionName}正在看图…`
      :effectivePro
        ?'正在检索会话与进度…'
        :`${companionName}正在理解问题、核对会话…`
    setLiveProgress({
      requestId,
      startedAt:Date.now(),
      stage:'start',
      label:optimisticStep,
      steps:[],
    })
    const next:Line[]=[...lines,{kind:'user' as const,mine:true,text,photos}].slice(-40)
    const nextOpenedFrom=requestOpenedFrom?.fresh?{...requestOpenedFrom,fresh:false}:requestOpenedFrom
    const optimistic:Partial<ButlerState>={
      busy:true,
      lines:next,
      hint:'',
      ...(nextOpenedFrom!==requestOpenedFrom?{openedFrom:nextOpenedFrom}:{}),
      ...(!preserveInput?{input:'',photos:[]}:{}),
      ...(options?.explicitPin?{explicitPin:options.explicitPin,pinned:options.explicitPin}:{}),
    }
    patch(optimistic)
    try{
      const images=photos.length?await photoBlocks(photos):undefined
      const effectiveStyle=buildEffectiveButlerStyle(style,companion)
      // The view identifier belongs to the cards that are actually rendered,
      // including results delivered while the panel was closed.
      const list=[...lines].reverse().find(line=>line.sources?.length)
      const useView=list&&shouldApplyActiveViewId({
        kind:'reply',viewId:list.viewId,sourceCount:list.sources?.length??0,
        isOpen:latestOpenRef.current,epochMatches:epoch.current===ticket,originMatches:latestOriginRef.current===requestOrigin,
      })
      const payload=buildButlerAskPayload({
        gateway:requestOrigin,
        text,
        style:effectiveStyle,
        previous:buildButlerPreviousHistory(lines),
        images,
        openedFrom:requestOpenedFrom,
        explicitPin:requestPin,
        activeViewId:useView?list.viewId:undefined,
        intentHint:options?.intentHint,
        requestId,
        negotiated,
      })
      const result=await butlerAsk(payload)
      if(epoch.current!==ticket||latestOriginRef.current!==requestOrigin)return
      if(result.kind==='draft'){
        const rows=result.options.map(source)
        const target=rows.length===1&&result.index===0?rows[0]:undefined
        const rawResolvedVia=typeof result.resolvedVia==='string'&&result.resolvedVia.trim()
          ?result.resolvedVia.trim()
          :typeof result.bindingReason==='string'&&result.bindingReason.trim()
            ?result.bindingReason.trim()
            :undefined
        patch({
          busy:false,
          draft:result.text,
          draftTaskId:typeof result.taskId==='string'&&result.taskId.trim()?result.taskId.trim():undefined,
          draftBindingReason:rawResolvedVia,
          options:rows,
          target,
          choices:photos,
          include:result.attach||[],
          why:result.why,
          lines:[...next,{kind:'draft_prompt',text:target?'拟好了，请核对会话和内容。':'请选一下要发到哪条会话。'}],
        })
      }else if(result.kind==='reply'){
        const mappedSources=result.sources?.map(source)
        const mappedSecondary=result.secondarySources?.length
          ?result.secondarySources.map(r=>{
            try{return source(r)}catch{return null}
          }).filter((row):row is Row=>row!==null)
          :undefined
        const ambiguousCandidates=normalizeButlerAmbiguousCandidates(result.ambiguousCandidates)
        const replyCode=typeof result.code==='string'&&result.code.trim()?result.code.trim().toLowerCase():undefined
        const unverifiedPrimaryNotice=normalizeButlerUnverifiedNotice(result.unverifiedPrimaryNotice)
        const unsyncedScope=normalizeButlerUnsyncedScope(result.unsyncedScope)
        const bindingSuggestion=negotiated.canMemory
          ?normalizeButlerBindingSuggestion(result.bindingSuggestion,result.sources)
          :undefined
        const memoryConfirm=negotiated.canMemory
          ?normalizeButlerMemoryConfirm(result.memoryConfirm)
          :undefined
        const watchSuggestion=negotiated.canWatch
          ?normalizeButlerWatchSuggestion(result.watchSuggestion,result.sources)
          :undefined
        const lineKind:ButlerLineKind=options?.intentHint?.kind==='status'
          ?'status_list'
          :replyCode==='ambiguous_alias'||ambiguousCandidates.length>0
            ?'disambiguation'
            :mappedSources&&mappedSources.length>1
              ?(/请选择/.test(result.reply)?'disambiguation':'status_list')
              :'assistant'
        patch({
          busy:false,
          lines:[...next,{
            kind:lineKind,
            text:result.reply,
            ...(replyCode?{replyCode}:{}),
            sources:mappedSources,
            ...(mappedSecondary?.length?{secondarySources:mappedSecondary}:{}),
            ...(ambiguousCandidates.length?{ambiguousCandidates}:{}),
            ...(unverifiedPrimaryNotice?{unverifiedPrimaryNotice}:{}),
            ...(unsyncedScope?{unsyncedScope}:{}),
            ...(bindingSuggestion?{bindingSuggestion}:{}),
            ...(memoryConfirm?{memoryConfirm,memoryConfirmState:'pending' as const}:{}),
            ...(watchSuggestion?{watchSuggestion,watchConfirmState:'pending' as const}:{}),
            viewId:result.viewId,
          }],
        })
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
      }else throw Object.assign(Error('bad_format'),{code:'bad_format'})
    }catch(e){
      if(epoch.current===ticket&&latestOriginRef.current===requestOrigin){
        patch({
          busy:false,
          lines,
          hint:formatButlerError(e),
          ...(!preserveInput?{input:value,photos}:{}),
          ...(options?.explicitPin?{explicitPin:prevPin,pinned:prevPin}:{}),
        })
      }
    }finally{
      if(activeRequestIdRef.current===requestId){
        activeRequestIdRef.current=undefined
        setLiveProgress(null)
      }
    }
  }
  async function bindPrimaryCandidate(
    lineIndex:number,
    alias:string,
    project:string|undefined,
    candidate:ButlerSourceLike,
  ){
    if(!origin||!online||!negotiated.canMemory||savingBindingKey)return
    const requestOrigin=origin
    const saveKey=`${lineIndex}:${candidate.agent}:${candidate.id}`
    setSavingBindingKey(saveKey)
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex?{...item,bindingError:undefined}:item),
    }))
    try{
      const target:ButlerVerifyTarget={
        agent:candidate.agent,
        id:candidate.id,
        ...(candidate.scope!==undefined?{scope:candidate.scope}:{}),
        ...(candidate.workspace?{workspace:candidate.workspace}:{}),
      }
      const res=await butlerMemoryAlias(requestOrigin,{
        action:'set_primary',
        alias,
        ...(project?{project}:{}),
        target,
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        patch(old=>({
          lines:old.lines.map((item,idx)=>idx===lineIndex
            ?{...item,bindingError:formatButlerError({code:res?.reason||'unavailable'},'保存主线程失败，请重试。')}
            :item),
        }))
        return
      }
      const savedObj=res?.binding&&typeof res.binding==='object'?(res.binding as Record<string,unknown>):undefined
      const rawId=savedObj?.id??savedObj?.bindingId??savedObj?.binding_id
      const bindingId=typeof rawId==='string'&&rawId.trim()?rawId.trim():undefined
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{
              ...item,
              bindingSaved:{
                alias,
                ...(project?{project}:{}),
                target,
                targetTitle:candidate.title,
                ...(bindingId?{bindingId}:{}),
              },
              bindingError:undefined,
            }
          :item),
      }))
    }catch(err){
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{...item,bindingError:formatButlerError(err,'保存主线程失败，请重试。')}
          :item),
      }))
    }finally{
      if(mountedRef.current)setSavingBindingKey(null)
    }
  }
  async function undoPrimaryBinding(lineIndex:number,saved:SavedBindingState){
    if(!origin||!online||!negotiated.canMemory||savingBindingKey)return
    const requestOrigin=origin
    const saveKey=`undo:${lineIndex}:${saved.target.id}`
    setSavingBindingKey(saveKey)
    try{
      const res=await butlerMemoryAlias(requestOrigin,{
        action:'remove',
        ...(saved.bindingId?{id:saved.bindingId}:{}),
        alias:saved.alias,
        ...(saved.project?{project:saved.project}:{}),
        target:saved.target,
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        patch(old=>({
          lines:old.lines.map((item,idx)=>idx===lineIndex
            ?{...item,bindingError:formatButlerError({code:res?.reason||'unavailable'},'撤销主线程绑定失败，请稍后再试。')}
            :item),
        }))
        return
      }
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex?{...item,bindingSaved:undefined,bindingError:undefined}:item),
      }))
    }catch(err){
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{...item,bindingError:formatButlerError(err,'撤销主线程绑定失败，请稍后再试。')}
          :item),
      }))
    }finally{
      if(mountedRef.current)setSavingBindingKey(null)
    }
  }
  async function confirmMemoryCard(lineIndex:number,card:NormalizedButlerMemoryConfirm){
    if(!origin||!online||!negotiated.canMemory)return
    const requestOrigin=origin
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex
        ?{...item,memoryConfirmState:'saving',memoryConfirmError:undefined}
        :item),
    }))
    try{
      const res=card.kind==='alias'
        ?await butlerMemoryAlias(requestOrigin,{
          action:card.action,
          alias:card.alias,
          ...(card.project?{project:card.project}:{}),
          target:card.target,
        })
        :await butlerMemoryFact(requestOrigin,{
          action:'add',
          category:card.category,
          key:card.key,
          value:card.value,
        })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        patch(old=>({
          lines:old.lines.map((item,idx)=>idx===lineIndex
            ?{
                ...item,
                memoryConfirmState:'pending',
                memoryConfirmError:formatButlerError({code:res?.reason||'unavailable'},'保存记忆失败，请检查内容后重试。'),
              }
            :item),
        }))
        return
      }
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{...item,memoryConfirmState:'saved',memoryConfirmError:undefined}
          :item),
      }))
    }catch(err){
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{
              ...item,
              memoryConfirmState:'pending',
              memoryConfirmError:formatButlerError(err,'保存记忆失败，请检查内容后重试。'),
            }
          :item),
      }))
    }
  }
  function dismissMemoryCard(lineIndex:number){
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex
        ?{...item,memoryConfirmState:'dismissed',memoryConfirmError:undefined}
        :item),
    }))
  }
  async function confirmWatchSuggestion(
    lineIndex:number,
    card:NormalizedButlerWatchSuggestion,
    chosenTarget?:ButlerSourceLike,
    candidateKey?:string,
  ){
    const resolvedTarget=chosenTarget??card.target
    if(!origin||!online||!negotiated.canWatch||!resolvedTarget)return
    const requestOrigin=origin
    if(candidateKey)setSavingWatchCandidateKey(candidateKey)
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex
        ?{...item,watchConfirmState:'saving',watchConfirmError:undefined}
        :item),
    }))
    try{
      const target:ButlerVerifyTarget={
        agent:resolvedTarget.agent,
        id:resolvedTarget.id,
        ...(resolvedTarget.scope!==undefined?{scope:resolvedTarget.scope}:{}),
        ...(resolvedTarget.workspace?{workspace:resolvedTarget.workspace}:{}),
      }
      const res=await butlerWatch(requestOrigin,{
        target,
        ...(card.target&&card.taskId?{taskId:card.taskId}:{}),
        ...(card.target&&card.opId?{opId:card.opId}:{}),
        triggers:card.triggers.length?card.triggers:[...DEFAULT_BUTLER_WATCH_TRIGGERS],
        ...(card.note?{note:card.note}:{}),
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        patch(old=>({
          lines:old.lines.map((item,idx)=>idx===lineIndex
            ?{
                ...item,
                watchConfirmState:'pending',
                watchConfirmError:formatButlerError({code:res?.reason||'unavailable'},'开启盯办失败，请稍后重试。'),
              }
            :item),
        }))
        return
      }
      const savedId=typeof res?.watchId==='string'&&res.watchId.trim()
        ?res.watchId.trim()
        :typeof res?.taskId==='string'&&res.taskId.trim()
          ?res.taskId.trim()
          :(card.target?card.taskId:undefined)
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{...item,watchConfirmState:'saved',watchSavedId:savedId,watchSavedTarget:resolvedTarget,watchConfirmError:undefined}
          :item),
      }))
      if(card.target&&card.opId){
        tracker.attachWatch(card.opId,{
          ...(savedId?{watchId:savedId,taskId:savedId}:{}),
          watchEnabled:true,
        })
      }
      if(negotiated.canRadar)void loadRadar(false)
    }catch(err){
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{
              ...item,
              watchConfirmState:'pending',
              watchConfirmError:formatButlerError(err,'开启盯办失败，请稍后重试。'),
            }
          :item),
      }))
    }finally{
      if(mountedRef.current&&candidateKey)setSavingWatchCandidateKey(null)
    }
  }
  async function cancelWatchSuggestion(
    lineIndex:number,
    card:NormalizedButlerWatchSuggestion,
    savedId?:string,
    savedTarget?:ButlerSourceLike,
  ){
    const resolvedTarget=savedTarget??card.target
    if(!origin||!online||!negotiated.canWatch||(!savedId&&!resolvedTarget))return
    const requestOrigin=origin
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex
        ?{...item,watchConfirmState:'saving',watchConfirmError:undefined}
        :item),
    }))
    try{
      const res=await butlerWatchRemove(requestOrigin,{
        ...(savedId?{watchId:savedId}:{}),
        ...(resolvedTarget?{
          target:{
            agent:resolvedTarget.agent,
            id:resolvedTarget.id,
            ...(resolvedTarget.scope!==undefined?{scope:resolvedTarget.scope}:{}),
          },
        }:{}),
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        patch(old=>({
          lines:old.lines.map((item,idx)=>idx===lineIndex
            ?{
                ...item,
                watchConfirmState:'saved',
                watchConfirmError:formatButlerError({code:res?.reason||'unavailable'},'取消盯办失败，请稍后重试。'),
              }
            :item),
        }))
        return
      }
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{...item,watchConfirmState:'pending',watchSavedId:undefined,watchSavedTarget:undefined,watchConfirmError:undefined}
          :item),
      }))
      if(card.target&&card.opId)tracker.attachWatch(card.opId,{watchEnabled:false})
      if(negotiated.canRadar)void loadRadar(false)
    }catch(err){
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      patch(old=>({
        lines:old.lines.map((item,idx)=>idx===lineIndex
          ?{
              ...item,
              watchConfirmState:'saved',
              watchConfirmError:formatButlerError(err,'取消盯办失败，请稍后重试。'),
            }
          :item),
      }))
    }
  }
  function dismissWatchSuggestion(lineIndex:number){
    patch(old=>({
      lines:old.lines.map((item,idx)=>idx===lineIndex
        ?{...item,watchConfirmState:'dismissed',watchConfirmError:undefined}
        :item),
    }))
  }
  async function toggleReceiptWatch(opId:string){
    if(!origin||!online||!negotiated.canWatch||watchingOpKey)return
    const rec=tracker.get(opId)
    if(!rec)return
    const requestOrigin=origin
    setWatchingOpKey(opId)
    patch({hint:''})
    try{
      const target:ButlerVerifyTarget={
        agent:rec.agent,
        id:rec.threadId,
        ...(rec.scope!==undefined?{scope:rec.scope}:{}),
      }
      if(rec.watchEnabled){
        const res=await butlerWatchRemove(requestOrigin,{
          ...(rec.watchId||rec.taskId?{watchId:rec.watchId??rec.taskId}:{}),
          target,
        })
        if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
        if(!res||res.ok===false){
          patch({hint:formatButlerError({code:res?.reason||'unavailable'},'更新盯办状态失败，请稍后重试。')})
          return
        }
        tracker.attachWatch(opId,{watchEnabled:false})
      }else{
        const res=await butlerWatch(requestOrigin,{
          target,
          ...(rec.taskId?{taskId:rec.taskId}:{}),
          opId:rec.opId,
          triggers:[...DEFAULT_BUTLER_WATCH_TRIGGERS],
        })
        if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
        if(!res||res.ok===false){
          patch({hint:formatButlerError({code:res?.reason||'unavailable'},'更新盯办状态失败，请稍后重试。')})
          return
        }
        const taskId=typeof res?.taskId==='string'&&res.taskId.trim()
          ?res.taskId.trim()
          :typeof res?.watchId==='string'&&res.watchId.trim()
            ?res.watchId.trim()
            :rec.taskId
        tracker.attachWatch(opId,{
          ...(taskId?{taskId,watchId:taskId}:{}),
          watchEnabled:true,
          lifecycleState:rec.lifecycleState??(rec.phase==='queued_remote'?'queued_remote':'accepted'),
        })
      }
      if(negotiated.canRadar)void loadRadar(false)
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        patch({hint:formatButlerError(err,'更新盯办状态失败，请稍后重试。')})
      }
    }finally{
      if(mountedRef.current)setWatchingOpKey(null)
    }
  }
  async function handleRadarMute(item:ButlerRadarItem){
    if(!origin||!online||!negotiated.canWatch||radarBusyKey)return
    const requestOrigin=origin
    const nextMuted=!item.muted
    setRadarBusyKey(`mute:${item.id}`)
    setRadarError('')
    setRadarNotice('')
    try{
      const res=await butlerWatchMute(requestOrigin,{
        ...(item.watchId||item.taskId?{watchId:item.watchId??item.taskId}:{}),
        target:{
          agent:item.agent,
          id:item.threadId,
          ...(item.scope!==undefined?{scope:item.scope}:{}),
        },
        muted:nextMuted,
        ...(nextMuted?{ttlMs:msUntilEndOfLocalDay()}:{}),
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        setRadarError(formatButlerError({code:res?.reason||'unavailable'},'更新静音状态失败，请重试。'))
        return
      }
      setRadarData(prev=>applyButlerWatchFrameToRadar(prev,{
        type:'butler.watch.muted',
        ...(item.watchId?{watchId:item.watchId}:{}),
        ...(item.taskId?{taskId:item.taskId}:{}),
        agent:item.agent,
        threadId:item.threadId,
        ...(item.scope!==undefined?{scope:item.scope}:{}),
        muted:nextMuted,
        mutedUntilMs:nextMuted?Date.now()+msUntilEndOfLocalDay():0,
      }))
      setRadarNotice(nextMuted?`已将「${item.title}」静音至今日结束。`:`已取消「${item.title}」静音。`)
      void loadRadar(false)
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setRadarError(formatButlerError(err,'更新静音状态失败，请重试。'))
      }
    }finally{
      if(mountedRef.current)setRadarBusyKey(null)
    }
  }
  async function handleRadarRemove(item:ButlerRadarItem){
    if(!origin||!online||!negotiated.canWatch||radarBusyKey)return
    const requestOrigin=origin
    setRadarBusyKey(`remove:${item.id}`)
    setRadarError('')
    setRadarNotice('')
    try{
      const res=await butlerWatchRemove(requestOrigin,{
        ...(item.watchId||item.taskId?{watchId:item.watchId??item.taskId}:{}),
        target:{
          agent:item.agent,
          id:item.threadId,
          ...(item.scope!==undefined?{scope:item.scope}:{}),
        },
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        setRadarError(formatButlerError({code:res?.reason||'unavailable'},'取消关注失败，请重试。'))
        return
      }
      tracker.applyWatchFrame({
        type:'butler.watch.muted',
        ...(item.watchId?{watchId:item.watchId}:{}),
        ...(item.taskId?{taskId:item.taskId}:{}),
        agent:item.agent,
        threadId:item.threadId,
        ...(item.scope!==undefined?{scope:item.scope}:{}),
        muted:false,
        watchEnabled:false,
        removed:true,
      })
      setRadarData(prev=>applyButlerWatchFrameToRadar(prev,{
        type:'butler.watch.muted',
        ...(item.watchId?{watchId:item.watchId}:{}),
        ...(item.taskId?{taskId:item.taskId}:{}),
        agent:item.agent,
        threadId:item.threadId,
        ...(item.scope!==undefined?{scope:item.scope}:{}),
        muted:false,
        watchEnabled:false,
        removed:true,
      }))
      setRadarNotice(`已取消关注「${item.title}」。`)
      void loadRadar(false)
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setRadarError(formatButlerError(err,'取消关注失败，请重试。'))
      }
    }finally{
      if(mountedRef.current)setRadarBusyKey(null)
    }
  }
  async function handleRadarAck(item:ButlerRadarItem){
    if(!origin||!online||!negotiated.canWatch||radarBusyKey)return
    const requestOrigin=origin
    setRadarBusyKey(`ack:${item.id}`)
    setRadarError('')
    setRadarNotice('')
    try{
      const res=await butlerWatchAck(requestOrigin,{
        ...(item.watchId||item.taskId?{watchId:item.watchId??item.taskId}:{}),
        target:{
          agent:item.agent,
          id:item.threadId,
          ...(item.scope!==undefined?{scope:item.scope}:{}),
        },
        ...(item.alertKey?{alertKey:item.alertKey}:{}),
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        setRadarError(formatButlerError({code:res?.reason||'unavailable'},'标记已读失败，请重试。'))
        return
      }
      setRadarData(prev=>{
        if(!prev)return prev
        const mark=(list:ButlerRadarItem[])=>list.map(x=>x.id===item.id?{...x,acked:true}:x)
        return {
          ...prev,
          groups:{
            needs_me:mark(prev.groups.needs_me),
            in_progress:mark(prev.groups.in_progress),
            completed:mark(prev.groups.completed),
          },
        }
      })
      setRadarNotice(`已标记「${item.title}」为已读。`)
      void loadRadar(false)
    }catch(err){
      if(mountedRef.current&&latestOriginRef.current===requestOrigin){
        setRadarError(formatButlerError(err,'标记已读失败，请重试。'))
      }
    }finally{
      if(mountedRef.current)setRadarBusyKey(null)
    }
  }
  function handleSummarizeThread(target:{agent:Row['agent'];id:string;scope?:string},title:string){
    if(!online||locked||localOnly)return
    setRadarOpen(false)
    setMemoryOpen(false)
    toggle(false)
    void ask(`请总结「${title}」的最新结果与结论`,{
      preserveInput:true,
      intentHint:{kind:'read',target},
    })
  }
  async function handleAddBinding(){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    const alias=bindAlias.trim()
    const chosen=threads.find(t=>conversationKey(t.ref)===bindThreadKey)
    if(!alias||!chosen){
      setMemoryError('请填写别名并选择要绑定的会话。')
      return
    }
    const requestOrigin=origin
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      const target:ButlerVerifyTarget={
        agent:chosen.agent,
        id:chosen.id,
        ...(chosen.ref.scope!==undefined?{scope:chosen.ref.scope}:{}),
        ...(chosen.cwd?{workspace:chosen.cwd}:{}),
      }
      const res=await butlerMemoryAlias(requestOrigin,{
        action:'set_primary',
        alias,
        ...(bindProject.trim()?{project:bindProject.trim()}:chosen.project?{project:chosen.project}:{}),
        target,
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        setMemoryError(formatButlerError({code:res?.reason||'unavailable'},'保存主线程绑定失败，请检查后重试。'))
        return
      }
      setAddingBinding(false)
      setBindAlias('')
      setBindProject('')
      setBindThreadKey('')
      setMemoryNotice(`已将「${alias}」设为主线程绑定。`)
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'保存主线程绑定失败，请检查后重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handlePromoteBinding(b:ButlerMemorySnapshot['bindings'][number]){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    const requestOrigin=origin
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      const res=await butlerMemoryAlias(requestOrigin,{
        action:'set_primary',
        alias:b.alias,
        ...(b.project?{project:b.project}:{}),
        target:{
          agent:b.agent,
          id:b.threadId,
          ...(b.scope!==undefined?{scope:b.scope}:{}),
          ...(b.workspace?{workspace:b.workspace}:{}),
        },
      })
      if(!mountedRef.current||latestOriginRef.current!==requestOrigin)return
      if(!res||res.ok===false){
        setMemoryError(formatButlerError({code:res?.reason||'unavailable'},'更新主线程绑定失败。'))
        return
      }
      setMemoryNotice(`已将「${b.alias}」更新为主线程。`)
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'更新主线程绑定失败。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handleRemoveBinding(b:ButlerMemorySnapshot['bindings'][number]){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      const res=await butlerMemoryAlias(origin,{
        action:'remove',
        id:b.id,
        alias:b.alias,
        ...(b.project?{project:b.project}:{}),
        target:{
          agent:b.agent,
          id:b.threadId,
          ...(b.scope!==undefined?{scope:b.scope}:{}),
          ...(b.workspace?{workspace:b.workspace}:{}),
        },
      })
      if(!res||res.ok===false){
        setMemoryError(formatButlerError({code:res?.reason||'unavailable'},'删除绑定失败，请重试。'))
        return
      }
      setMemoryNotice(`已删除「${b.alias}」绑定。`)
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'删除绑定失败，请重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handleSaveFact(){
    if(!origin||!online||!negotiated.canMemory||memoryBusy||!editingFactId)return
    const key=factKey.trim()
    const value=factValue.trim()
    if(!key||!value){
      setMemoryError('请填写完整的标题和内容。')
      return
    }
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      if(editingFactId==='new'){
        await butlerMemoryFact(origin,{action:'add',category:factCategory,key,value})
        setMemoryNotice('已保存新记忆。')
      }else{
        await butlerMemoryFact(origin,{action:'update',id:editingFactId,category:factCategory,key,value})
        setMemoryNotice('已更新记忆。')
      }
      setEditingFactId(null)
      setFactKey('')
      setFactValue('')
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'保存记忆失败，请检查内容后重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handleRemoveFact(f:ButlerMemorySnapshot['facts'][number]){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      await butlerMemoryFact(origin,{action:'remove',id:f.id,category:f.category,key:f.key})
      setMemoryNotice(`已删除「${f.key}」。`)
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'删除记忆失败，请重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handleClearMemoryScope(scope:ButlerMemoryClearScope){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    if(scope!=='dossiers'&&clearConfirmScope!==scope){
      setClearConfirmScope(scope)
      return
    }
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    setClearConfirmScope(null)
    try{
      await butlerMemoryClear(origin,scope)
      const labelMap:Record<ButlerMemoryClearScope,string>={
        dossiers:'已清空档案缓存，下次查询将重新核对最新记录。',
        aliases:'已清空全部主线程绑定。',
        facts:'已清空全部偏好与长期记忆。',
        all:'已清空全部记忆、绑定与档案缓存。',
      }
      setMemoryNotice(labelMap[scope])
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'清理失败，请稍后重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function handleSyncFromMemory(){
    if(!origin||!online||!negotiated.canMemory||memoryBusy)return
    setMemoryBusy(true)
    setMemoryError('')
    setMemoryNotice('')
    try{
      const reqId=negotiated.canProgress?createButlerRequestId():undefined
      const res=await butlerSync(origin,reqId)
      if(res.kind==='sync')report(res)
      setMemoryNotice('已触发增量同步并刷新索引进度。')
      await loadMemory(false)
    }catch(err){
      setMemoryError(formatButlerError(err,'同步失败，请稍后重试。'))
    }finally{
      if(mountedRef.current)setMemoryBusy(false)
    }
  }
  async function deliver(){
    if(!s.target||!s.draft?.trim()||!selected||!actions||!chat||reason||sending.current||!origin)return
    if(!tracker.acquireConfirmLock())return
    sending.current=true
    const target=s.target
    const content=s.draft.trim()
    const attachedPhotos=attached
    const sendMode:SendMode=chat.running?'steer':'idle'
    const canOfflineQueue=Boolean(chat.canDefer&&!chat.claude&&sameConversation(target.ref,chat.thread.ref))
    const willQueueOffline=(!online||!app.butlerReady||chat.ready===false)&&canOfflineQueue
    const ticket=epoch.current
    const checkTarget={agent:target.agent,id:target.id,scope:target.ref.scope,workspace:target.cwd}
    const isCurrent=()=>mountedRef.current&&latestOriginRef.current===origin&&epoch.current===ticket&&latestOpenRef.current
    if(willQueueOffline&&!negotiated.capabilities.verifyTarget){
      tracker.releaseConfirmLock()
      sending.current=false
      patch({hint:'请先恢复连接并核对目标，未发送。'})
      return
    }
    patch({busy:true,hint:''})
    try{
      let failMsg=''
      let temporaryVerifyBlock=false
      if(online&&negotiated.capabilities.verifyTarget){
        try{
          const verified=await verifyButlerTarget(origin,checkTarget)
          if(!verified.ok){
            if(verified.reason==='directory_unverifiable'||verified.reason==='provider_unavailable'){
              temporaryVerifyBlock=true
              failMsg=formatButlerError({code:verified.reason})+'（未发送，草稿已保留）'
            }else{
              failMsg='目标会话已失效，未发送，草稿已保留'
            }
          }else if(verified.target?.id!==target.id||verified.target.agent!==target.agent||
              (verified.target.scope??'')!==(target.ref.scope??'')){
            failMsg='目标会话已失效，未发送，草稿已保留'
          }
        }catch(verifyErr){
          failMsg=formatButlerError(verifyErr,'无法核验目标会话')+'（未发送，草稿已保留）'
        }
      }else if(online&&!threads.some(t=>sameConversation(t.ref,target.ref))){
        failMsg='目标会话已失效，未发送，草稿已保留'
      }
      if(!isCurrent())return
      if(failMsg){
        const failed=tracker.recordImmediateFailure({
          gateway:origin,agent:target.agent,threadId:target.id,scope:target.ref.scope,
          title:target.title,mode:sendMode,text:content,imageCount:attachedPhotos.length,
          detail:failMsg,draftPreserved:true,
        })
        patch(old=>({
          busy:false,hint:failMsg,
          ...(temporaryVerifyBlock?{}:{target:undefined}),
          lines:[...old.lines,{
            kind:'delivery_receipt' as const,opId:failed.opId,text:failMsg,
            targetRef:target.ref,targetTitle:target.title,targetAgent:target.agent,targetId:target.id,
          }].slice(-40),
        }))
        return
      }
      // Do not dispatch through a stale closure if selection or turn changed during validation.
      const current=latestApp.current
      const c=current.chat
      if(!c||!sameConversation(current.selected,target.ref)||!sameConversation(c.thread.ref,target.ref)||
          c.running!==chat.running||c.targetTurnId!==chat.targetTurnId||c.claude?.route!==chat.claude?.route||
          !current.chatActions||blockReason(target,c,!!current.butlerReady&&current.link.phase==='connected')){
        patch({busy:false,hint:'原会话状态已变化，未发送，请重新核对。'})
        return
      }
      const a=attachedPhotos.length?await importForSend(attachedPhotos):current.chatActions
      if(!isCurrent())return

      // 3. Create operation-bound receipt, collapse draft card, keep Butler OPEN, preserve openedFrom & explicitPin
      const boundTaskId=s.draftTaskId
      const {opId,observer}=tracker.begin({
        gateway:origin,
        agent:target.agent,
        threadId:target.id,
        scope:target.ref.scope,
        title:target.title,
        mode:sendMode,
        text:content,
        imageCount:attachedPhotos.length,
        initialPhase:willQueueOffline?'queued_local':'submitting',
        detail:willQueueOffline?'网络暂不可用，已放入手机待发队列，恢复后自动提交。':'正在提交到电脑…',
        draftPreserved:willQueueOffline,
        ...(boundTaskId?{taskId:boundTaskId}:{}),
      })
      const receiptLine:Line={
        kind:'delivery_receipt',
        opId,
        text:'向「'+target.title+'」发送指令',
        targetRef:target.ref,
        targetTitle:target.title,
        targetAgent:target.agent,
        targetId:target.id,
      }
      if(negotiated.capabilities.verifyTarget){
        observer.verification={workspace:target.cwd,turn:chat.targetTurnId??null,offline:willQueueOffline}
      }
      a.draftChanged?.(content)
      patch(old=>({
        open:true,
        busy:false,
        lines:[...old.lines,receiptLine].slice(-40),
        target:undefined,
        draft:undefined,
        draftTaskId:undefined,
        draftBindingReason:undefined,
        options:undefined,
        choices:undefined,
        include:undefined,
        why:'',
        hint:'',
      }))
      try{
        await a.send(content,sendMode,observer)
        const settled=tracker.get(opId)
        if(
          negotiated.canWatch&&
          online&&
          !willQueueOffline&&
          settled&&
          (settled.phase==='accepted'||settled.phase==='queued_remote')&&
          !settled.watchEnabled
        ){
          void butlerWatch(origin,{
            target:checkTarget,
            ...(boundTaskId?{taskId:boundTaskId}:{}),
            opId,
            triggers:[],
          }).then(res=>{
            if(!res||res.ok===false)return
            const registeredTaskId=typeof res?.taskId==='string'&&res.taskId.trim()
              ?res.taskId.trim()
              :typeof res?.watchId==='string'&&res.watchId.trim()
                ?res.watchId.trim()
                :boundTaskId
            const latestRec=tracker.get(opId)
            if(registeredTaskId&&latestRec){
              tracker.attachWatch(opId,{
                taskId:registeredTaskId,
                watchEnabled:latestRec.watchEnabled??false,
                ...(latestRec.lifecycleState?{}:{lifecycleState:latestRec.phase==='queued_remote'?'queued_remote':'accepted'}),
              })
            }
          }).catch(()=>{/* continuity registration is best-effort */})
        }
      }catch(sendErr){
        const currentRec=tracker.get(opId)
        if(currentRec&&currentRec.phase!=='accepted'&&currentRec.phase!=='failed'){
          const errMsg=(sendErr as Error)?.message||'发送失败，请在原会话核对。'
          tracker.apply({
            opId,
            phase:'failed',
            gateway:origin,
            agent:target.agent,
            threadId:target.id,
            scope:target.ref.scope,
            mode:sendMode,
            detail:errMsg,
            draftPreserved:Boolean(content||attachedPhotos.length),
            updatedAt:Date.now(),
          })
        }
        actions.reportError?.(sendErr)
      }
    }catch(e){
      patch({busy:false,hint:(e as Error).message||'请在原会话检查发送结果。'})
      actions.reportError?.(e)
    }
    finally{
      sending.current=false
      tracker.releaseConfirmLock()
    }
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
        <p>发送提问时，电脑会把你的文字、角色设定、近期管家上下文与匹配会话摘要交给外部模型；原始失败命令和审批正文不会自动外发。</p>
        <small>附图将交给外部看图模型，无法自动像素脱敏，发送前可点击预览或移除。语音在本机转写，可在「角色」中随时停用。</small>
      </div>
      <p className="bl-status-line" role="status">{!online?'请先连接已配对的电脑。':unavailable||(!probed?'正在检查电脑上的管家服务…':'')}</p>
      {unavailable
        ?<button type="button" className="bl-btn bl-full" onClick={()=>recheck(v=>v+1)}>重新检查</button>
        :<button type="button" className="bl-btn bl-primary bl-full" disabled={!online||!probed} onClick={()=>enable(true)}>在这台手机上启用</button>}
    </main>
  </section>

  const canSend=online&&!locked&&(Boolean(s.input.trim())||s.photos.length>0)
  const greetings=activeSkin.greetings
  const greetingText=stageNote||greetings[greetIndex%greetings.length]
  const indexSummary=online
    ?(index?`已连接 · ${index.count} 条会话索引${index.missing?.length?'（部分）':''}`:`已连接 · ${threads.length} 条会话就绪`)
    :'等待电脑连接'
  const petSnoozed=Boolean(companion.pet.hiddenUntil&&companion.pet.hiddenUntil>Date.now())
  const isRoomWelcome=!settings&&!memoryOpen&&!radarOpen&&!s.picker&&!lines.length&&companion.stageMode==='stage'
  const showInChatStage=!settings&&!memoryOpen&&!radarOpen&&!s.picker&&lines.length>0&&companion.stageMode==='stage'
  const radarNeedsMeCount=radarData?.digest.needsMeCount??0
  const radarInProgressCount=radarData?.digest.inProgressCount??0
  const radarVerifiedClock=formatClockTime(radarData?.lastVerifiedAt)
  const showWelcomeRadarStrip=enabled&&probed&&negotiated.canRadar&&online&&(radarNeedsMeCount>0||radarInProgressCount>0)
  const todayNeedsItems=filterTodayDecisions(radarData?.groups.needs_me??[])
  const renderRadarCard=(item:ButlerRadarItem)=>{
    const ref=origin?{gateway:origin,provider:item.agent,conversationId:item.threadId,...(item.scope!==undefined?{scope:item.scope}:{})}:undefined
    const categoryLabel=item.needsMeCategory?BUTLER_NEEDS_ME_CATEGORY_LABELS[item.needsMeCategory]:undefined
    const stateLabel=BUTLER_LIFECYCLE_LABELS[item.lifecycleState]
    const timeLabel=formatSourceTime(item.updatedAt)||(item.isLivePending?'实时待处理':'')
    const muteBusy=radarBusyKey===`mute:${item.id}`
    const removeBusy=radarBusyKey===`remove:${item.id}`
    const ackBusy=radarBusyKey===`ack:${item.id}`
    const targetPayload={agent:item.agent,id:item.threadId,...(item.scope!==undefined?{scope:item.scope}:{})}
    return <article key={item.id} className="bl-radar-item" data-group={item.group} data-muted={item.muted?'true':undefined}>
      <button
        type="button"
        className="bl-radar-main"
        disabled={locked||!ref}
        onClick={()=>{if(ref){close();app.onSelect(ref)}}}
      >
        <span className="bl-radar-top">
          <AgentGlyph agent={item.agent} size={13}/>
          <span className="bl-radar-agent">{names[item.agent]}</span>
          {categoryLabel
            ?<span className="bl-radar-badge" data-cat={item.needsMeCategory}>{categoryLabel}</span>
            :<span className="bl-radar-badge" data-state={item.lifecycleState}>{stateLabel}</span>}
          {item.muted&&<span className="bl-radar-badge is-muted">已静音</span>}
          <bdi className="bl-session-number" dir="ltr">#{numberFor(item.threadId)}</bdi>
        </span>
        <span className="bl-radar-title">{item.title}</span>
        {item.snippet&&<span className="bl-radar-snippet">{item.snippet}</span>}
        {item.lastSteerPreview&&<span className="bl-radar-steer">桌面插话：{item.lastSteerPreview}</span>}
        <span className="bl-radar-foot">
          <small>{timeLabel}</small>
          <span className="bl-radar-open">查看原会话 <ChevronRight size={12}/></span>
        </span>
      </button>
      <div className="bl-radar-actions">
        {negotiated.canWatch&&<button
          type="button"
          className={'bl-link-chip'+(item.muted?' is-active':'')}
          disabled={locked||!online||!!radarBusyKey}
          onClick={()=>void handleRadarMute(item)}
        >{muteBusy?'处理中…':item.muted?'取消静音':'静音'}</button>}
        {negotiated.canWatch&&item.watchEnabled&&<button
          type="button"
          className="bl-link-chip bl-link-danger"
          disabled={locked||!online||!!radarBusyKey}
          onClick={()=>void handleRadarRemove(item)}
        >{removeBusy?'处理中…':'取消关注'}</button>}
        {negotiated.canWatch&&(item.group==='completed'||item.group==='needs_me')&&!item.acked&&(item.watchId||item.taskId)&&<button
          type="button"
          className="bl-link-chip"
          disabled={locked||!online||!!radarBusyKey}
          onClick={()=>void handleRadarAck(item)}
        >{ackBusy?'处理中…':'已读'}</button>}
        {item.group==='completed'&&item.lifecycleState==='completed'&&!localOnly&&<button
          type="button"
          className="bl-link-chip bl-radar-sum-chip"
          disabled={locked||!online}
          onClick={()=>handleSummarizeThread(targetPayload,item.title)}
        >让管家总结结果</button>}
      </div>
    </article>
  }
  const subviewSwitcher=negotiated.canRadar&&negotiated.canMemory?(
    <div className="bl-seg-group bl-subview-tabs" role="tablist" aria-label="管家视图切换">
      <button
        type="button"
        role="tab"
        aria-selected={radarOpen}
        className={'bl-seg-btn'+(radarOpen?' active':'')}
        onClick={()=>openRadarView(radarTodayOnly)}
      >工作雷达{radarNeedsMeCount>0?` · ${radarNeedsMeCount}`:''}</button>
      <button
        type="button"
        role="tab"
        aria-selected={memoryOpen}
        className={'bl-seg-btn'+(memoryOpen?' active':'')}
        onClick={openMemoryView}
      >记忆与主线程</button>
    </div>
  ):null
  const chatStageExpanded=companion.showChatStage!==false
  const elapsedLabel=liveProgress&&s.busy&&s.draft===undefined
    ?`${(elapsedMs/1000).toFixed(1)}s`
    :''
  const thinkingStageText=s.draft!==undefined
    ?'正在核对附件…'
    :liveProgress&&liveProgress.steps.length>0
      ?liveProgress.steps.join(' → ')
      :liveProgress?.label
        ||(lines.at(-1)?.photos?.length
          ?`${companionName}正在看图…`
          :effectivePro
            ?'正在检索会话与进度…'
            :`${companionName}正在理解问题、核对会话…`)
  const chatStageStatus=
    !online?'等待电脑连接'
    :handling?'正在倾听…'
    :s.busy?(s.draft!==undefined?'核对附件中…':'查进度中…')
    :s.draft!==undefined?'草稿待核对'
    :transient==='speaking'?'刚回复完'
    :transient==='happy'?'互动中'
    :'在线陪伴中'
  const chatStageCaption=
    stageNote
    ||(handling?'松开即可完成语音转写'
      :s.busy?(lines.at(-1)?.photos?.length?`${companionName}正在看图…`:effectivePro?'正在检索会话与进度…':`${companionName}正在帮你核对会话…`)
      :s.draft!==undefined?'请核对下方目标会话与正文后再发'
      :activeSkin.tapBubble)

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
      <button type="button" className="bl-icon-btn" onClick={()=>{if(radarOpen)setRadarOpen(false);else if(memoryOpen)setMemoryOpen(false);else close()}} aria-label="返回"><ChevronLeft size={19}/></button>
      <span className="bl-avatar" data-state={mascotState}>
        <ButlerMascot size={32} avatar={resolvedAvatar} portraitUrl={portraitUrl} pro={isPro} state={mascotState} compact paused={motionPaused} breathingBlink={companion.motionBreathingBlink}/>
      </span>
      <div className="bl-head-title">
        <span className="bl-head-name"><b>{radarOpen?'工作雷达':memoryOpen?'记忆与主线程':displayName}</b><span className="bl-live-dot" data-online={online}/></span>
        <small>{radarOpen?(radarVerifiedClock?`最后核实 ${radarVerifiedClock} · 0 闲时消耗`:'实时核对三端进展 · 0 闲时消耗'):memoryOpen?'本设备独立保存 · 随时可改可删':online?(localOnly?'仅本机状态可用 · 缺少模型组件':`${personaCombo.badgeText}${index?' · '+index.count+' 条'+(index.missing?.length?'（部分）':''):''}`):'等待电脑连接'}</small>
      </div>
      {negotiated.canRadar&&!settings&&!radarOpen&&!memoryOpen&&!s.picker?(
        <button type="button" className="bl-icon-btn bl-head-radar" aria-label="雷达" title="工作雷达" disabled={locked} onClick={()=>openRadarView(false)}>
          <RadarIcon size={18}/>
          {radarNeedsMeCount>0&&<span className="bl-radar-dot" aria-hidden="true"/>}
        </button>
      ):negotiated.canMemory&&!settings&&!radarOpen&&!memoryOpen&&!s.picker?(
        <button type="button" className="bl-icon-btn bl-head-memory" aria-label="记忆" title="记忆与主线程" disabled={locked} onClick={openMemoryView}>
          <BrainIcon size={18}/>
        </button>
      ):null}
      <button
        type="button"
        className={'bl-head-action'+(settings||memoryOpen||radarOpen?' active':'')}
        disabled={locked}
        onClick={()=>{
          patch({picker:false})
          if(radarOpen){setRadarOpen(false);return}
          if(memoryOpen){setMemoryOpen(false);return}
          toggle(!settings)
        }}
      >{settings||memoryOpen||radarOpen?'完成':'角色'}</button>
    </header>
    {settings?<main className="bl-settings">
      {(negotiated.canRadar||negotiated.canMemory)&&<div className="bl-panel bl-memory-entry">
        <div className="bl-panel-head">
          <h3>{negotiated.canRadar?'工作雷达与记忆':'记忆与主线程'}</h3>
          <div className="bl-mem-actions">
            {negotiated.canRadar&&<button type="button" className="bl-chip-btn bl-accent-chip" disabled={locked} onClick={()=>openRadarView(false)}>打开工作雷达</button>}
            {negotiated.canMemory&&<button type="button" className="bl-chip-btn" disabled={locked} onClick={openMemoryView}>打开记忆管理</button>}
          </div>
        </div>
        <small>查看需要你决定的事项、主动盯办队列、已确认的项目主线程绑定与偏好记忆。</small>
      </div>}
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
              onClick={()=>{
                const syncResult=resolveSkinSwitchStyle(opt.id,style)
                patchCompanion({avatar:opt.id,avatarLocked:true})
                if(syncResult.autoSynced){
                  setStyle(syncResult.nextStyle)
                  setSyncOfferAvatar(null)
                }else{
                  setSyncOfferAvatar(syncResult.offerSyncFor)
                }
                setGreetIndex(0)
                setStageNote('')
              }}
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
        <div className="bl-persona-sync-row">
          <span className="bl-persona-combo-badge">{personaCombo.badgeText}</span>
          {personaCombo.isPresetMismatch&&resolvedAvatar!=='custom'&&<button
            type="button"
            className="bl-chip-btn bl-accent-chip"
            onClick={()=>{
              setStyle(SKIN_PERSONA_PRESETS[resolvedAvatar].style)
              setSyncOfferAvatar(null)
            }}
          >一键同步</button>}
          {!personaCombo.isPresetMismatch&&syncOfferAvatar&&syncOfferAvatar===resolvedAvatar&&<span className="bl-sync-offer">
            <button
              type="button"
              className="bl-chip-btn bl-accent-chip"
              onClick={()=>{
                setStyle(SKIN_PERSONA_PRESETS[syncOfferAvatar].style)
                setSyncOfferAvatar(null)
              }}
            >{`同步为${COMPANION_SKIN_META[syncOfferAvatar].defaultName}口吻`}</button>
            <button
              type="button"
              className="bl-sync-dismiss"
              aria-label="保持自定义口吻"
              onClick={()=>setSyncOfferAvatar(null)}
            >×</button>
          </span>}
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
            const isChibiOpt=opt.id==='xiao-li'||opt.id==='cloud-fox'||opt.id==='da-fei-yu'
            const optAvatar:ButlerAvatarId=opt.id==='pro-orb'?'pro-butler':opt.id==='cloud-fox'?'cloud-fox':opt.id==='da-fei-yu'?'da-fei-yu':opt.id==='custom'?'custom':'xiao-li'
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
          {(['xiao-li','da-fei-yu','cloud-fox','pro-butler'] as const).map(skinId=>{
            const preset=SKIN_PERSONA_PRESETS[skinId]
            const meta=COMPANION_SKIN_META[skinId]
            const active=preset.style===style
            return <button type="button" className={'bl-role-card'+(active?' active':'')} key={skinId} onClick={()=>{
              setStyle(preset.style)
              setSyncOfferAvatar(null)
              setGreetIndex(0)
              setStageNote('')
              patchCompanion({avatar:skinId,avatarLocked:true})
            }}>
              <span className="bl-avatar"><ButlerMascot size={32} avatar={skinId} state={active?'happy':'idle'} compact paused={motionPaused}/></span>
              <span className="bl-role-text">
                <b>{skinId==='pro-butler'?'简洁管家':meta.label}</b>
                <small>{preset.summary}</small>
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
        <small>外发数据边界：发送提问时，电脑会将你的文字、角色设定、近期管家上下文与匹配会话摘要发给已配置模型，原始失败命令与审批正文不会自动外发。附图无法自动像素脱敏，发送前可点击预览或移除；语音仅在手机本地转写。</small>
      </div>
      <div className="bl-panel bl-danger-group">
        <button type="button" className="bl-btn bl-full" disabled={locked} onClick={reset}>清空本次管家对话</button>
        <button type="button" className="bl-btn bl-danger bl-full" disabled={locked} onClick={()=>enable(false)}>停用管家并清空本次对话</button>
      </div>
    </main>:radarOpen?<main className="bl-radar">
      {subviewSwitcher}
      {radarError&&<div className="bl-notice-strip bl-notice-error" role="alert">{radarError}</div>}
      {radarNotice&&<div className="bl-notice-strip bl-notice-ok" role="status">{radarNotice}</div>}

      <div className="bl-panel bl-radar-banner">
        <div className="bl-panel-head">
          <h3>主动进展总览</h3>
          <button type="button" className="bl-mini-reset" disabled={radarLoading||!online} onClick={()=>void loadRadar(true)}>
            <RefreshIcon size={13}/> 刷新
          </button>
        </div>
        <p className="bl-radar-summary">{radarData?.digest.summaryLine||(radarLoading?'正在核对三端进展…':'当前没有需要你处理或进行中的任务')}</p>
        <div className="bl-radar-banner-meta">
          <small>{radarVerifiedClock?`最后核实 ${radarVerifiedClock}`:'实时核对中'}{radarData?` · 盯办 ${radarData.activeWatchCount}/${radarData.maxWatches}`:''}</small>
        </div>
        <div className="bl-radar-filter-row">
          <button
            type="button"
            className={'bl-chip-btn bl-radar-filter'+(radarTodayOnly?' active':'')}
            aria-pressed={radarTodayOnly}
            onClick={()=>setRadarTodayOnly(v=>!v)}
          >只看今天要我决定的事{todayNeedsItems.length>0?`（${todayNeedsItems.length}）`:''}</button>
        </div>
      </div>

      {radarLoading&&!radarData?(
        <div className="bl-panel"><small>正在拉取三端实时状态与待决定事项…</small></div>
      ):radarTodayOnly?(
        <section className="bl-panel bl-group-stack bl-radar-group" aria-label="需要我">
          <div className="bl-panel-head">
            <h3>需要我 · 今天（{todayNeedsItems.length}）</h3>
            <button type="button" className="bl-mini-reset" onClick={()=>setRadarTodayOnly(false)}>查看全部</button>
          </div>
          {todayNeedsItems.length>0?(
            <div className="bl-radar-list">{todayNeedsItems.map(renderRadarCard)}</div>
          ):<small className="bl-mem-empty">今天暂无需要你决定的事项。</small>}
        </section>
      ):(
        <>
          <section className="bl-panel bl-group-stack bl-radar-group" aria-label="需要我">
            <div className="bl-panel-head">
              <h3>需要我（{radarData?.groups.needs_me.length??0}）</h3>
            </div>
            {radarData&&radarData.groups.needs_me.length>0?(
              <div className="bl-radar-list">{radarData.groups.needs_me.map(renderRadarCard)}</div>
            ):<small className="bl-mem-empty">暂无等待审批、缺信息或异常卡点。</small>}
          </section>

          <section className="bl-panel bl-group-stack bl-radar-group" aria-label="进行中">
            <div className="bl-panel-head">
              <h3>进行中（{radarData?.groups.in_progress.length??0}）</h3>
            </div>
            {radarData&&radarData.groups.in_progress.length>0?(
              <div className="bl-radar-list">{radarData.groups.in_progress.map(renderRadarCard)}</div>
            ):<small className="bl-mem-empty">当前没有运行中或已盯办的活跃任务。</small>}
          </section>

          <section className="bl-panel bl-group-stack bl-radar-group" aria-label="已完成">
            <div className="bl-panel-head">
              <h3>已完成（{radarData?.groups.completed.length??0}）</h3>
            </div>
            {radarData&&radarData.groups.completed.length>0?(
              <div className="bl-radar-list">{radarData.groups.completed.map(renderRadarCard)}</div>
            ):<small className="bl-mem-empty">暂无最近完成的盯办任务。</small>}
          </section>
        </>
      )}
    </main>:memoryOpen?<main className="bl-memory">
      {subviewSwitcher}
      {memoryError&&<div className="bl-notice-strip bl-notice-error" role="alert">{memoryError}</div>}
      {memoryNotice&&<div className="bl-notice-strip bl-notice-ok" role="status">{memoryNotice}</div>}

      {/* 1. Index Sync Progress & Dossier Cache */}
      <div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>深索引进度</h3>
          <button type="button" className="bl-mini-reset" disabled={memoryLoading||memoryBusy||!online} onClick={()=>void loadMemory(true)}>
            <RefreshIcon size={13}/> 刷新
          </button>
        </div>
        {memoryLoading&&!memoryData?(
          <small>正在读取记忆与索引状态…</small>
        ):(()=>{
          const stats=memoryData?.indexStats
          const indexed=stats?.indexedThreads??0
          const total=stats?.totalThreads??0
          const pct=total>0?Math.min(100,Math.round((indexed/total)*100)):0
          return <>
            <div className="bl-index-meta">
              <b>已索引 {indexed} / {total} 条线程</b>
              <small>
                {[
                  stats?.dossiers!==undefined?`档案 ${stats.dossiers}`:'',
                  stats?.chunks!==undefined?`片段 ${stats.chunks}`:'',
                ].filter(Boolean).join(' · ')||'增量索引后台自动推进'}
              </small>
            </div>
            <div className="bl-index-bar" aria-hidden="true">
              <span className="bl-index-bar-fill" style={{width:`${pct}%`}}/>
            </div>
            {stats?.unsyncedScope&&<small className="bl-notice-scope">{stats.unsyncedScope}</small>}
            <div className="bl-mem-actions">
              <button type="button" className="bl-chip-btn" disabled={memoryBusy||!online} onClick={()=>void handleSyncFromMemory()}>立即同步</button>
              <button type="button" className="bl-chip-btn" disabled={memoryBusy||!online} onClick={()=>void handleClearMemoryScope('dossiers')}>清空档案缓存</button>
            </div>
          </>
        })()}
      </div>

      {/* 2. Confirmed Primary-Thread Bindings (thread_bindings) */}
      <div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>已确认主线程（{memoryData?.bindings.length??0}）</h3>
          <button
            type="button"
            className="bl-mini-reset"
            disabled={memoryBusy||!online}
            onClick={()=>{
              setAddingBinding(v=>!v)
              setMemoryError('')
              if(!bindThreadKey&&threads[0])setBindThreadKey(conversationKey(threads[0].ref))
            }}
          >{addingBinding?'收起':'+ 新增绑定'}</button>
        </div>
        {addingBinding&&<div className="bl-mem-form">
          <label className="bl-input-field">
            <span>项目或主题别名</span>
            <input
              className="bl-field bl-single-input"
              maxLength={120}
              placeholder="例如：核心算法、第六章审稿"
              value={bindAlias}
              onChange={e=>setBindAlias(e.target.value)}
            />
          </label>
          <label className="bl-input-field">
            <span>所属项目（可选）</span>
            <input
              className="bl-field bl-single-input"
              maxLength={120}
              placeholder="留空则使用所选会话项目"
              value={bindProject}
              onChange={e=>setBindProject(e.target.value)}
            />
          </label>
          <label className="bl-input-field">
            <span>绑定到主线程</span>
            <select
              className="bl-field bl-single-input"
              value={bindThreadKey}
              onChange={e=>setBindThreadKey(e.target.value)}
            >
              <option value="">请选择一条会话…</option>
              {threads.map(t=>(
                <option key={conversationKey(t.ref)} value={conversationKey(t.ref)}>
                  {`${names[t.agent]} · ${t.title} (#${numberFor(t.id)})`}
                </option>
              ))}
            </select>
          </label>
          <div className="bl-mem-actions">
            <button type="button" className="bl-btn bl-primary bl-mem-btn" disabled={memoryBusy||!bindAlias.trim()||!bindThreadKey} onClick={()=>void handleAddBinding()}>设为唯一主线程</button>
            <button type="button" className="bl-btn bl-ghost bl-mem-btn" disabled={memoryBusy} onClick={()=>setAddingBinding(false)}>取消</button>
          </div>
        </div>}
        {memoryData&&memoryData.bindings.length>0?(
          <div className="bl-mem-list">
            {memoryData.bindings.map(b=>{
              const ref=origin?{gateway:origin,provider:b.agent,conversationId:b.threadId,...(b.scope!==undefined?{scope:b.scope}:{})}:undefined
              const matchedThread=ref?threads.find(t=>sameConversation(t.ref,ref)):undefined
              const displayTitle=b.title||matchedThread?.title||b.threadId
              return <div key={b.id} className="bl-mem-item">
                <div className="bl-mem-item-head">
                  <span className="bl-mem-alias">
                    <b>{b.alias}</b>
                    <span className={'bl-mem-tag'+(b.role==='primary'?' is-primary':'')}>{b.role==='primary'?'主线程':'关联'}</span>
                    {b.staleReason&&<span className="bl-mem-tag is-warn">需重新核对</span>}
                  </span>
                </div>
                <div className="bl-mem-item-meta">
                  <AgentGlyph agent={b.agent} size={13}/>
                  <span className="bl-mem-item-title">{displayTitle}</span>
                  <bdi className="bl-session-number" dir="ltr">#{b.threadId.slice(-6)}</bdi>
                </div>
                {b.project&&<small>项目：{b.project}</small>}
                {b.staleReason&&<small className="bl-mem-stale">状态提示：{b.staleReason}</small>}
                <div className="bl-mem-item-actions">
                  {ref&&<button type="button" className="bl-link-chip" onClick={()=>{close();app.onSelect(ref)}}>查看原会话</button>}
                  {b.role!=='primary'&&<button type="button" className="bl-link-chip" disabled={memoryBusy||!online} onClick={()=>void handlePromoteBinding(b)}>设为主线程</button>}
                  <button type="button" className="bl-link-chip bl-link-danger" disabled={memoryBusy||!online} onClick={()=>void handleRemoveBinding(b)}>删除</button>
                </div>
              </div>
            })}
          </div>
        ):!memoryLoading&&<small className="bl-mem-empty">还没有已确认的主线程绑定。可在管家回复卡片下方点「记作主线程」，或点右上角新增。</small>}
      </div>

      {/* 3. Preferences / Focus / Facts (butler_memory) */}
      <div className="bl-panel bl-group-stack">
        <div className="bl-panel-head">
          <h3>偏好与长期记忆（{memoryData?.facts.length??0}）</h3>
          <button
            type="button"
            className="bl-mini-reset"
            disabled={memoryBusy||!online}
            onClick={()=>{
              if(editingFactId==='new'){setEditingFactId(null);return}
              setEditingFactId('new')
              setFactCategory('preference')
              setFactKey('')
              setFactValue('')
              setMemoryError('')
            }}
          >{editingFactId==='new'?'收起':'+ 新增记忆'}</button>
        </div>
        {editingFactId!==null&&<div className="bl-mem-form">
          <div className="bl-seg-group" role="radiogroup" aria-label="记忆类别">
            {FACT_CATEGORY_OPTIONS.map(opt=>(
              <button
                type="button"
                key={opt.id}
                role="radio"
                aria-checked={factCategory===opt.id}
                className={'bl-seg-btn'+(factCategory===opt.id?' active':'')}
                onClick={()=>setFactCategory(opt.id)}
              >{opt.label}</button>
            ))}
          </div>
          <label className="bl-input-field">
            <span>记忆主题</span>
            <input
              className="bl-field bl-single-input"
              maxLength={120}
              placeholder="例如：汇报格式、当前重点"
              value={factKey}
              onChange={e=>setFactKey(e.target.value)}
            />
          </label>
          <label className="bl-input-field">
            <span>记忆内容</span>
            <textarea
              className="bl-field"
              rows={2}
              maxLength={400}
              placeholder="例如：先给结论和风险，再列关键指标"
              value={factValue}
              onChange={e=>setFactValue(e.target.value)}
            />
          </label>
          <small>为保护隐私，请勿输入密码、令牌、密钥或本机敏感路径。</small>
          <div className="bl-mem-actions">
            <button type="button" className="bl-btn bl-primary bl-mem-btn" disabled={memoryBusy||!factKey.trim()||!factValue.trim()} onClick={()=>void handleSaveFact()}>
              {editingFactId==='new'?'保存记忆':'更新记忆'}
            </button>
            <button type="button" className="bl-btn bl-ghost bl-mem-btn" disabled={memoryBusy} onClick={()=>setEditingFactId(null)}>取消</button>
          </div>
        </div>}
        {memoryData&&memoryData.facts.length>0?(
          <div className="bl-mem-list">
            {memoryData.facts.map(f=>(
              <div key={f.id} className="bl-mem-item">
                <div className="bl-mem-item-head">
                  <span className="bl-mem-alias">
                    <span className="bl-mem-tag">{FACT_CATEGORY_LABELS[f.category]}</span>
                    <b>{f.key}</b>
                  </span>
                </div>
                <p className="bl-mem-fact-val">{f.value}</p>
                <div className="bl-mem-item-actions">
                  <button
                    type="button"
                    className="bl-link-chip"
                    disabled={memoryBusy||!online}
                    onClick={()=>{
                      setEditingFactId(f.id)
                      setFactCategory(f.category)
                      setFactKey(f.key)
                      setFactValue(f.value)
                      setMemoryError('')
                    }}
                  >编辑</button>
                  <button type="button" className="bl-link-chip bl-link-danger" disabled={memoryBusy||!online} onClick={()=>void handleRemoveFact(f)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        ):!memoryLoading&&<small className="bl-mem-empty">还没有保存的偏好或长期记忆。聊天中说「记住…」会先弹确认卡，也可在此手动添加。</small>}
      </div>

      {/* 4. Clear Controls */}
      <div className="bl-panel bl-danger-group">
        <h3>数据清理</h3>
        <button type="button" className="bl-btn bl-full" disabled={memoryBusy||!online} onClick={()=>void handleClearMemoryScope('aliases')}>
          {clearConfirmScope==='aliases'?'再次点击确认清空主线程绑定':'清空已确认主线程绑定'}
        </button>
        <button type="button" className="bl-btn bl-full" disabled={memoryBusy||!online} onClick={()=>void handleClearMemoryScope('facts')}>
          {clearConfirmScope==='facts'?'再次点击确认清空偏好与记忆':'清空偏好与长期记忆'}
        </button>
        <button type="button" className="bl-btn bl-danger bl-full" disabled={memoryBusy||!online} onClick={()=>void handleClearMemoryScope('all')}>
          {clearConfirmScope==='all'?'再次点击确认清空全部记忆与缓存':'清空全部记忆与档案缓存'}
        </button>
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
    {showInChatStage&&(
      <div className={'bl-chat-stage'+(chatStageExpanded?'':' is-collapsed')} data-persona={resolvedAvatar}>
        {chatStageExpanded?(
          <>
            <ButlerStage
              settings={companion}
              avatar={resolvedAvatar}
              state={mascotState}
              portraitUrl={portraitUrl}
              backdropUrl={backdropUrl}
              paused={paused}
              variant="compact"
              onInteract={pokeStage}
              ariaLabel={`互动${companionName}`}
            />
            <div className="bl-chat-stage-copy">
              <div className="bl-chat-stage-head">
                <b>{displayName}</b>
                <span className="bl-chat-stage-badge" data-state={mascotState}>{chatStageStatus}</span>
              </div>
              <p className="bl-chat-stage-caption">{chatStageCaption}</p>
            </div>
            <button
              type="button"
              className="bl-chat-stage-toggle"
              aria-label="收起伙伴舞台"
              onClick={()=>patchCompanion({showChatStage:false})}
            >
              <span>收起</span>
            </button>
          </>
        ):(
          <button
            type="button"
            className="bl-chat-stage-restore"
            aria-label="展开伙伴舞台"
            onClick={()=>patchCompanion({showChatStage:true})}
          >
            <span className="bl-live-dot" data-online={online} aria-hidden="true"/>
            <span className="bl-chat-stage-restore-text">{displayName} · {chatStageStatus}</span>
            <span className="bl-chat-stage-restore-action">展开舞台</span>
          </button>
        )}
      </div>
    )}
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
            ariaLabel={effectivePro?`和${companionName}打个招呼`:`摸摸${companionName}`}
          />
          <div className="bl-room-overlay">
            {showWelcomeRadarStrip&&<div className="bl-radar-strip" role="region" aria-label="待办提醒">
              {radarNeedsMeCount>0&&<button type="button" className="bl-radar-pill is-needs" disabled={locked} onClick={()=>openRadarView(true)}>
                <span className="bl-radar-pill-dot is-needs" aria-hidden="true"/>
                <span>需要我 · {radarNeedsMeCount}</span>
              </button>}
              {radarInProgressCount>0&&<button type="button" className="bl-radar-pill is-progress" disabled={locked} onClick={()=>openRadarView(false)}>
                <span className="bl-radar-pill-dot is-progress" aria-hidden="true"/>
                <span>进行中 · {radarInProgressCount}</span>
              </button>}
            </div>}
            <span className="bl-status-pill bl-room-pill" data-online={online}>
              <span className="bl-live-dot" data-online={online} aria-hidden="true"/>
              <span>{indexSummary}</span>
            </span>
            <p className="bl-room-caption">{greetingText}</p>
            <div className="bl-quick-chips">
              <button type="button" className="bl-quick-btn" disabled={!online||locked||!!s.photos.length} onClick={()=>void ask('哪些线程在跑？',{explicitPin:null,preserveInput:true,intentHint:{kind:'status'}})}><SparkIcon size={14}/>哪些线程在跑？</button>
              <button type="button" className="bl-quick-btn" disabled={locked} onClick={()=>patch({picker:true})}><FolderIcon size={14}/>选一条会话</button>
              {activeThread&&!localOnly&&<button type="button" className="bl-quick-btn bl-quick-live" disabled={!online||locked||!!s.photos.length}
                onClick={()=>void ask(activeThreadPrompt,{preserveInput:true,intentHint:toButlerPinned(activeThread)?{kind:'read',target:toButlerPinned(activeThread)!}:undefined})}>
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
              ariaLabel={effectivePro?`和${companionName}打个招呼`:`摸摸${companionName}`}
            />
          )}
          <span className="bl-status-pill" data-online={online}>
            <span className="bl-live-dot" data-online={online} aria-hidden="true"/>
            <span>{indexSummary}</span>
          </span>
          {showWelcomeRadarStrip&&<div className="bl-radar-strip bl-radar-strip-centered" role="region" aria-label="待办提醒">
            {radarNeedsMeCount>0&&<button type="button" className="bl-radar-pill is-needs" disabled={locked} onClick={()=>openRadarView(true)}>
              <span className="bl-radar-pill-dot is-needs" aria-hidden="true"/>
              <span>需要我 · {radarNeedsMeCount}</span>
            </button>}
            {radarInProgressCount>0&&<button type="button" className="bl-radar-pill is-progress" disabled={locked} onClick={()=>openRadarView(false)}>
              <span className="bl-radar-pill-dot is-progress" aria-hidden="true"/>
              <span>进行中 · {radarInProgressCount}</span>
            </button>}
          </div>}
          <h2>{effectivePro?'需要跟进哪项工作？':'今天想安排什么？'}</h2>
          <p className="bl-welcome-sub">{greetingText}</p>
          <div className="bl-quick-chips">
            <button type="button" className="bl-quick-btn" disabled={!online||locked||!!s.photos.length} onClick={()=>void ask('哪些线程在跑？',{explicitPin:null,preserveInput:true,intentHint:{kind:'status'}})}><SparkIcon size={14}/>哪些线程在跑？</button>
            <button type="button" className="bl-quick-btn" disabled={locked} onClick={()=>patch({picker:true})}><FolderIcon size={14}/>选一条会话</button>
            {activeThread&&!localOnly&&<button type="button" className="bl-quick-btn bl-quick-live" disabled={!online||locked||!!s.photos.length}
              onClick={()=>void ask(activeThreadPrompt,{preserveInput:true,intentHint:toButlerPinned(activeThread)?{kind:'read',target:toButlerPinned(activeThread)!}:undefined})}>
              <span className="bl-quick-dot" data-state={activeThreadDotState} aria-hidden="true"/>
              {activeThreadChipLabel}
            </button>}
          </div>
        </div>
      ))}
      {lines.map((l,i)=>{
        if(l.kind==='delivery_receipt'&&l.opId){
          const rec=tracker.get(l.opId)
          const phase=rec?.phase??'uncertain'
          const lifecycle=rec?.lifecycleState
          const badgeState=lifecycle??phase
          const phaseLabel=lifecycle
            ?BUTLER_LIFECYCLE_LABELS[lifecycle]
            :(negotiated.canWatch&&phase==='accepted'?BUTLER_LIFECYCLE_LABELS.accepted:DELIVERY_PHASE_LABELS[phase])
          const recTitle=rec?.title??l.targetTitle??'目标会话'
          const recAgent=rec?.agent??l.targetAgent??'codex'
          const recId=rec?.threadId??l.targetId??''
          const recRef=l.targetRef??(origin&&recId?{gateway:origin,provider:recAgent,conversationId:recId,...(rec?.scope!==undefined?{scope:rec.scope}:{})}:undefined)
          const showDraftPreserved=Boolean(rec?.draftPreserved&&(phase==='failed'||phase==='uncertain')&&!(rec.detail&&rec.detail.includes('草稿已保留')))
          const canToggleWatch=Boolean(negotiated.canWatch&&online&&rec&&(phase==='accepted'||phase==='queued_remote'))
          const watchBusy=watchingOpKey===l.opId
          return <div key={l.opId+':'+i} className="bl-card bl-receipt-card" data-phase={phase} data-lifecycle={lifecycle} role="status">
            <div className="bl-receipt-head">
              <span className="bl-receipt-target">
                <AgentGlyph agent={recAgent} size={13}/>
                <b>{recTitle}</b>
                {recId&&<bdi className="bl-session-number" dir="ltr">#{numberFor(recId)}</bdi>}
              </span>
              <span className="bl-receipt-badge" data-phase={badgeState}>{phaseLabel}</span>
            </div>
            {rec?.text&&<p className="bl-receipt-preview">{rec.text}{rec.imageCount>0?`（附 ${rec.imageCount} 图）`:''}</p>}
            {(rec?.detail||showDraftPreserved)&&<small className="bl-receipt-detail">
              {[rec?.detail,showDraftPreserved?'草稿已保留':''].filter(Boolean).join(' · ')}
            </small>}
            {rec?.lastSteerPreview&&<small className="bl-receipt-steer">桌面插话：{rec.lastSteerPreview}</small>}
            {(recRef||canToggleWatch)&&<div className="bl-receipt-foot">
              {canToggleWatch&&<button
                type="button"
                className={'bl-link-chip bl-watch-chip'+(rec?.watchEnabled?' is-watching':'')}
                disabled={locked||watchBusy}
                onClick={()=>void toggleReceiptWatch(l.opId!)}
              >{watchBusy?'处理中…':rec?.watchEnabled?'已盯办 · 取消':'盯住直到完成'}</button>}
              {lifecycle==='completed'&&recRef&&!localOnly&&<button
                type="button"
                className="bl-link-chip bl-radar-sum-chip"
                disabled={locked||!online}
                onClick={()=>handleSummarizeThread({agent:recAgent,id:recId,...(rec?.scope!==undefined?{scope:rec.scope}:{})},recTitle)}
              >让管家总结结果</button>}
              {recRef&&<button type="button" className="bl-link-chip" onClick={()=>{close();app.onSelect(recRef)}}>查看原会话</button>}
            </div>}
          </div>
        }
        const prevSame=i>0&&lines[i-1]?.kind!=='delivery_receipt'&&Boolean(lines[i-1]?.mine)===Boolean(l.mine)
        const nextSame=i<lines.length-1&&lines[i+1]?.kind!=='delivery_receipt'&&Boolean(lines[i+1]?.mine)===Boolean(l.mine)
        const cls='bl-msg'+(l.mine?' mine':'')+(prevSame?' prev-same':'')+(nextSame?' next-same':'')
        return <div key={i} className={cls}>
          {!l.mine&&companion.talkStyle==='page'&&!prevSame&&<span className="bl-msg-speaker" aria-hidden="true">{displayName}</span>}
          {!!l.photos?.length&&<div className="bl-msg-media"><Pictures photos={l.photos}/>
            {s.draft===undefined&&<button type="button" className="bl-reuse" disabled={locked||!!s.photos.length}
              onClick={()=>patch({photos:l.photos!,hint:''})}>再用这组图</button>}</div>}
          <span className="bl-msg-text">{l.mine?l.text:renderInlineMarkdown(l.text)}</span>
          {!l.mine&&!l.error&&(!l.kind||l.kind==='assistant'||l.kind==='status_list'||l.kind==='disambiguation')&&l.text.trim()&&
            <CopyButton text={l.text}/>}

          {!l.mine&&(l.unverifiedPrimaryNotice||l.unsyncedScope)&&<div className="bl-notice-strip" role="note">
            {l.unverifiedPrimaryNotice&&<p className="bl-notice-main">{l.unverifiedPrimaryNotice}</p>}
            {l.unsyncedScope&&<small className="bl-notice-scope">{/^未(?:完全)?同步/.test(l.unsyncedScope)?l.unsyncedScope:`未完全同步范围：${l.unsyncedScope}`}</small>}
          </div>}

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

          {!l.mine&&(!l.replyCode||l.replyCode==='ambiguous_alias')&&(()=>{
            const unavailableCandidates=(l.ambiguousCandidates??[]).filter(c=>c.status!=='online')
            if(!unavailableCandidates.length)return null
            return <div className="bl-ambiguous-strip" role="note" aria-label="其他同名候选状态">
              <small className="bl-ambiguous-head">其他同名候选（暂不可读取，已保留绑定）</small>
              <div className="bl-ambiguous-list">
                {unavailableCandidates.map((cand,idx)=>{
                  const statusLabel=cand.status==='offline'
                    ?'临时离线'
                    :cand.reason==='directory_unverifiable'
                      ?'目录未同步'
                      :'暂未核实'
                  const labelText=cand.project||cand.alias||`#${cand.threadId.slice(-6)}`
                  return <span
                    key={`${cand.bindingId??cand.threadId}:${cand.agent}:${idx}`}
                    className="bl-ambiguous-pill"
                    data-status={cand.status}
                  >
                    <AgentGlyph agent={cand.agent} size={12}/>
                    <span className="bl-ambiguous-copy">{`${names[cand.agent]} · ${labelText}（${statusLabel}）`}</span>
                  </span>
                })}
              </div>
            </div>
          })()}

          {!l.mine&&negotiated.canMemory&&(l.bindingSaved||l.bindingSuggestion)&&<div className="bl-source-actions" data-saved={l.bindingSaved?'true':undefined}>
            {l.bindingSaved?(
              <div className="bl-source-action-row">
                <span className="bl-bound-pill">✓ 已记作主线程 · {l.bindingSaved.alias}</span>
                <button
                  type="button"
                  className="bl-link-chip"
                  disabled={locked||!!savingBindingKey}
                  onClick={()=>void undoPrimaryBinding(i,l.bindingSaved!)}
                >撤销</button>
                <button type="button" className="bl-link-chip" disabled={locked} onClick={openMemoryView}>管理记忆</button>
              </div>
            ):l.bindingSuggestion?(
              <>
                <div className="bl-source-action-row">
                  {l.bindingSuggestion.candidates.length===1?(
                    <button
                      type="button"
                      className="bl-chip-btn bl-bind-chip"
                      disabled={locked||!online||!!savingBindingKey}
                      onClick={()=>void bindPrimaryCandidate(
                        i,
                        l.bindingSuggestion!.alias,
                        l.bindingSuggestion!.project,
                        l.bindingSuggestion!.candidates[0],
                      )}
                    >
                      {savingBindingKey===`${i}:${l.bindingSuggestion.candidates[0].agent}:${l.bindingSuggestion.candidates[0].id}`
                        ?'保存中…'
                        :`记作主线程 · ${l.bindingSuggestion.alias}`}
                    </button>
                  ):<>
                    <small className="bl-bind-label">设为「{l.bindingSuggestion.alias}」主线程：</small>
                    {l.bindingSuggestion.candidates.map(cand=>{
                      const saveKey=`${i}:${cand.agent}:${cand.id}`
                      return <button
                        type="button"
                        key={saveKey}
                        className="bl-chip-btn bl-bind-chip"
                        disabled={locked||!online||!!savingBindingKey}
                        onClick={()=>void bindPrimaryCandidate(i,l.bindingSuggestion!.alias,l.bindingSuggestion!.project,cand)}
                      >
                        {savingBindingKey===saveKey?'保存中…':`记作主线程 #${cand.id.slice(-6)}`}
                      </button>
                    })}
                  </>}
                </div>
              </>
            ):null}
            {l.bindingError&&<small className="bl-action-error" role="alert">{l.bindingError}</small>}
          </div>}

          {!l.mine&&!!l.secondarySources?.length&&<details className="bl-sources-secondary">
            <summary className="bl-secondary-summary">其他相关讨论（{l.secondarySources.length}）</summary>
            <div className="bl-secondary-list">
              {l.secondarySources.map(row=>{
                const ts=formatSourceTime(row.updatedAt)
                return <button
                  type="button"
                  key={conversationKey(row.ref)}
                  className="bl-secondary-source"
                  disabled={locked}
                  onClick={()=>{close();app.onSelect(row.ref)}}
                >
                  <span className="bl-source-top">
                    <AgentGlyph agent={row.agent} size={12}/>
                    <SessionMeta row={row} number={numberFor(row.id)}/>
                  </span>
                  <span className="bl-secondary-title">{row.title}</span>
                  {ts&&<small className="bl-secondary-time">{ts}</small>}
                </button>
              })}
            </div>
          </details>}

          {!l.mine&&negotiated.canMemory&&l.memoryConfirm&&l.memoryConfirmState!=='dismissed'&&<div className="bl-memory-confirm" role="region" aria-label="确认保存记忆">
            {l.memoryConfirmState==='saved'?(
              <div className="bl-source-action-row">
                <span className="bl-bound-pill">✓ 已记住</span>
                <button type="button" className="bl-link-chip" disabled={locked} onClick={openMemoryView}>查看记忆</button>
              </div>
            ):(
              <>
                <div className="bl-memory-confirm-head">
                  <b>{l.memoryConfirm.kind==='alias'?'记住这条主线程别名？':'记住这条偏好/记忆？'}</b>
                  {l.memoryConfirm.kind==='fact'&&<span className="bl-mem-tag">{FACT_CATEGORY_LABELS[l.memoryConfirm.category]}</span>}
                </div>
                <p className="bl-memory-confirm-body">{l.memoryConfirm.summary}</p>
                {l.memoryConfirmError&&<small className="bl-action-error" role="alert">{l.memoryConfirmError}</small>}
                <div className="bl-mem-actions">
                  <button
                    type="button"
                    className="bl-btn bl-primary bl-mem-btn"
                    disabled={locked||!online||l.memoryConfirmState==='saving'}
                    onClick={()=>void confirmMemoryCard(i,l.memoryConfirm!)}
                  >{l.memoryConfirmState==='saving'?'保存中…':'确认记住'}</button>
                  <button
                    type="button"
                    className="bl-btn bl-ghost bl-mem-btn"
                    disabled={l.memoryConfirmState==='saving'}
                    onClick={()=>dismissMemoryCard(i)}
                  >忽略</button>
                </div>
              </>
            )}
          </div>}
          {!l.mine&&negotiated.canWatch&&l.watchSuggestion&&l.watchConfirmState!=='dismissed'&&<div className="bl-watch-confirm" role="region" aria-label="确认开启盯办">
            {l.watchConfirmState==='saved'?(
              <div className="bl-source-action-row">
                <span className="bl-bound-pill">
                  ✓ 已开启盯办{!l.watchSuggestion.target&&l.watchSavedTarget?` · ${l.watchSavedTarget.title}`:''}
                </span>
                <button
                  type="button"
                  className="bl-link-chip"
                  disabled={locked||!online}
                  onClick={()=>void cancelWatchSuggestion(i,l.watchSuggestion!,l.watchSavedId,l.watchSavedTarget)}
                >取消盯办</button>
                {negotiated.canRadar&&<button type="button" className="bl-link-chip" disabled={locked} onClick={()=>openRadarView(false)}>查看雷达</button>}
              </div>
            ):l.watchSuggestion.target?(
              <>
                <div className="bl-memory-confirm-head">
                  <b>开启完成与卡点提醒？</b>
                  <span className="bl-mem-tag">主动盯办</span>
                </div>
                <p className="bl-memory-confirm-body">{l.watchSuggestion.summary}</p>
                {l.watchConfirmError&&<small className="bl-action-error" role="alert">{l.watchConfirmError}</small>}
                <div className="bl-mem-actions">
                  <button
                    type="button"
                    className="bl-btn bl-primary bl-mem-btn"
                    disabled={locked||!online||l.watchConfirmState==='saving'}
                    onClick={()=>void confirmWatchSuggestion(i,l.watchSuggestion!,l.watchSuggestion!.target!)}
                  >{l.watchConfirmState==='saving'?'开启中…':'开启盯办'}</button>
                  <button
                    type="button"
                    className="bl-btn bl-ghost bl-mem-btn"
                    disabled={l.watchConfirmState==='saving'}
                    onClick={()=>dismissWatchSuggestion(i)}
                  >暂不</button>
                </div>
              </>
            ):l.watchSuggestion.candidates.length>0?(
              <>
                <div className="bl-memory-confirm-head">
                  <b>选择要盯办的会话</b>
                  <span className="bl-mem-tag">主动盯办</span>
                </div>
                <p className="bl-memory-confirm-body">{l.watchSuggestion.summary}</p>
                <div className="bl-source-action-row bl-watch-candidates">
                  {l.watchSuggestion.candidates.map(cand=>{
                    const candKey=`${i}:${cand.agent}:${cand.id}:${cand.scope??''}`
                    const isSavingThis=l.watchConfirmState==='saving'&&savingWatchCandidateKey===candKey
                    return <button
                      type="button"
                      key={candKey}
                      className="bl-chip-btn bl-bind-chip bl-watch-cand-chip"
                      disabled={locked||!online||l.watchConfirmState==='saving'}
                      onClick={()=>void confirmWatchSuggestion(i,l.watchSuggestion!,cand,candKey)}
                    >
                      <AgentGlyph agent={cand.agent} size={12}/>
                      <span className="bl-watch-cand-title">{isSavingThis?'开启中…':cand.title}</span>
                      <bdi className="bl-session-number" dir="ltr">#{numberFor(cand.id)}</bdi>
                    </button>
                  })}
                </div>
                {l.watchConfirmError&&<small className="bl-action-error" role="alert">{l.watchConfirmError}</small>}
                <div className="bl-mem-actions">
                  <button
                    type="button"
                    className="bl-btn bl-ghost bl-mem-btn"
                    disabled={l.watchConfirmState==='saving'}
                    onClick={()=>dismissWatchSuggestion(i)}
                  >暂不</button>
                </div>
              </>
            ):null}
          </div>}
        </div>
      })}
      {s.busy&&<div className="bl-thinking" role="status">
        <span className="bl-dots" aria-hidden="true"><i/><i/><i/></span>
        <span className="bl-thinking-body">
          <span className="bl-thinking-stage">{thinkingStageText}</span>
          {elapsedLabel&&<span className="bl-thinking-elapsed">{elapsedLabel}</span>}
        </span>
      </div>}
      {s.draft!==undefined&&<div className="bl-card bl-draft-card">
        <div className="bl-card-head">
          <span className="bl-card-badge"><span className="bl-card-dot"/>待确认 · 尚未发送</span>
          {(s.draftTaskId||s.draftBindingReason==='bound_task_followup'||s.draftBindingReason==='task_follow_up')&&<span className="bl-followup-tag">沿用原任务</span>}
          <button type="button" className="bl-link-chip" disabled={s.busy} onClick={()=>patch({picker:true})}>{s.target?'换一条会话':'搜索全部会话'}</button>
        </div>
        <div className="bl-target-group">{s.target?rowButton(s.target):s.options?.map(rowButton)}</div>
        {!!s.choices?.length&&<div className="bl-draft-media">
          <p className="bl-suggestion">{s.why?(effectivePro?'管家建议 · ':`${companionName}的建议 · `)+s.why:'点选下方要转发的图片'}</p>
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
          <button type="button" className="bl-btn bl-ghost" disabled={s.busy} onClick={()=>patch({draft:undefined,draftTaskId:undefined,draftBindingReason:undefined,target:undefined,options:undefined,choices:undefined,include:undefined,why:undefined,hint:undefined})}>取消</button>
          {s.target&&(!selected
            ?<button type="button" className="bl-btn bl-primary" onClick={()=>pick(s.target!)}>核对原会话</button>
            :<button type="button" className="bl-btn bl-primary" disabled={s.busy||!!reason||!s.draft.trim()} onClick={deliver}>{chat?.running?'确认追加':'确认发送'}{attached.length?' · '+attached.length+' 图':''}</button>)}
        </div>
      </div>}
    </main>
    {s.draft===undefined&&<footer className="bl-dock">
      {explicitPin&&openedFrom&&!sameConversation(explicitPin.ref,openedFrom.row.ref)?(
        <div className="bl-pinned-bar" data-mode="locked-conflict">
          <span className="bl-pinned-pill">
            <AgentGlyph agent={explicitPin.agent} size={13}/>
            <span>已锁定 {explicitPin.title}</span>
            <bdi className="bl-session-number" dir="ltr">#{numberFor(explicitPin.id)}</bdi>
          </span>
          <span className="bl-context-actions">
            <button type="button" className="bl-context-btn" disabled={locked} onClick={()=>patch({explicitPin:openedFrom.row,pinned:openedFrom.row})}>
              切到当前 {openedFrom.row.title}
            </button>
            <button type="button" className="bl-context-btn bl-context-cancel" disabled={locked} onClick={()=>patch({explicitPin:undefined,pinned:undefined})}>
              取消
            </button>
          </span>
        </div>
      ):explicitPin?(
        <div className="bl-pinned-bar" data-mode="locked">
          <span className="bl-pinned-pill">
            <AgentGlyph agent={explicitPin.agent} size={13}/>
            <span>已锁定 {names[explicitPin.agent]} · {explicitPin.title}</span>
            <bdi className="bl-session-number" dir="ltr">#{numberFor(explicitPin.id)}</bdi>
          </span>
          <button type="button" className="bl-context-btn bl-context-cancel" disabled={locked} onClick={()=>patch({explicitPin:undefined,pinned:undefined})}>
            取消
          </button>
        </div>
      ):openedFrom?(
        <div className="bl-pinned-bar" data-mode="source">
          <span className="bl-pinned-pill bl-source-pill">
            <AgentGlyph agent={openedFrom.row.agent} size={13}/>
            <span>当前来源 {names[openedFrom.row.agent]} · {openedFrom.row.title}</span>
            <bdi className="bl-session-number" dir="ltr">#{numberFor(openedFrom.row.id)}</bdi>
          </span>
          <span className="bl-context-actions">
            <button type="button" className="bl-context-btn" disabled={locked} onClick={()=>patch({explicitPin:openedFrom.row,pinned:openedFrom.row})}>
              锁定
            </button>
            <button type="button" className="bl-context-btn bl-context-dismiss" aria-label="清除当前来源" disabled={locked} onClick={()=>patch({openedFrom:undefined})}>
              ×
            </button>
          </span>
        </div>
      ):null}
      {(s.hint||preparing||s.photos.length>0||localOnly)&&<small className={'bl-dock-hint'+(s.hint&&!/转写/.test(s.hint)?' warn':'')}>
        {s.hint||(preparing?'正在处理图片…':s.photos.length>0?`点提问后，${s.photos.length} 张图将发给外部模型（图片无法像素脱敏，发送前可预览或移除）`:'电脑未检测到管家模型组件，当前仅支持查本机任务状态。')}
      </small>}
      <Pictures photos={s.photos} disabled={locked} remove={i=>patch({photos:s.photos.filter((_,j)=>i!==j),hint:''})}/>
      <div className="bl-composer" data-recording={handling?'true':undefined} data-cancel={handling&&cancel?'true':undefined}>
        <textarea rows={1} onPaste={e=>{const files=Array.from(e.clipboardData.files).filter(f=>f.type.startsWith('image/'));if(files.length){e.preventDefault();void choose(files)}}} maxLength={2000} disabled={locked} placeholder={effectivePro?'向管家提问或起草指令…':`和${companionName}说点什么…`} value={s.input} onChange={e=>patch({input:e.target.value})}/>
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
          <button type="button" className={'bl-pin-btn'+(explicitPin?' active':'')} disabled={locked} onClick={()=>explicitPin?patch({explicitPin:undefined,pinned:undefined}):patch({picker:true})}>
            {explicitPin?'取消指定':'指定会话'}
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
      {!s.photos.length&&explicitPin&&s.input.trim()&&<button type="button" className="bl-chip-btn bl-direct-draft" disabled={locked} onClick={()=>patch({target:explicitPin,draft:s.input.trim(),input:'',hint:''})}>按原话拟稿</button>}
    </footer>}
    </>}
  </section>
}
