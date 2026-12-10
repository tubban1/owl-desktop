import {captureOwnedScreenshot} from "./command-watchdog.mjs";
import {discoverFileInputs,verifyFileInput,readFileInputSelection,
  awaitAgentUploadUiReceipt} from "./file-inputs.mjs";
// CDP accepts both POSIX and Windows drive-absolute file paths. The Native
// Host supplies these paths only after owner/root/origin authorization.
export function isNativeAbsoluteStagePath(value) {
  return typeof value==="string" && !value.includes("\0") &&
    (value.startsWith("/") || /^[A-Za-z]:\\[^\\]+/.test(value));
}

import {createAgentDownloadWorkflow,detectPageReceipt} from "./download-workflow.mjs";
import {inspectP2Capabilities} from "./p2-capabilities.mjs";
import {pastePlainText,dragDropWithinPage} from "./p2-interactions.mjs";
import {locateAgentFileDropZone,checkAgentFileDropZone} from "./file-drop-zone.mjs";
import {prepareAgentRichEditor,checkAgentRichEditor,awaitVerifiedAgentRichEditorCommit} from "./rich-editor.mjs";
import {locateVirtualCursorTarget,readVirtualCursorReceipt,showVirtualCursor,hideVirtualCursor} from "./virtual-cursor.mjs";
import {executeFormAction} from "./form-controls.mjs";
import {selectTrustedAgentOption} from "./trusted-select.mjs";
import {boundSelectStep} from "./bound-select.mjs";
import {prepareTrustedTextField,checkTrustedTextField,
  locateTrustedTextActivation,inspectTrustedTextControl} from "./trusted-text-field.mjs";

