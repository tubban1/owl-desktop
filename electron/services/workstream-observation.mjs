// Local operator grants only. Never pass the original owner capability,
// planner free text, tool arguments/results, or arbitrary log entries through
// this projection. Observation references are deliberately not owner IDs.
import fs from "node:fs";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

const MAX_TARGETS = 256;
const MAX_GRANT_BYTES = 128 * 1024;
const OWNER = /^owl-(?:workstream:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|owner:[0-9a-f]{32})$/;
const OBSERVER = /^owl-workstream:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF = /^observe:[0-9a-f]{64}$/;
const STATUSES = new Set(["active", "waiting_runtime", "waiting_user", "waiting_external", "completed", "archived"]);
const KINDS = new Set(["chatgpt", "worker", "cloud", "desktop", "agent", "mcp"]);
function denied() {
  return Object.assign(new Error("OBSERVATION_NOT_AUTHORIZED: local operator grant required."), {code:"OBSERVATION_NOT_AUTHORIZED"});
}
function iso(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function opaque(key, observer, id) {
  return "observe:" + createHmac("sha256", key).update(JSON.stringify([observer,"owner",id])).digest("hex");
}
export function observationPrincipal(access) {
  const g=access?.grant;
  if(access?.state!=="READY"||g?.signatureVerified!==true||!g.principalId||!g.deviceId||
    !Number.isFinite(Date.parse(g.expiresAt))||Date.parse(g.expiresAt)<=Date.now())return null;
  return createHash("sha256").update(JSON.stringify([g.deviceId,g.organizationId,g.principalId])).digest("hex");
}
function validScope(s,now) {
  return s?.domain==="OWL_OBSERVATION_GRANT_V1"&&OWNER.test(s.observerOwnerId??"")&&
    /^[0-9a-f]{64}$/.test(s.referenceKey??"")&&/^[0-9a-f]{64}$/.test(s.principalBinding??"")&&
    iso(s.issuedAt)&&iso(s.expiresAt)&&Date.parse(s.issuedAt)<=now&&Date.parse(s.expiresAt)>now&&
    Date.parse(s.expiresAt)-Date.parse(s.issuedAt)<=86400000&&Array.isArray(s.targetOwnerIds)&&
    s.targetOwnerIds.length>0&&s.targetOwnerIds.length<=MAX_TARGETS&&
    new Set(s.targetOwnerIds).size===s.targetOwnerIds.length&&s.targetOwnerIds.every(id=>typeof id==="string"&&OWNER.test(id));
}
export function createObservationScope(observer,targets,principal,now=Date.now()) {
  const scope={domain:"OWL_OBSERVATION_GRANT_V1",observerOwnerId:observer,targetOwnerIds:targets,
    issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+3600000).toISOString(),
    referenceKey:randomBytes(32).toString("hex"),principalBinding:principal};
  if(!validScope(scope,now))throw denied();
  return scope;
}
function readGrants(file) {
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size>MAX_GRANT_BYTES||
      (process.platform!=="win32"&&((stat.mode&0o077)!==0||stat.uid!==process.getuid())))throw denied();
    const config=JSON.parse(fs.readFileSync(fd,"utf8"));
    if(config.version!==2||!Array.isArray(config.grants)||config.grants.length>MAX_TARGETS)throw denied();
    return config.grants;
  } catch(e){if(e?.code==="ENOENT")return [];throw denied();}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}
