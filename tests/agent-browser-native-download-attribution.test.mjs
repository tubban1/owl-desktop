import {describe,it,expect} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createAgentDownloadWorkflow} from "../chrome-agent-native/download-workflow.mjs";
import {createNativeAgentExecutor} from "../chrome-agent-native/agent-executor.mjs";
import {createNativeChromeBridge} from "../connection-host/native-user-chrome-bridge.mjs";
import {createAgentUploadBroker} from "../connection-host/agent-upload-broker.mjs";

function harness({now=()=>Date.now(),delayedDownloadMs=0}={}){
  const state={};
  const items=[];
  const eventHandlers=new Set();
  const store={
    get:async key=>({[key]:state[key]}),
    set:async next=>Object.assign(state,next)
  };
  const chrome={
    storage:{session:store},
    tabs:{
      query:async()=>[],
      create:async args=>({id:73,url:args.url,active:false,windowId:1}),
      get:async()=>({id:73,url:"https://chatgpt.com/c/test",active:false,windowId:1}),
      remove:async()=>{}
    },
    scripting:{
      executeScript:async ({func})=>{
        if(func.name==="locateVirtualCursorTarget")
          return [{result:{valid:true,x:60,y:120,
            downloadIntent:delayedDownloadMs>0}}];
        if(func.name==="showVirtualCursor")return [{result:{shown:true}}];
        return [{result:{}}];
      }
    },
    debugger:{
      onEvent:{
        addListener:fn=>eventHandlers.add(fn),
        removeListener:fn=>eventHandlers.delete(fn)
      },
      attach:async()=>{},detach:async()=>{},
      sendCommand:async(_tab,method,args)=>{
        if(method==="Input.dispatchMouseEvent"&&args.type==="mouseReleased"){
          const fire=()=>{for(const fn of eventHandlers)
            fn({tabId:73},"Page.downloadWillBegin",{
              url:"https://cdn.example.net/files/report-123.zip",
              suggestedFilename:"Report 2026.zip"
            });};
          if(delayedDownloadMs>0)setTimeout(fire,delayedDownloadMs);
          else fire();
        }
      }
    },
    downloads:{
      search:async query=>{
        if(query.id!==undefined)return items.filter(x=>x.id===query.id);
        return [...items];
      },
      cancel:async id=>{
        const item=items.find(x=>x.id===id);
        if(item)item.state="interrupted";
      }
    }
  };
  const add=(id,{url="https://cdn.example.net/files/report-123.zip",
    filename="/tmp/Report 2026.zip",state="in_progress",exists=false,
    startTime=new Date(now()).toISOString(),...other}={})=>{
    const item={id,url,filename,state,exists,startTime,incognito:false,
      totalBytes:2048,bytesReceived:state==="complete"?2048:20,danger:"safe",...other};
    items.push(item);
    return item;
  };
  return {chrome,store,items,add};
}

