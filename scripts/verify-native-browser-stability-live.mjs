// Real Chromium/MV3 isolated profile, local non-consequential fixtures.
// No production Chrome profile or external account mutation.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const require=createRequire(import.meta.url);
let chromium;
try{({chromium}=require(process.env.OWL_PLAYWRIGHT_MODULE||"playwright"));}
catch{({chromium}=require(path.join(os.homedir(),"node_modules","playwright")));}
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"owl-browser-stability-"));
const ext=path.join(tmp,"extension");
await fs.cp(path.join(root,"chrome-agent-native"),ext,{recursive:true});
await fs.writeFile(path.join(ext,"service-worker.mjs"),`
import {createNativeAgentExecutor} from "./agent-executor.mjs";
let resizeNextAttach=false;
const testChrome=Object.create(chrome);
Object.defineProperty(testChrome,"debugger",{value:new Proxy(chrome.debugger,{
  get(target,prop){
    if(prop==="attach")return async(...args)=>{
      await target.attach(...args);
      if(resizeNextAttach){
        resizeNextAttach=false;
        const sizes=await chrome.scripting.executeScript({target:{tabId:args[0].tabId},
          func:()=>({width:innerWidth,height:innerHeight})});
        const {width,height}=sizes[0].result;
        // Test-only deterministic browser layout change, not an OWL action.
        await target.sendCommand(args[0],"Emulation.setDeviceMetricsOverride",
          {width,height:height-52,deviceScaleFactor:1,mobile:false});
        for(let i=0;i<12;i++){
          const measured=await chrome.scripting.executeScript({target:{tabId:args[0].tabId},func:()=>innerHeight});
          if(measured[0].result===height-52)return;
          await new Promise(r=>setTimeout(r,50));
        }
        throw Error("TEST_VIEWPORT_CHANGE_NOT_OBSERVED");
      }
    };
    const value=target[prop];return typeof value==="function"?value.bind(target):value;
  }
})});
const executor=createNativeAgentExecutor(testChrome,chrome.storage.session);
const diagnostic=[];
chrome.debugger.onEvent.addListener((source,method,params)=>{
  if(method==="Page.windowOpen")diagnostic.push({tabId:source.tabId,method,params});
});
let serial=Promise.resolve();
chrome.runtime.onMessage.addListener((msg,sender,send)=>{
  if(msg?.type==="owl_resize_next_attach"){resizeNextAttach=true;send({ok:true});return;}
  if(msg?.type==="owl_isolated_diagnostic"){
    chrome.tabs.query({}).then(tabs=>send({tabs:tabs.map(t=>({id:t.id,url:t.url,pendingUrl:t.pendingUrl,
      openerTabId:t.openerTabId,active:t.active,windowId:t.windowId})),diagnostic}));
    return true;
  }
  if(msg?.type!=="owl_isolated_test")return false;
  serial=serial.then(async()=>{
    try{send({ok:true,result:await executor.run(msg)});}
    catch(e){send({ok:false,error:String(e?.message||e)});}
  }).catch(()=>{});
  return true;
});
chrome.tabs.onRemoved.addListener(id=>{serial=serial.then(()=>executor.tabRemoved(id)).catch(()=>{});});
chrome.downloads.onCreated.addListener(item=>executor.downloadCreated(item).catch(()=>{}));
chrome.downloads.onChanged.addListener(change=>executor.downloadChanged(change).catch(()=>{}));
`);
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve("http://127.0.0.1:"+server.address().port)));
let context,site,auth;
try{
  auth=http.createServer((req,res)=>{res.end("<!doctype html><title>Mock authorization</title><button>Authorize</button>");});
  const authOrigin=await listen(auth);
  site=http.createServer((req,res)=>{
    res.setHeader("Content-Type","text/html");
    if(req.url.startsWith("/child")){res.end("<!doctype html><title>Child</title><p>child fixture</p>");return;}
    if(req.url==="/human"){res.end("<!doctype html><title>Human fixture</title>");return;}
    res.end(`<!doctype html><meta charset=utf-8><title>Stability fixture</title>
    <style>body{margin:0;height:100vh;overflow:auto}
    button{height:36px}
    #edge{position:fixed;bottom:24px;left:25px;width:190px}
    #moving{position:absolute;top:140px;left:40px;width:180px}
    #covered{position:absolute;top:210px;left:40px;width:200px}
    #centerCover{position:absolute;top:210px;left:123px;width:35px;height:36px;z-index:9;background:#ddd}
    #blocked{position:absolute;top:280px;left:40px;width:200px}
    #allCover{position:absolute;top:276px;left:36px;width:208px;height:46px;z-index:10;background:#ddd}
    #panel{position:absolute;top:350px;left:40px} [hidden]{display:none!important}
    #menu{position:absolute;top:60px;left:0;background:#fff;border:1px solid #333;z-index:20}
    [role=option]{padding:8px;cursor:pointer}</style>
    <button type=button id=edge>Edge control</button>
    <button type=button id=moving>Moving control</button>
    <button type=button id=covered>Partial cover</button><div id=centerCover></div>
    <button type=button id=blocked>Fully covered</button><div id=allCover></div>
    <section id=panel>
      <button type=button id=replace>Replace target</button>
      <button type=button id=child>Open details</button>
      <button type=button id=external>Open connection</button>
      <select id=native aria-label="Native choices"><option value="">Choose</option></select>
      <button type=button id=combo role=combobox aria-haspopup=listbox aria-controls=menu aria-expanded=false>Choose color</button>
      <div id=menu role=listbox hidden></div>
      <p id=receipt></p>
    </section>
    <script>
    window.counts={};window.trusted={};
    for(const id of ["edge","moving","covered","blocked","replace","child","external"]){
      document.getElementById(id).addEventListener("click",e=>{
        counts[id]=(counts[id]||0)+1;trusted[id]=e.isTrusted;
      });
    }
    const moving=document.getElementById("moving"),child=document.getElementById("child"),
      externalButton=document.getElementById("external"),combo=document.getElementById("combo"),
      menu=document.getElementById("menu"),native=document.getElementById("native");
    let moved=false;moving.addEventListener("mouseover",()=>{if(!moved){moved=true;moving.style.left="110px";}});
    child.onclick=null;child.addEventListener("click",()=>window.open("/child","_blank","popup,width=420,height=320"));
    externalButton.addEventListener("click",()=>window.open("${authOrigin}/oauth/authorize?client_id=test&response_type=code","_blank","popup,width=420,height=320"));
    combo.addEventListener("click",()=>{
      combo.setAttribute("aria-expanded","true");menu.hidden=false;
      setTimeout(()=>{menu.innerHTML='<div role="option" aria-selected="false">Blue</div><div role="option" aria-selected="false">Green</div>';
      for(const opt of menu.children)opt.addEventListener("click",e=>{
        counts.combo=(counts.combo||0)+1;trusted.combo=e.isTrusted;
        opt.setAttribute("aria-selected","true");combo.textContent=opt.textContent;
        combo.setAttribute("aria-expanded","false");menu.hidden=true;
      });},250);
    });
    native.addEventListener("change",()=>counts.native=(counts.native||0)+1);
    window.addNative=()=>setTimeout(()=>{const opt=document.createElement("option");opt.value="b";opt.textContent="Bravo";native.append(opt);},250);
    </script>`);
  });
  const origin=await listen(site);
  context=await chromium.launchPersistentContext(path.join(tmp,"profile"),{
    headless:process.env.OWL_HEADLESS==="1",channel:"chromium",viewport:null,
    ignoreDefaultArgs:["--enable-automation","--disable-infobars"],
    args:["--disable-extensions-except="+ext,"--load-extension="+ext,"--window-size=1100,850"],
    timeout:20000
  });
  let sw=context.serviceWorkers()[0];if(!sw)sw=await context.waitForEvent("serviceworker",{timeout:15000});

  const apiPage=await context.newPage();
  await apiPage.goto("chrome-extension://"+new URL(sw.url()).host+"/popup.html");
  const human=await context.newPage();await human.goto(origin+"/human");await human.bringToFront();
  const call=async(owner,op,args={})=>{
    const v=await apiPage.evaluate(({owner,op,args})=>chrome.runtime.sendMessage({type:"owl_isolated_test",owner,op,args}),{owner,op,args});
    if(!v?.ok)throw Error(v?.error||"NO_RESULT");
    return v.result;
  };
  const owner="stable-fixture-A",other="stable-fixture-B";
  const open=await call(owner,"open",{url:origin+"/fixture"});
  const page=context.pages().find(p=>p.url()===origin+"/fixture")||
    await context.waitForEvent("page",{predicate:p=>p.url()===origin+"/fixture",timeout:10000});
  await page.locator("#edge").waitFor();await human.bringToFront();
  const uid=async label=>{
    const snap=await call(owner,"snapshot");
    const found=snap.snapshot.controls.find(x=>x.label===label);
    assert.ok(found,"observed "+label);return found.uid;
  };
  const click=async label=>call(owner,"click",{uid:await uid(label)});
  const outcomes={};
  const edge=await click("Edge control");
  assert.equal(edge.clicked,true);assert.equal(edge.clickEvidence,"trusted_dom_click");
  assert.equal(await page.evaluate(()=>counts.edge),1);
  outcomes.edge=edge.layout;console.log("EDGE_LAYOUT",JSON.stringify(edge.layout));
  if(process.env.OWL_HEADLESS!=="1"){
    const sizeBefore=await page.evaluate(()=>({scrollW:document.documentElement.scrollWidth,
      width:innerWidth}));
    await apiPage.evaluate(()=>chrome.runtime.sendMessage({type:"owl_resize_next_attach"}));
    const resized=await click("Edge control");
    assert.equal(resized.clickEvidence,"trusted_dom_click");
    assert.equal(await page.evaluate(()=>counts.edge),2);
    assert.ok(resized.layout.beforeViewport.height>resized.layout.afterViewport.height,
      "real native window resize must change the measured viewport");
    assert.ok(resized.layout.beforePoint.y>resized.layout.afterPoint.y);
    const sizeAfter=await page.evaluate(()=>({scrollW:document.documentElement.scrollWidth,
      width:innerWidth}));
    assert.equal(sizeBefore.scrollW,sizeBefore.width);
    assert.equal(sizeAfter.scrollW,sizeAfter.width,"cursor overlay must not add horizontal scroll");
    outcomes.viewportResize=resized.layout;
    console.log("VIEWPORT_RESIZE",JSON.stringify(resized.layout));
  }
  const moving=await click("Moving control");
  assert.equal(moving.clicked,true);assert.equal(await page.evaluate(()=>counts.moving),1);
  assert.ok(moving.layout.preDispatchRetries>=1||moving.layout.afterPoint.x>moving.layout.beforePoint.x,
    "target remeasured after movement");
  outcomes.moving=moving.layout;console.log("MOVING_LAYOUT",JSON.stringify(moving.layout));
  const covered=await click("Partial cover");assert.equal(covered.clicked,true);
  assert.equal(await page.evaluate(()=>counts.covered),1);outcomes.covered=covered.layout;
  const blockedUid=await uid("Fully covered");
  await assert.rejects(call(owner,"click",{uid:blockedUid}),/CURSOR_TARGET_OCCLUDED/);
  assert.equal(await page.evaluate(()=>counts.blocked||0),0);
  const replacedUid=await uid("Replace target");
  await page.evaluate(()=>{const e=document.getElementById("replace");e.replaceWith(e.cloneNode(true));});
  await assert.rejects(call(owner,"click",{uid:replacedUid}),/AGENT_SNAPSHOT_STALE/);
  await assert.rejects(call(other,"use",{pageId:open.pageId}),/AGENT_TAB_NOT_OWNED/);
  const nativeUid=await uid("Native choices");await page.evaluate(()=>addNative());
  const native=await call(owner,"select_option",{uid:nativeUid,value:"Bravo"});
  assert.equal(native.selected,true);
  const repeat=await call(owner,"select_option",{uid:nativeUid,value:"Bravo"});
  assert.equal(repeat.alreadySelected,true);assert.equal(await page.evaluate(()=>counts.native),1);
  const custom=await call(owner,"select_option",{uid:await uid("Choose color"),value:"Blue"});
  assert.equal(custom.selected,true);assert.equal(await page.evaluate(()=>counts.combo),1);
  assert.equal(await page.evaluate(()=>trusted.combo),true);
  outcomes.select={native:native.selected,repeatNoChange:repeat.alreadySelected,custom:custom.selected};
  console.log("SELECT",JSON.stringify(outcomes.select));
  await human.bringToFront();
  const child=await click("Open details");console.log("SAME_ORIGIN_POPUP",JSON.stringify(child.childTabs));
  if(child.childTabs.length!==1)
    console.log("POPUP_DIAGNOSTIC",JSON.stringify(await apiPage.evaluate(()=>chrome.runtime.sendMessage({type:"owl_isolated_diagnostic"}))));
  assert.equal(child.childTabs.length,1,"trusted same-origin child must be attributed");
  const childId=child.childTabs[0].pageId;
  assert.equal(child.childTabs[0].requiresHumanAuthorization,false);
  await assert.rejects(call(other,"use",{pageId:childId}),/AGENT_TAB_NOT_OWNED/);
  await call(owner,"use",{pageId:childId});await call(owner,"close_tab",{pageId:childId});
  assert.equal((await call(owner,"tabs")).tabs.find(x=>x.selected).pageId,open.pageId);
  await human.bringToFront();
  const popup=await click("Open connection");console.log("AUTH_POPUP",JSON.stringify(popup.childTabs));
  assert.equal(popup.childTabs.length,1,"trusted cross-origin popup must be discovered");
  const popupId=popup.childTabs[0].pageId;
  assert.equal(popup.childTabs[0].requiresHumanAuthorization,true);
  await call(owner,"use",{pageId:popupId});
  await assert.rejects(call(owner,"snapshot"),/AGENT_POPUP_HUMAN_AUTHORIZATION_REQUIRED/);
  const entry=(await call(owner,"tabs")).tabs.find(t=>t.pageId===popupId);
  assert.equal(entry.url,authOrigin,"authorization query not exposed");
  await call(owner,"close_tab",{pageId:popupId});
  assert.equal((await call(owner,"tabs")).tabs.find(x=>x.selected).pageId,open.pageId);
  outcomes.popup={sameOriginOwned:true,crossOriginHumanGated:true,parentRestored:true};
  outcomes.blocked=true;outcomes.staleIdentityRejected=true;outcomes.otherOwnerRejected=true;
  console.log(JSON.stringify({status:"PASS",platform:process.platform,headless:process.env.OWL_HEADLESS==="1",outcomes},null,2));
}finally{
  await context?.close().catch(()=>{});
  await Promise.all([site,auth].filter(Boolean).map(s=>new Promise(resolve=>s.close(resolve))));
  await fs.rm(tmp,{recursive:true,force:true}).catch(()=>{});
}
