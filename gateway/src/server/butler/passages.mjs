import {agents,key,normal,transcript} from './library.mjs'

// Index only the authorized projection, per paired device and provider scope.
// Entries contain normalized visible text and opaque page cursors. Re-open the
// matching page before quoting it, so a stale hit cannot authorize a response.
const MAX_CHARS=12*1024*1024
const MAX_THREAD_CHARS=768*1024
const PAGE_SIZE=100
const revision=r=>JSON.stringify([r.updatedAt,r.project,r.title])
const ready=(entry,r)=>entry?.stamp===revision(r)
const sameProject=(r,projects)=>!!r.project&&projects.has(normal(r.project))
const clock=()=>performance.now()

function matchWords(query){
  const whole=normal(query)
  const parts=[...new Set(query.toLowerCase().split(/[\s,，、]+/u).map(normal).filter(v=>v.length>1))]
  return text=>whole.length>=2&&(text.includes(whole)||(parts.length>1&&parts.every(t=>text.includes(t))))
}

function around(s,needle){
  if(s.length<=360)return s
  const pos=s.normalize('NFKC').toLowerCase().indexOf(needle.toLowerCase())
  let offset=pos
  if(pos<0){
    const term=normal(needle.split(/\s+/)[0])
    let clean='',loc=[]
    for(let i=0;i<s.length;i++){
      const v=normal(s[i])
      if(v){clean+=v;loc.push(i)}
      if(clean.endsWith(term)){offset=loc[clean.length-term.length]??0;break}
    }
  }
  const start=Math.max(0,Math.min(s.length-360,offset-118))
  return (start?'…':'')+s.slice(start,start+360)+(start+360<s.length?'…':'')
}

// Read-only name lookup tolerates one typo in a short Latin identifier. Never
// infer a send target from this. A spelling shared by several rows remains ambiguous.
function nearbyName(label,query){
  const a=normal(label),b=normal(query)
  if(!/^[a-z0-9]{5,32}$/.test(b)||!/^[a-z0-9]{5,32}$/.test(a)||a[0]!==b[0]||Math.abs(a.length-b.length)>1)return false
  let i=0,j=0,errors=0
  while(i<a.length&&j<b.length){
    if(a[i]===b[j]){i++;j++;continue}
    if(++errors>1)return false
    if(a.length>=b.length)i++
    if(b.length>=a.length)j++
  }
  return errors+a.length-i+b.length-j<=1
}

function metadata(rows,query,raw){
  const q=normal(query),spoken=normal(raw)
  const releases=[...query.matchAll(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g)].map(m=>m[0])
  const projects=new Set(), scores=new Map()
  for(const r of rows){
    const title=normal(r.title),project=normal(r.project)
    if(releases.length&&!releases.some(v=>(r.title+' '+r.project).match(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g)?.includes(v)))continue
    const named=title.length>=3&&(q===title||spoken.includes(title))
    const titleHit=q.length>1&&title.includes(q)
    const projectHit=project.length>=3&&(project===q||spoken.includes(project))
    const alias=!titleHit&&nearbyName(title,query)
    const score=named?148:titleHit?84:projectHit?79:alias?72:0
    if(score){
      scores.set(key(r),score)
      if(project)projects.add(project)
    }
  }
  return {projects,scores}
}

export class PassageIndex{
  entries=new Map()
  chars=0

  drop(id){
    const entry=this.entries.get(id)
    if(entry){this.chars-=entry.chars; this.entries.delete(id)}
  }
  prune(rows){
    const alive=new Map(rows.map(r=>[key(r),r]))
    for(const [id,entry] of this.entries){
      const r=alive.get(id)
      if(!r||!ready(entry,r))this.drop(id)
    }
  }

  match(r,test){
    const entry=this.entries.get(key(r))
    if(!ready(entry,r))return
    return entry.blocks.find(b=>b.body.split('\n').some(test))
  }

  async advance(read,r,signal){
    const id=key(r)
    let e=this.entries.get(id)
    if(!ready(e,r)){
      this.drop(id)
      e={stamp:revision(r),blocks:[],chars:0,done:false,last:0,seen:new Set()}
      this.entries.set(id,e)
    }
    if(e.done||signal.aborted)return false
    if(e.pending)return e.pending
    e.pending=this.append(read,r,id,e,signal)
    try{return await e.pending}finally{e.pending=undefined}
  }

