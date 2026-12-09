// Isolated synthetic history only; never reads, copies or writes live planner state.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {PlannerContinuationStore as Candidate} from "../electron/services/planner-continuation-store.mjs";
const base=process.argv[2];
if(!base)throw Error("Provide the verified baseline repository root");
const {PlannerContinuationStore:Baseline}=await import(pathToFileURL(path.resolve(base,"electron/services/planner-continuation-store.mjs")));
const root=fs.mkdtempSync(path.join(os.tmpdir(),"owl-continuity-perf-"));
const quantile=(a,p)=>Number([...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1].toFixed(2));
try{
 for(const mib of [5,30]){
  const file=path.join(root,"seed.json");
  const seed=new Baseline({file});
  const ownerId=seed.openWorkstream({goal:"Synthetic benchmark"}).ownerId;
  const state=seed.read();
  // Inert completed historical records, matching realistic JSON parse/size costs.
  for(let i=0;i<mib*32;i++){
   const id="fixture-history-"+i;
   state.owners[id]={ownerId:id,transports:{},checkpoint:{status:"completed",summary:"x".repeat(32768)},workstream:{status:"completed"}};
  }
  seed.write(state);
  const bytes=fs.statSync(file).size;
  const output={platform:process.platform,architecture:process.arch,bytes,measurements:{}};
  for(const [name,Store] of [["baseline",Baseline],["candidate",Candidate]]){
   const copy=path.join(root,name+".json");fs.copyFileSync(file,copy);
   const store=new Store({file:copy});
   store.hotSnapshot();store.get(ownerId);
   const oldRead=store.read.bind(store);let reads=0;
   store.read=(...args)=>{reads++;return oldRead(...args)};
   const times=[];
   for(let i=0;i<20;i++){
    const t=performance.now();
    const result=store.releaseUnacknowledgedProgressBoundary(ownerId);
    if(result.workstream.goal!=="Synthetic benchmark")throw Error("Unexpected result");
    times.push(performance.now()-t);
   }
   output.measurements[name]={samples:times.length,fullParses:reads,p50Ms:quantile(times,.5),p95Ms:quantile(times,.95)};
   if(name==="candidate"&&reads!==0)throw Error("Unchanged candidate snapshot reparsed");
   // Full tool-observation still commits each mutation atomically.
   const full=[];
   for(let i=0;i<6;i++){
    const t=performance.now();
    store.get(ownerId);store.releaseUnacknowledgedProgressBoundary(ownerId);
    store.recordToolObservation(ownerId,{step:{tool:"execute_command",outcome:"success",durationMs:1},traffic:{tool:"execute_command",requestChars:50,responseChars:50,requestDigest:"fixture",responseDigest:"fixture"}});
    store.get(ownerId);
    full.push(performance.now()-t);
   }
   output.measurements[name].observationCycleP50Ms=quantile(full,.5);
   output.measurements[name].observationCycleP95Ms=quantile(full,.95);
   if(new Store({file:copy}).get(ownerId).workstream.totalToolSteps!==6)throw Error("Durability check failed");
  }
  console.log(JSON.stringify(output));
 }
}finally{fs.rmSync(root,{recursive:true,force:true})}
