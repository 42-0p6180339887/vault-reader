"use strict";
(() => {
  const frame=document.getElementById("document"), state=document.getElementById("state");
  const viewer=new URL("view.html",document.baseURI), root=new URL("./",viewer);
  const virtualRoot="https://vault.invalid/";
  const resourceCache=new Map();
  const directoryTargets=new Set();
  const [encodedName,...fragment]=location.hash.slice(1).split("#");
  const name=(()=>{try{return decodeURIComponent(encodedName);}catch{return "";}})();
  const virtual=name=>virtualRoot+name.split("/").map(encodeURIComponent).join("/");
  function relative(from,raw) {
    if (!raw || raw.startsWith("#") || /^[a-z][a-z\d.+-]*:|^\/\//i.test(raw)) return null;
    try {
      const url=new URL(raw,virtual(from));
      if(url.origin!==new URL(virtualRoot).origin) return null;
      return {name:decodeURIComponent(url.pathname.slice(1)),hash:url.hash};
    } catch {return null;}
  }
  const link=(n,hash="")=>viewer.href+"#"+encodeURIComponent(n)+hash;
  async function readRecord(n,checkOnly=false) {
    if(!("serviceWorker" in navigator)) return {status:403};
    const registration=await navigator.serviceWorker.getRegistration(root);
    if (!registration?.active) return {status:403};
    return new Promise((resolve,reject)=>{
      const channel=new MessageChannel();
      const timer=setTimeout(()=>{channel.port1.close();reject(Error("资源读取超时，请刷新重试。"));},180000);
      channel.port1.onmessage=e=>{clearTimeout(timer);channel.port1.close();resolve(e.data);};
      registration.active.postMessage({type:"resource",name:n,checkOnly},[channel.port2]);
    });
  }
  const dataURL=blob=>new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);
  });
  async function css(n,source,depth) {
    const matches=[...source.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)];
    for(const match of matches) {
      const loc=relative(n,match[2]);
      if(loc) source=source.replace(match[0],"url("+JSON.stringify(await embedded(loc.name,depth+1))+")");
    }
    return source;
  }
  async function embedded(n,depth=0) {
    if (depth>4) return "data:,";
    if (resourceCache.has(n)) return resourceCache.get(n);
    const record=await readRecord(n);
    if(record.status!==200) return "data:,";
    let blob;
    if(record.type.startsWith("text/css")) blob=new Blob([await css(n,new TextDecoder().decode(record.data),depth)],{type:"text/css"});
    else blob=new Blob([record.data],{type:record.type});
    const value=await dataURL(blob);resourceCache.set(n,value);return value;
  }
  // Runs inside the opaque report frame, before its original scripts. Never receives a key.
  function reportFetch(publicViewer, sourceURL, encodedAnchor){
    if (encodedAnchor) {
      window.addEventListener("load",()=>{
        let id;
        try {id=decodeURIComponent(encodedAnchor);} catch {return;}
        const target=document.getElementById(id) || document.getElementsByName(id)[0];
        if (!target) return;
        // A srcdoc has no fragment of its own. Restore the selection before
        // scrolling so snapshots whose articles use :target become visible.
        try {location.hash=encodedAnchor;} catch {}
        if (getComputedStyle(target).display==="none") target.style.display="block";
        target.scrollIntoView({block:"start"});
      },{once:true});
    }
    async function saveAttachment(anchor,raw) {
      if (anchor.hasAttribute("aria-busy")) return;
      const label=anchor.textContent;
      anchor.setAttribute("aria-busy","true");
      anchor.textContent="正在读取原件…";
      try {
        const reply=await fetch(raw);
        if (!reply.ok) throw Error("Unavailable");
        const save=document.createElement("a");
        save.download=anchor.download || decodeURIComponent(new URL(raw,sourceURL).pathname.split("/").pop());
        save.href=URL.createObjectURL(await reply.blob());
        save.click();
        setTimeout(()=>URL.revokeObjectURL(save.href),30000);
        anchor.textContent=label;
      } catch {
        anchor.textContent="文件暂不可用，点击重试";
      } finally {
        anchor.removeAttribute("aria-busy");
      }
    }
    // Some inventories create their links after filtering or paging.
    function prepareLink(event) {
      const a=event.target.closest?.("a[href]");
      if (event.type==="click" && a?.dataset.vaultOpen && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        window.parent.postMessage({type:"deliverable-vault:open",id:a.dataset.vaultOpen},"*");
        return;
      }
      const raw=a?.getAttribute("href");
      if (!raw || raw.startsWith("#") || /^[a-z][a-z\d.+-]*:|^\/\//i.test(raw)) return;
      const resolved=new URL(raw,sourceURL);
      if (resolved.origin!==new URL(sourceURL).origin) return;
      if (a.hasAttribute("download")) {
        if (event.type==="click") {
          event.preventDefault();
          saveAttachment(a,raw);
        }
        return;
      }
      a.href=publicViewer+"#"+encodeURIComponent(decodeURIComponent(resolved.pathname.slice(1)))+resolved.hash;
      a.target="_blank";a.rel="noopener noreferrer";
    }
    for (const event of ["click","auxclick","contextmenu"]) document.addEventListener(event,prepareLink,true);
    const native=window.fetch.bind(window);
    window.fetch=function(input,init){
      const raw=typeof input==="string"?input:input?.url || String(input);
      if (/^(data|blob):/i.test(raw)) return native(input,init);
      if (/^[a-z][a-z\d.+-]*:|^\/\//i.test(raw) || !["GET","HEAD"].includes((init?.method||input?.method||"GET").toUpperCase())) return Promise.reject(TypeError("Private reader: local assets only"));
      return new Promise((resolve,reject)=>{
        const ch=new MessageChannel();
        const timer=setTimeout(()=>{ch.port1.close();reject(TypeError("Resource unavailable"));},90000);
        ch.port1.onmessage=e=>{
          clearTimeout(timer);ch.port1.close();
          const r=e.data;
          resolve(new Response(r.data || null,{status:r.status,headers:{"Content-Type":r.type||"text/plain"}}));
        };
        window.parent.postMessage({type:"report-resource",raw},"*",[ch.port2]);
      });
    };
  }
  window.addEventListener("message",async e=>{
    if(e.source===frame.contentWindow && e.data?.type==="deliverable-vault:open" &&
       parent!==window && directoryTargets.has(e.data.id)) {
      parent.postMessage({type:"deliverable-vault:open",id:e.data.id},location.origin);
      return;
    }
    if(e.source===frame.contentWindow && e.data?.type==="report-resource" && e.ports[0]) {
      const loc=typeof e.data.raw==="string" && relative(name,e.data.raw);
      const baseDir=name.slice(0,name.lastIndexOf("/")+1);
      const r=loc && loc.name.startsWith(baseDir) ? await readRecord(loc.name).catch(()=>({status:503})) : {status:403};
      e.ports[0].postMessage(r,r.data?[r.data]:[]);return;
    }
    if(e.source===frame.contentWindow && e.data?.type==="deliverable-vault:annotate" && parent!==window)
      parent.postMessage(e.data,location.origin);
    if(e.source===parent && parent!==window && e.origin===location.origin && e.data?.type==="deliverable-vault:annotation-ack")
      frame.contentWindow.postMessage(e.data,"*");
  });
  async function reportHTML(source){
    // Detached DOMParser documents are inert. A preload-blocking CSP precedes the source.
    const block='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">';
    const doc=new DOMParser().parseFromString(block+source,"text/html");
    doc.querySelectorAll("base,meta[http-equiv=Content-Security-Policy i],meta[http-equiv=refresh i]").forEach(e=>e.remove());
    for (const e of doc.querySelectorAll("[src],[href],[poster],[srcset],[action],[data]")) {
      for (const attr of ["src","href","poster","action","data"]) {
        const val=e.getAttribute(attr),loc=relative(name,val);
        if(!loc)continue;
        if(e.matches("a,area") && attr==="href"){
          const info=await readRecord(loc.name,true);
          if(info.status!==200) {
            e.removeAttribute(attr);
            e.setAttribute("aria-disabled","true");
            e.append("（本次发布未包含）");
          } else if(!e.hasAttribute("download")) {
            e.setAttribute(attr,link(loc.name,loc.hash));e.target="_blank";e.rel="noopener noreferrer";
            if(parent!==window && /_(legacy-a-originals|legacy-bc-inventory)\.html$/.test(name) &&
               loc.name.startsWith("reports/") && e.hasAttribute("data-archive-item")) {
              directoryTargets.add(loc.name);
              e.dataset.vaultOpen=loc.name;
            }
          }
        } else if ((e.localName==="iframe" && attr==="src") || (e.localName==="object" && attr==="data")) {
          // Browser PDF extensions cannot run in an opaque sandbox. Avoid
          // fetching a large PDF into the reader until it is actually opened.
          const a=doc.createElement("a");a.href=link(loc.name);a.target="_blank";a.rel="noopener noreferrer";
          a.textContent=e.title||(/\.pdf$/i.test(loc.name)?"打开 PDF 原件":"打开嵌入文档");e.replaceWith(a);
        } else if(attr!=="action") e.setAttribute(attr,await embedded(loc.name));
        else e.removeAttribute(attr);
      }
      if(e.hasAttribute("srcset") && !e.getAttribute("srcset").trim().startsWith("data:")){
        const candidates=[];
        for (const entry of e.getAttribute("srcset").split(",")) {
          const [src,...descriptor]=entry.trim().split(/\s+/),loc=relative(name,src);
          if(loc) candidates.push([await embedded(loc.name),...descriptor].join(" "));
        }
        e.setAttribute("srcset",candidates.join(", "));
      }
    }
    for(const style of doc.querySelectorAll("style")) style.textContent=await css(name,style.textContent,0);
    for(const tag of doc.querySelectorAll("[style]")) tag.setAttribute("style",await css(name,tag.getAttribute("style"),0));
    const csp=doc.createElement("meta");csp.httpEquiv="Content-Security-Policy";
    csp.content="default-src 'none'; img-src blob: data:; style-src 'unsafe-inline' data: blob:; script-src 'unsafe-inline' data: blob:; media-src data: blob:; font-src data: blob:; frame-src data: blob:; form-action 'none'; base-uri about:; object-src 'none'";
    const safebase=doc.createElement("base");safebase.href="about:blank";
    const shim=doc.createElement("script");
    const params=[viewer.href,virtual(name),fragment.join("#")].map(v=>JSON.stringify(v).replace(/</g,"\\u003c"));
    shim.textContent="("+reportFetch.toString()+")("+params.join(",")+")";
    doc.head.prepend(csp,safebase,shim);
    document.title=doc.title||"阅读交付物";
    return "<!doctype html>"+doc.documentElement.outerHTML;
  }
  async function open(){
    if(parent===window) document.querySelector("nav").hidden=false;
    if(!name || name.includes("\\") || name.split("/").some(p=>!p || p.startsWith(".")))throw Error("文档地址无效。");
    const r=await readRecord(name);
    if(r.status===403) { const a=document.createElement("a");a.href=root.href+"#"+encodeURIComponent(name);a.target="_top";a.textContent="输入口令打开书架";state.replaceChildren(a);return;}
    if(r.status!==200) throw Error("此文件未随当前书架发布。");
    const isPDF=r.type==="application/pdf" && new TextDecoder().decode(new Uint8Array(r.data,0,Math.min(8,r.data.byteLength))).startsWith("%PDF-");
    if(parent===window || isPDF) {
      const download=document.getElementById("download");
      download.href=URL.createObjectURL(new Blob([r.data],{type:"application/octet-stream"}));
      download.download=name.split("/").at(-1);
      download.hidden=false;
      if(name.startsWith("reports/") && r.type.startsWith("text/html")) document.getElementById("back").href=root.href+"#"+encodeURIComponent(name);
      if(isPDF) {
        document.querySelector("nav").hidden=false;
        document.getElementById("back").hidden=parent!==window;
        download.textContent="下载 PDF 原件";
        document.title=download.download;
        if(navigator.pdfViewerEnabled===false) {
          state.textContent="当前浏览器不支持内嵌预览，请下载 PDF 查看。";
          return;
        }
        const pdf=document.getElementById("pdf");
        pdf.src=URL.createObjectURL(new Blob([r.data],{type:"application/pdf"}));
        state.hidden=true;pdf.hidden=false;return;
      }
    }
    if(r.type.startsWith("text/html")) frame.srcdoc=await reportHTML(new TextDecoder().decode(r.data));
    else if(r.type.startsWith("text/") || r.type==="application/json") {
      const pre=document.createElement("pre");pre.style.cssText="white-space:pre-wrap;overflow-wrap:anywhere;max-width:52rem;margin:0 auto;padding:clamp(1rem,4vw,3rem);font:16px/1.85 system-ui,sans-serif;color:#203a31;tab-size:4";
      const raw=new TextDecoder().decode(r.data);
      pre.textContent=raw;
      if (raw.includes("\uFFFD")) {
        try {pre.textContent=new TextDecoder("gb18030",{fatal:true}).decode(r.data);} catch {}
      }
      frame.srcdoc='<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+pre.outerHTML;
    } else if(r.type.startsWith("image/") && !r.type.startsWith("image/svg")) {
      const img=document.createElement("img");img.style.maxWidth="100%";img.src=await dataURL(new Blob([r.data],{type:r.type}));frame.srcdoc=img.outerHTML;
    } else {
      const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([r.data],{type:r.type}));a.download=name.split("/").at(-1);a.textContent="下载 "+a.download;
      state.replaceChildren(a);return;
    }
    state.hidden=true;frame.hidden=false;
  }
  open().catch(e=>{state.textContent=e.message||"无法打开，请刷新重试。";});
})();
