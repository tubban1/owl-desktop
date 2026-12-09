#!/usr/bin/env node
// OWL macOS dev release cutover. Always runs as an independent launchd job.
// Never edits checked-out user code. A separate watchdog restores the prior
// healthy supervisor if this controller crashes after it stops the live MCP.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {canBindLoopbackIpv4} from "./lib/mac-port-availability.mjs";
import http from "node:http";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {retireSupersededMacCurrentJobs} from "./lib/mac-release-startup.mjs";
import {macDesktopMainPresent,macProcessTable,macWatchdogDecision} from "./lib/mac-postactivation-health.mjs";
import {inspectMacNativeHostPin,syncMacNativeHostForLive} from "./lib/mac-native-host-protection.mjs";
import {macReleaseNameMatchesSha} from "./lib/mac-release-name.mjs";
import {tryAcquireLocalRolloutLock,tryAcquireDelegatedRolloutLock} from "./lib/ota-local-rollout-lock.mjs";
import {recoverOrphanedMacDevRuntime} from "./lib/mac-orphan-dev-runtime.mjs";
import {selectMacReleaseOnNextLogin} from "./lib/mac-release-startup-selection.mjs";
import {macOwnedTunnelHealthUrl,macOwnedTunnelHealthDiagnostics} from "./lib/ota-mac-tunnel-health.mjs";

