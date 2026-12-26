import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { sameConversation } from '../../conversation-ref'
import type { DeskDuoUIProps } from '../DeskDuoUI'
import { CloseIcon } from '../icons'
import { blockReason } from './routing'
import './butler-images.css'

export const pictureLimit=8
const pixelBudget=4*1024*1024
const fileBudget=600*1024

function encode(canvas:HTMLCanvasElement,type:string,quality:number){
  return new Promise<Blob>((resolve,reject)=>canvas.toBlob(
    blob=>blob?resolve(blob):reject(Error('图片转换失败，请换一张试试。')),type,quality))
}

// Copy picker files while temporary Android access is still valid. Re-encode pixels
// (including a fresh thumbnail) so the camera filename and GPS metadata stay local.
export type Photo={file:File;thumb:string}
export async function preparePhotos(files:File[],room:number):Promise<Photo[]>{
  if(files.length>room)throw Error('一次最多选择 '+pictureLimit+' 张图。')
  const result:Photo[]=[]
  for(const file of files){
    if(!file.size||file.size>40*1024*1024||!/^image\/(png|jpeg|jpg|webp|gif|avif|heic|heif|bmp)$/i.test(file.type))throw Error('请选择可打开的照片或截图，单张不超过 40 MB。')
    const bitmap=await createImageBitmap(file).catch(()=>{throw Error('手机无法解码图片，请换一张 JPG、PNG 或 WebP。')})
    const canvas=document.createElement('canvas')
    try{
      const ctx=canvas.getContext('2d')
      if(!ctx)throw Error('无法处理图片，请稍后再试。')
      const edge=Math.max(bitmap.width,bitmap.height)
      let scale=Math.min(1,3200/edge,Math.sqrt(pixelBudget/(bitmap.width*bitmap.height)))
      function paint(k:number){
        canvas.width=Math.max(1,Math.round(bitmap.width*k))
        canvas.height=Math.max(1,Math.round(bitmap.height*k))
        ctx!.fillStyle='white'
        ctx!.fillRect(0,0,canvas.width,canvas.height)
        ctx!.drawImage(bitmap,0,0,canvas.width,canvas.height)
      }
      let blob:Blob|undefined
      for(let attempt=0;attempt<8;attempt++){
        paint(scale)
        blob=await encode(canvas,'image/jpeg',attempt===0?0.94:0.86)
        if(blob.size<=fileBudget)break
        scale*=Math.min(0.9,Math.sqrt(fileBudget/blob.size)*0.98)
      }
      if(!blob||blob.size>fileBudget)throw Error('图片太大，试试裁剪后再发送。')
      paint(Math.min(1,200/edge))
      result.push({file:new File([blob],'butler-'+crypto.randomUUID()+'.jpg',{type:blob.type}),thumb:canvas.toDataURL('image/jpeg',0.8)})
    }finally{bitmap.close();canvas.width=canvas.height=0}
  }
  return result
}

export async function photoBlocks(photos:Photo[]){
  return Promise.all(photos.map(({file})=>new Promise<{data:string;mimeType:string}>((resolve,reject)=>{
    const r=new FileReader()
    r.onerror=()=>reject(Error('请移除后重新添加这张图片。'))
    r.onload=()=>resolve({mimeType:file.type,data:String(r.result).split(',')[1]})
    r.readAsDataURL(file)
  })))
}

function FullPhoto({photo,onClose}:{photo:Photo;onClose:()=>void}){
  const image=useRef<HTMLImageElement>(null)
  useEffect(()=>{
    const url=URL.createObjectURL(photo.file)
    if(image.current)image.current.src=url
    return ()=>URL.revokeObjectURL(url)
  },[photo])
  return <div className="bl-picture-view" role="dialog" aria-label="图片预览" onClick={onClose}>
    <img ref={image} alt="已选择图片预览" onClick={e=>e.stopPropagation()}/>
    <button type="button" className="bl-picture-close" aria-label="关闭图片预览" onClick={onClose}><CloseIcon size={18}/></button>
  </div>
}

type StripProps={photos:Photo[];disabled?:boolean;remove?:(index:number)=>void;selected?:number[];toggle?:(index:number)=>void}
export function Pictures({photos,disabled,remove,selected,toggle}:StripProps){
  const [big,show]=useState<Photo>()
  useEffect(()=>{
    if(!big)return
    function close(e:Event){e.stopImmediatePropagation();(e as CustomEvent).detail.handled=true;show(undefined)}
    window.addEventListener('dd-back',close,true)
    return ()=>window.removeEventListener('dd-back',close,true)
  },[big])
  if(!photos.length)return null
  return <>
    <div className="bl-pictures">{photos.map((photo,i)=>{
      const active=selected?.includes(i+1)
      return <div key={photo.file.name} className={remove?'bl-removable':active?'bl-included':''}>
        <button type="button" className="bl-thumb" aria-label={'预览图 '+(i+1)} onClick={()=>show(photo)}>
          <img src={photo.thumb} alt={'图 '+(i+1)}/>
        </button>
        {remove&&<button type="button" className="bl-remove" disabled={disabled} aria-label={'移除图 '+(i+1)} onClick={()=>remove(i)}><span aria-hidden="true">×</span></button>}
        {toggle&&<button type="button" aria-pressed={!!active} disabled={disabled} className="bl-include" onClick={()=>toggle(i+1)}>
          {active?'✓ 附图 ':'附图 '}{i+1}
        </button>}
      </div>
    })}</div>
    {big&&<FullPhoto photo={big} onClose={()=>show(undefined)}/>}
  </>
}

export function pictureReason(app:DeskDuoUIProps,count:number){
  const {chat,chatActions}=app
  if(!count||!chat)return ''
  if(chat.claude&&chat.claude.route!=='desktop')return 'Claude 需要先选桌面直连才能附图。'
  if(chat.thread.agent==='antigravity'&&chat.running)return 'Anti 运行中无法追加图片，请等任务结束或取消附图。'
  if(!chatActions?.addImages)return '该会话暂不支持图片。可以调整附图后再发。'
  return ''
}

// Claude captures its image list in the active render. Wait for that exact draft
// before calling send on ANY provider, and never fall back to a text-only send.
export function usePictureImport(app:DeskDuoUIProps){
  const live=useRef<DeskDuoUIProps|null>(null)
  useLayoutEffect(()=>{live.current=app;return ()=>{live.current=null}},[app])
  return async function importForSend(photos:Photo[]){
    const initial=app.chat, add=app.chatActions?.addImages
    if(!initial||!add||!photos.length)throw Error('无法添加图片。')
    const files=photos.map(p=>p.file)
    await add(files)
    for(let n=0;n<80;n++){
      const now=live.current,c=now?.chat
      if(!now||!c||!now.chatActions||!sameConversation(now.selected,initial.thread.ref)||
        !sameConversation(c.thread.ref,initial.thread.ref)||c.running!==initial.running||
        c.targetTurnId!==initial.targetTurnId||c.claude?.route!==initial.claude?.route)break
      const current=c.draftImages||[]
      if(current.length){
        if(current.length!==files.length||current.some((im,i)=>im.name!==files[i].name||im.size!==files[i].size))break
        const reason=blockReason(initial.thread,{...c,draftImages:[]},!!now.butlerReady&&now.link.phase==='connected')||pictureReason(now,files.length)
        if(reason)throw Error(reason)
        return now.chatActions
      }
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    throw Error('会话或附件已变化，尚未发送。请在原会话核对草稿。')
  }
}
