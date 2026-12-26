import {isTaskThread} from '../../shared/thread-source.js'
export const agents=['codex','claude','antigravity']
export const key=r=>JSON.stringify([r.agent,r.id,r.scope||''])
export const normal=v=>String(v||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const safeId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,180}$/.test(id)
const stamp=v=>typeof v==='number'?(v<1e12?v*1000:v):Date.parse(v)||0
const scope=r=>JSON.stringify([r?.kind??'native',r?.distribution,r?.user,r?.storageKey??r?.key])
const clean=s=>String(s||'').replace(/data:[^;, \n]+;base64,[\w+/=]+/gi,'[附件]')
  .replace(/(Bearer\s+|(?:api[_-]?key|password|token)\s*[:=]\s*)[^\s,;]+/gi,'$1[已隐藏]')
  .replace(/(?:sk-[\w-]{16,}|-----BEGIN .{0,20}PRIVATE KEY-----[\s\S]*?-----END .{0,20}PRIVATE KEY-----)/g,'[已隐藏]').trim()
export const cut=(s,n)=>s.length>n?s.slice(0,n/3)+' … '+s.slice(-2*n/3):s
function row(agent,v){
  if(!safeId(v?.id)||!isTaskThread(v))return
  const codex=agent==='codex'
  const title=clean(codex?v.name||v.preview:v.title).slice(0,220)||'未命名对话'
  const project=clean(v.projectName||v.project?.name||v.cwd?.split(/[\\/]/).pop()).slice(0,100)
  const state=codex?(v.status?.activeFlags?.some(x=>x.type==='waitingOnUserInput')?'waiting':
    ({active:'running',idle:'idle',systemError:'error'})[v.status?.type]||'unknown'):v.desktop?.status||v.status||'unknown'
  const backgroundState=v.backgroundState==='active'||v.backgroundState==='stale'
    ?v.backgroundState
    :(v.backgroundRunning===true?'active':null)
  const backgroundRunning=v.backgroundRunning===true&&backgroundState!=='stale'
  const backgroundUpdatedAt=stamp(v.backgroundUpdatedAt)
  return {
    agent,id:v.id,title,project,state,updatedAt:stamp(v.updatedAt),
    ...(agent==='claude'?{scope:scope(v.runtime)}:{}),
    ...(backgroundRunning?{backgroundRunning:true}:{}),
    ...(backgroundState?{backgroundState}:{}),
    ...(backgroundUpdatedAt?{backgroundUpdatedAt}:{}),
  }
}

export async function catalogue(read){
  const rows=new Map(),missing=[]
  await Promise.all(agents.map(async agent=>{
    const cursors=new Set()
    try{
      let cursor
      do{
        const answer=await read.list(agent,cursor)
        if(!Array.isArray(answer.data)||agent!=='codex'&&answer.provider!==agent)throw Error('wrong list')
        for(const v of answer.data){
          const r=row(agent,v)
          if(r&&!rows.has(key(r)))rows.set(key(r),r)
        }
        cursor=answer.nextCursor
        if(cursor&&(cursors.has(cursor)||cursors.size>=199))throw Error('incomplete list')
        cursors.add(cursor)
        if(answer.indexing||answer.snapshot?.stale)missing.push(agent)
      }while(cursor)
    }catch{missing.push(agent)}
  }))
  return {rows:[...rows.values()].sort((a,b)=>b.updatedAt-a.updatedAt),missing:[...new Set(missing)]}
}

export function transcript(r,p,full=false){
  if(!Array.isArray(p?.items))throw Error('wrong page')
  if(r.agent!=='codex'&&(p.provider!==r.agent||p.conversationId!==r.id))throw Error('wrong session')
  if(r.agent==='claude'&&(p.conversation?.id!==r.id||scope(p.conversation.runtime)!==r.scope))throw Error('wrong runtime')
  const out=[]
  for(const m of p.items){
    let role=m.kind,text=m.text,time=stamp(m.createdAt)
    if(r.agent==='codex'){
      const i=m.item
      if(i?.type==='agentMessage'){role='assistant';text=i.text}
      else if(i?.type==='userMessage'){role='user';text=(i.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n')}
      else continue
      time=stamp(m.completedAtMs||m.startedAtMs||i.completedAtMs)
    }
    if(!['user','assistant'].includes(role)||typeof text!=='string'||!text.trim()||
       /^\s*(?:<system-reminder>|<local-command-|This session is being continued|<task-notification>|<heartbeat)/i.test(text))continue
    out.push({role,text:full?clean(text):cut(clean(text),1600),...(time?{time:new Date(time).toISOString()}:{})})
  }
  return out
}
export async function latest(read,r){
  if(!agents.includes(r.agent)||!safeId(r.id))throw Error('invalid handle')
  let all=[],before
  for(let n=0;n<3;n++){
    const p=await read.history(r.agent,r.id,before)
    all=[...transcript(r,p),...all]
    before=p.nextCursor
    if(!before||all.filter(m=>m.role==='assistant').length>=2)break
  }
  return all.slice(-8)
}

export async function pool(items,concurrency,fn){
  let index=0
  await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{
    while(index<items.length)await fn(items[index++])
  }))
}
export class Library{
  constructor(){this.last=0}
  async index(read){
    if(this.book&&!this.book.missing.length&&Date.now()-this.last<15000)return this.book
    const book=await catalogue(read)
    this.last=Date.now()
    this.book=book
    return book
  }
  async refresh(read,r){
    return latest(read,r)
  }
}