const [mode,oldRoot,newRoot,oldSha,newSha,handoffToken]=process.argv.slice(2);
const sha=/^[a-f0-9]{40}$/;
const user=os.homedir();
const sourceBoundary=path.join(user,"Documents","Me","Project","cursor")+path.sep;
const state=path.join(user,".owl-lab","version-sync","desktop");
const label="fan.fde.owl.dev-release."+newSha.slice(0,8);
const ids={old:label+".fallback",next:label+".current",watch:label+".watchdog"};
const agents=path.join(user,"Library","LaunchAgents");
const txFile=path.join(state,"mac-cutover-transaction.json");
const nodeBin=process.execPath;
const legacyRuntimeRoot=path.join(user,"Documents","Me","Project","cursor","owl-runtime");
function pinnedRuntimeRoot(desktopRoot){
 const contract=JSON.parse(fs.readFileSync(path.join(desktopRoot,"docs","contracts","OWL_RUNTIME_COMPONENT_V1.json"),"utf8"));
 if(contract.repository!=="tubban1/owl-runtime"||!sha.test(contract.gitSha))throw Error("CUTOVER_RUNTIME_CONTRACT_INVALID");
 const root=path.join(path.dirname(desktopRoot),"owl-runtime-release-"+contract.gitSha.slice(0,7));
 if(fs.realpathSync(root)!==root||run("/usr/bin/git",["-C",root,"rev-parse","HEAD"]).stdout.trim()!==contract.gitSha||run("/usr/bin/git",["-C",root,"status","--porcelain","--untracked-files=normal"]).stdout.trim()||!fs.existsSync(path.join(root,"dist","server.js"))||!fs.existsSync(path.join(root,"node_modules","tsx","dist","cli.mjs")))throw Error("CUTOVER_PINNED_RUNTIME_INVALID");
 return root;
}
function run(bin,args,{cwd,timeout=9000,allowError=false}={}){
 const r=spawnSync(bin,args,{cwd,timeout,encoding:"utf8",maxBuffer:128*1024,env:process.env});
 if(r.status!==0&&!allowError)throw Error("MAC_RELEASE_COMMAND_FAILED:"+path.basename(bin)+":"+String(r.error?.code??r.status));
 return r;
}
function verifyDir(dir,shaExpected){
 if(!sha.test(String(shaExpected)))throw Error("INVALID_COMMIT");
 const canonical=fs.realpathSync(dir);
 if(!canonical.startsWith(sourceBoundary))throw Error("RELEASE_ROOT_OUTSIDE_AUTHORIZED_PROJECT");
 // Native Messaging Host accepts only the immutable owl-desktop-sha7 form.
 if(!macReleaseNameMatchesSha(canonical,shaExpected))throw Error("RELEASE_ROOT_NAME_SHA_MISMATCH");
 const found=run("/usr/bin/git",["-C",canonical,"rev-parse","HEAD"]).stdout.trim();
 if(found!==shaExpected)throw Error("RELEASE_SHA_MISMATCH");
 const dirty=run("/usr/bin/git",["-C",canonical,"status","--porcelain","--untracked-files=normal"]).stdout.trim();
 if(dirty)throw Error("RELEASE_CHECKOUT_DIRTY");
 if(!fs.existsSync(path.join(canonical,"node_modules","electron","dist","Electron.app","Contents","MacOS","Electron")))throw Error("ELECTRON_NOT_INSTALLED");
 if(!fs.existsSync(path.join(canonical,"scripts","dev-full.mjs")))throw Error("SUPERVISOR_NOT_INSTALLED");
 return canonical;
}
function loadOwner(){
 try{return JSON.parse(fs.readFileSync(path.join(user,".owl-lab","dev-full-owner.json"),"utf8"));}catch{return null;}
}
function ownerMatches(dir){
 const record=loadOwner();
 if(!record||record.desktopRoot!==dir||!Number.isSafeInteger(record.pid))return false;
 const got=run("/bin/ps",["-p",String(record.pid),"-o","lstart="],{allowError:true});
 const cmd=run("/bin/ps",["-p",String(record.pid),"-o","command="],{allowError:true});
 return got.status===0&&got.stdout.trim()===record.birth&&cmd.status===0&&cmd.stdout.includes(path.join(dir,"scripts","dev-full.mjs"));
}
async function health(port){
 try{
  const res=await fetch("http://127.0.0.1:"+port+"/health",{signal:AbortSignal.timeout(3500)});
  if(!res.ok)return false;
  const data=await res.json();
  return data.ok===true;
 }catch{return false}
}
// Independent, bounded evidence for *local* process/HTTP health. Network
// reachability of Cloud is not allowed to initiate a local process rollback.
async function componentHttp(port,timeoutMs=3500){
 const started=performance.now();
 try{
  const res=await fetch("http://127.0.0.1:"+port+"/health",{signal:AbortSignal.timeout(timeoutMs)});
  const payload=res.ok?await res.json():null;
  return {ok:res.ok&&payload?.ok===true,code:res.status,
   elapsedMs:Math.round(performance.now()-started),
   reason:!res.ok?"http-status":payload?.ok===true?null:"invalid-health-payload"};
 }catch(e){
  return {ok:false,code:null,elapsedMs:Math.round(performance.now()-started),
   reason:e?.name==="TimeoutError"?"timeout":"unreachable"};
 }
}
async function componentProbe(dir,httpTimeoutMs=3500){
 const supervisor=exactSupervisor(dir);
 const [mcp,runtime]=await Promise.all([
  componentHttp(8790,httpTimeoutMs),componentHttp(18788,httpTimeoutMs),
 ]);
 const [oneMinute,fiveMinute]=os.loadavg();
 const hostLoad={oneMinute:Math.round(oneMinute*10)/10,
  fiveMinute:Math.round(fiveMinute*10)/10,cpuCount:os.cpus().length};
 return {at:new Date().toISOString(),hostLoad,supervisorPresent:Boolean(supervisor),
  supervisorPid:supervisor?.pid??null,
  desktopMainPresent:desktopMainRunning(dir),ownerVerified:ownerMatches(dir),
  mcp,runtime};
}
function localProbeHealthy(p){
 return p.supervisorPresent&&p.ownerVerified&&p.desktopMainPresent&&p.mcp.ok&&p.runtime.ok;
}
function watchdogEvidence(entry){
 const file=path.join(state,"mac-watchdog-evidence.jsonl");
 fs.mkdirSync(state,{recursive:true,mode:0o700});
 const lines=fs.existsSync(file)?fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean):[];
 lines.push(JSON.stringify({at:new Date().toISOString(),newSha,...entry}));
 const temp=file+"."+randomUUID()+".tmp";
 try{fs.writeFileSync(temp,lines.slice(-120).join("\n")+"\n",{flag:"wx",mode:0o600});fs.renameSync(temp,file)}
 finally{try{fs.unlinkSync(temp)}catch{}}
}
function readTracker(file){try{return JSON.parse(fs.readFileSync(file,"utf8"))}catch{return null}}
function saveTracker(file,record){
 const tmp=file+"."+randomUUID()+".tmp";
 try{fs.writeFileSync(tmp,JSON.stringify(record)+"\n",{flag:"wx",mode:0o600});fs.renameSync(tmp,file)}
 finally{try{fs.unlinkSync(tmp)}catch{}}
}
async function localRecovered(dir){
 await healMissingOwner(dir);
 return localProbeHealthy(await componentProbe(dir));
}
async function tunnelReady(root,evidence=null){
 // Only a tunnel owned by this release's exact Connection Host may count
 // as healthy. Its signed binary can be stored in a shared source checkout,
 // not necessarily under this release's vendor/ directory.
 const table=run("/bin/ps",["-axo","pid=,ppid=,command="],{allowError:true}).stdout;
 const healthUrl=macOwnedTunnelHealthUrl({releaseRoot:root,processTable:table});
 if(evidence)Object.assign(evidence,macOwnedTunnelHealthDiagnostics({
  releaseRoot:root,processTable:table,
 }));
 if(!healthUrl)return false;
 try{
  const res=await fetch(healthUrl,{signal:AbortSignal.timeout(3500)});
  if(evidence)evidence.httpOk=res.ok;
  if(!res.ok)return false;
  const data=await res.json();
  if(evidence){evidence.ready=data.ready===true;evidence.live=data.live===true;}
  return data.ready===true&&data.live===true;
 }catch(e){
  if(evidence)evidence.healthError=e?.name==="TimeoutError"?"timeout":"unavailable";
  return false;
 }
}