// An explicit Agent open(url) can reuse an already-open INACTIVE tab with
// the exact same URL (including path, query and fragment). Adoption grants
// only the requesting Agent Session access to that tab, not other user tabs.
// Created tabs may be closed; adopted human tabs must be preserved on release.
// The store is chrome.storage.session and survives service-worker suspension.
const MAX_TABS_PER_OWNER=12;
const cursorPause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sameCursorLayout=(a,b)=>{
  if(!a?.valid||!b?.valid||a.identity!==b.identity||
     Math.abs(a.x-b.x)>1||Math.abs(a.y-b.y)>1)return false;
  for(const k of ["viewport","bounds"]){
    if(JSON.stringify(a[k])!==JSON.stringify(b[k]))return false;
  }
  return true;
};
const urlOrigin=url=>{
  try{const u=new URL(url);return ["http:","https:"].includes(u.protocol)?u.origin:null;}
  catch{return null;}
};
const authPopupUrl=url=>{
  try{
    const u=new URL(url);
    return /(?:^|\/)(?:oauth2?|authorize|authorization|sso|login|signin|consent|authenticate)(?:\/|$)/i.test(u.pathname)||
      (u.searchParams.has("client_id")&&(u.searchParams.has("redirect_uri")||u.searchParams.has("response_type")));
  }catch{return false;}
};
export function createNativeAgentExecutor(chrome,storage,buildIdentity=null,sourceAttestation=null){
  const downloads=createAgentDownloadWorkflow(chrome,storage);
  const instanceId=globalThis.crypto?.randomUUID?.()||
    ("agent-worker-"+Date.now()+"-"+Math.random().toString(36).slice(2));
  const persistent=chrome.storage?.local;
  const reloadStateKey="owlNativeReloadCheckpoint";
  let restored=false;
  async function restoreAfterReload(){
    if(restored)return;
    restored=true;
    if(!persistent)return;
    const checkpoint=(await persistent.get(reloadStateKey))[reloadStateKey];
    if(!checkpoint)return;
    // One-use, bounded checkpoint. Never leave ownership grants in durable
    // local storage after restoration, and never trust unrelated stale tabs.
    await persistent.remove(reloadStateKey);
    if(!checkpoint||checkpoint.version!==1||
       !Number.isFinite(checkpoint.expiresAt)||checkpoint.expiresAt<Date.now()||
       checkpoint.expiresAt>Date.now()+120_000||
       !checkpoint.owned||typeof checkpoint.owned!=="object")return;
    const active=(await storage.get("owlNativeOwned")).owlNativeOwned;
    if(active&&Object.keys(active).length)return;
    const owned={},selected={};
    for(const [key,binding] of Object.entries(checkpoint.owned).slice(0,120)){
      const id=Number(key);
      if(!Number.isSafeInteger(id)||id<0||!binding||
         typeof binding.owner!=="string"||binding.owner.length<2||
         binding.owner.length>240)continue;
      try{
        const tab=await chrome.tabs.get(id);
        if(binding.adopted&&urlOrigin(tab.url)!==binding.origin)continue;
        if(!urlOrigin(tab.url)||tab.incognito)continue;
        if(binding.popup){
          const parent=checkpoint.owned[binding.parentId];
          if(parent?.owner!==binding.owner)continue;
          if(tab.openerTabId!==binding.parentId){
            if(tab.openerTabId!==undefined||!binding.childTargetId||!binding.parentTargetId||
               !chrome.debugger.getTargets)continue;
            const targets=await chrome.debugger.getTargets();
            if(!targets.some(t=>t.tabId===id&&t.id===binding.childTargetId)||
               !targets.some(t=>t.tabId===binding.parentId&&t.id===binding.parentTargetId))continue;
          }
          if(urlOrigin(tab.url)!==binding.origin||authPopupUrl(tab.url))binding.humanGated=true;
        }
        owned[id]=binding;
      }catch{}
    }
    for(const [owner,id] of Object.entries(checkpoint.selected||{})){
      if(owned[id]?.owner===owner)selected[owner]=id;
    }
    await storage.set({owlNativeOwned:owned,owlNativeSelected:selected});
  }
  const read=async()=>{
    await restoreAfterReload();
    return {owned:(await storage.get("owlNativeOwned")).owlNativeOwned||{},
      selected:(await storage.get("owlNativeSelected")).owlNativeSelected||{}};
  };
  const save=async s=>storage.set({owlNativeOwned:s.owned,owlNativeSelected:s.selected});
  // Claim only a new tab with browser-reported opener and an exact URL
  // from a user-gesture Page.windowOpen event emitted during this click.
  // Cross-origin children are discoverable but reserved for the human.
  async function claimClickChildren(owner,parentId,parentOrigin,existingIds,proofs,navigationProofs){
    if(!proofs.length)return [];
    const s=await read(),parent=s.owned[parentId];
    if(parent?.owner!==owner)return [];
    const all=await chrome.tabs.query({});
    // Chrome can omit openerTabId for a separate popup window. The browser's
    // onCreatedNavigationTarget event proves sourceTabId and destination ID.
    // Correlate this with Page.windowOpen, never with time or URL alone.
    let mapped=[];
    try{mapped=await chrome.debugger.getTargets?.()||[];}catch{}
    const parentTargetId=mapped.find(t=>t.tabId===parentId)?.id;
    const result=[];
    for(const proof of proofs){
      const confirmed=navigationProofs.filter(n=>n.sourceTabId===parentId&&
        n.sourceFrameId===0&&n.url===proof.url&&!existingIds.has(n.tabId));
      const matches=all.filter(t=>Number.isInteger(t.id)&&!existingIds.has(t.id)&&
        !s.owned[t.id]&&!t.incognito&&!t.pinned&&
        ((t.openerTabId===parentId&&(t.url===proof.url||t.pendingUrl===proof.url))||
          (t.openerTabId===undefined&&confirmed.length===1&&confirmed[0].tabId===t.id)));
      if(matches.length!==1||proofs.filter(x=>x.url===proof.url).length!==1)continue;
      const t=matches[0],childOrigin=urlOrigin(proof.url),currentOrigin=urlOrigin(t.url||t.pendingUrl);
      if(!childOrigin||!currentOrigin||Object.values(s.owned).filter(x=>x.owner===owner).length>=MAX_TABS_PER_OWNER)continue;
      const humanGated=childOrigin!==parentOrigin||currentOrigin!==childOrigin||
        authPopupUrl(proof.url)||authPopupUrl(t.url||t.pendingUrl);
      const childTargetId=mapped.find(target=>target.tabId===t.id)?.id;
      s.owned[t.id]={owner,createdAt:Date.now(),adopted:false,parentId,
        origin:childOrigin,humanGated,popup:true,
        ...(parentTargetId&&childTargetId?{childTargetId,parentTargetId}:{})};
      result.push({pageId:t.id,origin:currentOrigin,requiresHumanAuthorization:humanGated});
    }
    if(result.length)await save(s);
    return result;
  }
  function restoreSelection(s,owner,tabId,binding){
    if(s.selected[owner]!==tabId)return;
    if(Number.isInteger(binding?.parentId)&&s.owned[binding.parentId]?.owner===owner)
      s.selected[owner]=binding.parentId;
    else delete s.selected[owner];
  }
  async function current(owner,args={},requireSelected=true){
    const state=await read();
    const tabId=args.tabId??state.selected[owner];
    if(!Number.isInteger(tabId))throw Error("AGENT_TAB_NOT_SELECTED");
    if(state.owned[tabId]?.owner!==owner)throw Error("AGENT_TAB_NOT_OWNED");
    let tab;
    try{tab=await chrome.tabs.get(tabId);}
    catch{const binding=state.owned[tabId];delete state.owned[tabId];restoreSelection(state,owner,tabId,binding);await save(state);throw Error("AGENT_TAB_CLOSED");}
    const binding=state.owned[tabId];
    // A human-owned tab can later navigate somewhere unrelated. Re-check its
    // origin on every action rather than silently extending the adoption.
    if(binding.adopted && urlOrigin(tab.url)!==binding.origin &&
       args.allowOriginChanged!==true)throw Error("AGENT_REUSED_TAB_ORIGIN_CHANGED");
    if(binding.popup&&!binding.humanGated&&
       (urlOrigin(tab.url)!==binding.origin||authPopupUrl(tab.url))){
      binding.humanGated=true;
      await save(state);
    }
    if(binding.humanGated&&args.allowHumanPopup!==true)
      throw Error("AGENT_POPUP_HUMAN_AUTHORIZATION_REQUIRED");
    return {state,tab,tabId};
  }
  async function inject(tabId,func,args=[]){
    const result=await chrome.scripting.executeScript({target:{tabId},func,args});
    // Chrome may return an undefined result when a page-injected function throws.
    // Fail closed instead of reporting a pageId-only phantom success.
    if(result?.[0]?.result===undefined)throw Error("BROWSER_PAGE_EXECUTION_FAILED");
    return result[0].result;
  }
  function inspect(){
    const visible=e=>{
      const s=getComputedStyle(e),r=e.getBoundingClientRect();
      return s.visibility!=="hidden"&&s.display!=="none"&&r.width>0&&r.height>0;
    };
    // One.com DNS uses non-semantic labels for the record-type tab bar.
    // Detect only the exact TXT choice surrounded by known record types.
    const safeDnsTypeTab=el=>{
      if(location.hostname!=="www.one.com"||location.pathname!=="/admin/dns.do"||
         (el.textContent||"").trim()!=="TXT"||
         Array.from(el.children||[]).some(ch=>(ch.textContent||"").trim()==="TXT"))
        return false;
      for(let p=el.parentElement,d=0;p&&d<6;p=p.parentElement,d++){
        const txt=(p.innerText||p.textContent||"").replace(/\s+/g," ").trim();
        if(txt.length<=260&&["Web forward","Web alias","AAAA","CNAME","MX","TXT","SRV","TLSA"]
          .filter(word=>txt.includes(word)).length>=5)return true;
      }
      return false;
    };
    // Read-only GSC report drilldown: expose only the exact noindex row label.
    const safeGscNoindexRow=el=>
      location.hostname==="search.google.com"&&
      location.pathname==="/search-console/index"&&
      ["被“noindex”标记排除了","由于遇到其他 4xx 问题而被屏蔽了","重复网页，Google 选择的规范网页与用户指定的不同"].includes((el.textContent||"").trim())&&
      !Array.from(el.children||[]).some(
        ch=>(ch.textContent||"").trim()===(el.textContent||"").trim());
    // Non-semantic custom select widgets often use div/span rather than ARIA
    // combobox/option. Surface only pointer-operated, concise choice controls;
    // clicking them remains independently guarded by virtual-cursor.mjs.
    const customChoice=el=>{
      const txt=(el.getAttribute("aria-label")||el.textContent||"").trim();
      if(!txt||txt.length>125)return false;
      // A LinkedIn post's "Feature on top of profile" action is a benign,
      // user-requested curation operation. Its menu row lacks an ARIA role.
      // Expose only the exact leaf control on the user's own post page.
      const linkedInFeatured=location.hostname==="www.linkedin.com"&&
        /^\/feed\/update\/urn:li:(?:ugcPost|activity):\d+\/?$/.test(location.pathname)&&
        ["我的职业档案顶部的特色内容","Feature on top of profile"].includes(txt)&&
        !Array.from(el.children||[]).some(ch=>(ch.textContent||"").trim()===txt);
      if(linkedInFeatured&&["DIV","SPAN","LI","P","LABEL","B","STRONG"].includes(el.tagName))
        return true;
      if(!["DIV","SPAN","LI"].includes(el.tagName)||
         getComputedStyle(el).cursor!=="pointer")return false;
      const css=typeof el.className==="string"?el.className:"";
      const semantic=[css,el.getAttribute("role"),el.getAttribute("aria-haspopup")].filter(Boolean).join(" ");
      const selectPattern=/(?:select|dropdown|combobox|listbox|option|picker|choice)/i;
      const userChoice=/^(?:选择合集|添加到合集|请选择|选择分类|选择标签|select collection|choose category)$/i;
      return selectPattern.test(semantic)||userChoice.test(txt)||
        !!el.closest('[role="listbox"],[class*="select-dropdown"],[class*="dropdown-menu"]');
    };
    // In a verified GSC property, its URL-example rows open read-only details.
    // Never surface URLs outside the currently selected property domain.
    const safeGscExample=el=>{
      if(location.hostname!=="search.google.com"||
         location.pathname!=="/search-console/index/drilldown")return false;
      const property=(new URLSearchParams(location.search||"")
        .get("resource_id")||"").replace(/^sc-domain:/,"").toLowerCase();
      const text=(el.textContent||"").trim();
      const host=text.match(/^https?:\/\/([a-z0-9.-]+)/i)?.[1]?.toLowerCase();
      if(!property||!host||(host!==property&&!host.endsWith("."+property))||
         text.length>150)return false;
      return !Array.from(el.children||[]).some(ch=>
        (ch.textContent||"").trim().startsWith("http"));
    };
    // Inspect only this Agent-owned document and its *open* shadow roots.
    // Cross-origin frames and closed roots remain out of scope; no OS focus.
    const nodes=[];
    const collect=(root,depth)=>{
      if(depth>8 || nodes.length>=120)return;
      for(const el of root.querySelectorAll("*")){
        if((el.matches("a,button,input,textarea,select,[role=button],[role=textbox],[role=combobox],[role=searchbox],[aria-autocomplete],[aria-placeholder],[data-placeholder],[contenteditable]:not([contenteditable=false]),[draggable=true],[data-dropzone],[role=option],[role=tab],[class*=\"select-option\"] li,[class*=\"select-option\"] > div,[class*=\"select-item\"],[class*=\"dropdown-option\"]") || safeDnsTypeTab(el) || safeGscNoindexRow(el) || safeGscExample(el) || customChoice(el)) && visible(el))nodes.push({el,shadowDepth:depth});
        if(nodes.length>=120)break;
        if(el.shadowRoot)collect(el.shadowRoot,depth+1);
      }
    };
    collect(document,0);
    // Snapshot UIDs are ephemeral. A removed/hidden upload control can still
    // retain its former marker and shadow another control with the same UID.
    // Clear old markers across the document and open shadow roots BEFORE
    // assigning this snapshot's UIDs; never let an obsolete node win lookup.
    const clearMarkers=(root,depth=0)=>{
      if(depth>8)return;
      for(const el of root.querySelectorAll('[data-owl-agent-control]'))
        el.removeAttribute("data-owl-agent-control");
      for(const el of root.querySelectorAll("*"))
        if(el.shadowRoot)clearMarkers(el.shadowRoot,depth+1);
    };
    clearMarkers(document);
    const registryKey=Symbol.for("owl.native.cursor.identity");
    const registry=globalThis[registryKey] ||= {nodes:new WeakMap(),next:0,
      documentId:globalThis.crypto?.randomUUID?.()||String(Date.now())+"-"+Math.random()};
    registry.observed=new Map();
    registry.observedLabels=new Map();
    const controls=nodes.slice(0,120).map(({el,shadowDepth},i)=>{
      const key="owl-agent-"+i;
      el.setAttribute("data-owl-agent-control",key);
      registry.observed.set(key,el);
      registry.observedLabels.set(key,[el.getAttribute("aria-label"),el.getAttribute("title"),
        el.getAttribute("name"),el.getAttribute("placeholder"),el.textContent]
        .filter(Boolean).join(" ").slice(0,500));
      return {uid:key,tag:el.tagName.toLowerCase(),type:el.getAttribute("type")||"",
        role:el.getAttribute("role")||"",
        editable:!!el.isContentEditable,
        label:(el.getAttribute("aria-label")||el.getAttribute("placeholder")||
        el.getAttribute("aria-placeholder")||el.getAttribute("data-placeholder")||el.getAttribute("name")||
        el.textContent||"").trim().slice(0,125),
        shadowDepth,href:el.tagName==="A"?el.href:undefined};
    });
    return {title:document.title,url:location.href,text:(document.body?.innerText||"").slice(0,10000),controls};
  }
  function observedControl(uid,expectedOrigin){
    if(location.origin!==expectedOrigin||!/^owl-agent-\d{1,3}$/.test(uid))
      return {error:"AGENT_SNAPSHOT_STALE"};
    const registry=globalThis[Symbol.for("owl.native.cursor.identity")];
    const el=registry?.observed?.get(uid);
    if(!el?.isConnected||el.getAttribute("data-owl-agent-control")!==uid)
      return {error:"AGENT_SNAPSHOT_STALE"};
    return {uid,tag:el.tagName.toLowerCase(),type:el.getAttribute("type")||"",
      role:el.getAttribute("role")||"",pageUrl:location.href};
  }
  function operate(uid,value,op){
    const selector='[data-owl-agent-control="'+CSS.escape(uid)+'"]';
    const find=(root,depth=0)=>{
      if(depth>8)return null;
      const hit=root.querySelector(selector);
      if(hit)return hit;
      for(const host of root.querySelectorAll("*")){
        if(host.shadowRoot){const nested=find(host.shadowRoot,depth+1);if(nested)return nested;}
      }
      return null;
    };
    const el=find(document);
    if(!el)throw Error("AGENT_SNAPSHOT_STALE");
    const label=(el.getAttribute("aria-label")||el.textContent||el.getAttribute("name")||"").trim();
    const danger=/delete|destroy|logout|sign.?out|purchase|payment|pay now|checkout|unsubscribe|remove account|erase|security settings|disable account|删除|注销|付款/i;
    if(danger.test(label))throw Error("CONSEQUENTIAL_ACTION_REQUIRES_HUMAN");
    if(op==="fill"){
      const tag=el.tagName.toLowerCase(),type=(el.getAttribute("type")||"text").toLowerCase();
      const auto=(el.getAttribute("autocomplete")||"").toLowerCase();
      if(!["input","textarea"].includes(tag)||!["text","search","url","email","tel"].includes(type)||
        /password|cc-|one.time|otp|token|secret|passkey/i.test(label+" "+auto)||
        el.disabled||el.readOnly)throw Error("SENSITIVE_OR_INVALID_FIELD");
      const proto=tag==="textarea"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto,"value").set.call(el,value);
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      return {filled:true,uid,length:value.length};
    }
    if(op==="edit_text"){
      // DOM-only plain contenteditable; never claim the website's editor state persisted.
      if(!el.isContentEditable || el.matches("[aria-readonly=true],[contenteditable=false]") ||
         el.closest(".ProseMirror,.ql-editor,.tiptap,[data-slate-editor],[data-lexical-editor]"))
        return {error:"RICH_EDITOR_REQUIRES_SPECIAL_ADAPTER"};
      if(/password|cc-|one.time|otp|token|secret|passkey/i.test(
         label+" "+(el.getAttribute("autocomplete")||"")))
        throw Error("SENSITIVE_OR_INVALID_FIELD");
      const ev=new InputEvent("beforeinput",{bubbles:true,cancelable:true,inputType:"insertReplacementText",data:value});
      if(!el.dispatchEvent(ev))return {error:"EDITOR_BEFOREINPUT_REJECTED"};
      el.replaceChildren(document.createTextNode(value)); // text, never HTML
      el.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertReplacementText",data:value}));
      if(el.textContent!==value)return {error:"EDITOR_DOM_POSTCONDITION_FAILED"};
      return {edited:true,uid,length:value.length,domVerified:true,websitePersisted:false};
    }
    throw Error("UNKNOWN_PAGE_OPERATION");
  }
  async function run({owner,op,args={}},internalDebuggerScope=null){
    if(typeof owner!=="string"||owner.length<2||owner.length>240)throw Error("NATIVE_OWNER_INVALID");
    if(op==="extension_info"){
      await restoreAfterReload();
      const version=chrome.runtime?.getManifest?.().version||"unknown";
      const buildVerified=!!sourceAttestation && await sourceAttestation &&
        buildIdentity?.version===version &&
        /^[a-f0-9]{40}$/.test(buildIdentity.commit||"") &&
        /^[a-f0-9]{64}$/.test(buildIdentity.fingerprint||"");
      return {
        instanceId,version,build:buildVerified?buildIdentity:null,
        buildVerified, selfReloadProtocol:1,source:"owl-native-chrome",canSelfReload:true,
        features:{trustedTextInsert:true,lazyTextActivation:true,readonlyFieldInspection:true}};
    }
    if(op==="extension_prepare_reload"){
      if(!persistent)throw Error("EXTENSION_PERSISTENT_CHECKPOINT_UNAVAILABLE");
      if(typeof args?.expectedVersion!=="string"||args.expectedVersion.length>32||
         !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(args.expectedVersion))
        throw Error("EXTENSION_EXPECTED_VERSION_INVALID");
      const currentVersion=chrome.runtime?.getManifest?.().version||"unknown";
      const rateKey="owlNativeExtensionReloadAt";
      const last=(await persistent.get(rateKey))[rateKey];
      if(typeof last==="number"&&last>Date.now()-20_000&&last<=Date.now())
        throw Error("EXTENSION_RELOAD_RATE_LIMITED");
      const state=await read();
      // Explicit version pin prevents silently installing unintended or
      // partially copied extension code. The new worker will prove version.
      await persistent.set({
        [rateKey]:Date.now(),
        [reloadStateKey]:{
          version:1,expiresAt:Date.now()+90_000,
          owned:state.owned,selected:state.selected
        }
      });
      return {reloadPrepared:true,previousInstanceId:instanceId,
        currentVersion,expectedVersion:args.expectedVersion,
        ownerTabsPreserved:Object.keys(state.owned).length};
    }
    if(op==="open"){
      const url=args.url;
      if(typeof url!=="string"||url.length>2048||!urlOrigin(url))throw Error("NATIVE_URL_INVALID");
      const state=await read();
      const targetUrl=new URL(url).href;
      // No wildcard/site-only matching: never hijack an unrelated page,
      // including pages with different query strings, accounts or paths.
      const visibleTabs=await chrome.tabs.query({});
      const eligible=visibleTabs.filter(tab=>Number.isInteger(tab.id) &&
        !tab.incognito && !tab.pinned && !state.owned[tab.id]?.humanGated &&
        !(state.owned[tab.id]?.popup&&(authPopupUrl(tab.url)||
          urlOrigin(tab.url)!==state.owned[tab.id].origin)) && urlOrigin(tab.url) &&
        new URL(tab.url).href===targetUrl);
      // Inactive first, regardless of whether this Session already owns it.
      // Do not adopt a foreground human tab solely because its URL matches.
      // A previously owned foreground tab can still be reused and operated.
      const reusable=eligible.find(tab=>tab.active===false &&
        (!state.owned[tab.id] || state.owned[tab.id].owner===owner)) ||
        eligible.find(tab=>state.owned[tab.id]?.owner===owner);
      if(reusable){
        const adopted=!state.owned[reusable.id];
        if(adopted && Object.values(state.owned).filter(x=>x.owner===owner).length>=MAX_TABS_PER_OWNER)
          throw Error("OWNER_TAB_LIMIT");
        if(adopted)state.owned[reusable.id]={owner,adopted:true,origin:urlOrigin(url),
          initialUrl:targetUrl,createdAt:Date.now()};
        state.selected[owner]=reusable.id;
        await save(state);
        return {pageId:reusable.id,tabId:reusable.id,url:reusable.url,
          background:reusable.active===false,usesExistingChromeProfile:true,
          reusedExistingTab:true,tabCreated:false,adoptedHumanTab:adopted};
      }
      if(Object.values(state.owned).filter(x=>x.owner===owner).length>=MAX_TABS_PER_OWNER)
        throw Error("OWNER_TAB_LIMIT");
      const tab=await chrome.tabs.create({url,active:false});
      state.owned[tab.id]={owner,createdAt:Date.now(),adopted:false};
      state.selected[owner]=tab.id;await save(state);
      return {pageId:tab.id,tabId:tab.id,url,background:true,
        usesExistingChromeProfile:true,reusedExistingTab:false,tabCreated:true};
    }
    if(op==="tabs"){
      const s=await read(),tabs=[];
      for(const [key,value] of Object.entries(s.owned)){
        if(value.owner!==owner)continue;
        try{
          const tab=await chrome.tabs.get(Number(key));
          if(value.adopted&&urlOrigin(tab.url)!==value.origin)continue;
          const gated=value.humanGated||value.popup&&(urlOrigin(tab.url)!==value.origin||authPopupUrl(tab.url));
          tabs.push({pageId:tab.id,url:gated?(urlOrigin(tab.url)||value.origin):tab.url,
            selected:s.selected[owner]===tab.id,adoptedHumanTab:!!value.adopted,
            background:tab.active===false,...(value.popup?{parentPageId:value.parentId,
              requiresHumanAuthorization:!!gated}:{})});
        }catch{}
      }
      return {tabs};
    }
    if(op==="use"){
      const {state,tabId}=await current(owner,{tabId:args.pageId,allowHumanPopup:true});
      state.selected[owner]=tabId;await save(state);
      return {pageId:tabId,selected:true,foregroundUnchanged:true};
    }
    if(op==="status")return {ready:true,transport:"native-messaging"};
    // Completed downloads belong to the workstream even if its tab closes.
    // Auth is the immutable owner association, never a global download scan.
    if(op==="download_status")return downloads.state(owner,args.downloadId);
    if(op==="download_cancel")return downloads.cancel(owner,args.downloadId);
    if(op==="download_list")return downloads.list(owner);
    if(op==="download_artifact")
      return downloads.state(owner,args.downloadId,{includePath:true});
    if(op==="close_tab"&&!Number.isInteger(args.pageId))throw Error("AGENT_TAB_ID_REQUIRED");
    const {state,tab,tabId}=await current(owner,op==="close_tab"?
      {tabId:args.pageId,allowOriginChanged:true,allowHumanPopup:true}:
      {allowHumanPopup:op==="focus_login"});
    if(op==="download_start"){
      if(typeof args.linkUid!=="string"||args.linkUid.length>120)
        throw Error("DOWNLOAD_LINK_UID_INVALID");
      return downloads.start(owner,tab,args,inject);
    }
    if(op==="select_option"){
      if(!/^owl-agent-\d{1,3}$/.test(args.uid||"")||
         typeof args.value!=="string"||!args.value.trim()||args.value.length>240)
        throw Error("SELECT_ARGUMENT_INVALID");
      const origin=urlOrigin(tab.url);
      if(!origin)throw Error("SELECT_ORIGIN_MISMATCH");
      const control=await inject(tabId,observedControl,[args.uid,origin]);
      if(control?.error)throw Error(control.error);
      if(control.tag==="select"){
        let result,identity=null;
        for(let i=0;i<10;i++){
          result=await inject(tabId,selectTrustedAgentOption,[args.uid,args.value,origin,identity]);
          if(result?.selected)return {pageId:tabId,...result,inputMethod:"tab_scoped_native_select"};
          if(result?.error!=="SELECT_OPTION_NOT_UNIQUE_OR_AVAILABLE"||!result.retryable)break;
          identity=result.identity;
          if(i<9)await cursorPause(120);
        }
        throw Error(result?.error||"SELECT_NOT_CONFIRMED");
      }
      let token=null,scope=null;
      const step=mode=>inject(tabId,boundSelectStep,[mode,args.uid,args.value,origin,token]);
      try{
        let result=await step("begin");token=result?.token??null;
        if(result?.error)throw Error(result.error);
        if(result?.selected)return {pageId:tabId,...result};
        if(result?.needsOpen){
          // One short, internal attachment for this compound select only.
          // No persistence across user commands; always detach on exit.
          await chrome.debugger.attach({tabId},"1.3");
          scope={owner,tabId,attached:true};
          const opened=await run({owner,op:"cursor_click",args:{uid:args.uid}},scope);
          if(!opened?.clicked)throw Error("SELECT_OPENER_NOT_DISPATCHED");
        }
        for(let i=0;!result?.ready&&i<10;i++){
          result=await step("poll");
          if(result?.error)throw Error(result.error);
          if(result?.selected)return {pageId:tabId,...result};
          if(!result?.ready&&i<9)await cursorPause(120);
        }
        if(!result?.ready||result.optionUid!=="owl-agent-999")
          throw Error("SELECT_OPTION_NOT_UNIQUE_OR_AVAILABLE");
        // The user explicitly requested this exact option. Dispatch once.
        const click=await run({owner,op:"cursor_click",args:{uid:result.optionUid}},scope);
        if(!click?.clicked)throw Error("SELECT_OPTION_NOT_DISPATCHED");
        const receipt=await step("finish").catch(()=>null);
        return {pageId:tabId,selected:receipt?.selected===true,
          domVerified:receipt?.domVerified===true,dispatched:true,websitePersisted:false,
          state:receipt?.selected?"ui_observed":"dispatched_unconfirmed",
          inputMethod:"tab_scoped_bound_listbox"};
      }finally{
        if(token)await step("cleanup").catch(()=>{});
        if(scope?.attached)await chrome.debugger.detach({tabId}).catch(()=>{});
      }
    }
    if(op==="form_controls"){
      const origin=urlOrigin(tab.url);
      if(!origin)throw Error("FORM_ORIGIN_INVALID");
      return {pageId:tabId,...await inject(tabId,executeFormAction,["inspect",{origin}])};
    }
    if(op==="form_set"){
      const origin=urlOrigin(tab.url);
      if(!origin||typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid))
        throw Error("FORM_FIELD_INVALID");
      const response=await inject(tabId,executeFormAction,["set",{uid:args.uid,origin,change:args.change}]);
      if(response?.error)throw Error(response.error);
      return {pageId:tabId,...response};
    }
    if(op==="form_review"){
      if(typeof args.pageUrl!=="string"||args.pageUrl!==tab.url||
         !/^owl-agent-\d{1,3}$/.test(args.submitUid||""))
        throw Error("FORM_REVIEW_PAGE_OR_CONTROL_MISMATCH");
      return {pageId:tabId,...await inject(tabId,executeFormAction,
        ["review",{origin:urlOrigin(tab.url),pageUrl:args.pageUrl,submitUid:args.submitUid}])};
    }
    if(op==="form_submit"){
      if(typeof args.pageUrl!=="string"||args.pageUrl!==tab.url||
         !/^owl-agent-\d{1,3}$/.test(args.submitUid||""))
        throw Error("FORM_SUBMIT_PAGE_OR_CONTROL_MISMATCH");
      const response=await inject(tabId,executeFormAction,["submit",{origin:urlOrigin(tab.url),
        pageUrl:args.pageUrl,submitUid:args.submitUid,salary:args.salary,
        referralValue:args.referralValue,notice:args.notice}]);
      if(response?.error)throw Error(response.error);
      return {pageId:tabId,...response};
    }
    if(op==="receipt_check"){
      if(typeof args.expectedText!=="string"||args.expectedText.length<3||
         args.expectedText.length>160)throw Error("RECEIPT_TEXT_INVALID");
      const origin=new URL(tab.url).origin;
      const check=await inject(tabId,detectPageReceipt,[args.expectedText,origin]);
      return {pageId:tabId,state:check?.observed?"ui_observed":"not_observed",
        observed:!!check?.observed,websiteUploadVerified:false,
        source:"page_visible_text",origin};
    }
    if(op==="p2_capabilities"){
      const result=await inject(tabId,inspectP2Capabilities);
      return {pageId:tabId,...result};
    }
    if(op==="file_inputs"){
      const discovered=await inject(tabId,discoverFileInputs);
      return {pageId:tabId,...discovered};
    }
    if(op==="upload_file"){
      const uid=args.inputUid,files=args.files,expectedOrigin=args.origin;
      if(args.pageId!==tabId||!Array.isArray(files)||files.length<1||files.length>5 ||
         !files.every(f=>f && typeof f.stagedPath==="string" && isNativeAbsoluteStagePath(f.stagedPath) &&
          typeof f.filename==="string" && f.filename.length>0 && f.filename.length<256))
        throw Error("UPLOAD_ARGUMENTS_INVALID");
      if(new URL(tab.url).origin!==expectedOrigin)throw Error("UPLOAD_ORIGIN_CHANGED");
      await inject(tabId,verifyFileInput,[uid,expectedOrigin,files.length]);
      const target={tabId};
      await chrome.debugger.attach(target,"1.3");
      try{
        const doc=await chrome.debugger.sendCommand(target,"DOM.getDocument",{depth:0});
        const found=await chrome.debugger.sendCommand(target,"DOM.querySelector",{
          nodeId:doc?.root?.nodeId,
          selector:'input[type="file"][data-owl-file-uid="'+uid+'"]'
        });
        if(!Number.isInteger(found?.nodeId)||found.nodeId<1)throw Error("UPLOAD_INPUT_NOT_FOUND_IN_DOM");
        await chrome.debugger.sendCommand(target,"DOM.setFileInputFiles",{
          nodeId:found.nodeId,files:files.map(f=>f.stagedPath)
        });
      }finally{await chrome.debugger.detach(target).catch(()=>{});}
      // Upload widgets (including Teamtailor) may consume the chosen file,
      // clear/recreate the input, and immediately show the filename elsewhere.
      // A DOM input selection is preferred; the precise same-origin filename
      // label is a weaker UI receipt, never a server-upload confirmation.
      let check=null;
      try {check=await inject(tabId,readFileInputSelection,[uid,expectedOrigin]);}
      catch(error){
        if(!String(error).includes("BROWSER_PAGE_EXECUTION_FAILED"))throw error;
      }
      const selected=!!check && check.selectedCount===files.length &&
        Array.isArray(check.fileNames) &&
        check.fileNames.every((n,i)=>n===files[i].filename);
      let siteUiObserved=false;
      if(!selected){
        siteUiObserved=await awaitAgentUploadUiReceipt(async()=>{
          const latest=await chrome.tabs.get(tabId);
          if(urlOrigin(latest.url)!==expectedOrigin)throw Error("UPLOAD_ORIGIN_CHANGED");
          const observed=await Promise.all(files.map(f=>
            inject(tabId,detectPageReceipt,[f.filename,expectedOrigin])));
          return observed.every(r=>r?.observed===true);
        });
        if(!siteUiObserved)
          throw Error("UPLOAD_INPUT_OR_UI_CONFIRMATION_MISSING");
      }
      return {pageId:tabId,selected:true,selectedCount:files.length,
        selectedFileNames:files.map(f=>f.filename),siteUiObserved,
        websiteUploadVerified:false};
    }
    if(op==="upload_picker"){
      // A site may create its <input type=file> only AFTER its custom upload
      // tile is clicked. Attach files to the intercepted chooser's backend
      // node, never invoke Finder/Explorer and never expose the staged path.
      const {pageId,targetUid,origin,files}=args;
      if(pageId!==tabId||!/^owl-agent-\d{1,3}$/.test(targetUid||"")||
         !Array.isArray(files)||files.length<1||files.length>5||
         !files.every(f=>f&&isNativeAbsoluteStagePath(f.stagedPath)&&
           typeof f.filename==="string"&&f.filename.length>0&&f.filename.length<256))
        throw Error("UPLOAD_PICKER_ARGUMENT_INVALID");
      if(urlOrigin(tab.url)!==origin)throw Error("UPLOAD_ORIGIN_CHANGED");
      const zone=await inject(tabId,locateVirtualCursorTarget,[targetUid,origin,"upload"]);
      if(zone?.error)throw Error(zone.error);
      if(!zone?.valid)throw Error("UPLOAD_TRIGGER_NOT_APPROVED");
      const target={tabId};
      let attached=false,emulated=false,intercepted=false,resolveChooser,timeout;
      const chooserPromise=new Promise(resolve=>{resolveChooser=resolve;});
      const onEvent=(source,method,params)=>{
        if(source.tabId===tabId&&method==="Page.fileChooserOpened")
          resolveChooser(params);
      };
      chrome.debugger.onEvent.addListener(onEvent);
      try{
        await chrome.debugger.attach(target,"1.3");attached=true;
        await chrome.debugger.sendCommand(target,"Page.enable");
        await chrome.debugger.sendCommand(target,"Page.setInterceptFileChooserDialog",{enabled:true});
        intercepted=true;
        const latest=await chrome.tabs.get(tabId);
        if(urlOrigin(latest.url)!==origin)throw Error("UPLOAD_ORIGIN_CHANGED");
        if(latest.active===false){
          await chrome.debugger.sendCommand(target,"Emulation.setFocusEmulationEnabled",{enabled:true});
          emulated=true;
        }
        // The native file picker uses the same pre-dispatch stabilization.
        // The already-authorized file ticket and intercepted chooser checks
        // remain unchanged; no second click once the press is attempted.
        let stable=null,previous=null;
        for(let i=0;i<8;i++){
          const next=await inject(tabId,locateVirtualCursorTarget,
            [targetUid,origin,"upload",zone.identity??null]);
          if(next?.error&&next.error!=="CURSOR_TARGET_OCCLUDED")throw Error(next.error);
          if(sameCursorLayout(previous,next)){stable=next;break;}
          previous=next;
          if(i<7)await cursorPause(45);
        }
        if(!stable)throw Error(previous?.error||"UPLOAD_TRIGGER_MOVED");
        await inject(tabId,showVirtualCursor,[stable.x,stable.y,"click"]);
        await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
          type:"mouseMoved",x:stable.x,y:stable.y});
        const repeat=await inject(tabId,locateVirtualCursorTarget,[targetUid,origin,"upload",zone.identity??null]);
        if(!sameCursorLayout(stable,repeat))
          throw Error(repeat?.error||"UPLOAD_TRIGGER_MOVED");
        await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
          type:"mousePressed",x:stable.x,y:stable.y,button:"left",clickCount:1});
        await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
          type:"mouseReleased",x:stable.x,y:stable.y,button:"left",clickCount:1});
        const chooser=await Promise.race([chooserPromise,new Promise(resolve=>{
          timeout=setTimeout(()=>resolve(null),3000);
        })]);
        if(!Number.isInteger(chooser?.backendNodeId)||chooser.backendNodeId<1)
          throw Error("UPLOAD_INTERCEPTED_CHOOSER_NOT_OBSERVED");
        if(files.length>1&&chooser.mode!=="selectMultiple")
          throw Error("UPLOAD_INPUT_NOT_MULTIPLE");
        const described=await chrome.debugger.sendCommand(target,"DOM.describeNode",{
          backendNodeId:chooser.backendNodeId,depth:0});
        const node=described?.node,attrs={};
        for(let i=0;i<(node?.attributes?.length||0);i+=2)
          attrs[String(node.attributes[i]).toLowerCase()]=node.attributes[i+1];
        if(String(node?.nodeName).toUpperCase()!=="INPUT"||
           String(attrs.type).toLowerCase()!=="file"||"disabled" in attrs)
          throw Error("UPLOAD_CHOOSER_INPUT_NOT_VERIFIED");
        const accept=(attrs.accept||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
        for(const f of files)if(accept.length&&!accept.some(x=>
          x===f.mime?.toLowerCase()||
          (x.endsWith("/*")&&f.mime?.toLowerCase().startsWith(x.slice(0,-1)))||
          (x.startsWith(".")&&f.filename.toLowerCase().endsWith(x))))
            throw Error("UPLOAD_ACCEPT_MISMATCH");
        await chrome.debugger.sendCommand(target,"DOM.setFileInputFiles",{
          backendNodeId:chooser.backendNodeId,files:files.map(f=>f.stagedPath)});
      }finally{
        if(timeout)clearTimeout(timeout);
        if(intercepted)await chrome.debugger.sendCommand(target,
          "Page.setInterceptFileChooserDialog",{enabled:false}).catch(()=>{});
        if(emulated)await chrome.debugger.sendCommand(target,
          "Emulation.setFocusEmulationEnabled",{enabled:false}).catch(()=>{});
        if(attached)await chrome.debugger.detach(target).catch(()=>{});
        chrome.debugger.onEvent.removeListener(onEvent);
      }
      // A chooser selection is not a server-side upload receipt.
      const currentTab=await chrome.tabs.get(tabId);
      if(urlOrigin(currentTab.url)!==origin)throw Error("UPLOAD_ORIGIN_CHANGED");
      const receipts=await Promise.all(files.map(f=>
        inject(tabId,detectPageReceipt,[f.filename,origin]).catch(()=>null)));
      return {pageId:tabId,selected:true,selectedCount:files.length,
        selectedFileNames:files.map(f=>f.filename),
        siteUiObserved:receipts.every(r=>r?.observed===true),
        websiteUploadVerified:false,foregroundUnchanged:true,
        osPointerMoved:false,inputMethod:"tab_scoped_intercepted_chooser"};
    }

    if(op==="rich_editor_insert"){
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid)||
         typeof args.value!=="string"||args.value.length>4000)
        throw Error("RICH_EDITOR_ARGUMENT_INVALID");
      const origin=new URL(tab.url).origin;
      const prepared=await inject(tabId,prepareAgentRichEditor,[args.uid,origin]);
      if(prepared?.error)throw Error(prepared.error);
      if(!prepared?.ready)throw Error("EDITOR_NOT_READY");
      const target={tabId};
      await chrome.debugger.attach(target,"1.3");
      try{
        await chrome.debugger.sendCommand(target,"Input.insertText",{text:args.value});
      }finally{await chrome.debugger.detach(target).catch(()=>{});}
      await awaitVerifiedAgentRichEditorCommit(()=>
        inject(tabId,checkAgentRichEditor,[args.uid,origin,args.value]));
      return {pageId:tabId,edited:true,uid:args.uid,length:args.value.length,
        domVerified:true,websitePersisted:false,systemKeyboardUsed:false,
        inputMethod:"chromium_trusted_text"};
    }
    if(op==="drop_files"){
      const files=args.files,origin=args.origin,targetUid=args.targetUid;
      if(args.pageId!==tabId||typeof origin!=="string"||!/^owl-agent-\d{1,3}$/.test(targetUid)||
         !Array.isArray(files)||files.length<1||files.length>5 ||
         !files.every(f=>f&&typeof f.stagedPath==="string"&&isNativeAbsoluteStagePath(f.stagedPath)&&
           typeof f.filename==="string"&&f.filename.length>0&&f.filename.length<256))
        throw Error("FILE_DROP_ARGUMENT_INVALID");
      if(new URL(tab.url).origin!==origin)throw Error("FILE_DROP_ORIGIN_CHANGED");
      const zone=await inject(tabId,locateAgentFileDropZone,[targetUid,origin]);
      if(zone?.error)throw Error(zone.error);
      if(!zone?.valid)throw Error("FILE_DROP_TARGET_NOT_APPROVED");
      const target={tabId};
      const dragData={items:[{mimeType:"text/plain",data:"OWL approved local file"}],
        files:files.map(f=>f.stagedPath),dragOperationsMask:1};
      await chrome.debugger.attach(target,"1.3");
      try{
        for(const type of ["dragEnter","dragOver","drop"])
          await chrome.debugger.sendCommand(target,"Input.dispatchDragEvent",{
            type,x:zone.x,y:zone.y,data:dragData
          });
      }finally{await chrome.debugger.detach(target).catch(()=>{});}
      // Dispatch success is not proof that the website uploaded or persisted data.
      await new Promise(resolve=>setTimeout(resolve,250));
      const observed=await inject(tabId,checkAgentFileDropZone,[targetUid,origin,zone.initialHtml]);
      return {pageId:tabId,dispatched:true,transferredCount:files.length,
        fileNames:files.map(f=>f.filename),domObserved:!!observed?.domChanged,
        websiteUploadVerified:false,systemPointerMoved:false,foregroundUnchanged:true,
        state:observed?.domChanged?"ui_observed":"dispatched_unconfirmed"};
    }
    if(op==="cursor_move"||op==="cursor_click"||op==="click"){
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid))
        throw Error("CURSOR_UID_INVALID");
      // Foreground and background are both valid for an explicitly
      // selected Agent-owned or exact-URL adopted tab. Focus is unchanged.
      const origin=urlOrigin(tab.url);
      if(!origin)throw Error("CURSOR_UNSAFE_ORIGIN");
      const click=op!=="cursor_move";
      let zone=await inject(tabId,locateVirtualCursorTarget,
        [args.uid,origin,click?"click":"move"]);
      if(zone?.error&&zone.error!=="CURSOR_TARGET_OCCLUDED")throw Error(zone.error);
      if(!zone?.valid&&!zone?.identity)throw Error(zone?.error||"CURSOR_TARGET_NOT_AVAILABLE");
      const identity=zone.identity??null;
      const beforeViewport=zone.viewport??null;
      const beforePoint=zone.valid?{x:zone.x,y:zone.y}:null;
      let layoutSamples=0,preDispatchRetries=0;
      const locate=async(armReceipt=false)=>{
        const result=await inject(tabId,locateVirtualCursorTarget,
          [args.uid,origin,click?"click":"move",identity,armReceipt]);
        layoutSamples++;
        if(result?.error&&result.error!=="CURSOR_TARGET_OCCLUDED")throw Error(result.error);
        if(identity!==null&&result?.identity!==identity)throw Error("CURSOR_TARGET_IDENTITY_CHANGED");
        return result;
      };
      const settle=async()=>{
        let previous=null,consecutive=0;
        for(let i=0;i<12;i++){
          const next=await locate();
          consecutive=sameCursorLayout(previous,next)?consecutive+1:0;
          if(consecutive>=2)return next;
          previous=next;
          if(i<11)await cursorPause(50);
        }
        throw Error(previous?.error||"CURSOR_LAYOUT_UNSTABLE");
      };
      // Overlay is page-local and pointer-events:none. It is not the
      // actual OS cursor; browser input goes to this tab only.
      const target={tabId};
      let attached=false,fileChooserIntercepted=false,focusEmulated=false;
      const sharedAttachment=internalDebuggerScope?.attached===true&&
        internalDebuggerScope.owner===owner&&internalDebuggerScope.tabId===tabId;
      let chooserEnabled=false,trustedClickArmed=false;
      const existingIds=click?new Set((await chrome.tabs.query({})).map(t=>t.id)):new Set();
      const popupProofs=[],navigationProofs=[];
      const onNavigationTarget=event=>{
        if(trustedClickArmed&&event.sourceTabId===tabId&&event.sourceFrameId===0&&
           Number.isInteger(event.tabId)&&!existingIds.has(event.tabId)&&
           urlOrigin(event.url)&&navigationProofs.length<8)
          navigationProofs.push({sourceTabId:event.sourceTabId,sourceFrameId:event.sourceFrameId,
            tabId:event.tabId,url:event.url});
      };
      let childTabs=[],trustedClickObserved=false;
      const nativeDownloadProofs=[];
      const onEvent=(source,method,params)=>{
        if(source.tabId!==tabId)return;
        if(method==="Page.fileChooserOpened")fileChooserIntercepted=true;
        if(method==="Page.windowOpen"&&trustedClickArmed&&params?.userGesture===true&&
           urlOrigin(params.url)&&popupProofs.length<4)
          popupProofs.push({url:params.url});
        if(method==="Page.downloadWillBegin"&&trustedClickArmed){
          // The tab-scoped debugger, not the global Chrome download history,
          // proves this download originated during our trusted click.
          nativeDownloadProofs.push(downloads.noteTrustedPageDownload(
            owner,tabId,origin,params).catch(()=>{}));
        }
      };
      if(click){
        chrome.debugger.onEvent.addListener(onEvent);
        chrome.webNavigation?.onCreatedNavigationTarget?.addListener(onNavigationTarget);
      }
      let dispatched=false;
      try{
        if(!sharedAttachment){
          await chrome.debugger.attach(target,"1.3");
          attached=true;
        }
        if(click){
          await chrome.debugger.sendCommand(target,"Page.enable");
          // Prevent JS click handlers from opening a shared OS Finder/Explorer
          // picker: DOM.setFileInputFiles is the safe file-attachment route.
          await chrome.debugger.sendCommand(target,"Page.setInterceptFileChooserDialog",{enabled:true});
          chooserEnabled=true;
        }
        const latest=await chrome.tabs.get(tabId);
        if(urlOrigin(latest.url)!==origin)
          throw Error("CURSOR_PAGE_OR_ORIGIN_CHANGED");
        if(latest.active===false){
          // CDP input can be ignored by an unfocused background renderer
          // (observed on Windows). Emulate focus on this debugger TARGET,
          // never call tabs.update/windows.update or move the OS pointer.
          // Restore on success AND failure before detaching.
          await chrome.debugger.sendCommand(target,
            "Emulation.setFocusEmulationEnabled",{enabled:true});
          focusEmulated=true;
        }
        // The debugger infobar and hover-driven layout can resize the page.
        // Sample stability and reposition without detaching or clicking.
        for(let attempt=0;attempt<3;attempt++){
          zone=await settle();
          await inject(tabId,showVirtualCursor,[zone.x,zone.y,click?"click":"move"]);
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mouseMoved",x:zone.x,y:zone.y});
          if(!click)break;
          const repeat=await locate();
          if(sameCursorLayout(zone,repeat))break;
          preDispatchRetries++;
          if(attempt===2)throw Error(repeat?.error||"CURSOR_LAYOUT_UNSTABLE");
        }
        if(click){
          const latestTab=await chrome.tabs.get(tabId);
          if(urlOrigin(latestTab.url)!==origin)throw Error("CURSOR_PAGE_OR_ORIGIN_CHANGED");
          const final=await locate(true);
          if(!sameCursorLayout(zone,final))throw Error(final?.error||"CURSOR_LAYOUT_UNSTABLE");
          // Exactly one press/release pair. Once dispatch begins, never replay
          // an uncertain action even if a browser API rejects or times out.
          trustedClickArmed=true;
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mousePressed",x:zone.x,y:zone.y,button:"left",clickCount:1});
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mouseReleased",x:zone.x,y:zone.y,button:"left",clickCount:1});
          // App-generated ZIPs may be assembled asynchronously after the
          // website button is clicked. Keep this tab-scoped observer briefly
          // attached for download/export controls, without delaying all clicks.
          await new Promise(resolve=>setTimeout(resolve,zone.downloadIntent?1500:100));
          if(popupProofs.length)await cursorPause(150);
          trustedClickArmed=false;
          if(final.receiptToken){
            const receipt=await inject(tabId,readVirtualCursorReceipt,[final.receiptToken]).catch(()=>null);
            trustedClickObserved=receipt?.trustedClickObserved===true;
          }
          await Promise.allSettled(nativeDownloadProofs);
          if(popupProofs.length&&latest.active===false){
            // The browser may materialize the new tab shortly after the event.
            // No claim by time, title or URL alone; require exact opener proof.
            for(let i=0;i<4;i++){
              childTabs=await claimClickChildren(owner,tabId,origin,existingIds,popupProofs,navigationProofs);
              if(childTabs.length||i===3)break;
              await cursorPause(75);
            }
          }
          if(fileChooserIntercepted)
            throw Error("CURSOR_NATIVE_PICKER_INTERCEPTED_USE_FILE_INPUT_TOOL");
        }
        dispatched=true;
      }finally{
        trustedClickArmed=false;
        if(focusEmulated)
          await chrome.debugger.sendCommand(target,
            "Emulation.setFocusEmulationEnabled",{enabled:false}).catch(()=>{});
        if(sharedAttachment&&chooserEnabled)
          await chrome.debugger.sendCommand(target,"Page.setInterceptFileChooserDialog",{enabled:false}).catch(()=>{});
        if(attached)await chrome.debugger.detach(target).catch(()=>{});
        if(click){
          chrome.debugger.onEvent.removeListener(onEvent);
          chrome.webNavigation?.onCreatedNavigationTarget?.removeListener(onNavigationTarget);
        }
      }
      return {pageId:tabId,uid:args.uid,x:zone.x,y:zone.y,
        ...(click?{clicked:dispatched,websitePersisted:false}:{moved:dispatched}),
        cursorVisible:true,tabLocal:true,foregroundUnchanged:popupProofs.length===0,
        layout:{beforeViewport,afterViewport:zone.viewport??null,beforePoint,
          afterPoint:{x:zone.x,y:zone.y},samples:layoutSamples,preDispatchRetries},
        ...(click?{clickEvidence:trustedClickObserved?"trusted_dom_click":"dispatch_only",
          websiteEffectVerified:false,childTabs}:{}),
        virtualFocusEmulated:focusEmulated,
        osPointerMoved:false,systemMouseUsed:false,
        inputMethod:"tab_scoped_chrome_debugger"};
    }
    if(op==="cursor_hide"){
      const result=await inject(tabId,hideVirtualCursor);
      return {pageId:tabId,...result,foregroundUnchanged:true,tabLocal:true};
    }
    if(op==="observed_control"){
      const result=await inject(tabId,observedControl,[args.uid,urlOrigin(tab.url)]);
      if(result?.error)throw Error(result.error);
      return {pageId:tabId,...result};
    }
    if(op==="snapshot"){
      const result=await inject(tabId,inspect);
      return {pageId:tabId,snapshot:result};
    }
    if(op==="text_control_inspect"){
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid))
        throw Error("TEXT_UID_INVALID");
      const origin=urlOrigin(tab.url);
      if(!origin)throw Error("TEXT_ORIGIN_INVALID");
      const result=await inject(tabId,inspectTrustedTextControl,[args.uid,origin]);
      if(result?.error)throw Error(result.error);
      return {pageId:tabId,...result};
    }
    if(op==="fill"){
      // Reject invalid and sensitive-prone arguments BEFORE any page script.
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid)||
         typeof args.value!=="string"||args.value.length>4000)
        throw Error("FILL_ARGUMENT_INVALID");
      const origin=urlOrigin(tab.url);
      if(!origin)throw Error("TEXT_ORIGIN_INVALID");
      // A single trusted Chromium input path for ordinary inputs AND modern
      // role=textbox, role=combobox-with-input, contenteditable, open shadow
      // roots. Frameworks must receive their browser events; DOM.value setter
      // alone can appear to work while Google Ads/React state stays unchanged.
      let prepared=await inject(tabId,prepareTrustedTextField,[args.uid,origin]);
      // Only fall back to the observed native-select path when trusted text
      // preparation proves the target is not a text field. Normal text
      // typing must not gain an extra snapshot/injection.
      if(prepared?.error==="TEXT_TARGET_NOT_EDITABLE"){
        // Never re-snapshot: a shifted index could silently select another
        // control. Resolve the exact existing marker and poll only missing
        // options, never retry after changing a value.
        let chosen,selectIdentity=null;
        for(let i=0;i<6;i++){
          chosen=await inject(tabId,selectTrustedAgentOption,
            [args.uid,args.value,origin,selectIdentity]);
          if(chosen?.selected)break;
          if(chosen?.error!=="SELECT_OPTION_NOT_UNIQUE_OR_AVAILABLE"||!chosen.retryable)
            break;
          selectIdentity=chosen.identity;
          if(i<5)await cursorPause(120);
        }
        if(chosen?.error!=="SELECT_TARGET_INVALID"){
          if(chosen?.error)throw Error(chosen.error);
          if(!chosen?.selected||!chosen.domVerified)throw Error("SELECT_NOT_CONFIRMED");
          return {pageId:tabId,...chosen,filled:true,foregroundUnchanged:true,
            inputMethod:"tab_scoped_native_select",osPointerMoved:false};
        }
      }
      if(prepared?.error)throw Error(prepared.error);
      if(!prepared?.ready&&!prepared?.activationRequired)
        throw Error("TEXT_FIELD_NOT_READY");
      const target={tabId};
      let attached=false,activated=false;
      try{
        await chrome.debugger.attach(target,"1.3");
        attached=true;
        const latest=await chrome.tabs.get(tabId);
        if(urlOrigin(latest.url)!==origin)throw Error("TEXT_ORIGIN_CHANGED");
        if(prepared.activationRequired){
          // Scoped to the Agent-owned tab; does not foreground Chrome or move OS input.
          await chrome.debugger.sendCommand(target,"Page.enable");
          await chrome.debugger.sendCommand(target,"Emulation.setFocusEmulationEnabled",{enabled:true});
          const point=await inject(tabId,locateTrustedTextActivation,[args.uid,origin]);
          if(point?.error||!point?.valid)throw Error(point?.error||"TEXT_ACTIVATION_UNSAFE");
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mouseMoved",x:point.x,y:point.y});
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mousePressed",x:point.x,y:point.y,button:"left",clickCount:1});
          await chrome.debugger.sendCommand(target,"Input.dispatchMouseEvent",{
            type:"mouseReleased",x:point.x,y:point.y,button:"left",clickCount:1});
          // Allow the browser to finish handling the trusted activation click.
          await new Promise(resolve=>setTimeout(resolve,150));
          activated=true;
          prepared=await inject(tabId,prepareTrustedTextField,[args.uid,origin]);
          if(prepared?.error)throw Error(prepared.error);
          if(!prepared?.ready)throw Error("TEXT_ACTIVATION_DID_NOT_REVEAL_EDITABLE");
        }
        // Extension-scoped Chromium input; does NOT move OS cursor, bring tab
        // to foreground, access the clipboard or require the 9222 port.
        if(args.value.length){
          await chrome.debugger.sendCommand(target,"Input.insertText",{text:args.value});
        }else{
          await chrome.debugger.sendCommand(target,"Input.dispatchKeyEvent",{
            type:"keyDown",key:"Backspace",code:"Backspace",
            windowsVirtualKeyCode:8,nativeVirtualKeyCode:8});
          await chrome.debugger.sendCommand(target,"Input.dispatchKeyEvent",{
            type:"keyUp",key:"Backspace",code:"Backspace",
            windowsVirtualKeyCode:8,nativeVirtualKeyCode:8});
        }
      }finally{
        if(attached)await chrome.debugger.detach(target).catch(()=>{});
      }
      const checked=await inject(tabId,checkTrustedTextField,[args.uid,origin,args.value]);
      if(checked?.error)throw Error(checked.error);
      if(!checked?.domVerified)throw Error("TEXT_DOM_UPDATE_NOT_CONFIRMED");
      return {pageId:tabId,uid:args.uid,filled:true,length:args.value.length,
        domVerified:true,websitePersisted:false,
        inputMethod:"tab_scoped_chromium_trusted_text",activatedWidget:activated,
        foregroundUnchanged:true,systemKeyboardUsed:false};
    }
    if(op==="edit_text"){
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid)||
         typeof args.value!=="string"||args.value.length>4000)
        throw Error("EDITOR_ARGUMENT_INVALID");
      const r=await inject(tabId,operate,[args.uid,args.value,"edit_text"]);
      if(r?.error)throw Error(r.error);
      if(r?.edited!==true)throw Error("EDITOR_NOT_CONFIRMED");
      return {pageId:tabId,...r};
    }
    if(op==="paste_text"){
      if(typeof args.uid!=="string"||!/^owl-agent-\d{1,3}$/.test(args.uid)||
         typeof args.text!=="string"||args.text.length>4000)throw Error("PASTE_ARGUMENT_INVALID");
      const r=await inject(tabId,pastePlainText,[args.uid,args.text,new URL(tab.url).origin]);
      if(r?.error)throw Error(r.error);
      if(r?.pasted!==true||r?.domVerified!==true)throw Error("PASTE_NOT_CONFIRMED");
      return {pageId:tabId,...r};
    }
    if(op==="drag_drop"){
      if(typeof args.sourceUid!=="string"||typeof args.targetUid!=="string"||
         !/^owl-agent-\d{1,3}$/.test(args.sourceUid)||!/^owl-agent-\d{1,3}$/.test(args.targetUid))
        throw Error("DRAG_TARGET_INVALID");
      const r=await inject(tabId,dragDropWithinPage,[args.sourceUid,args.targetUid,new URL(tab.url).origin]);
      if(r?.error)throw Error(r.error);
      if(!r?.domVerified)throw Error("DROP_EFFECT_NOT_OBSERVED");
      return {pageId:tabId,...r};
    }
    if(op==="screenshot"){
      return captureOwnedScreenshot(chrome,tabId,async()=>{
        // A bounded read-only recheck must not leave late state writes if
        // Chrome's tabs.get or storage API stalls.
        const latest=await read(),binding=latest.owned[tabId];
        if(latest.selected[owner]!==tabId||binding?.owner!==owner||binding.humanGated)
          throw Error("SCREENSHOT_TAB_CHANGED");
        const checked=await chrome.tabs.get(tabId);
        if(checked.url!==tab.url||checked.incognito||!urlOrigin(checked.url)||
           (binding.adopted&&urlOrigin(checked.url)!==binding.origin)||
           (binding.popup&&(urlOrigin(checked.url)!==binding.origin||authPopupUrl(checked.url))))
          throw Error("SCREENSHOT_TAB_CHANGED");
      });
    }
    if(op==="focus_login"){
      await chrome.tabs.update(tabId,{active:true});
      if(Number.isInteger(tab.windowId))await chrome.windows.update(tab.windowId,{focused:true});
      return {pageId:tabId,waitingForHumanLogin:true};
    }
    if(op==="close_tab"){
      // close_tab on an adopted human tab means releasing Agent access;
      // never close a tab that the human had opened before adoption.
      const binding=state.owned[tabId];
      const adopted=!!(binding?.adopted||binding?.humanGated);
      if(!adopted)await chrome.tabs.remove(tabId);
      delete state.owned[tabId];
      restoreSelection(state,owner,tabId,binding);
      await save(state);
      await downloads.forgetTab(tabId);
      return {pageId:tabId,closed:!adopted,released:true,tabPreserved:adopted};
    }
    throw Error("NATIVE_ACTION_NOT_ALLOWED");
  }
  async function tabRemoved(tabId){
    await downloads.forgetTab(tabId);
    const state=await read();
    if(!state.owned[tabId])return;
    const binding=state.owned[tabId],owner=binding.owner;
    delete state.owned[tabId];
    restoreSelection(state,owner,tabId,binding);
    await save(state);
  }
  return {run,tabRemoved,downloadCreated:downloads.onChromeDownloadCreated,
    downloadChanged:downloads.onChromeDownloadChanged};
}
