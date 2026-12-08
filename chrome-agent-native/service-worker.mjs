import {createNativeAgentExecutor} from "./agent-executor.mjs";
import {withNativeCommandDeadline} from "./command-watchdog.mjs";
import {extensionBuildIdentity} from "./build-identity.generated.mjs";
import {attestExtensionBuild} from "./build-attestation.mjs";
// Resolves once per worker launch; an outdated build stamp cannot impersonate
// the actual extension files, even when the visible manifest version matches.
const sourceAttestation=attestExtensionBuild(
  extensionBuildIdentity,chrome.runtime.getManifest().version,
  async file=>{
    const response=await fetch(chrome.runtime.getURL(file),{cache:"no-store"});
    if(!response.ok)throw Error("EXTENSION_SOURCE_MISSING");
    return await response.arrayBuffer();
  }
);
const executor=createNativeAgentExecutor(chrome,chrome.storage.session,
  extensionBuildIdentity,sourceAttestation);
const HOST="ai.owl.lab.agent";
let port=null;
let serial=Promise.resolve();
let lastError=null;
let reloadScheduled=false;
// A native host that is polling does not prove a responsive extension.
// On an unresponsive Chrome API, fail this command explicitly, then retire
// the blocked worker. Never retry the command: it may have had side effects.
function recoverStalledWorker(){
  if(reloadScheduled)return;
  reloadScheduled=true;
  void (async()=>{
    try{
      await withNativeCommandDeadline(async()=>{
        const session=await chrome.storage.session.get(["owlNativeOwned","owlNativeSelected"]);
        await chrome.storage.local.set({owlNativeReloadCheckpoint:{
          version:1,expiresAt:Date.now()+90_000,
          owned:session.owlNativeOwned||{},selected:session.owlNativeSelected||{}
        }});
      },2_000);
    }catch{
      // Preserve existing Chrome tabs if storage becomes unavailable.
      // No ownership may be invented; the next worker must revalidate tabs.
    }finally{
      // Same-Chrome extension reload. Never move the OS cursor, activate
      // another tab, restart Chrome, or replay the timed-out operation.
      chrome.runtime.reload();
    }
  })();
}
function connect(){
  if(port)return;
  try{
    const p=chrome.runtime.connectNative(HOST);
    port=p;
    p.onMessage.addListener(message=>{
      if(message?.type==="command"&&typeof message.id==="string"){
        // Immediate transport receipt, before Chrome API / page operations.
        // The host records only receipt counts, never tab URLs or input data.
        try{p.postMessage({type:"command_received",id:message.id});}
        catch{}
        serial=serial.then(async()=>{
          try{
            if(reloadScheduled)throw Error("EXTENSION_RELOAD_IN_PROGRESS");
            const result=await withNativeCommandDeadline(()=>executor.run(message));
            p.postMessage({type:"result",id:message.id,ok:true,result});
            if(message.op==="extension_prepare_reload"&&result?.reloadPrepared){
              reloadScheduled=true;
              // Send the Native Messaging result BEFORE terminating this
              // service worker. Chrome owns the reload; no extension-manager
              // mouse click, OS keyboard, DevTools port, or Chrome shutdown.
              setTimeout(()=>chrome.runtime.reload(),350);
            }
          }catch(e){
            try{p.postMessage({type:"result",id:message.id,ok:false,
              error:String(e?.message||e).slice(0,300)});}catch{}
            if(e?.code==="AGENT_NATIVE_COMMAND_STALLED")recoverStalledWorker();
          }
        }).catch(()=>{});
      }
    });
    p.onDisconnect.addListener(()=>{
      lastError=chrome.runtime.lastError?.message||"Native host disconnected";
      if(port===p)port=null;
    });
    lastError=null;
  }catch(e){lastError=String(e?.message||e).slice(0,250);port=null;}
}
chrome.runtime.onInstalled.addListener(()=>connect());
chrome.runtime.onStartup.addListener(()=>connect());
chrome.alarms.create("owlNativeReconnect",{periodInMinutes:1});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==="owlNativeReconnect")connect();});
chrome.tabs.onRemoved.addListener(id=>{
  serial=serial.then(()=>executor.tabRemoved(id)).catch(()=>{});
});
// Only downloads proven by the trusted tab-scoped Page.downloadWillBegin
// event are attributed. Unrelated human and extension downloads remain hidden.
chrome.downloads?.onCreated?.addListener(item=>
  executor.downloadCreated(item).catch(()=>{}));
chrome.downloads?.onChanged?.addListener(change=>
  executor.downloadChanged(change).catch(()=>{}));
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg?.type==="status"||msg?.type==="connect"){
    if(msg.type==="connect")connect();
    void sourceAttestation.then(verified=>{
      const version=chrome.runtime.getManifest().version;
      reply({connected:!!port,lastError,version,
        build:verified?extensionBuildIdentity:null,
        buildVerified:verified});
    }).catch(()=>reply({connected:!!port,lastError,
      version:chrome.runtime.getManifest().version,
      build:null,buildVerified:false}));
    return true; // Required for asynchronous Chrome message response.
  }
});
connect();