function readGrant(file,observer,now) {
  if(!OBSERVER.test(observer??""))throw denied();
  const entries=readGrants(file).filter(g=>g?.scope?.observerOwnerId===observer);
  if(entries.length!==1||!validScope(entries[0].scope,now)||
      typeof entries[0].signature!=="string"||entries[0].signature.length>128)throw denied();
  return entries[0];
}
function writeGrants(file,grants) {
  const value=JSON.stringify({version:2,grants});
  if(grants.length>MAX_TARGETS||Buffer.byteLength(value)>MAX_GRANT_BYTES)throw denied();
  const temp=file+"."+randomUUID()+".tmp";
  try{fs.writeFileSync(temp,value,{mode:0o600,flag:"wx"});fs.renameSync(temp,file);}
  finally{if(fs.existsSync(temp))fs.rmSync(temp);}
}
function toolName(name, known) {
  return known.has(name) ? name : "unknown";
}
function cursorEncode(row) {
  return Buffer.from(JSON.stringify([row.updatedAt,row.observationRef])).toString("base64url");
}
function cursorDecode(cursor) {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor,"base64url").toString("utf8"));
    if (Array.isArray(v) && v.length===2 && iso(v[0]) && REF.test(v[1])) return v;
  } catch {}
  throw Object.assign(new Error("OBSERVATION_CURSOR_INVALID"), {code:"OBSERVATION_CURSOR_INVALID"});
}
const latest = (...dates) => dates.map(iso).filter(Boolean).sort().at(-1) ?? null;
const order = (a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.observationRef.localeCompare(b.observationRef);

export class WorkstreamObservation {
  constructor({grantFile, getOwners, now = Date.now, platform = process.platform}) {
    this.grantFile = grantFile;
    this.getOwners = getOwners;
    this.now = now;
    this.platform = platform;
    this.inFlight = new Map();
    this.grantRevision = 0;
  }
  // In-memory execution facts; no additional write on the ordinary call path.
  // A process restart clears in-flight facts rather than inventing activity.
  begin(owner, tool) {
    if (!OWNER.test(owner ?? "")) return () => {};
    const calls = this.inFlight.get(owner) ?? new Set();
    const call = {tool, startedAt:new Date(this.now()).toISOString()};
    calls.add(call);
    this.inFlight.set(owner,calls);
    return () => {
      calls.delete(call);
      if (!calls.size) this.inFlight.delete(owner);
    };
  }
  candidates(principal) {
    if(!/^[0-9a-f]{64}$/.test(principal??""))throw denied();
    return Object.entries(this.getOwners()).filter(([id,o])=>OWNER.test(id)&&o?.workstream?.observationPrincipal===principal)
      .map(([id,o])=>({id,label:String(o.workstream.label??o.workstream.goal??"Workstream").slice(0,160),
        kind:o.workstream.clientKind??"mcp",status:o.workstream.status,updatedAt:o.workstream.updatedAt}))
      .sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,256);
  }
  async approve(grant,runtime) {
    const scope=grant?.scope;
    if(!validScope(scope,this.now()))throw denied();
    const owners=new Set(this.candidates(scope.principalBinding).map(o=>o.id));
    if(!owners.has(scope.observerOwnerId)||!scope.targetOwnerIds.every(id=>owners.has(id)))throw denied();
    const revision=this.grantRevision;
    const result=await runtime.observe({...grant,validateOnly:true});
    if(result?.authorized!==true || this.grantRevision!==revision || !validScope(scope,this.now()))throw denied();
    const grants=readGrants(this.grantFile).filter(g=>validScope(g.scope,this.now())&&g.scope.observerOwnerId!==scope.observerOwnerId);
    grants.push(grant);writeGrants(this.grantFile,grants);
    this.grantRevision++;
    return {authorized:true,expiresAt:scope.expiresAt,targetCount:scope.targetOwnerIds.length};
  }
  revoke(observer,principal) {
    const grants=readGrants(this.grantFile);
    const remaining=grants.filter(g=>!(g?.scope?.observerOwnerId===observer&&g.scope.principalBinding===principal));
    writeGrants(this.grantFile,remaining);this.grantRevision++;
    return {revoked:remaining.length!==grants.length};
  }
  async query(observer, options = {}, knownTools = new Set(), runtime) {
    const grant=readGrant(this.grantFile,observer,this.now());
    const scope=grant.scope;
    const kind=options.kind??"workstream";
    if(!runtime?.observe)throw denied();
    if(kind==="workstream"&&options.after_event)throw Object.assign(new Error("OBSERVATION_CURSOR_INVALID"),{code:"OBSERVATION_CURSOR_INVALID"});
    if(kind!=="workstream"&&options.client_kind)throw Object.assign(new Error("OBSERVATION_FILTER_INVALID"),{code:"OBSERVATION_FILTER_INVALID"});
    const request=kind==="workstream"?{...grant,validateOnly:true}:{...grant,query:{
      kind,status:options.status,observationRef:options.observation_ref,limit:options.limit,
      cursor:options.cursor,updatedAfter:options.updated_after,afterEvent:options.after_event,activeOnly:options.active_only}};
    const result=await runtime.observe(request);
    if(JSON.stringify(readGrant(this.grantFile,observer,this.now()))!==JSON.stringify(grant))throw denied();
    if(kind!=="workstream")return result;
    if(result?.authorized!==true)throw denied();
    return this.project(observer,options,knownTools,scope);
  }
  project(observer,options,knownTools,scope) {
    const now = this.now();

    const cursor = cursorDecode(options.cursor);
    const limit = Math.max(1, Math.min(100, options.limit ?? 25));
    const rows = [];
    // One cached snapshot lookup per query, never per target and never full logs.
    const owners = this.getOwners();
    for (const id of scope.targetOwnerIds) {
      const owner = Object.hasOwn(owners,id) ? owners[id] : null;
      const w = owner?.workstream;
      if (!w || w.observationPrincipal!==scope.principalBinding) continue;
      const ref = opaque(Buffer.from(scope.referenceKey,"hex"),observer,id);
      if (options.observation_ref && options.observation_ref !== ref) continue;
      const current = [...(this.inFlight.get(id) ?? [])];
      const recent = (Array.isArray(w.recentTools) ? w.recentTools : []).slice(-12)
        .filter(t => iso(t?.at)).map(t => ({
          at:t.at, tool:toolName(t.tool,knownTools),
          outcome:t.outcome==="error"?"error":"success", durationMs:count(t.durationMs)
        }));
      const plannerStatus = STATUSES.has(w.status) ? w.status : "unknown";
      const updatedAt = latest(w.updatedAt,owner.updatedAt,...current.map(c=>c.startedAt));
      if (!updatedAt || (options.updated_after && Date.parse(updatedAt) <= Date.parse(options.updated_after))) continue;
      const clientKind = KINDS.has(w.clientKind) ? w.clientKind : "unknown";
      if (options.client_kind && options.client_kind !== clientKind) continue;
      if (options.status && options.status !== plannerStatus) continue;
      if (options.active_only && current.length === 0) continue;
      const checkpoint = owner.checkpoint;
      const lastToolAt = latest(...recent.map(t=>t.at),...current.map(c=>c.startedAt));
      const row = {
        observationRef:ref,
        clientKind, platform:this.platform==="darwin"?"mac":this.platform==="win32"?"windows":"other",
        createdAt:iso(w.createdAt), updatedAt,
        plannerReported:{status:plannerStatus,lastProgressAt:iso(w.lastProgressAt),
          completedCount:Array.isArray(checkpoint?.completed)?checkpoint.completed.length:0,
          nextActionCount:Array.isArray(checkpoint?.nextActions)?checkpoint.nextActions.length:0,
          linkedTaskCount:Array.isArray(checkpoint?.taskIds)?checkpoint.taskIds.length:0},
        systemObserved:{activity:current.length?"tool_running":"no_live_mcp_call_observed",
          inFlightCount:current.length,
          inFlight:current.slice(0,12).map(c=>({tool:toolName(c.tool,knownTools),startedAt:c.startedAt})),
          lastToolAt,totalToolSteps:count(w.totalToolSteps),recentTools:recent,
          lastActivityAgeMs:lastToolAt?Math.max(0,now-Date.parse(lastToolAt)):null}
      };
      rows.push(row);
    }
    rows.sort(order);
    const filtered = cursor ? rows.filter(r => r.updatedAt < cursor[0] ||
      (r.updatedAt === cursor[0] && r.observationRef > cursor[1])) : rows;
    const page = filtered.slice(0,limit);
    return {schemaVersion:1, scope:"local_explicit_workstreams", readOnly:true,
      observedAt:new Date(now).toISOString(),
      coverage:{interactiveMcp:true,persistedRecentTools:true,durableTasks:"query_kind_task",
        processes:"query_kind_process",leases:"query_kind_lease",crossDevice:false,freeText:"omitted"},
      rows:page, nextCursor:filtered.length>limit?cursorEncode(page.at(-1)):null};
  }
}
