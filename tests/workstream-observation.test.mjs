import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {afterEach,describe,expect,it} from "vitest";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {PlannerContinuationStore} from "../electron/services/planner-continuation-store.mjs";
import {startOwlMcpHttpServer} from "../mcp/http-server.mjs";

const roots=[], closers=[];
afterEach(async()=>{
  while(closers.length) await closers.pop()();
  for(const root of roots.splice(0)) fs.rmSync(root,{recursive:true,force:true});
});
function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"owl-observe-test-"));
  roots.push(root);
  const file=path.join(root,"planner-continuation.json");
  const grantFile=path.join(root,"workstream-observation-grants.json");
  const store=new PlannerContinuationStore({file});
  const grant=(observerOwnerId,targetOwnerIds,extra={})=>{
    fs.writeFileSync(grantFile,JSON.stringify({version:1,key:"a".repeat(64),grants:[
      {observerOwnerId,targetOwnerIds,expiresAt:"2099-01-01T00:00:00.000Z",...extra}
    ]}),{mode:0o600});
  };
  const open=(kind="chatgpt",goal="private-secret-password-test")=>store.openWorkstream({goal,clientKind:kind}).ownerId;
  return {root,file,grantFile,store,grant,open};
}
const known=new Set(["runtime_info","execute_command"]);
function payload(r){
  return JSON.parse(r.content[0].text);
}
describe.skipIf(process.platform==="win32")("local authorized workstream observation",()=>{
  it("denies absent, expired, malformed, duplicate and insecure grants",()=>{
    const f=fixture(), a=f.open(), b=f.open();
    expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
    f.grant(a,[b],{expiresAt:"2000-01-01T00:00:00.000Z"});
    expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
    f.grant(a,[b]); fs.chmodSync(f.grantFile,0o644);
    expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
    fs.chmodSync(f.grantFile,0o600);
    fs.writeFileSync(f.grantFile,"{");
    expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
    f.grant(a,[b]);
    const v=JSON.parse(fs.readFileSync(f.grantFile,"utf8"));v.grants.push(v.grants[0]);fs.writeFileSync(f.grantFile,JSON.stringify(v));
    expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
  });
  it("only returns approved target metadata; references cannot be rebound",()=>{
    const f=fixture(), a=f.open(), b=f.open("worker"), c=f.open("cloud");
    f.grant(a,[b]); f.store.progressWorkstream(b,{current:"password=unsafe-secret",completed:["private-secret-password-test"],nextActions:["token secret"]});
    f.store.recordToolObservation(b,{step:{tool:"execute_command",outcome:"error",durationMs:7}});
    const end=f.store.observation.begin(b,"runtime_info");
    const result=f.store.observation.query(a,{},known);
    expect(result.rows).toHaveLength(1);
    const row=result.rows[0];
    expect(row).toMatchObject({clientKind:"worker",plannerReported:{completedCount:1},systemObserved:{inFlightCount:1,activity:"tool_running",recentTools:[{tool:"execute_command",outcome:"error"}]}});
    expect(row.observationRef).toMatch(/^observe:[a-f0-9]{64}$/);
    const encoded=JSON.stringify(result);
    for(const secret of [a,b,c,"unsafe-secret","private-secret-password-test","token secret","a".repeat(64)]) expect(encoded).not.toContain(secret);
    expect(f.store.get(row.observationRef)).toBeNull();
    expect(()=>f.store.resumeWorkstream(row.observationRef)).toThrow();
    expect(()=>f.store.observation.query(c,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
    end();expect(f.store.observation.query(a,{active_only:true},known).rows).toEqual([]);
  });
  it("provides bounded pagination, filtering and persisted outcomes after restart; revocation is immediate",()=>{
    const f=fixture(), a=f.open(), b=f.open("worker"), c=f.open("cloud");
    f.grant(a,[b,c,b]);f.store.recordToolObservation(b,{step:{tool:"runtime_info",outcome:"success",durationMs:2}});
    const p=f.store.observation.query(a,{limit:1},known);
    const q=f.store.observation.query(a,{limit:1,cursor:p.nextCursor},known);
    expect(p.rows).toHaveLength(1);expect(q.rows).toHaveLength(1);
    expect(p.rows[0].observationRef).not.toBe(q.rows[0].observationRef);expect(q.nextCursor).toBeNull();
    expect(f.store.observation.query(a,{client_kind:"cloud"},known).rows).toHaveLength(1);
    expect(f.store.observation.query(a,{updated_after:"2099-01-01T00:00:00.000Z"},known).rows).toEqual([]);
    expect(()=>f.store.observation.query(a,{cursor:"bad"},known)).toThrow("OBSERVATION_CURSOR_INVALID");
    const ref=f.store.observation.query(a,{client_kind:"worker"},known).rows[0].observationRef;
    f.store.observation.begin(b,"runtime_info");
    const restart=new PlannerContinuationStore({file:f.file});
    const restarted=restart.observation.query(a,{observation_ref:ref},known).rows[0];
    expect(restarted.systemObserved.inFlightCount).toBe(0);
    expect(restarted.systemObserved.recentTools[0].outcome).toBe("success");
    f.grant(a,[c]);expect(restart.observation.query(a,{observation_ref:ref},known).rows).toEqual([]);
  });
  it("real isolated HTTP MCP clients observe concurrent calls, without exposing execution binding IDs",async()=>{
    const f=fixture();
    let entered,release;
    const enteredPromise=new Promise(r=>entered=r);
    const gate=new Promise(r=>release=r);
    // This is a test double for Runtime only. MCP transport and store are real.
    const runtime=http.createServer(async(req,res)=>{
      let body="";for await(const chunk of req) body+=chunk;
      const rpc=JSON.parse(body||"{}");
      if(rpc.method==="info"){entered();await gate;}
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({ok:true,apiVersion:"0.1",result:{runtimeVersion:"test",secret:"PRIVATE_RUNTIME_OUTPUT"}}));
    });
    await new Promise(r=>runtime.listen(0,"127.0.0.1",r));
    closers.push(()=>new Promise(r=>runtime.close(r)));
    const mcp=await startOwlMcpHttpServer({port:0,runtimeBaseUrl:"http://127.0.0.1:"+runtime.address().port,plannerContinuation:f.store,timingJournal:{record(){},flush:async()=>{}}});
    closers.push(()=>mcp.close());
    async function connect(name){
      const client=new Client({name,version:"1"});
      const transport=new StreamableHTTPClientTransport(new URL(mcp.url));
      await client.connect(transport);closers.push(()=>transport.close().catch(()=>{}));
      return client;
    }
    const a=await connect("observer"), b=await connect("worker"), c=await connect("unauthorized");
    const open=async(client,goal)=>payload(await client.callTool({name:"workstream_open",arguments:{goal}})).workstreamId;
    const aid=await open(a,"observer"),bid=await open(b,"SECRET_GOAL_123"),cid=await open(c,"ungranted");
    f.grant(aid,[bid]);
    const call=b.callTool({name:"runtime_info",arguments:{workstream_id:bid}});
    try {
      await enteredPromise;
      const obs=await a.callTool({name:"workstream_observe",arguments:{workstream_id:aid,active_only:true}});
      expect(obs.isError).not.toBe(true);
      const row=payload(obs).rows[0];expect(row.systemObserved.inFlightCount).toBe(1);
      expect(row.systemObserved.inFlight[0].tool).toBe("runtime_info");
      expect(JSON.stringify(obs)).not.toContain(bid);
      expect(JSON.stringify(obs)).not.toContain("SECRET_GOAL_123");
      expect((await c.callTool({name:"workstream_observe",arguments:{workstream_id:cid}})).isError).toBe(true);
      const attempt=await a.callTool({name:"workstream_progress",arguments:{workstream_id:row.observationRef,current:"unauthorized"}}).catch(e=>({isError:true,error:e}));
      expect(attempt.isError).toBe(true);
      expect(f.store.get(bid).checkpoint.goal).toBe("SECRET_GOAL_123");
    } finally {release();await call;}
    const obs=payload(await a.callTool({name:"workstream_observe",arguments:{workstream_id:aid}}));
    expect(obs.rows[0].systemObserved).toMatchObject({inFlightCount:0,recentTools:[{tool:"runtime_info",outcome:"success"}]});
    expect(JSON.stringify(obs)).not.toContain("PRIVATE_RUNTIME_OUTPUT");
  },15000);
});
it.skipIf(process.platform!=="win32")("fails closed on Windows until ACL authorization is implemented",()=>{
  const f=fixture(),a=f.open(),b=f.open();f.grant(a,[b]);
  expect(()=>f.store.observation.query(a,{},known)).toThrow("OBSERVATION_NOT_AUTHORIZED");
});
