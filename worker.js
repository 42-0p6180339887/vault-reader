"use strict";
const base=new URL(self.registration.scope);
const readBase=new URL("read/",base);
const utf8=new TextEncoder();
let session=null, owner="", restoring=null;
self.addEventListener("install",event=>event.waitUntil(self.skipWaiting()));
self.addEventListener("activate",event=>event.waitUntil(self.clients.claim()));
function isGate(client) {
  if (!client || client.type!=="window") return false;
  const u=new URL(client.url);
  return u.origin===base.origin && [base.pathname,base.pathname+"index.html"].includes(u.pathname);
}
function accept(data,client) {
  if (!isGate(client) || data?.type!=="open" || data.key?.algorithm?.name!=="AES-GCM" ||
      data.key.extractable || !Object.hasOwn(data.files || {},"index.html")) return false;
  session={key:data.key,files:data.files};owner=client.id;
  return true;
}
self.addEventListener("message",event=>{
  if(event.data?.type==="resource"){
    event.waitUntil(readForViewer(event));
    return;
  }
  const ok=accept(event.data,event.source);
  event.ports[0]?.postMessage({ok});
});
async function readForViewer(event) {
  const port=event.ports[0];
  if (!port) return;
  try {
    const client=event.source;
    const u=new URL(client.url);
    if (!isGate(client) && (client.type!=="window" || u.origin!==base.origin || u.pathname!==base.pathname+"view.html")) throw Error("Forbidden");
    const active=await resume();
    if (!active) {port.postMessage({status:403});return;}
    const name=event.data.name;
    if (name==="index.html" || typeof name!=="string" || !Object.hasOwn(active.files,name)) {port.postMessage({status:404});return;}
    const file=active.files[name];
    if(event.data.checkOnly===true) {port.postMessage({status:200});return;}
    const data=new Uint8Array(file.size);
    let pos=0;
    for(let i=0;i<file.chunks.length;i++){
      const raw=await loadChunk(active.key,name,file.chunks[i],i);
      data.set(raw,pos);pos+=raw.byteLength;
    }
    port.postMessage({status:200,type:file.type,data:data.buffer},[data.buffer]);
  } catch {port.postMessage({status:503});}
}
async function resume() {
  if (session && await self.clients.get(owner)) return session;
  session=null;
  if (!restoring) restoring=(async()=>{
    const gates=(await self.clients.matchAll({type:"window",includeUncontrolled:true})).filter(isGate);
    if (!gates.length) return null;
    return new Promise(resolve=>{
      const channels=[];
      const finish=result=>{clearTimeout(timer);for(const port of channels) port.close();resolve(result);};
      const timer=setTimeout(()=>finish(null),1800);
      for(const gate of gates) {
        const channel=new MessageChannel();
        channels.push(channel.port1);
        channel.port1.onmessage=e=>{if(accept(e.data,gate)) finish(session);};
        gate.postMessage({type:"resume"},[channel.port2]);
      }
    });
  })().finally(()=>{restoring=null;});
  return restoring;
}
const missing=()=>new Response("Not found",{status:404,headers:{"Cache-Control":"no-store"}});
function byteRange(value,size) {
  if (!value) return [0,size-1,200];
  const match=/^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
  const end=match[1] && match[2]?Math.min(size-1,Number(match[2])):size-1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start<=end && start<size ? [start,end,206] : null;
}
async function loadChunk(key,name,part,idx) {
  if (!/^[a-f0-9]{32}$/.test(part.id)) throw Error("Invalid chunk");
  const reply=await fetch(new URL("data/"+part.id+".bin",base),{credentials:"omit"});
  if (!reply.ok) throw Error("Missing chunk");
  const bytes=new Uint8Array(await reply.arrayBuffer());
  const raw=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.subarray(0,12),additionalData:utf8.encode("vault.file.1/"+name+"/"+idx)},key,bytes.subarray(12));
  let plain=new Uint8Array(raw);
  if (part.compressed) {
    const stream=new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"));
    plain=new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (plain.length!==part.size) throw Error("Damaged chunk");
  return plain;
}
async function serve(request,url) {
  if (!["GET","HEAD"].includes(request.method)) return missing();
  let name;
  try {name=decodeURIComponent(url.pathname.slice(readBase.pathname.length));} catch {return missing();}
  if (!name || name.split("/").some(part=>!part || part.startsWith(".") || /[\\\u0000:]/.test(part))) return missing();
  if (name.startsWith("api/")) return missing();
  const active=await resume();
  if (!active) {
    if (request.mode==="navigate") {
      const gate=new URL(base);
      if (name.startsWith("reports/")) gate.hash=encodeURIComponent(name);
      return Response.redirect(gate.href,302);
    }
    return new Response("Locked",{status:403,headers:{"Cache-Control":"no-store"}});
  }
  if (!Object.hasOwn(active.files,name)) return missing();
  const file=active.files[name];
  const range=byteRange(request.headers.get("Range"),file.size);
  if (!range) return new Response(null,{status:416,headers:{"Content-Range":"bytes */"+file.size}});
  const [first,last,status]=range;
  const headers=new Headers({"Content-Type":file.type,"Cache-Control":"no-store, private",
    "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Accept-Ranges":"bytes","Content-Length":String(last-first+1)});
  if (name!=="index.html" && /^(text\/html|image\/svg\+xml)/.test(file.type)) {
    headers.set("Content-Security-Policy","sandbox allow-scripts allow-forms allow-popups allow-downloads; script-src 'self' 'unsafe-inline' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'self'");
  }
  if (status===206) headers.set("Content-Range",`bytes ${first}-${last}/${file.size}`);
  if (request.method==="HEAD" || file.size===0) return new Response(null,{headers,status});
  let offset=0, idx=0;
  while (offset+file.chunks[idx].size<=first) offset+=file.chunks[idx++].size;
  const body=new ReadableStream({
    async pull(controller) {
      const raw=await loadChunk(active.key,name,file.chunks[idx],idx);
      controller.enqueue(raw.subarray(Math.max(0,first-offset),Math.min(raw.length,last+1-offset)));
      offset+=raw.length;idx++;
      if (offset>last) controller.close();
    }
  });
  return new Response(body,{status,headers});
}
self.addEventListener("fetch",event=>{
  const url=new URL(event.request.url);
  if (url.origin===base.origin && url.pathname.startsWith(readBase.pathname)) {
    event.respondWith(serve(event.request,url));
  }
});