function exactSupervisor(dir){
 const expected=path.join(dir,"scripts","dev-full.mjs");
 const found=macProcessTable(); // throws on ENOBUFS, not "missing supervisor"
 const matches=[];
 for(const line of found.split("\n")){
  const match=line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)$/);
  if(match&&match[3]===expected&&path.basename(match[2])==="node")matches.push(Number(match[1]));
 }
 if(matches.length!==1)return null;
 const pid=matches[0];
 const birth=run("/bin/ps",["-p",String(pid),"-o","lstart="],{allowError:true});
 return birth.status===0&&birth.stdout.trim()?{pid,birth:birth.stdout.trim()}:null;
}
function expectedSupervisorRunning(dir){return Boolean(exactSupervisor(dir))}
function desktopMainRunning(dir){
 return macDesktopMainPresent(dir,macProcessTable());
}
async function healMissingOwner(dir){
 if(ownerMatches(dir))return true;
 const exact=exactSupervisor(dir);
 if(!exact||!(await health(8790))||!(await health(18788)))return false;
 const old=loadOwner();
 if(old?.pid&&old.pid!==exact.pid){
  const oldProc=run("/bin/ps",["-p",String(old.pid),"-o","lstart="],{allowError:true});
  if(oldProc.status===0&&oldProc.stdout.trim()===old.birth)return false;
 }
 const dest=path.join(user,".owl-lab","dev-full-owner.json");
 const candidate={version:1,desktopRoot:dir,pid:exact.pid,birth:exact.birth};
 const tmp=dest+"."+randomUUID()+".tmp";
 try{fs.writeFileSync(tmp,JSON.stringify(candidate)+"\n",{flag:"wx",mode:0o600});fs.renameSync(tmp,dest)}
 finally{try{fs.unlinkSync(tmp)}catch{}}
 return ownerMatches(dir);
}
async function healthy(dir,evidence=null){
 // An external cleanup process may remove the non-authoritative owner receipt.
 // A unique exact PID + birth + immutable root is independently verifiable.
 if(!ownerMatches(dir))await healMissingOwner(dir);
 // Preserve the original short-circuit boolean gate exactly. The optional
 // evidence records WHICH prerequisite stopped the gate, without weakening it.
 const supervisor=Boolean(exactSupervisor(dir));
 const desktop=supervisor&&desktopMainRunning(dir);
 const mcp=desktop&&await health(8790);
 const runtime=mcp&&await health(18788);
 const tunnelEvidence=evidence?{}:null;
 const tunnel=runtime&&await tunnelReady(dir,tunnelEvidence);
 if(evidence)Object.assign(evidence,{
  supervisorPresent:supervisor,desktopMainPresent:Boolean(desktop),
  mcpHealthy:Boolean(mcp),runtimeHealthy:Boolean(runtime),
  tunnelChecked:Boolean(runtime),tunnelHealthy:Boolean(tunnel),
  tunnel:tunnelEvidence,
 });
 return Boolean(tunnel);
}
async function portsFree(){
 // Vite binds IPv4 127.0.0.1. An unrelated IPv6-only wildcard listener
 // may accept a TCP connect to this port yet not block OWL's own socket.
 // Probe the exact bind address; keep fail-closed behavior on real conflicts.
 for(const port of [8790,8791,18788,5173])
  if(!(await canBindLoopbackIpv4(port)))return false;
 return true;
}
async function reclaimVerifiedOrphanForRollback(){
 // A stalled isolated Runtime may outlive a crashed dev-full supervisor.
 // Only an orphan *whose exact process ancestry and listener match* is signalled.
 // Never reclaim unknown listeners or a Runtime with an active release supervisor.
 if(exactSupervisor(oldRoot)||exactSupervisor(newRoot))return false;
 for(const runtimeRoot of [pinnedRuntimeRoot(newRoot),pinnedRuntimeRoot(oldRoot),legacyRuntimeRoot]){
  const result=await recoverOrphanedMacDevRuntime({runtimeRoot,hasSupervisor:()=>Boolean(exactSupervisor(oldRoot)||exactSupervisor(newRoot)),isRuntimeHealthy:()=>health(18788)});
  watchdogEvidence({event:"orphan-runtime-recovery",...result});
  if(result.status==="signalled")return await waitFor(portsFree,10_000);
  if(result.status!=="refused")return false;
 }
 return false;
}
function persistVerifiedStartup(selected){
 const result=selectMacReleaseOnNextLogin({
  agents,currentLabel:ids.next,fallbackLabel:ids.old,selected
 });
 watchdogEvidence({event:"startup-selection-updated",...result});
 return result;
}
async function waitFor(test,timeoutMs){
 const deadline=Date.now()+timeoutMs;
 while(Date.now()<deadline){if(await test())return true;await new Promise(resolve=>setTimeout(resolve,1200))}
 return false;
}
function journal(data){
 fs.mkdirSync(state,{recursive:true,mode:0o700});
 const temp=txFile+"."+randomUUID()+".tmp";
 try{fs.writeFileSync(temp,JSON.stringify({...data,updatedAt:new Date().toISOString()})+"\n",{flag:"wx",mode:0o600});fs.renameSync(temp,txFile)}
 finally{try{fs.unlinkSync(temp)}catch{}}
}
function readTx(){try{return JSON.parse(fs.readFileSync(txFile,"utf8"))}catch{return null}}
function ctl(...args){return run("/bin/launchctl",args)}
const domain="gui/"+process.getuid();
function serviceTarget(id){return domain+"/"+id}
function existsJob(id){return run("/bin/launchctl",["print",serviceTarget(id)],{allowError:true}).status===0}
function loadJob(id){
 const filename=path.join(agents,id+".plist");
 if(!existsJob(id))ctl("bootstrap",domain,filename);
}
function kick(id){ctl("kickstart",serviceTarget(id))}
function drop(id){if(existsJob(id))ctl("bootout",serviceTarget(id))}
function xml(s){return s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;")}
function plist(id,args,working,interval=0){
 const arr=args.map(a=>"<string>"+xml(a)+"</string>").join("");
 const env=id===ids.watch?"":"<key>EnvironmentVariables</key><dict><key>OWL_RUNTIME_SOURCE_ROOT</key><string>"+xml(pinnedRuntimeRoot(working))+"</string></dict>";
 return '<?xml version="1.0" encoding="UTF-8"?>\n'+
 '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'+
 '<plist version="1.0"><dict><key>Label</key><string>'+xml(id)+'</string>'+
 '<key>ProgramArguments</key><array>'+arr+'</array><key>WorkingDirectory</key><string>'+xml(working)+'</string>'+
 env+'<key>RunAtLoad</key><'+(id===ids.next?'true':'false')+'/><key>KeepAlive</key><false/>'+
 (interval?'<key>StartInterval</key><integer>'+interval+'</integer>':'')+
 '<key>StandardOutPath</key><string>'+xml(path.join(state,id+".out.log"))+'</string>'+
 '<key>StandardErrorPath</key><string>'+xml(path.join(state,id+".err.log"))+'</string></dict></plist>\n';
}
function writePlist(id,content){
 fs.mkdirSync(agents,{recursive:true});fs.mkdirSync(state,{recursive:true,mode:0o700});
 const dest=path.join(agents,id+".plist");
 if(fs.existsSync(dest))throw Error("LAUNCH_AGENT_LABEL_ALREADY_EXISTS:"+id);
 fs.writeFileSync(dest,content,{flag:"wx",mode:0o600});
}
function provision(){
 writePlist(ids.old,plist(ids.old,[nodeBin,path.join(oldRoot,"scripts","dev-full.mjs")],oldRoot));
 writePlist(ids.next,plist(ids.next,[nodeBin,path.join(newRoot,"scripts","dev-full.mjs")],newRoot));
 writePlist(ids.watch,plist(ids.watch,[nodeBin,process.argv[1],"watch",oldRoot,newRoot,oldSha,newSha],state,30));
 loadJob(ids.old);loadJob(ids.next);loadJob(ids.watch);
}
async function rollback(reason){
 watchdogEvidence({event:"rollback-started",reason,probe:await componentProbe(newRoot)});
 try{drop(ids.next)}catch(e){watchdogEvidence({event:"new-job-unload-failed",reason:String(e.message??e)})}
 let free=await waitFor(portsFree,45000);
 if(!free)free=await reclaimVerifiedOrphanForRollback();
 let recovered=await localRecovered(oldRoot);
 if(free&&!recovered){
  try{loadJob(ids.old);kick(ids.old)}
  catch(e){reason+=":kickstart-failed";watchdogEvidence({event:"fallback-kick-failed",reason:String(e.message??e)})}
  recovered=await waitFor(()=>localRecovered(oldRoot),150000);
 }
 if(recovered){
  try{persistVerifiedStartup("fallback");}
  catch(error){watchdogEvidence({event:"rollback-startup-selection-failed",reason:String(error?.message??error)});}
  try{syncMacNativeHostForLive({activeRoot:oldRoot,expectedSha:oldSha});}
  catch(error){watchdogEvidence({event:"native-host-rollback-rebind-failed",
   reason:String(error.message??error)});}
 }
 const phase=recovered?"rolled-back":"rollback-pending";
 journal({phase,oldRoot,newRoot,oldSha,newSha,reason,recovered,
  ...(recovered?{recoveredAt:new Date().toISOString()}:{lastAttemptAt:new Date().toISOString()})});
 watchdogEvidence({event:phase,reason,portsFreed:free,recovered});
 return recovered;
}
async function reconcileRollback(tx){
 if(await localRecovered(oldRoot)){
  try{persistVerifiedStartup("fallback");}
  catch(error){watchdogEvidence({event:"rollback-startup-selection-failed",reason:String(error?.message??error)});}
  try{syncMacNativeHostForLive({activeRoot:oldRoot,expectedSha:oldSha});}
  catch(error){watchdogEvidence({event:"native-host-late-rebind-failed",
   reason:String(error.message??error)});}
  journal({...tx,phase:"rolled-back",recovered:true,
   recoveredAt:new Date().toISOString(),lateRecoveryConfirmed:true});
  watchdogEvidence({event:"late-fallback-recovery-confirmed"});
  return;
 }
 if(exactSupervisor(newRoot))return; // do not start competing owners
 const last=Date.parse(tx.lastAttemptAt??tx.updatedAt??"");
 if(!Number.isFinite(last)||Date.now()-last<30_000)return;
 if(!(await portsFree())&&!(await reclaimVerifiedOrphanForRollback()))return;
 try{loadJob(ids.old);kick(ids.old);
  journal({...tx,phase:"rollback-pending",lastAttemptAt:new Date().toISOString()});
  watchdogEvidence({event:"fallback-retry"});
 }catch(e){watchdogEvidence({event:"fallback-retry-error",reason:String(e.message??e)})}
}
async function check(){
 verifyDir(oldRoot,oldSha);verifyDir(newRoot,newSha);
 pinnedRuntimeRoot(oldRoot);pinnedRuntimeRoot(newRoot);
 const oldComponents=await componentProbe(oldRoot);
 const nextComponents=await componentProbe(newRoot);
 const oldTunnelReady=await tunnelReady(oldRoot);
 const nativePin=inspectMacNativeHostPin();
 return {oldRoot,newRoot,oldSha,newSha,
  nativeHostConfigured:nativePin.configured,
  nativeHostSafeToRebind:!nativePin.configured||nativePin.trusted,
  localRolloutLockPresent:fs.existsSync(path.join(state,"ota","rollout.lock")),
  oldRunning:localProbeHealthy(oldComponents)&&oldTunnelReady,
  nextRunning:localProbeHealthy(nextComponents)&&await tunnelReady(newRoot),
  oldComponents,nextComponents,oldTunnelReady,
  ports:[8790,8791,18788,5173],
  oldOwnerVerified:oldComponents.ownerVerified,watchdogAvailable:true,
  liveServiceChanged:false};
}
if(!["check","apply","watch"].includes(mode))throw Error("Usage: mac-cutover.mjs check|apply|watch OLD NEW SHA SHA");
verifyDir(oldRoot,oldSha);verifyDir(newRoot,newSha);
if(mode==="check"){
 const status=await check();console.log(JSON.stringify(status));process.exit(0);
}
if(mode==="watch"){
 const tx=readTx();
 if(tx?.oldSha!==oldSha||tx?.newSha!==newSha)process.exit(0);
 if(tx.phase==="rollback-pending"||tx.phase==="rollback-failed"){
  await reconcileRollback(tx);
  process.exit(0);
 }
 if(tx.phase==="started"&&Date.now()-Date.parse(tx.updatedAt)>210000){
  const probe=await componentProbe(newRoot);
  if(!localProbeHealthy(probe)){
   watchdogEvidence({event:"activation-timeout",probe});
   await rollback("watchdog-activation-timeout");
  }else journal({...tx,phase:"activated",watchdogConfirmed:true});
  process.exit(0);
 }
 if(tx.phase==="activated"){
  const tracker=path.join(state,"mac-watchdog-failures.json");
  // Recover a verifiably unique supervisor owner receipt independently
  // from transient UI state. Never guess another supervisor's identity.
  await healMissingOwner(newRoot);
  const probe=await componentProbe(newRoot);
  const coreOK=probe.supervisorPresent&&probe.mcp.ok&&probe.runtime.ok;
  const previous=readTracker(tracker);
  if(coreOK){
   if(previous?.newSha===newSha){
    watchdogEvidence({event:"core-recovered",previousReason:previous.lastReason,probe});
    try{fs.unlinkSync(tracker)}catch{}
   }
   if(!probe.desktopMainPresent||!probe.ownerVerified){
    // GUI-only/receipt issues are visible but never stop a healthy MCP.
    const diagnostics=path.join(state,"mac-watchdog-degradation.json");
    const existing=readTracker(diagnostics);
    const reason=!probe.desktopMainPresent?"desktop-only-unhealthy":"owner-receipt-uncertain";
    if(existing?.reason!==reason||Date.now()-Date.parse(existing.at??0)>300000){
     saveTracker(diagnostics,{at:new Date().toISOString(),reason,newSha,probe});
     watchdogEvidence({event:"degraded-no-rollback",reason,probe});
    }
   }else{
    try{fs.unlinkSync(path.join(state,"mac-watchdog-degradation.json"))}catch{}
   }
  }else{
   const now=Date.now();
   const continuation=previous?.newSha===newSha&&Number.isFinite(Date.parse(previous.lastObservedAt??""))
       &&now-Date.parse(previous.lastObservedAt)<90_000;
   const consecutiveFailures=continuation?(previous.consecutiveFailures??1)+1:1;
   const firstSeenAt=continuation?previous.firstSeenAt:new Date(now).toISOString();
   const hostLoadOverloaded=Number.isFinite(probe.hostLoad?.oneMinute) &&
     Number.isFinite(probe.hostLoad?.cpuCount) &&
     probe.hostLoad.cpuCount>0 &&
     probe.hostLoad.oneMinute>=2.5*probe.hostLoad.cpuCount;
   const contentionObserved=Boolean(
     (continuation && previous?.contentionObserved) ||
     (hostLoadOverloaded && probe.supervisorPresent &&
       probe.ownerVerified && probe.desktopMainPresent &&
       (probe.mcp.ok||probe.mcp.reason==="timeout") &&
       (probe.runtime.ok||probe.runtime.reason==="timeout"))
   );
   const decision=macWatchdogDecision({
    probe,firstSeenAt,consecutiveFailures,now,contentionObserved,
   });
   saveTracker(tracker,{newSha,firstSeenAt,lastObservedAt:new Date(now).toISOString(),
    consecutiveFailures,contentionObserved,lastReason:decision.reason,
    lastAction:decision.action,probe});
   watchdogEvidence({event:"unhealthy-probe",action:decision.action,
    reason:decision.reason,consecutiveFailures,probe});
   if(decision.action==="restart"){
    // Don't start a competing supervisor if either existing local service is
    // still listening. This is an ownership question, not an outage proof.
    if(await portsFree()){
     try{loadJob(ids.next);kick(ids.next)}
     catch(e){watchdogEvidence({event:"supervisor-restart-error",reason:String(e.message??e)})}
    }else watchdogEvidence({event:"supervisor-restart-skipped",reason:"owned-ports-not-free"});
   }
   if(decision.action==="rollback"){
    // Re-probe immediately before destructive transition.
    // Final independent confirmation uses a longer timeout than the routine
    // 3.5s health probe. On a paged-out Mac the services can still be alive.
    const confirm=await componentProbe(newRoot,12_000);
    const confirmedDecision=macWatchdogDecision({
     probe:confirm,firstSeenAt,consecutiveFailures,
     now:Date.now(),contentionObserved,
    });
    if(confirmedDecision.action==="rollback" &&
       (!confirm.mcp.ok||!confirm.runtime.ok)){
     await rollback("watchdog-persistent-core-failure");
    }else watchdogEvidence({event:"recovered-or-grace-before-rollback",
      action:confirmedDecision.action,reason:confirmedDecision.reason,
      probe:confirm});
   }
  }
 }
 process.exit(0);
}
if(process.ppid!==1)throw Error("CUTOVER_MUST_RUN_UNDER_INDEPENDENT_LAUNCHD");
// Share the same single-writer lock as the automatic updater. Manual
// launchd cutovers and OTA ticks must never own the same live Desktop at once.
const releaseLock=handoffToken?tryAcquireDelegatedRolloutLock(path.join(state,"ota"),{token:handoffToken,target:newSha}):tryAcquireLocalRolloutLock(path.join(state,"ota"));
if(!releaseLock)throw Error("CUTOVER_LOCAL_ROLLOUT_ALREADY_ACTIVE");
try {
pinnedRuntimeRoot(oldRoot);pinnedRuntimeRoot(newRoot);
const nativePin=inspectMacNativeHostPin();
if(nativePin.configured&&!nativePin.trusted)throw Error("CUTOVER_NATIVE_HOST_CURRENT_UNTRUSTED");
if(!await healthy(oldRoot)||await healthy(newRoot))throw Error("CUTOVER_PREFLIGHT_UNHEALTHY");
provision();
journal({phase:"started",oldRoot,newRoot,oldSha,newSha,startedAt:new Date().toISOString()});
try{
 const original=exactSupervisor(oldRoot);
 if(!original||!(await healthy(oldRoot)))throw Error("OLD_SUPERVISOR_IDENTITY_OR_HEALTH_CHANGED");
 process.kill(original.pid,"SIGTERM");
 if(!await waitFor(portsFree,45000))throw Error("OLD_OWNED_PORTS_DID_NOT_RELEASE");
 if(process.env.OWL_QA_FAIL_AFTER_STOP==="1")throw Error("INJECTED_QA_FAILURE_AFTER_STOP");
 kick(ids.next);
 // Each poll is persisted before any rollback can clear the transient
 // candidate process and its tunnel health URL file. No token, command line,
 // URL, filepath or Cloud tunnel ID is written to these receipts.
 let lastCandidateGate=null;
 const candidateHealthy=async()=>{
  const gate={};
  const accepted=await healthy(newRoot,gate);
  lastCandidateGate={at:new Date().toISOString(),accepted,...gate};
  watchdogEvidence({event:"activation-gate-poll",gate:lastCandidateGate});
  return accepted;
 };
 if(!await waitFor(candidateHealthy,150000)){
  watchdogEvidence({event:"activation-gate-final-failure",gate:lastCandidateGate});
  throw Error("NEW_MCP_AND_RUNTIME_NOT_HEALTHY");
 }
 // Chrome Native Host must follow the new verified release before success.
 // Do not mark activated if Chrome would still point to a retired release.
 const nativeHost=syncMacNativeHostForLive({activeRoot:newRoot,expectedSha:newSha});
 console.log("MAC_NATIVE_HOST_SYNC="+nativeHost.status);
 persistVerifiedStartup("current");
 journal({phase:"activated",oldRoot,newRoot,oldSha,newSha,activatedAt:new Date().toISOString()});
 try{
  const retired=retireSupersededMacCurrentJobs({agents,activeLabel:ids.next});
  console.log("MAC_SUPERSEDED_CURRENT_JOBS_RETIRED="+JSON.stringify(retired));
 }catch(error){
  // Login-time retirement is a safety cleanup, not a reason to roll back a healthy release.
  console.warn("MAC_SUPERSEDED_CURRENT_JOBS_RETIRE_PENDING="+String(error.message??error));
 }
 console.log("MAC_CUTOVER_HEALTH_VERIFIED");
}catch(e){
 const recovered=await rollback(String(e.message??e));
 console.error("MAC_CUTOVER_FAILED_RECOVERED="+recovered);
 process.exitCode=4;
}
} finally {
 releaseLock();
}