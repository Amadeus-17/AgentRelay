import {agents,key,normal,transcript} from './library.mjs'

// Index only the authorized projection, per paired device and provider scope.
// Entries contain normalized visible text and opaque page cursors. Re-open the
// matching page before quoting it, so a stale hit cannot authorize a response.
const MAX_CHARS=12*1024*1024
const MAX_THREAD_CHARS=768*1024
const PAGE_SIZE=100
const revision=r=>JSON.stringify([r.updatedAt,r.project,r.title,r.workspace||''])
const ready=(entry,r)=>entry?.stamp===revision(r)
const sameProject=(r,projects)=>!!r.project&&projects.has(normal(r.project))
const clock=()=>performance.now()

const CJK_FILLERS=/[的里中和把被在将给向跟与从于了着过吗呢吧呀啊]/gu

export function cjkBigrams(text){
  const stripped=String(text||'').normalize('NFKC').replace(CJK_FILLERS,' ')
  const runs=stripped.match(/\p{Script=Han}{2,}/gu)||[]
  const set=new Set()
  for(const run of runs){
    for(let i=0;i<=run.length-2;i++)set.add(run.slice(i,i+2))
  }
  return [...set]
}

function matchWords(query){
  const whole=normal(query)
  const parts=[...new Set(query.toLowerCase().split(/[\s,，、]+/u).map(normal).filter(v=>v.length>1))]
  return text=>whole.length>=2&&(text.includes(whole)||(parts.length>1&&parts.every(t=>text.includes(t))))
}

function matchBigrams(bigrams){
  if(bigrams.length<2)return ()=>0
  return text=>{
    let count=0
    for(const bg of bigrams)if(text.includes(bg))count++
    return count>=2?count:0
  }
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
  const bigrams=cjkBigrams(query)
  const projects=new Set(), scores=new Map(), tier2Keys=new Set()
  for(const r of rows){
    const title=normal(r.title),project=normal(r.project),ws=normal(r.workspace)
    if(releases.length&&!releases.some(v=>(r.title+' '+r.project).match(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g)?.includes(v)))continue
    const named=title.length>=3&&(q===title||spoken.includes(title))
    const titleHit=q.length>1&&title.includes(q)
    const projectHit=project.length>=3&&(project===q||spoken.includes(project))
    const wsHit=ws.length>=3&&(q.includes(ws)||spoken.includes(ws))
    const alias=!titleHit&&nearbyName(title,query)
    let score=named?148:titleHit?84:projectHit?79:alias?72:0
    if(wsHit&&score)score+=20
    if(!score&&bigrams.length>=2){
      let bgHits=0
      for(const bg of bigrams)if(title.includes(bg)||project.includes(bg))bgHits++
      if(bgHits>=2){
        score=Math.min(55,20+bgHits*8)
        tier2Keys.add(key(r))
      }
    }
    if(score){
      scores.set(key(r),score)
      if(project)projects.add(project)
    }
  }
  return {projects,scores,tier2Keys,bigrams}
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

  matchTier2(r,bgScorer){
    const entry=this.entries.get(key(r))
    if(!ready(entry,r))return null
    let best=null,bestCount=0
    for(const b of entry.blocks){
      for(const line of b.body.split('\n')){
        const count=bgScorer(line)
        if(count>bestCount){bestCount=count;best=b}
      }
    }
    return best?{block:best,count:bestCount}:null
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
    const {projects,scores,tier2Keys,bigrams}=metadata(book,query,raw)
    const test=matchWords(query)
    const bgScorer=matchBigrams(bigrams)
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
    const finalTier2=new Set(tier2Keys)
    for(const r of rows){
      const id=key(r)
      const name=scores.get(id)||0
      const tier1Block=this.match(r,test)
      const tier2Hit=!name&&!tier1Block?this.matchTier2(r,bgScorer):null
      const block=tier1Block||tier2Hit?.block
      if(!name&&!block)continue
      if(tier2Hit)finalTier2.add(id)
      if(tier1Block)finalTier2.delete(id)
      const peer=sameProject(r,projects)
      const hours=Math.max(0,now-r.updatedAt)/3600000
      const freshness=42/(1+hours/36)
      // A shared project is positive evidence, never a hard requirement.
      const bodyScore=tier1Block?(peer?97:projects.size?46:78):tier2Hit?Math.min(44,18+tier2Hit.count*6):0
      const score=Math.max(name,bodyScore)+freshness+(r.state==='running'?5:0)
      relevant.push({r,score,name,block,peer,isTier2:finalTier2.has(id)})
    }
    relevant.sort((a,b)=>b.score-a.score||b.r.updatedAt-a.r.updatedAt)
    return {
      hits:relevant.map(v=>v.r),
      matches:new Map(relevant.filter(v=>v.block&&!v.name).map(v=>[key(v.r),v.block])),
      tier2Keys:finalTier2,
    }
  }

  async evidence(read,row,query,block,signal){
    if(!block||signal.aborted)return
    try{
      const page=await read.history(row.agent,row.id,block.before,PAGE_SIZE)
      const matches=matchWords(query)
      const bgScorer=matchBigrams(cjkBigrams(query))
      const visible=transcript(row,page,true).reverse()
      const message=visible.find(m=>matches(normal(m.text)))||visible.find(m=>bgScorer(normal(m.text))>=2)
      if(message)return {...message,text:around(message.text,query)}
    }catch{ /* An edited or expired cursor must be rediscovered. */ }
    this.drop(key(row))
  }
}
