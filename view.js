"use strict";
(() => {
  const frame=document.getElementById("document"), state=document.getElementById("state");
  const viewer=new URL("view.html",document.baseURI), root=new URL("./",viewer);
  const virtualRoot="https://vault.invalid/";
  const resourceCache=new Map();
  const name=(()=>{try{return decodeURIComponent(location.hash.slice(1));}catch{return "";}})();
  const virtual=name=>virtualRoot+name.split("/").map(encodeURIComponent).join("/");
  function relative(from,raw) {
    if (!raw || raw.startsWith("#") || /^[a-z][a-z\d.+-]*:|^\/\//i.test(raw)) return null;
    try {
      const url=new URL(raw,virtual(from));
      if(url.origin!==new URL(virtualRoot).origin) return null;
      return {name:decodeURIComponent(url.pathname.slice(1)),hash:url.hash};
    } catch {return null;}
  }
  const link=n=>viewer.href+"#"+encodeURIComponent(n);
  async function readRecord(n) {
    if(!("serviceWorker" in navigator)) return {status:403};
    const registration=await navigator.serviceWorker.getRegistration(root);
    if (!registration?.active) return {status:403};
    return new Promise((resolve,reject)=>{
      const channel=new MessageChannel();
      const timer=setTimeout(()=>{channel.port1.close();reject(Error("资源读取超时，请刷新重试。"));},90000);
      channel.port1.onmessage=e=>{clearTimeout(timer);channel.port1.close();resolve(e.data);};
      registration.active.postMessage({type:"resource",name:n},[channel.port2]);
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
  function reportFetch(publicViewer, sourceURL){
    // Some inventories create their links after filtering or paging.
    function prepareLink(event) {
      const a=event.target.closest?.("a[href]");
      const raw=a?.getAttribute("href");
      if (!raw || raw.startsWith("#") || /^[a-z][a-z\d.+-]*:|^\/\//i.test(raw)) return;
      const resolved=new URL(raw,sourceURL);
      if (resolved.origin!==new URL(sourceURL).origin) return;
      a.href=publicViewer+"#"+encodeURIComponent(decodeURIComponent(resolved.pathname.slice(1)));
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
          e.setAttribute(attr,link(loc.name));e.target="_blank";e.rel="noopener noreferrer";
        } else if (e.localName==="iframe" && attr==="src") {
          const a=doc.createElement("a");a.href=link(loc.name);a.target="_blank";a.rel="noopener noreferrer";a.textContent=e.title||"打开嵌入文档";e.replaceWith(a);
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
    shim.textContent="("+reportFetch.toString()+")("+JSON.stringify(viewer.href)+","+JSON.stringify(virtual(name))+")";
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
    if(r.type.startsWith("text/html")) frame.srcdoc=await reportHTML(new TextDecoder().decode(r.data));
    else if(r.type.startsWith("text/") || r.type==="application/json") {
      const pre=document.createElement("pre");pre.style.cssText="white-space:pre-wrap;overflow-wrap:anywhere";pre.textContent=new TextDecoder().decode(r.data);
      frame.srcdoc='<meta charset="utf-8">'+pre.outerHTML;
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