  async append(read,r,id,e,signal){
    try{
      const before=e.cursor
      const page=await read.history(r.agent,r.id,before,PAGE_SIZE)
      if(signal.aborted||this.entries.get(id)!==e)return false
      const visible=transcript(r,page,true)
      const room=MAX_THREAD_CHARS-e.chars
      // Preserve the newest records when one full page exceeds the memory budget.
      const body=visible.map(m=>normal(m.text)).join('\n').slice(-room)
      e.chars+=body.length
      this.chars+=body.length
      e.blocks.push({before,body})
      e.cursor=page.nextCursor
      e.done=!e.cursor||e.chars>=MAX_THREAD_CHARS||e.seen.has(e.cursor)||e.blocks.length>=256
      if(!e.done)e.seen.add(e.cursor)
      this.entries.delete(id);this.entries.set(id,e)
      while(this.chars>MAX_CHARS)this.drop(this.entries.keys().next().value)
      return true
    }catch{
      // An expired cursor or revoked project invalidates the whole projection.
      if(this.entries.get(id)===e)this.drop(id)
      return false
    }finally{e.last=Date.now()}
  }

  // Rotate through agents on foreground sync. This never creates an autonomous
  // poller. Unchanged conversations continue at the previous page.
  async warm(read,rows,signal){
    await Promise.all(agents.map(async agent=>{
      const batch=rows.filter(r=>r.agent===agent&&!this.entries.get(key(r))?.done)
        .sort((a,b)=>(this.entries.get(key(a))?.last||0)-(this.entries.get(key(b))?.last||0))
      for(const r of batch.slice(0,2)){
        if(signal.aborted)break
        await this.advance(read,r,signal)
      }
    }))
  }

  async search(read,rows,query,raw,signal,book=rows){
    const {projects,scores}=metadata(book,query,raw)
    const test=matchWords(query)
    const until=clock()+4000
    if(normal(query).length>=2){
      await Promise.all(agents.map(async agent=>{
        const group=rows.filter(r=>r.agent===agent&&!scores.has(key(r))&&!this.entries.get(key(r))?.done&&!this.match(r,test))
          .sort((a,b)=>Number(sameProject(b,projects))-Number(sameProject(a,projects))||b.updatedAt-a.updatedAt)
        // Scan the freshest project peers first even when titles already hit.
        // A very busy session may have hundreds of tool rows between two replies.
        let budget=agent==='claude'?24:10
        const peers=group.slice(0,6)
        for(const [i,r] of peers.entries()){
          if(signal.aborted||clock()>until||budget<=0)break
          const allotment=i===0?Math.max(1,budget-5):Math.max(1,Math.floor(budget/(peers.length-i)))
          for(let n=0;n<allotment&&budget>0&&clock()<=until;n++){
            if(this.entries.get(key(r))?.done||signal.aborted)break
            budget--
            if(!await this.advance(read,r,signal)||this.match(r,test))break
          }
        }
      }))
    }
    signal.throwIfAborted()
    const now=Date.now()
    const relevant=[]
    for(const r of rows){
      const name=scores.get(key(r))||0
      const block=this.match(r,test)
      if(!name&&!block)continue
      const peer=sameProject(r,projects)
      const hours=Math.max(0,now-r.updatedAt)/3600000
      const freshness=42/(1+hours/36)
      // A shared project is positive evidence, never a hard requirement.
      const bodyScore=block?(peer?97:projects.size?46:78):0
      const score=Math.max(name,bodyScore)+freshness+(r.state==='running'?5:0)
      relevant.push({r,score,name,block,peer})
    }
    const result=relevant
    result.sort((a,b)=>b.score-a.score||b.r.updatedAt-a.r.updatedAt)
    return {hits:result.map(v=>v.r),matches:new Map(result.filter(v=>v.block&&!v.name).map(v=>[key(v.r),v.block]))}
  }

  async evidence(read,row,query,block,signal){
    if(!block||signal.aborted)return
    try{
      const page=await read.history(row.agent,row.id,block.before,PAGE_SIZE)
      const matches=matchWords(query)
      const message=transcript(row,page,true).reverse().find(m=>matches(normal(m.text)))
      if(message)return {...message,text:around(message.text,query)}
    }catch{ /* An edited or expired cursor must be rediscovered. */ }
    this.drop(key(row))
  }
}
