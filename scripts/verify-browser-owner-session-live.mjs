// Real Chromium/MV3 and both MCP protocol eras, using an isolated browser profile.
// The test-only relay connects the actual Native Messaging broker to the actual
// Chrome executor; it never accesses the installed browser or its credentials.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { startOwlMcpHttpServer } from "../mcp/http-server.mjs";
import { startNativeMessagingBroker } from "../connection-host/native-messaging-broker.mjs";
import { createNativeChromeBridge } from "../connection-host/native-user-chrome-bridge.mjs";

const require=createRequire(import.meta.url);
let chromium;
for(const module of [process.env.OWL_PLAYWRIGHT_MODULE,"playwright",path.join(os.homedir(),"node_modules","playwright"),"playwright-core"].filter(Boolean)){
  try{({chromium}=require(module));if(chromium)break;}catch{}
}
if(!chromium)throw Error("PLAYWRIGHT_MODULE_REQUIRED");
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"owl-browser-owner-live-"));
const extension=path.join(tmp,"extension");
let context,host,broker,site,pump,stopping=false;
const events=[],credentials=[];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const decode=result=>{
  assert.notEqual(result.isError,true,result.content?.find(x=>x.type==="text")?.text);
  return JSON.parse(result.content.find(x=>x.type==="text").text);
};
async function session(modern,run){
  const client=modern?new ModernClient({name:"owner-live-modern",version:"1"},{versionNegotiation:{mode:{pin:"2026-07-28"}}}):new LegacyClient({name:"owner-live-legacy",version:"1"});
  const Transport=modern?ModernTransport:LegacyTransport;
  const transport=new Transport(new URL(host.url));
  await client.connect(transport);
  try{return await run((name,args={})=>client.callTool({name,arguments:args}));}
  finally{if(modern)await client.close();else await transport.close();}
}
try{
  await fs.cp(path.join(root,"chrome-agent-native"),extension,{recursive:true});
  await fs.writeFile(path.join(extension,"service-worker.mjs"),`
import {createNativeAgentExecutor} from "./agent-executor.mjs";
const executor=createNativeAgentExecutor(chrome,chrome.storage.session);
let serial=Promise.resolve();
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg?.type!=="owl_isolated_test")return false;
  serial=serial.then(async()=>{
    try{reply({ok:true,result:await executor.run(msg.request)});}
    catch(error){reply({ok:false,error:String(error?.message||error)});}
  }).catch(()=>{});
  return true;
});
chrome.tabs.onRemoved.addListener(id=>{serial=serial.then(()=>executor.tabRemoved(id)).catch(()=>{});});
`);
  site=http.createServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
    res.end(req.url==="/private"?"<!doctype html><title>Unowned human tab</title>":"<!doctype html><title>OWL owner fixture</title><label for=note>Test note</label><input id=note aria-label=\"Test note\"><button type=button id=show>Show result</button><p id=receipt>waiting</p><script>document.getElementById('show').onclick=()=>document.getElementById('receipt').textContent=document.getElementById('note').value;</script>");
  });
  await new Promise(resolve=>site.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+site.address().port+"/fixture";
  context=await chromium.launchPersistentContext(path.join(tmp,"profile"),{
    headless:process.env.OWL_HEADLESS!=="0",channel:"chromium",viewport:{width:1100,height:850},
    ...(process.env.OWL_CHROMIUM_EXECUTABLE?{executablePath:process.env.OWL_CHROMIUM_EXECUTABLE}:{}),
    args:["--disable-extensions-except="+extension,"--load-extension="+extension],timeout:20000
  });
  const sw=context.serviceWorkers()[0]??await context.waitForEvent("serviceworker",{timeout:15000});
  const api=await context.newPage();await api.goto("chrome-extension://"+new URL(sw.url()).host+"/popup.html");
  const human=await context.newPage();await human.goto(url);
  const privatePage=await context.newPage();await privatePage.goto(url.replace("/fixture","/private"));
  await privatePage.bringToFront();
  const configPath=path.join(tmp,"broker.json");
  broker=await startNativeMessagingBroker({port:0,configPath,deadlineMs:15000});
  const config=JSON.parse(await fs.readFile(configPath,"utf8"));
  const post=async(op,body={})=>{
    const response=await fetch("http://127.0.0.1:"+config.port+"/v1/native/"+op,{
      method:"POST",headers:{authorization:"Bearer "+config.token,"content-type":"application/json"},
      body:JSON.stringify(body)
    });
    if(!response.ok)throw Error("TEST_RELAY_"+response.status);
    return response.json();
  };
  pump=(async()=>{
    while(!stopping){
      const {request}=await post("poll");
      if(!request){await sleep(30);continue;}
      await post("ack",{id:request.id});
      const response=await api.evaluate(request=>chrome.runtime.sendMessage({type:"owl_isolated_test",request}),request);
      await post("result",{id:request.id,...response});
    }
  })();
  // Never leave an unhandled relay rejection; propagate it through cleanup.
  pump.catch(()=>{});
  for(let i=0;i<100&&!broker.status().connected;i++)await sleep(30);
  assert.equal(broker.status().connected,true);
  const keyFile=path.join(tmp,"browser-session.key");
  const start=()=>startOwlMcpHttpServer({port:0,browserSessionKeyFile:keyFile,userChromeBridge:createNativeChromeBridge({broker}),onEvent:(level,message,meta)=>events.push({level,message,meta})});
  host=await start();
  let a,b,tabA,tabB;
  await session(false,async(call)=>{
    a=decode(await call("browser_agent_status")).browser_session_token;
    credentials.push(a);
    const token={browser_session_token:a};
    assert.deepEqual(decode(await call("browser_agent_tabs",token)).tabs,[]);
    const opened=decode(await call("browser_agent_open",{...token,url}));
    assert.equal(opened.adoptedHumanTab,true);
    tabA=opened.pageId;
    assert.equal(decode(await call("browser_agent_use_tab",{...token,page_id:tabA})).selected,true);
    let snap=decode(await call("browser_agent_snapshot",token)).snapshot;
    assert.equal(snap.url,url);
    const note=snap.controls.find(x=>x.label==="Test note");
    assert.ok(note,"fixture input observed");
    decode(await call("browser_agent_fill",{...token,uid:note.uid,value:"owner-A"}));
    snap=decode(await call("browser_agent_snapshot",token)).snapshot;
    const button=snap.controls.find(x=>x.label==="Show result");
    assert.ok(button,"fixture button observed");
    assert.equal(decode(await call("browser_agent_click",{...token,uid:button.uid})).clicked,true);
    await human.locator("#receipt").filter({hasText:"owner-A"}).waitFor({timeout:5000});
    const screenshot=await call("browser_agent_screenshot",token);
    assert.notEqual(screenshot.isError,true);
    assert.ok(screenshot.content.some(x=>x.type==="image"&&x.mimeType==="image/jpeg"&&x.data.length>100));
  });
  await session(true,async(call)=>{
    b=decode(await call("browser_agent_status")).browser_session_token;
    credentials.push(b);
    assert.notEqual(a,b);
    const token={browser_session_token:b};
    assert.deepEqual(decode(await call("browser_agent_tabs",token)).tabs,[]);
    const foreign=await call("browser_agent_use_tab",{...token,page_id:tabA});
    assert.equal(foreign.isError,true);
    assert.equal(JSON.parse(foreign.content[0].text).code,"AGENT_TAB_NOT_OWNED");
    const opened=decode(await call("browser_agent_open",{...token,url}));
    tabB=opened.pageId;
    assert.notEqual(tabB,tabA);
    assert.equal(opened.tabCreated,true);
    assert.equal(decode(await call("browser_agent_tabs",{browser_session_token:a})).tabs[0].pageId,tabA);
  });
  await host.close();host=await start();
  await session(true,async(call)=>{
    const token={browser_session_token:a};
    assert.equal(decode(await call("browser_agent_status",token)).ownerIdentity.available,true);
    assert.equal(decode(await call("browser_agent_tabs",token)).tabs[0].pageId,tabA);
    assert.equal(decode(await call("browser_agent_snapshot",token)).snapshot.url,url);
    assert.equal(decode(await call("browser_agent_close_tab",{...token,page_id:tabA})).tabPreserved,true);
    assert.equal(human.isClosed(),false);
    assert.equal(decode(await call("browser_agent_close_tab",{browser_session_token:b,page_id:tabB})).closed,true);
    assert.equal(privatePage.isClosed(),false);
  });
  const interactions=events.filter(e=>e.meta?.eventKind==="mcp_interaction");
  const requests=interactions.filter(e=>e.meta.phase==="request");
  const responses=interactions.filter(e=>e.meta.phase==="response");
  assert.equal(requests.length,responses.length);
  for(const response of responses)assert.ok(requests.some(x=>x.meta.interactionId===response.meta.interactionId));
  for(const credential of credentials)assert.ok(!JSON.stringify(events).includes(credential));
  console.log(JSON.stringify({ok:true,platform:process.platform,architecture:process.arch,protocols:["legacy","2026-07-28"],realChromium:true,realNativeBroker:true,testOnlyRelay:true,adoptedExistingTab:true,fillAndClickVerified:true,screenshotVerified:true,crossAgentDenied:true,hostRestartRecovered:true,adoptedTabPreserved:true,unownedTabPreserved:true,pairedInteractions:responses.length}));
}finally{
  await host?.close().catch(()=>{});
  stopping=true;
  await pump?.catch(()=>{});
  await broker?.close().catch(()=>{});
  await context?.close().catch(()=>{});
  if(site)await new Promise(resolve=>site.close(resolve));
  await fs.rm(tmp,{recursive:true,force:true});
}
