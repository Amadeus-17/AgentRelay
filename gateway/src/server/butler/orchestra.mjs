import {Library,key,agents,normal,pool,cut} from './library.mjs'
import {PassageIndex} from './passages.mjs'
const bounded=(v,n=120)=>typeof v==='string'?v.trim().slice(0,n):''
const agentLabel={codex:'Codex',claude:'Claude',antigravity:'Antigravity'}
const publicRow=r=>({
  agent:r.agent,id:r.id,title:r.title,project:r.project,updatedAt:r.updatedAt,state:r.state,scope:r.scope,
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
function parts(q){
  return [...new Set(strip(q).split(/[^a-zA-Z0-9\p{Script=Han}]+/u).map(normal).filter(s=>s.length>=2))]
}
function rankNames(book,query,raw,agent){
  const terms=parts(query),full=normal(query),spoken=normal(raw)
  const targetVersions=versions(query)
  const searchTerms=terms.length?terms:parts(raw)
  const scores=book.filter(r=>!agent||r.agent===agent).map(r=>{
    const versionMatch=targetVersions.some(v=>versions(r.title+' '+r.project).includes(v))
    if(targetVersions.length&&!versionMatch)return {r,score:0}
    const title=normal(r.title),project=normal(r.project)
    let score=versionMatch?80:0
    if(title.length>=3&&spoken.includes(title))score+=200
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
    return {r,score,full:full.length>=3&&title.includes(full)}
  }).filter(v=>v.score>0).sort((a,b)=>b.score-a.score||b.r.updatedAt-a.r.updatedAt)
  if(!scores.length)return []
  const exact=scores.filter(v=>v.full)
  if(exact.length)return exact.map(v=>v.r)
  return scores.filter(v=>v.score>=scores[0].score*0.48).map(v=>v.r)
}
const formatMissing=missing=>missing.length?'\n部分列表未完整同步（'+missing.map(a=>agentLabel[a]).join('、')+'）。':''
const info=(reply,rows=[])=>({kind:'reply',reply,sources:rows.map(publicRow)})
export function createOrchestra(flash){
  const sessions=new Map()
  const cleanup=setInterval(()=>{
    for(const [id,s] of sessions)if(Date.now()-s.used>30*60e3)sessions.delete(id)
  },60000).unref()
  async function run(input,read,sid,signal){
    const mem=sessions.get(sid)||{library:new Library(),passages:new PassageIndex(),focus:[]}
    sessions.set(sid,mem);mem.used=Date.now()
    const lib=mem.library
    if(input.mode==='sync'){
      const book=await lib.index(read)
      mem.passages.prune(book.rows)
      await mem.passages.warm(read,book.rows,signal)
      return {kind:'sync',count:book.rows.length,missing:book.missing}
    }
    const {text,style,previous,pinned,images}=input
    const task=flash({text,style,previous,selected:!!pinned},signal,'plan',images).catch(e=>{
      if(images?.length)throw e
      if(progress.test(text)&&!send.test(text))return {kind:'read',query:strip(text)}
      throw e
    })
    let [plan,book]=await Promise.all([task,lib.index(read)])
    if(signal.aborted)throw Error('cancelled')
    let kind=plan.kind
    if(!images?.length&&progress.test(text)&&!send.test(text)&&kind!=='status'&&kind!=='list'&&(kind!=='reply'||parts(text).length))kind='read'
    if(kind==='reply')return info(bounded(plan.reply,2000)||'可以再说具体一点吗？')
    mem.passages.prune(book.rows)
    const agent=agents.includes(plan.agent)?plan.agent:''
    const query=bounded(plan.query)
    let all=book.rows.filter(r=>!agent||r.agent===agent)
    let partial=formatMissing(book.missing)
    if(kind==='status'||kind==='list'&&!query){
      if(kind==='list')return info('查到 '+all.length+' 条会话。'+partial,all.slice(0,12))
      const fgRunning=all.filter(r=>r.state==='running')
      const waiting=all.filter(r=>r.state==='waiting')
      const bgOnly=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isConfirmedBackground(r))
      const staleBg=all.filter(r=>r.state!=='running'&&r.state!=='waiting'&&isStaleBackground(r))
      const rows=[...new Map([...waiting,...fgRunning,...bgOnly,...staleBg].map(r=>[key(r),r])).values()]
      let summaryText=bgOnly.length
        ?`已查到 ${fgRunning.length} 条前台运行中，${bgOnly.length} 条后台运行中，${waiting.length} 条等你处理。`
        :`已查到 ${fgRunning.length} 条运行中，${waiting.length} 条等你处理。`
      if(staleBg.length)summaryText+=`另有 ${staleBg.length} 条上次有后台任务，待核实。`
      return info(summaryText+partial,rows.slice(0,12))
    }
    let pinnedTarget=pinned?book.rows.find(r=>key(r)===key(pinned)):undefined
    if(pinned&&!pinnedTarget){
      lib.last=0
      book=await lib.index(read)
      if(signal.aborted)throw Error('cancelled')
      mem.passages.prune(book.rows)
      all=book.rows.filter(r=>!agent||r.agent===agent)
      partial=formatMissing(book.missing)
      pinnedTarget=book.rows.find(r=>key(r)===key(pinned))
    }
    if(pinned&&!pinnedTarget&&(!agent||pinned.agent===agent))return info('指定的会话已不在当前网关列表，请重新选择。'+partial)
    const activePinned=pinnedTarget&&(!agent||pinnedTarget.agent===agent)?pinnedTarget:undefined
    const follow=previous.length&&plan.follow===true
    const focused=follow?mem.focus.map(k=>all.find(r=>key(r)===k)).filter(Boolean):[]
    if(kind==='draft'){
      // A topic occurrence or a fuzzy alias is never a destination. Keep the
      // existing manual selection and explicit message confirmation contract.
      const hits=activePinned?[activePinned]:focused.length?focused:rankNames(all,query,text,agent)
      const message=bounded(plan.text,2001)
      if(!message||message.length>2000)return info('请再说明要转达的原文。')
      return {kind:'draft',text:message,index:hits.length===1?0:-1,options:hits.slice(0,8).map(publicRow),
        ...(images?.length?{attach:plan.attach,why:bounded(plan.why)}:{})}
    }

    const topic=query||parts(text).join(' ')
    const found=activePinned?{hits:[activePinned],matches:new Map()}:
      await mem.passages.search(read,all,topic,text,signal,book.rows)
    let {hits}=found
    if(!activePinned&&focused.length)hits=[...new Map([...focused,...hits].map(row=>[key(row),row])).values()]
    if(!hits.length)hits=rankNames(all,topic,text,agent)
    if(!hits.length&&follow)hits=rankNames(all,previous.at(-1),previous.at(-1),agent)
    if(!hits.length)return info('已查找 '+all.length+' 条会话的标题、项目和已索引的正文，暂未匹配。可以给我一个项目简称或指定会话。'+partial)
    if(kind==='list')return info('找到 '+hits.length+' 条相关会话。'+partial,hits.slice(0,12))

    const data=new Map(),evidence=new Map()
    const selected=[]
    // Backfill missing histories. A slow or inaccessible provider does not
    // get to consume all of the available context.
    for(let offset=0;offset<hits.length&&offset<12&&data.size<8;){
      const batch=hits.slice(offset,offset+Math.min(8-data.size,12-offset))
      offset+=batch.length
      selected.push(...batch)
      await pool(batch,2,async r=>{
        try{
          signal.throwIfAborted()
          const id=key(r)
          const turns=await lib.refresh(read,r)
          const match=found.matches.get(id)
          if(match){
            const excerpt=await mem.passages.evidence(read,r,topic,match,signal)
            if(!excerpt)return
            evidence.set(id,excerpt)
          }
          if(turns.length||evidence.has(id))data.set(id,turns)
        }catch{ /* A failed read cannot authorize cached text. */ }
      })
      signal.throwIfAborted()
    }
    const rows=selected.filter(r=>data.has(key(r)))
    if(!rows.length)return info('找到了相关会话，但没有读到最近的对话正文。可以点开原会话核对。'+partial,selected)
    mem.focus=rows.map(key)
    // Keep the total summary input comparable to the previous four-source
    // window. An older topical reference is separate from the latest turns.
    const perTurn=Math.min(1600,Math.floor(30000/rows.length/5))
    const sources=rows.map((r,i)=>{
      const id=key(r),match=evidence.get(id)
      const messages=data.get(id).slice(-5).map(m=>({...m,text:cut(m.text,perTurn)}))
      return {source:i+1,agent:r.agent,project:r.project,title:r.title,updated:time(r.updatedAt),state:r.state,
        ...(isConfirmedBackground(r)?{backgroundRunning:true,backgroundState:'active'}:isStaleBackground(r)?{backgroundRunning:false,backgroundState:'stale'}:{}),
        ...(r.backgroundUpdatedAt?{backgroundUpdatedAt:time(r.backgroundUpdatedAt)}:{}),
        messages,...(match&&!messages.some(m=>m.text.includes(match.text))?{topicEvidence:match}:{})}
    })
    let reply
    try{reply=await flash({text,style,previous,asOf:time(Date.now()),sources,...(images?.length?{imageObservation:bounded(plan.visual,1200)}:{})},signal,'summarize')}
    catch{
      const excerpt=sources.flatMap(s=>{
        const last=s.messages.findLast(m=>m.role==='assistant')
        return last?['['+s.source+'] '+last.text.slice(0,220)]:[]
      })
      reply=excerpt.length?'总结暂不可用。最近的回复摘录如下。\n'+excerpt.join('\n'):'暂未读到助手回复。'
    }
    if(rows.length<selected.length)reply+='\n另有 '+(selected.length-rows.length)+' 条相关会话未读到正文。'
    if(hits.length>selected.length)reply+='\n找到 '+hits.length+' 条相关会话，本次核对了其中 '+rows.length+' 条。'
    return info(reply+partial,rows)
  }
  return Object.assign(run,{close(){clearInterval(cleanup);sessions.clear()},forget(sid){sessions.delete(sid)}})
}