describe("Issue #126 native download attribution",()=>{
  it("does not attribute arbitrary Chrome downloads, even from the same website",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    const unrelated=f.add(1,{url:"https://chatgpt.com/download/export.zip",filename:"/tmp/export.zip"});
    await workflow.onChromeDownloadCreated(unrelated);
    expect((await workflow.list("agent-one")).downloads).toEqual([]);
    await expect(workflow.state("agent-one",1)).rejects.toThrow("DOWNLOAD_NOT_OWNED_OR_EXPIRED");
  });

  it("correlates a trusted-click CDN redirect after onCreated and hides unrelated downloads",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    const sameWindowUnrelated=f.add(3,{url:"https://unrelated.example/download.zip"});
    const own=f.add(4);
    await workflow.onChromeDownloadCreated(own); // Chrome event before tab-scoped CDP event
    await workflow.noteTrustedPageDownload("owner-a",73,"https://chatgpt.com",{
      url:own.url,suggestedFilename:"Report 2026.zip"
    });
    await workflow.onChromeDownloadCreated(sameWindowUnrelated);
    const list=await workflow.list("owner-a");
    expect(list.downloads.map(x=>x.download_id)).toEqual([4]);
    expect(list.downloads[0]).toMatchObject({
      filename:"Report 2026.zip",source_origin:"https://chatgpt.com",
      state:"in_progress",completed:false,file_exists:false,
      verified_on_disk:false,attribution:"trusted_tab_download"
    });
    expect(list.downloads[0]).not.toHaveProperty("localPath");
    expect((await workflow.list("owner-b")).downloads).toEqual([]);
    await expect(workflow.state("owner-b",4)).rejects.toThrow("DOWNLOAD_NOT_OWNED_OR_EXPIRED");
    own.state="complete";own.exists=true;own.bytesReceived=2048;
    expect(await workflow.state("owner-a",4)).toMatchObject({
      completed:true,verified_on_disk:true,bytes_received:2048
    });
    expect((await workflow.state("owner-a",4,{includePath:true})).localPath)
      .toBe("/tmp/Report 2026.zip");
  });

  it("correlates native onCreated AFTER the Page event and reports interrupted downloads",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    await workflow.noteTrustedPageDownload("owner-a",73,"https://chatgpt.com",{
      url:"https://cdn.example.net/files/report-123.zip",
      suggestedFilename:"Report 2026.zip"
    });
    expect((await workflow.list("owner-a")).downloads).toEqual([]);
    const item=f.add(9,{state:"interrupted",exists:false,error:"NETWORK_FAILED"});
    await workflow.onChromeDownloadCreated(item);
    expect((await workflow.state("owner-a",9))).toMatchObject({
      filename:"Report 2026.zip",state:"interrupted",error:"NETWORK_FAILED",
      completed:false,verified_on_disk:false
    });
  });

  it("attributes a blob: download emitted by an Agent-owned Chrome tab, not by URL origin guessing",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    const item=f.add(10,{url:"blob:https://chatgpt.com/uuid",filename:"/tmp/export.zip"});
    await workflow.noteTrustedPageDownload("owner-a",73,"https://chatgpt.com",{
      url:item.url,suggestedFilename:"export.zip"
    });
    expect((await workflow.list("owner-a")).downloads[0].download_id).toBe(10);
    expect((await workflow.list("owner-b")).downloads).toHaveLength(0);
  });

  it("refuses ambiguous same-file downloads rather than guessing which was clicked",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    f.add(11);f.add(12);
    await workflow.noteTrustedPageDownload("owner-a",73,"https://chatgpt.com",{
      url:"https://cdn.example.net/files/report-123.zip",suggestedFilename:"Report 2026.zip"
    });
    expect((await workflow.list("owner-a")).downloads).toEqual([]);
  });

  it("does not treat a completed but absent, dangerous, or interrupted file as verified",async()=>{
    const f=harness(),workflow=createAgentDownloadWorkflow(f.chrome,f.store);
    const item=f.add(20,{state:"complete",exists:false});
    await workflow.noteTrustedPageDownload("owner-a",73,"https://chatgpt.com",{
      url:item.url,suggestedFilename:"Report 2026.zip"
    });
    expect((await workflow.state("owner-a",20)).completed).toBe(true);
    expect((await workflow.state("owner-a",20)).verified_on_disk).toBe(false);
    await expect(workflow.state("owner-a",20,{includePath:true}))
      .rejects.toThrow("DOWNLOAD_NOT_VERIFIED_ON_DISK");
    item.exists=true;item.danger="dangerous";
    expect((await workflow.state("owner-a",20)).verified_on_disk).toBe(false);
    item.danger="safe";item.state="interrupted";
    await workflow.onChromeDownloadChanged({id:20,error:{current:"NETWORK_FAILED"}});
    expect((await workflow.state("owner-a",20))).toMatchObject({
      completed:false,error:"NETWORK_FAILED",verified_on_disk:false
    });
  });

  it("observes a delayed app-generated ZIP after the trusted Download button click",async()=>{
    const f=harness({delayedDownloadMs:350}),item=f.add(68);
    const executor=createNativeAgentExecutor(f.chrome,f.store);
    await executor.run({owner:"owner-a",op:"open",args:{url:"https://chatgpt.com/c/test"}});
    await executor.run({owner:"owner-a",op:"cursor_click",args:{uid:"owl-agent-1"}});
    await executor.downloadCreated(item);
    const result=(await executor.run({owner:"owner-a",op:"download_list"})).downloads;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({download_id:68,filename:"Report 2026.zip",
      source_origin:"https://chatgpt.com"});
  });

  it("captures download from the actual tab-scoped trusted cursor click, then authorizes local handoff",async()=>{
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"owl-issue126-"));
    const approved=path.join(base,"approved"),stage=path.join(base,"stage");
    fs.mkdirSync(approved);
    const file=path.join(approved,"Report 2026.zip");
    fs.writeFileSync(file,"example archive content for local security receipt");
    const f=harness();
    const item=f.add(50,{filename:file});
    const executor=createNativeAgentExecutor(f.chrome,f.store);
    const upload=createAgentUploadBroker({allowedRoots:[approved],tempRoot:stage});
    const bridge=createNativeChromeBridge({broker:{
      status:()=>({connected:true}),
      request:async(owner,op,args)=>{
        if(op==="file_inputs")
          return {pageId:73,origin:"https://www.figma.com",
            inputs:[{uid:"owl-file-0",accept:".zip",multiple:false,disabled:false}]};
        return executor.run({owner,op,args});
      }
    },uploadBroker:upload});
    try{
      await executor.run({owner:"owner-a",op:"open",args:{url:"https://chatgpt.com/c/test"}});
      const click=await executor.run({owner:"owner-a",op:"cursor_click",
        args:{uid:"owl-agent-1"}});
      expect(click).toMatchObject({clicked:true,tabLocal:true,foregroundUnchanged:true});
      await executor.downloadCreated(item);
      const before=await executor.run({owner:"owner-a",op:"download_list"});
      expect(before.downloads).toHaveLength(1);
      expect(before.downloads[0].verified_on_disk).toBe(false);
      await expect(bridge.prepareDownload("owner-a",50))
        .rejects.toThrow("DOWNLOAD_NOT_COMPLETE");
      item.state="complete";item.exists=true;item.bytesReceived=2048;
      await executor.run({owner:"owner-a",op:"close_tab",args:{pageId:73}});
      // Workstream download provenance survives tab close, not just click.
      expect((await executor.run({owner:"owner-a",op:"download_list"})).downloads)
        .toHaveLength(1);
      const receipt=await bridge.prepareDownload("owner-a",50);
      expect(receipt).toMatchObject({filename:"Report 2026.zip",
        destination_origin:"https://www.figma.com"});
      expect(receipt).not.toHaveProperty("localPath");
      const resolved=await upload.resolve({owner:"owner-a",
        ticketIds:[receipt.file_ticket],origin:"https://www.figma.com"});
      expect(fs.readFileSync(resolved[0].stagedPath,"utf8"))
        .toBe("example archive content for local security receipt");
      await expect(upload.resolve({owner:"owner-b",
        ticketIds:[receipt.file_ticket],origin:"https://www.figma.com"}))
        .rejects.toThrow("UPLOAD_TICKET_NOT_AUTHORIZED");
    }finally{
      await upload.close();
      fs.rmSync(base,{recursive:true,force:true});
    }
  });
});
