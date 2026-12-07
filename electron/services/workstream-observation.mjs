// Local operator grants only. Never pass the original owner capability,
// planner free text, tool arguments/results, or arbitrary log entries through
// this projection. Observation references are deliberately not owner IDs.
import fs from "node:fs";
import { createHmac } from "node:crypto";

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
  return "observe:" + createHmac("sha256", key).update(JSON.stringify([observer,id])).digest("hex");
}
function readGrant(file, observer, now) {
  if (!OBSERVER.test(observer ?? "")) throw denied();
  // Until a Windows ACL-backed grant reader is reviewed, deny Windows
  // rather than silently treating POSIX mode bits as Windows access control.
  if (process.platform === "win32") throw denied();
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GRANT_BYTES ||
        (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) throw denied();
    const config = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (config.version !== 1 || !/^[0-9a-f]{64}$/.test(config.key ?? "") ||
        !Array.isArray(config.grants) || config.grants.length > MAX_TARGETS) throw denied();
    const entries = config.grants.filter(g => g?.observerOwnerId === observer);
    if (entries.length !== 1) throw denied();
    const grant = entries[0];
    if (!iso(grant.expiresAt) || Date.parse(grant.expiresAt) <= now ||
        !Array.isArray(grant.targetOwnerIds) || grant.targetOwnerIds.length > MAX_TARGETS ||
        !grant.targetOwnerIds.every(id => typeof id === "string" && OWNER.test(id))) throw denied();
    return {key:Buffer.from(config.key,"hex"), targets:[...new Set(grant.targetOwnerIds)]};
  } catch { throw denied(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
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
  query(observer, options = {}, knownTools = new Set()) {
    const now = this.now();
    const grant = readGrant(this.grantFile,observer,now);
    const cursor = cursorDecode(options.cursor);
    const limit = Math.max(1, Math.min(100, options.limit ?? 25));
    const rows = [];
    // One cached snapshot lookup per query, never per target and never full logs.
    const owners = this.getOwners();
    for (const id of grant.targets) {
      const owner = Object.hasOwn(owners,id) ? owners[id] : null;
      const w = owner?.workstream;
      if (!w) continue;
      const ref = opaque(grant.key,observer,id);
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
      coverage:{interactiveMcp:true,persistedRecentTools:true,durableTasks:"linked_count_only",
        processes:false,leases:false,crossDevice:false,freeText:"omitted"},
      rows:page, nextCursor:filtered.length>limit?cursorEncode(page.at(-1)):null};
  }
}
