const MAX_DOWNLOADS_PER_OWNER=16;
const MAX_AGE_MS=60*60_000;
const SAFE_EXTENSION=/\.(?:pdf|png|jpe?g|webp|gif|svg|csv|txt|json|md|zip|docx|xlsx|pptx|mp4|mov)$/i;
const DANGER=/(?:^|[/?&=_-])(?:delete|logout|remove|destroy|purchase|checkout|pay|submit|publish|unsubscribe)(?:$|[/?&=_-])/i;

export function inspectAgentDownloadLink(uid,expectedOrigin) {
  if(location.origin!==expectedOrigin)throw Error("DOWNLOAD_ORIGIN_CHANGED");
  if(!/^owl-agent-\d{1,3}$/.test(uid))throw Error("DOWNLOAD_LINK_UID_INVALID");
  const SAFE_EXTENSION=/\.(?:pdf|png|jpe?g|webp|gif|svg|csv|txt|json|md|zip|docx|xlsx|pptx|mp4|mov)$/i;
  const DANGER=/(?:^|[/?&=_-])(?:delete|logout|remove|destroy|purchase|checkout|pay|submit|publish|unsubscribe)(?:$|[/?&=_-])/i;
  const anchor=document.querySelector('a[data-owl-agent-control="'+CSS.escape(uid)+'"]');
  if(!anchor)throw Error("DOWNLOAD_LINK_STALE");
  const url=new URL(anchor.href);
  if(!["https:","http:"].includes(url.protocol)||url.origin!==expectedOrigin ||
     url.username||url.password||DANGER.test(url.pathname+url.search))
    throw Error("DOWNLOAD_LINK_NOT_APPROVED");
  const candidate=(anchor.download||decodeURIComponent(url.pathname.split("/").pop()||"")).normalize("NFC");
  const filename=candidate.replace(/[^\p{L}\p{N}._-]/gu,"_").replace(/^\.+/,"").slice(0,110);
  if(!SAFE_EXTENSION.test(filename))throw Error("DOWNLOAD_FILE_TYPE_UNSUPPORTED");
  return {url:url.href,filename};
}

export function detectPageReceipt(needle,expectedOrigin) {
  if(location.origin!==expectedOrigin)throw Error("RECEIPT_ORIGIN_CHANGED");
  if(typeof needle!=="string"||needle.length<3||needle.length>160)
    throw Error("RECEIPT_TEXT_INVALID");
  const text=(document.body?.innerText||"").toLowerCase();
  return {observed:text.includes(needle.toLowerCase()),origin:location.origin,
    pageTitle:document.title};
}

