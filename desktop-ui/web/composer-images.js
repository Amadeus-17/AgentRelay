// Desktop file, clipboard and drop inputs share one bounded image pipeline.
// No file paths or clipboard reads. Only process user-supplied File objects.
(() => {
  "use strict";
  let target, depth = 0;
  const accepted = ["image/png", "image/jpeg", "image/webp"];
  const current = (t) => target === t;
  const deliver = (t, event) => { if (current(t)) t.cb(JSON.stringify(event)); };
  function imageFile(f) {
    return accepted.includes(f.type) || (!f.type && /\.(jpe?g|png|webp)$/i.test(f.name));
  }
  async function verifyFile(file) {
    // Inspect the bytes first. An extension or a File.type alone cannot establish
    // a raster format. No image URLs, dropped HTML or path strings are opened.
    const bytes = new Uint8Array(await file.slice(0, 24).arrayBuffer());
    const is = (offset, signature) =>
      signature.every((b, i) => bytes[offset+i] === b);
    const format = is(0,[137,80,78,71,13,10,26,10]) ? "image/png"
      : is(0,[255,216,255]) ? "image/jpeg"
      : is(0,[82,73,70,70]) && is(8,[87,69,66,80]) ? "image/webp" : null;
    if (!format || (file.type && format !== file.type)) {
      throw new Error("文件内容与图片格式不匹配，请重新选择。");
    }
    if (format === "image/png" && bytes.length === 24) {
      const image = new DataView(bytes.buffer);
      if (image.getUint32(16) * image.getUint32(20) > 48000000) {
        throw new Error("图片像素过多，请缩小后再添加。");
      }
    }
    return file.type ? file : file.slice(0, file.size, format);
  }
  function encode(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("无法读取图片。"));
      reader.onload = () => resolve({mimeType:blob.type, data:reader.result.split(",")[1]});
      reader.readAsDataURL(blob);
    });
  }
  async function compress(f, limit) {
    if (!imageFile(f) || f.size <= 0 || f.size > 32*1024*1024) {
      throw new Error("请选择不超过 32 MiB 的 PNG、JPEG 或 WebP 图片。");
    }
    f = await verifyFile(f);
    const bitmap = await createImageBitmap(f);
    try {
      const max = Math.max(bitmap.width,bitmap.height);
      if(!max || bitmap.width*bitmap.height>48000000) throw new Error("图片像素过多，请缩小后再添加。");
      if (accepted.includes(f.type) && f.size<=limit && max<=4096 && bitmap.width*bitmap.height<=16000000) {
        return await encode(f);
      }
      const canvas=document.createElement("canvas");
      let scale=Math.min(1,3072/max);
      for (let step=0;step<12;step++) {
        canvas.width=Math.max(1,Math.round(bitmap.width*scale));
        canvas.height=Math.max(1,Math.round(bitmap.height*scale));
        const ctx=canvas.getContext("2d");
        ctx.imageSmoothingQuality="high";
        ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
        const blob=await new Promise(done=>canvas.toBlob(done,"image/webp",step === 0 ? .94 : step === 1 ? .85 : .78));
        if (blob && blob.size<=limit) return await encode(blob);
        if (step>=1) scale*=.78;
      }
      throw new Error("图片太大，请减少附件后再试。");
    } finally { bitmap.close(); }
  }
  async function take(t, files) {
    if (!t || !current(t) || !files.length) return;
    if (t.busy) {deliver(t,{error:"正在处理图片，请稍后再添加。"});return;}
    if (files.length+t.count>8) {deliver(t,{error:"每条消息最多添加 8 张图片。"});return;}
    if (files.some(f=>!imageFile(f))) {deliver(t,{error:"只支持 PNG、JPEG 和 WebP 图片。"});return;}
    let left=640*1024-t.bytes;
    if(left<4096*files.length) {deliver(t,{error:"每条消息的图片合计最多 640 KiB，请移除部分图片。"});return;}
    t.busy=true;deliver(t,{busy:true});
    try {
      const images=[];
      for (const [i,f] of files.entries()) {
        if (!current(t)) return;
        const image=await compress(f,Math.min(480*1024,Math.floor(left/(files.length-i))));
        left-=Math.ceil(image.data.length*3/4);
        images.push(image);
      }
      if (current(t)) {
        t.count += images.length;
        t.bytes = 640 * 1024 - left;
        deliver(t,{images,busy:false});
      }
    } catch(e) {deliver(t,{error:/[\u4e00-\u9fff]/.test(e.message)?e.message:"无法解码这张图片，请检查文件。",busy:false});}
    finally {t.busy=false;}
  }
  window.arComposerImages = {
    bind(cb){target={cb,bytes:0,count:0,busy:false};depth=0;},
    unbind(cb){if(target?.cb===cb){target=null;depth=0;}},
    sync(cb,count,bytes){if(target?.cb===cb) Object.assign(target,{count,bytes});},
    choose(){
      const t=target;
      if(!t)return;
      const el=document.createElement("input");
      el.type="file";el.accept=accepted.join(",");el.multiple=true;
      el.onchange=()=>take(t,Array.from(el.files));
      el.click();
    }
  };
  // Text paste stays with the active editor, including IME composition.
  window.addEventListener("paste",e=>{
    if(!target || !e.clipboardData || !e.clipboardData.files.length)return;
    if (e.target?.tagName === 'INPUT' && e.target.type === 'text') return;
    const files=Array.from(e.clipboardData.files);
    if(!files.some(f=>f.type.startsWith("image/")||imageFile(f)))return;
    e.preventDefault();e.stopImmediatePropagation();
    take(target,files);
  },true);
  function hasFiles(e){return Array.from(e.dataTransfer?.types||[]).includes("Files");}
  function resetDrag() {
    if (depth && target) deliver(target,{hover:false});
    depth=0;
  }
  window.addEventListener("blur",resetDrag);
  window.addEventListener("dragend",resetDrag,true);
  window.addEventListener("dragenter",e=>{
    if(!hasFiles(e))return;
    e.preventDefault();
    if(target && depth++===0)deliver(target,{hover:true});
  },true);
  window.addEventListener("dragover",e=>{
    if(!hasFiles(e))return;
    e.preventDefault();e.dataTransfer.dropEffect=target?"copy":"none";
  },true);
  window.addEventListener("dragleave",e=>{
    if(!target||!depth)return;
    if (!e.relatedTarget && (e.clientX<=0 || e.clientY<=0 || e.clientX>=innerWidth || e.clientY>=innerHeight)) {
      resetDrag();return;
    }
    if(--depth===0)deliver(target,{hover:false});
  },true);
  window.addEventListener("drop",e=>{
    if(!hasFiles(e))return;
    e.preventDefault();e.stopImmediatePropagation();depth=0;
    if(target){deliver(target,{hover:false});take(target,Array.from(e.dataTransfer.files));}
  },true);
})();
