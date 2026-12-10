import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {describe,it,expect} from "vitest";
import {Client as LegacyClient} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport as LegacyTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {Client as ModernClient,StreamableHTTPClientTransport as ModernTransport} from "@modelcontextprotocol/client";
import {startOwlMcpHttpServer} from "../mcp/http-server.mjs";
import {createCallTimingJournal} from "../mcp/call-timing-journal.mjs";
import {PlannerContinuationStore} from "../electron/services/planner-continuation-store.mjs";
describe("local request phase accounting",()=>{
 for(const modern of [false,true])it((modern?"modern":"legacy")+" records real RPC and handler phases, including failures",async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"owl-phase-timing-"));
  const journal=createCallTimingJournal({root});
  let fail=false,host,transport,client;
  const runtime=http.createServer(async(req,res)=>{
   for await(const _ of req){}
   await new Promise(r=>setTimeout(r,20));
   res.writeHead(fail?500:200,{"content-type":"application/json","server-timing":"owl-runtime-total;dur=20.5, owl-runtime-operation;dur=19, secret;dur=8"});
   res.end(JSON.stringify(fail?{ok:false,error:{code:"FIXTURE_FAILURE",message:"test error"}}:{ok:true,result:{runtimeVersion:"test"}}));
  });
  try{
   await new Promise(r=>runtime.listen(0,"127.0.0.1",r));
   host=await startOwlMcpHttpServer({port:0,runtimeBaseUrl:"http://127.0.0.1:"+runtime.address().port,
    browserSessionKeyFile:path.join(root,"browser.key"),timingJournal:journal,
    plannerContinuation:new PlannerContinuationStore({file:path.join(root,"planner.json")})});
   client=modern?new ModernClient({name:"phase-test",version:"1"},{versionNegotiation:{mode:{pin:"2026-07-28"}}}):new LegacyClient({name:"phase-test",version:"1"});
   transport=new (modern?ModernTransport:LegacyTransport)(new URL(host.url));
   await client.connect(transport);
   const success=await client.callTool({name:"runtime_info",arguments:{}});
   expect(success.isError).not.toBe(true);
   fail=true;
   const failure=await client.callTool({name:"runtime_info",arguments:{}});
   expect(failure.isError).toBe(true);
   await journal.flush();
   const rows=fs.readFileSync(journal.file,"utf8").trim().split("\n").map(JSON.parse).filter(r=>r.tool==="runtime_info");
   expect(rows).toHaveLength(2);
   for(const [i,row] of rows.entries()){
    expect(row).toMatchObject({toolOutcome:i===0?"success":"error",runtimeRpcCount:1,runtimeMeasuredCount:1,runtimeServerMs:21,runtimeOperationMs:19});
    expect(row).not.toHaveProperty("runtimeReplayOverheadMs");
    expect(row).not.toHaveProperty("secret");
    expect(row.runtimeRpcMs).toBeGreaterThanOrEqual(15);
    expect(row.handlerMs).toBeGreaterThanOrEqual(row.runtimeRpcMs-1);
    expect(row.toolMs).toBeGreaterThanOrEqual(row.handlerMs);
    expect(row.totalMs).toBeGreaterThanOrEqual(row.toolMs);
    expect(Math.abs(row.toolMs-row.beforeHandlerMs-row.handlerMs-row.afterHandlerMs)).toBeLessThanOrEqual(2);
    expect(row.bindingMs).toBeLessThanOrEqual(row.beforeHandlerMs);
   }
  }finally{
   if(modern)await client?.close().catch(()=>{});else await transport?.close().catch(()=>{});
   await host?.close();await journal.flush();
   await new Promise(r=>runtime.close(r));
   fs.rmSync(root,{recursive:true,force:true});
  }
 });
});
