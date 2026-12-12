"use strict";
(() => {
  const $ = id=>document.getElementById(id);
  const utf8 = new TextEncoder();
  const appBase = new URL("./", document.baseURI);
  const workerURL = new URL("worker.js",appBase).href;
  let session;
  // Keep a non-exportable key in the open tab. A sleeping service worker can ask this tab to resume.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", event=>{
      if (event.source?.scriptURL === workerURL && event.data?.type==="resume" && session && event.ports[0]) {
        event.ports[0].postMessage(session);
      }
    });
  }
  async function unlock(password) {
    if (!window.isSecureContext || !window.crypto?.subtle || !("serviceWorker" in navigator)) {
      throw Error("请用支持 Service Worker 的浏览器通过 HTTPS 打开。");
    }
    const configResponse = await fetch(new URL("config.json",appBase), {cache:"no-store"});
    if (!configResponse.ok) throw Error("暂时无法读取书架配置，请重试。");
    const conf = await configResponse.json();
    if (conf.version!==1 || conf.iterations!==600000 || !/^[a-f0-9]{32}$/.test(conf.manifest)) throw Error("书架配置版本不匹配。");
    const material = await crypto.subtle.importKey("raw",utf8.encode(password),"PBKDF2",false,["deriveKey"]);
    const key = await crypto.subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",salt:Uint8Array.from(atob(conf.salt),c=>c.charCodeAt(0)),iterations:conf.iterations},material,{name:"AES-GCM",length:256},false,["decrypt"]);
    const resp = await fetch(new URL("data/"+conf.manifest+".bin",appBase),{cache:"no-store"});
    if (!resp.ok) throw Error("密文目录暂时不可用，请刷新再试。");
    const bytes = new Uint8Array(await resp.arrayBuffer());
    let manifest;
    try {
      const raw = await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.subarray(0,12),additionalData:utf8.encode("vault.manifest.1")},key,bytes.subarray(12));
      manifest=JSON.parse(new TextDecoder().decode(raw));
    } catch { throw Error("口令不正确或书架已更新，请重试。"); }
    await navigator.serviceWorker.register(workerURL,{scope:appBase.pathname,updateViaCache:"none"});
    const registration = await navigator.serviceWorker.ready;
    await new Promise((resolve,reject)=>{
      const channel = new MessageChannel();
      const timeout = setTimeout(()=>{channel.port1.close();reject(Error("浏览器未响应，请刷新再试。"));},10000);
      channel.port1.onmessage=e=>{
        clearTimeout(timeout);channel.port1.close();
        if (!e.data?.ok) reject(Error("阅读服务启动失败，请刷新再试。"));
        else resolve();
      };
      session={type:"open",key,files:manifest.files};
      registration.active.postMessage(session,[channel.port2]);
    });
  }
  // Browser download managers can bypass a service worker. Keep the private
  // filename in the fragment and obtain the exact bytes over a message port.
  $("reader").addEventListener("load",()=>{
    const shelf=$("reader").contentDocument;
    if (!shelf) return;
    shelf.addEventListener("click",async event=>{
      const button=event.target.closest?.("a#download-original,a[data-vault-download]");
      if (!button) return;
      event.preventDefault();
      if (button.hasAttribute("aria-busy")) return;
      const target=button.href;
      let name;
      try { name=decodeURIComponent(new URL(target).hash.slice(1)); } catch {}
      const label=button.dataset.retryLabel || button.textContent;
      function feedback(message) {
        if (button.href!==target) return;
        button.dataset.retryLabel=label;
        button.textContent=message;
      }
      if (!name?.startsWith("reports/") || !session || !Object.hasOwn(session.files,name)) {
        feedback("原件未随本版发布");
        return;
      }
      const filename=button.download || name.split("/").at(-1);
      const channel=new MessageChannel();
      let timeout;
      button.setAttribute("aria-busy","true");
      feedback("正在读取原件…");
      try {
        const worker=(await navigator.serviceWorker.ready).active;
        const reply=await new Promise((resolve,reject)=>{
          timeout=setTimeout(()=>reject(Error("Timeout")),180000);
          channel.port1.onmessage=e=>resolve(e.data);
          worker.postMessage({type:"resource",name},[channel.port2]);
        });
        if (reply.status!==200) throw Error("Unavailable");
        const a=document.createElement("a");
        a.href=URL.createObjectURL(new Blob([reply.data],{type:"application/octet-stream"}));
        a.download=filename;
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),30000);
        if (button.href===target) button.textContent=label;
        delete button.dataset.retryLabel;
      } catch {
        feedback("读取失败，点击重试");
      } finally {
        clearTimeout(timeout);
        channel.port1.close();
        button.removeAttribute("aria-busy");
      }
    });
  });
  $("form").addEventListener("submit",async e=>{
    e.preventDefault();
    if ($("unlock").disabled) return;
    $("unlock").disabled=true;$("feedback").textContent="正在解锁…";
    try {
      await unlock($("password").value);
      $("password").value="";$("gate").hidden=true;$("reader").hidden=false;
      $("reader").src=new URL("read/index.html",appBase).href+location.hash;
    } catch (err) {
      $("feedback").textContent=err?.message || "无法打开书架，请重试。";
      $("password").focus();$("password").select();
    } finally { $("unlock").disabled=false; }
  });
})();
