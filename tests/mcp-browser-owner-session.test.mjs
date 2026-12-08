import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { startOwlMcpHttpServer } from "../mcp/http-server.mjs";
import { PlannerContinuationStore } from "../electron/services/planner-continuation-store.mjs";
import { createBrowserSessionAuthority } from "../mcp/browser-owner-session.mjs";

const parse = result => JSON.parse(result.content[0].text);
const withClient = async (host, modern, run, headers={}) => {
  const client = modern ? new ModernClient({name:"browser-owner-modern",version:"1"},{versionNegotiation:{mode:{pin:"2026-07-28"}}}) : new LegacyClient({name:"browser-owner-legacy",version:"1"});
  const Transport = modern ? ModernTransport : LegacyTransport;
  const transport = new Transport(new URL(host.url), {requestInit:{headers}});
  await client.connect(transport);
  try { return await run(async (name,args={})=>client.callTool({name,arguments:args})); }
  finally { if (modern) await client.close(); else await transport.close(); }
};

describe("native browser identity without transport identity",()=>{
  for(const modern of [false,true]) it((modern?"modern":"legacy")+" isolates tokens and resumes after host restart",async()=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"owl-browser-owner-"));
    const events=[], tabs=new Map();
    let selectedId=0,host;
    const bridge={
      status:()=>({connected:true}),
      open:async(owner,url)=>{const pageId=++selectedId;tabs.set(pageId,{owner,pageId,url});return {pageId};},
      tabs:async(owner)=>({tabs:[...tabs.values()].filter(x=>x.owner===owner).map(({pageId,url})=>({pageId,url}))}),
      use:async(owner,pageId)=>{
        if(tabs.get(pageId)?.owner!==owner)throw Error("AGENT_TAB_NOT_OWNED");
        return {pageId};
      },
      snapshot:async(owner)=>({snapshot:{url:[...tabs.values()].find(x=>x.owner===owner)?.url}}),
      click:async(owner,uid)=>({owner,uid,clicked:true})
    };
    const keyFile=path.join(tmp,"browser-session.key");
    const start=()=>startOwlMcpHttpServer({port:0,browserSessionKeyFile:keyFile,userChromeBridge:bridge,plannerContinuation:new PlannerContinuationStore({file:path.join(tmp,"planner.json")}),onEvent:(level,message,meta)=>events.push({level,message,meta})});
    let a,b,tabA,workstream,workstreamToken,workstreamTab;
    try{
      host=await start();
      await withClient(host,modern,async(call)=>{
        const denied=await call("browser_agent_tabs");
        expect(parse(denied).code).toBe("OWNER_IDENTITY_UNSTABLE");
        const status=parse(await call("browser_agent_status"));
        expect(status.connected).toBe(true);
        expect(status.ownerIdentity.available).toBe(false);
        a=status.browser_session_token;
        expect(a).toMatch(/^v1\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
        const forged=a.slice(0,-1)+(a.endsWith("a")?"b":"a");
        expect(parse(await call("browser_agent_tabs",{browser_session_token:forged})).code).toBe("BROWSER_SESSION_TOKEN_INVALID");
        tabA=parse(await call("browser_agent_open",{url:"http://127.0.0.1:9001/",browser_session_token:a})).pageId;
        expect(tabA).toBe(1);
        expect(parse(await call("browser_agent_tabs",{browser_session_token:a})).tabs).toHaveLength(1);
        expect(parse(await call("browser_agent_reload_extension",{browser_session_token:a,expected_version:"1.2.3"})).code).toBe("BROWSER_GLOBAL_MAINTENANCE_REQUIRES_DESKTOP_OWNER");
        expect(parse(await call("browser_agent_snapshot",{browser_session_token:a})).snapshot.url).toBe("http://127.0.0.1:9001/");
        const opened=parse(await call("workstream_open",{goal:"Browser audit"}));
        workstream=opened.workstreamId;workstreamToken=opened.workstream_token;
        expect(parse(await call("browser_agent_tabs",{workstream_id:workstream})).code).toBe("WORKSTREAM_CAPABILITY_REQUIRED");
        expect(parse(await call("browser_agent_tabs",{workstream_id:workstreamToken})).tabs).toEqual([]);
        expect(parse(await call("browser_agent_use_tab",{workstream_id:workstreamToken,page_id:tabA})).code).toBe("AGENT_TAB_NOT_OWNED");
        expect(parse(await call("workstream_status",{workstream_id:workstream})).code).toBe("WORKSTREAM_CAPABILITY_REQUIRED");
        const bad=workstreamToken.slice(0,-1)+(workstreamToken.endsWith("a")?"b":"a");
        expect(parse(await call("workstream_status",{workstream_id:bad})).code).toBe("WORKSTREAM_CAPABILITY_INVALID");
        workstreamTab=parse(await call("browser_agent_open",{workstream_id:workstreamToken,url:"http://127.0.0.1:9003/"})).pageId;
        expect(parse(await call("browser_agent_status",{workstream_id:workstreamToken})).ownerIdentity).toEqual({available:true,source:"workstream-capability"});
        const invalid=await call("browser_agent_tabs",{workstream_id:"unknown"});
        expect(parse(invalid).code).toBe("WORKSTREAM_NOT_FOUND");
      });
      await withClient(host,modern,async(call)=>{
        b=parse(await call("browser_agent_status")).browser_session_token;
        expect(b).not.toBe(a);
        expect(parse(await call("browser_agent_tabs",{browser_session_token:b})).tabs).toEqual([]);
        const foreign=await call("browser_agent_use_tab",{browser_session_token:b,page_id:tabA});
        expect(parse(foreign).code).toBe("AGENT_TAB_NOT_OWNED");
        const second=parse(await call("browser_open",{browser_session_token:b,url:"http://127.0.0.1:9002/"}));
        expect(second.pageId).toBe(3);
        expect(parse(await call("browser_agent_tabs",{browser_session_token:a})).tabs).toHaveLength(1);
        expect(parse(await call("browser_open",{browser_session_token:b,url:"http://127.0.0.1:9002/",mode:"isolated"})).code).toBe("BROWSER_SESSION_NATIVE_ONLY");
      });
      await host.close(); host=await start();
      await withClient(host,modern,async(call)=>{
        expect(parse(await call("browser_agent_status",{browser_session_token:a})).ownerIdentity).toEqual({available:true,source:"browser-session-token"});
        expect(parse(await call("browser_agent_use_tab",{browser_session_token:a,page_id:tabA})).pageId).toBe(tabA);
        const result=parse(await call("browser_agent_click",{browser_session_token:a,uid:"owl-agent-1"}));
        expect(result.owner).toBe(createBrowserSessionAuthority({keyFile}).resolve(a));
        expect(parse(await call("browser_agent_tabs",{browser_session_token:b})).tabs[0].pageId).toBe(3);
        expect(parse(await call("browser_agent_tabs",{workstream_id:workstreamToken})).tabs[0].pageId).toBe(workstreamTab);
        expect(parse(await call("browser_agent_use_tab",{workstream_id:workstreamToken,page_id:workstreamTab})).pageId).toBe(workstreamTab);
        expect(parse(await call("workstream_status",{workstream_id:workstreamToken})).ownerId).toBe(workstream);
        expect(parse(await call("workstream_open",{goal:"Browser audit",resume_workstream_id:workstream})).code).toBe("WORKSTREAM_CAPABILITY_REQUIRED");
        expect(parse(await call("workstream_open",{goal:"Browser audit",resume_workstream_id:workstreamToken})).workstream_token).toBe(workstreamToken);
        // Browser credentials are not accepted by generic Runtime tools.
        expect((await call("runtime_info",{browser_session_token:a})).isError).toBe(true);
      });
      await withClient(host,modern,async(call)=>{
        const status=parse(await call("browser_agent_status"));
        expect(status.browser_session_token).toBeTruthy();
        expect(status.ownerIdentity.source).toBe("cloud-call");
        expect(parse(await call("browser_agent_tabs")).code).toBe("OWNER_IDENTITY_UNSTABLE");
      },{"x-owl-owner-id":"cloud-call:isolated-call"});
      const interactions=events.filter(x=>x.meta?.eventKind==="mcp_interaction");
      for(const response of interactions.filter(x=>x.meta.phase==="response")){
        expect(interactions.some(x=>x.meta.phase==="request"&&x.meta.interactionId===response.meta.interactionId)).toBe(true);
      }
      expect(interactions.some(x=>x.meta.phase==="response"&&x.meta.code==="WORKSTREAM_NOT_FOUND")).toBe(true);
      expect(interactions.some(x=>x.meta.phase==="response"&&x.meta.code==="AGENT_TAB_NOT_OWNED")).toBe(true);
      expect(JSON.stringify(events)).not.toContain(a);
      expect(JSON.stringify(events)).not.toContain(b);
      expect(JSON.stringify(events).includes(workstreamToken)).toBe(false);
    }finally{await host?.close();fs.rmSync(tmp,{recursive:true,force:true});}
  });
});