// DownloadItem has no documented, reliable tabId. Only a Page.downloadWillBegin
// event from a trusted click in a currently owned, debugger-attached tab may
// authorize native-download attribution. Chrome's global downloads history is
// never returned or assigned based on recency alone.
const NATIVE_PROOF_TTL_MS=12_000;
const NATIVE_TIME_SKEW_MS=6_000;
const SAFE_NAME=/^[\p{L}\p{N}][\p{L}\p{N}._ ()-]{0,109}$/u;
const basename=value=>String(value||"").split(/[\\/]/).pop()||"";
function safeBasename(value){
  const name=basename(value).normalize("NFC");
  return SAFE_NAME.test(name)&&SAFE_EXTENSION.test(name)?name:null;
}
function browserDownloadMatches(item,proof){
  if(!item||!Number.isSafeInteger(item.id)||item.id<0||
     item.incognito===true||item.byExtensionId)return false;
  const started=Date.parse(item.startTime||"");
  if(!Number.isFinite(started)||Math.abs(started-proof.at)>NATIVE_TIME_SKEW_MS)return false;
  if(item.url!==proof.url && item.finalUrl!==proof.url)return false;
  const name=safeBasename(item.filename);
  if(item.filename&&!name)return false;
  // Files can be renamed by Chrome's conflictAction=uniquify; require an
  // exact basename when the download has its final destination name.
  if(name&&name!==proof.filename){
    const dot=proof.filename.lastIndexOf(".");
    const stem=proof.filename.slice(0,dot),ext=proof.filename.slice(dot);
    if(dot<=0||!new RegExp("^"+stem.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+
      " \\(\\d+\\)"+ext.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"$").test(name))
      return false;
  }
  return true;
}
export function createAgentDownloadWorkflow(chrome,storage,{now=()=>Date.now()}={}) {
  const read=async()=> (await storage.get("owlNativeDownloads")).owlNativeDownloads ||
    {byId:{},requests:{},nativeProofs:[]};
  const write=async s=>storage.set({owlNativeDownloads:s});
  // Chrome download events and Native Messaging commands may run concurrently.
  // Serialize mutations instead of allowing read/modify/write races.
  let serial=Promise.resolve();
  const mutate=fn=>{
    const operation=serial.then(async()=>{
      const s=await read();
      s.byId ||= {}; s.requests ||= {}; s.nativeProofs ||= [];
      s.nativeProofs=s.nativeProofs.filter(p=>p.at+NATIVE_PROOF_TTL_MS>=now() &&
        p.at<=now()+1_000);
      return fn(s);
    });
    serial=operation.catch(()=>{});
    return operation;
  };
  const assertOwner=(s,owner,id)=>{
    const row=s.byId[String(id)];
    if(!row||row.owner!==owner||row.createdAt+MAX_AGE_MS<now())
      throw Error("DOWNLOAD_NOT_OWNED_OR_EXPIRED");
    return row;
  };
  const statusFor=async(row,id,{includePath=false}={})=>{
    const hit=(await chrome.downloads.search({id:Number(id)}))?.[0];
    if(!hit)throw Error("DOWNLOAD_NOT_FOUND");
    const complete=hit.state==="complete";
    const exists=hit.exists===true;
    const safe=(hit.danger===undefined||["safe","accepted"].includes(hit.danger)) &&
      !!safeBasename(hit.filename);
    const result={download_id:hit.id,page_id:row.tabId,
      state:hit.state||"in_progress",bytes_received:hit.bytesReceived??0,
      total_bytes:hit.totalBytes??-1,filename:row.filename,
      source_origin:row.origin,completed:complete,
      file_exists:exists,verified_on_disk:complete&&exists&&safe,
      verification_source:"chrome_downloads_exists",host_file_verified:false,
      attribution:row.native?"trusted_tab_download":"agent_started_download"};
    const error=hit.error||row.error;
    if(error)result.error=String(error).slice(0,160);
    if(hit.danger&&!safe)result.danger=hit.danger;
    if(includePath){
      if(!complete)throw Error("DOWNLOAD_NOT_COMPLETE");
      if(!result.verified_on_disk||typeof hit.filename!=="string"||!hit.filename)
        throw Error("DOWNLOAD_NOT_VERIFIED_ON_DISK");
      // Never reveal localPath to MCP; only the local Native Host consumes it.
      return {...result,localPath:hit.filename};
    }
    return result;
  };
  async function state(owner,id,{includePath=false}={}) {
    const s=await read(),row=assertOwner(s,owner,id);
    return statusFor(row,id,{includePath});
  }
  // The trusted tab-scoped Chromium debugger provides the provenance.
  // Redirects and blob: URLs are allowed ONLY if this event was emitted by
  // the debugger attached to that owner/tab during an authorized click.
  async function noteTrustedPageDownload(owner,tabId,origin,event) {
    if(!owner||!Number.isInteger(tabId)||!/^https?:\/\//.test(origin))return;
    if(typeof event?.url!=="string" ||
       !/^(https?:|blob:https?:)/.test(event.url))return;
    const filename=safeBasename(event.suggestedFilename);
    if(!filename)return;
    const proof={owner,tabId,origin,url:event.url,filename,at:now()};
    await mutate(async s=>{
      s.nativeProofs.push(proof);
      s.nativeProofs=s.nativeProofs.slice(-32);
      await write(s);
    });
    // Chrome's onCreated may arrive BEFORE Page.downloadWillBegin. Reconcile
    // both event orders, without ever exposing global Chrome download history.
    const hits=await chrome.downloads.search({limit:50,orderBy:["-startTime"]});
    const matches=(hits||[]).filter(hit=>browserDownloadMatches(hit,proof));
    if(matches.length===1)await onChromeDownloadCreated(matches[0]);
  }
  async function onChromeDownloadCreated(item){
    if(!Number.isSafeInteger(item?.id)||item.id<0)return;
    await mutate(async s=>{
      if(s.byId[String(item.id)])return;
      const matched=s.nativeProofs.filter(p=>browserDownloadMatches(item,p));
      // Ambiguous provenance => fail closed; never expose unrelated downloads.
      if(matched.length!==1)return;
      const proof=matched[0];
      const hits=(await chrome.downloads.search({limit:50,orderBy:["-startTime"]}))||[];
      if(hits.filter(hit=>browserDownloadMatches(hit,proof)).length!==1)return;
      if(Object.values(s.byId).filter(row=>
        row.owner===proof.owner&&row.createdAt+MAX_AGE_MS>now()).length>=MAX_DOWNLOADS_PER_OWNER)return;
      s.byId[String(item.id)]={owner:proof.owner,origin:proof.origin,tabId:proof.tabId,
        filename:proof.filename,createdAt:now(),native:true};
      s.nativeProofs=s.nativeProofs.filter(p=>p!==proof);
      await write(s);
    });
  }
  async function forgetTab(tabId){
    await mutate(async s=>{
      const next=s.nativeProofs.filter(proof=>proof.tabId!==tabId);
      if(next.length!==s.nativeProofs.length){
        s.nativeProofs=next;
        await write(s);
      }
    });
  }
  async function onChromeDownloadChanged(change){
    if(!Number.isSafeInteger(change?.id))return;
    await mutate(async s=>{
      const row=s.byId[String(change.id)];
      if(!row)return; // Ignore unrelated Chrome downloads entirely.
      if(change.error?.current){
        row.error=String(change.error.current).slice(0,160);
        await write(s);
      }
    });
  }
  async function start(owner,tab,args,inject){
    const requestId=args.requestId;
    if(typeof requestId!=="string"||!/^[0-9a-f-]{36}$/i.test(requestId))
      throw Error("DOWNLOAD_REQUEST_ID_REQUIRED");
    const key=owner+":"+requestId;
    const previous=(await read()).requests?.[key];
    if(previous)return state(owner,previous);
    const existing=(await read()).byId||{};
    if(Object.values(existing).filter(x=>x.owner===owner&&x.createdAt+MAX_AGE_MS>now()).length>=
       MAX_DOWNLOADS_PER_OWNER)throw Error("DOWNLOAD_SESSION_LIMIT");
    const origin=new URL(tab.url).origin;
    const link=await inject(tab.id,inspectAgentDownloadLink,[args.linkUid,origin]);
    if(!link||new URL(link.url).origin!==origin)throw Error("DOWNLOAD_ORIGIN_NOT_ALLOWED");
    const downloadId=await chrome.downloads.download({
      url:link.url,filename:"OWL LAB/"+link.filename,saveAs:false,conflictAction:"uniquify"
    });
    if(!Number.isInteger(downloadId))throw Error("DOWNLOAD_DID_NOT_START");
    await mutate(async s=>{
      s.byId[String(downloadId)]={owner,origin,tabId:tab.id,filename:link.filename,
        createdAt:now(),native:false};
      s.requests[key]=downloadId;
      await write(s);
    });
    return {download_id:downloadId,page_id:tab.id,state:"in_progress",
      filename:link.filename,source_origin:origin,completed:false};
  }
  async function cancel(owner,id) {
    const s=await read();
    assertOwner(s,owner,id);
    const hit=(await chrome.downloads.search({id:Number(id)}))?.[0];
    if(hit?.state==="in_progress")await chrome.downloads.cancel(Number(id));
    return {download_id:id,cancel_requested:true,already_complete:hit?.state==="complete"};
  }
  async function list(owner){
    const s=await read();
    const own=Object.entries(s.byId).filter(([,v])=>v.owner===owner&&v.createdAt+MAX_AGE_MS>now());
    return {downloads:await Promise.all(own.map(async([id,row])=>{
      try{return await statusFor(row,id);}
      catch{return {download_id:Number(id),filename:row.filename,source_origin:row.origin,
        page_id:row.tabId,state:"unknown",completed:false,verified_on_disk:false};}
    }))};
  }
  return {start,state,cancel,list,noteTrustedPageDownload,
    onChromeDownloadCreated,onChromeDownloadChanged,forgetTab};
}
