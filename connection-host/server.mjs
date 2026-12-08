import {RuntimeHttpClient} from "../electron/runtime-http-client.mjs";
import {observationPrincipal} from "../electron/services/workstream-observation.mjs";
import express from "express";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { startOwlMcpHttpServer } from "../mcp/http-server.mjs";
import { TunnelSupervisor } from "../electron/services/tunnel-supervisor.mjs";
import { PlannerContinuationStore } from "../electron/services/planner-continuation-store.mjs";
import { missionApprovalScope, missionApprovalDigest, selectMissionExecutionPermissions } from "../electron/services/mission-approval.mjs";
import { createDesktopBridgeRpc } from "./bridge-rpc.mjs";
import { CloudHttpClient } from "../electron/services/cloud-http-client.mjs";
import { CloudMcpCallConsumer } from "./cloud-mcp-call-consumer.mjs";
import { createCallTimingJournal } from "../mcp/call-timing-journal.mjs";
import { recheckConnectivityAfterWake } from "./recheck-after-wake.mjs";
import { CloudMcpCompletionStore } from "./cloud-mcp-completion-store.mjs";
import { LocalMcpExecutor } from "./local-mcp-executor.mjs";
import {sendAuthorizedFile} from "../mcp/send-file.mjs";
import { createHostDiagnosticJournal } from "./diagnostic-journal.mjs";
import { installStdioEpipeGuard } from "../scripts/lib/stdio-epipe-guard.mjs";
import { startNativeMessagingBroker } from "./native-messaging-broker.mjs";
import { createNativeChromeBridge } from "./native-user-chrome-bridge.mjs";
import { createAgentUploadBroker } from "./agent-upload-broker.mjs";

// A detached supervising terminal must not kill the long-lived Host.
installStdioEpipeGuard();

function required(name, fallback = "") {
  const value = process.env[name]?.trim() || fallback;
  if (!value) throw new Error(`Missing required ${name}.`);
  return value;
}

const runtimeBaseUrl = required("OWL_RUNTIME_URL", "http://127.0.0.1:8788");
const runtimeToken = process.env.OWL_RUNTIME_API_TOKEN?.trim() || undefined;
const mcpToken = process.env.OWL_MCP_API_TOKEN?.trim() || undefined;
const mcpPort = Number(process.env.OWL_MCP_PORT || "8790");
const controlPort = Number(process.env.OWL_CONNECTION_HOST_PORT || "8791");
const controlToken = required("OWL_CONNECTION_HOST_CONTROL_TOKEN");
const desktopBridgeUrl = required(
  "OWL_DESKTOP_CAPABILITY_BRIDGE_URL",
  "http://127.0.0.1:8792",
);
const desktopBridgeToken =
  process.env.OWL_DESKTOP_CAPABILITY_BRIDGE_TOKEN?.trim() || controlToken;
const userDataRoot = path.resolve(
  required(
    "OWL_DESKTOP_USER_DATA_DIR",
    path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "OWL LAB",
      "desktop",
    ),
  ),
);
const fallbackOwnerId =
  process.env.OWL_DESKTOP_FALLBACK_OWNER_ID?.trim() || undefined;

fs.mkdirSync(userDataRoot, { recursive: true, mode: 0o700 });
const hostDiagnostics = createHostDiagnosticJournal({ root: path.join(userDataRoot, "connectivity") });

const events = [];
let eventSequence = 0;
function record(level, source, message, meta = {}) {
  hostDiagnostics.record(level, source, message, meta);
  eventSequence += 1;
  events.unshift({
    seq: eventSequence,
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    at: new Date().toISOString(),
    level,
    source,
    message,
    meta,
  });
  if (events.length > 400) events.length = 400;
}

async function boundedStep(label, operation, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error(
            `${label} timed out after ${timeoutMs}ms.`,
          );
          error.code = "CONNECTION_HOST_SHUTDOWN_TIMEOUT";
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const bridgeRpc = createDesktopBridgeRpc({
  baseUrl: desktopBridgeUrl,
  token: desktopBridgeToken,
  timeoutMs: Number(process.env.OWL_DESKTOP_CAPABILITY_BRIDGE_TIMEOUT_MS || "5000"),
  onEvent(level, message, meta) {
    record(level, "desktop-bridge", message, meta);
  },
});

const agentInboxProxy = {
  summary: () => bridgeRpc("agentInbox", "summary"),
  list: (options) => bridgeRpc("agentInbox", "list", [options]),
  claim: (requestId, options) =>
    bridgeRpc("agentInbox", "claim", [requestId, options]),
  release: (requestId, options) =>
    bridgeRpc("agentInbox", "release", [requestId, options]),
  complete: (requestId, options) =>
    bridgeRpc("agentInbox", "complete", [requestId, options]),
};

const remoteDeviceProxy = {
  listDevices: () => bridgeRpc("remoteDevice", "listDevices"),
  listCommands: (deviceId, limit) =>
    bridgeRpc("remoteDevice", "listCommands", [deviceId, limit]),
  submitTask: (input) => bridgeRpc("remoteDevice", "submitTask", [input]),
  status: (input) => bridgeRpc("remoteDevice", "status", [input]),
  cancel: (input) => bridgeRpc("remoteDevice", "cancel", [input]),
};

const mailProxy = {
  accounts:()=>bridgeRpc("mail","accounts"),
  list:(args)=>bridgeRpc("mail","list",[args]),
  search:(args)=>bridgeRpc("mail","search",[args]),
  read:(args)=>bridgeRpc("mail","read",[args]),
  createDraft:(args)=>bridgeRpc("mail","createDraft",[args]),
  sendDraft:(args)=>bridgeRpc("mail","sendDraft",[args]),
};

const providerProxy = {
  inspect:(args)=>bridgeRpc("provider","inspect",[args]),
  switchNameservers:(args)=>bridgeRpc("provider","switchNameservers",[args]),
};
const peerRecoveryProxy = {
  inspectComputer:()=>bridgeRpc("peerRecovery","inspectComputer"),
  restartComputer:(args)=>bridgeRpc("peerRecovery","restartComputer",[args]),
};

const plannerContinuation = new PlannerContinuationStore({
  file: path.join(userDataRoot, "planner-continuation.json"),
});
plannerContinuation.recoverConnectedTransports("connection_host_restart");

let fileDeliveryCloudClient=null;
const nativeChromeBroker = await startNativeMessagingBroker({
  port:Number(process.env.OWL_NATIVE_CHROME_PORT||"8795"),
  configPath:path.join(userDataRoot,"native-chrome","broker.json")
}).catch(error=>{
  record("warn","chrome-native","Native Messaging unavailable",{code:error?.code||"NATIVE_BROKER_START_FAILED"});
  return null;
});
const uploadBroker=createAgentUploadBroker();
const userChromeBridge = nativeChromeBroker
  ? createNativeChromeBridge({broker:nativeChromeBroker,uploadBroker})
  : null;
const mcpServer = await startOwlMcpHttpServer({
  userChromeBridge,
  port: mcpPort,
  runtimeBaseUrl,
  runtimeToken,
  mcpToken,
  fallbackOwnerId,
  agentInbox: agentInboxProxy,
  remoteDeviceControl: remoteDeviceProxy,
  mailService: mailProxy,
  providerOperations: providerProxy,
  peerRecovery: peerRecoveryProxy,
  plannerContinuation,
  fileDelivery: {
    send:async (path,authorize)=>{
      if(!fileDeliveryCloudClient)throw new Error("Sign in and enroll this device with OWL Cloud first.");
      return sendAuthorizedFile(path,authorize,fileDeliveryCloudClient);
    },
    revoke:async id=>{
      if(!fileDeliveryCloudClient)throw new Error("OWL Cloud device is not connected.");
      return fileDeliveryCloudClient.revokeFileDelivery(id);
    },
  },
  onEvent(level, message, meta) {
    record(level, "mcp", message, meta);
  },
});

const tunnelSupervisor = new TunnelSupervisor({
  onEvent(level, message, meta) {
    record(level, "tunnel", message, meta);
  },
});

const cloudCallTimings = createCallTimingJournal({
  root: path.join(userDataRoot, "connectivity", "cloud-call-timings"),
});
const cloudMcpCompletionStore = new CloudMcpCompletionStore({
  root: path.join(userDataRoot, "connectivity", "cloud-mcp-completions"),
});
const cloudMcpExecutor = new LocalMcpExecutor({
  mcpUrl: mcpServer.url,
  mcpToken,
  onEvent(level, message, meta) {
    record(level, "cloud-mcp-executor", message, meta);
  },
});
let cloudMcpConsumer = null;
let cloudMcpConfig = null;

async function stopCloudMcpConsumer() {
  const current = cloudMcpConsumer;
  fileDeliveryCloudClient = null;
  cloudMcpConsumer = null;
  cloudMcpConfig = null;
  if (current) await current.stop();
}

async function configureCloudMcpConsumer(config = {}) {
  const baseUrl = String(config.baseUrl ?? "").trim();
  const deviceCredential = String(config.deviceCredential ?? "").trim();
  const deviceId = String(config.deviceId ?? "").trim();
  if (!baseUrl || !deviceCredential || !deviceId) {
    const error = new Error("Cloud MCP requires baseUrl, deviceId, and deviceCredential.");
    error.code = "CLOUD_MCP_CONFIG_INVALID";
    throw error;
  }

  await stopCloudMcpConsumer();
  const client = new CloudHttpClient({ baseUrl, deviceCredential });
  const consumer = new CloudMcpCallConsumer({
    cloudClient: client,
    executor: cloudMcpExecutor,
    completionStore: cloudMcpCompletionStore,
    timingJournal: cloudCallTimings,
    pollIntervalMs: config.pollIntervalMs,
    leaseMs: config.leaseMs,
    onEvent(level, message, meta) {
      record(level, "cloud-mcp", message, meta);
    },
  });
  cloudMcpConfig = { baseUrl, deviceId };
  cloudMcpConsumer = consumer;
  await consumer.start();
  fileDeliveryCloudClient = client;
  return consumer.snapshot();
}

function authorized(req) {
  return req.headers.authorization === `Bearer ${controlToken}`;
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  if (authorized(req)) return next();
  res.status(401).json({ ok: false, error: { code: "UNAUTHORIZED" } });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "owl-connection-host",
    pid: process.pid,
    startedAt,
    runtimeBaseUrl,
    mcp: {
      status: "running",
      url: mcpServer.url,
      ...mcpServer.healthSummary(),
    },
    tunnel: tunnelSupervisor.status(),
    cloudMcp: {
      configured: Boolean(cloudMcpConfig),
      config: cloudMcpConfig,
      consumer: cloudMcpConsumer?.snapshot?.() ?? null,
    },
    eventCursor: eventSequence,
  });
});

// Privileged local Desktop control plane, never an MCP tool.
const observationRuntime=(sessionId)=>new RuntimeHttpClient({baseUrl:runtimeBaseUrl,sessionId,token:runtimeToken});
app.get("/observation/candidates",async(_req,res)=>{
  try{
    const principal=observationPrincipal(await observationRuntime("desktop:observation").runtimeAccess());
    res.json({ok:true,result:plannerContinuation.observation.candidates(principal)});
  }catch{res.status(403).json({ok:false,error:{code:"OBSERVATION_NOT_AUTHORIZED"}});}
});
app.post("/observation/grants",async(req,res)=>{
  try{
    const grant=req.body;
    const result=await plannerContinuation.observation.approve(grant,observationRuntime(grant?.scope?.observerOwnerId));
    res.json({ok:true,result});
  }catch{res.status(403).json({ok:false,error:{code:"OBSERVATION_NOT_AUTHORIZED"}});}
});
app.post("/observation/revoke",async(req,res)=>{
  try{
    const principal=observationPrincipal(await observationRuntime("desktop:observation").runtimeAccess());
    if(!principal)throw new Error("OBSERVATION_NOT_AUTHORIZED");
    res.json({ok:true,result:plannerContinuation.observation.revoke(req.body?.observerOwnerId,principal)});
  }catch{res.status(403).json({ok:false,error:{code:"OBSERVATION_NOT_AUTHORIZED"}});}
});

app.get("/missions/reviews", (_req, res) => {
  res.json({ ok: true, result: plannerContinuation.listMissionReviews() });
});

app.get("/missions/reviews/:workstreamId", (req, res) => {
  const owner = plannerContinuation.get(req.params.workstreamId);
  const scope = missionApprovalScope(owner,null);
  if (!owner?.workstream || owner.workstream.status === "completed" || !scope) {
    return res.status(404).json({ ok: false, error: { code: "MISSION_NOT_FOUND" } });
  }
  res.json({ ok: true, result: {
    workstreamId: req.params.workstreamId,
    status: owner.workstream.status,
    scope,
  } });
});

app.post("/missions/reviews/:workstreamId/approve", (req, res) => {
  // Only OWL Desktop may create the OS-protected human signature.
  // This authenticated endpoint verifies it against the canonical signer record.
  const id = req.params.workstreamId;
  const signature = req.body?.signature;
  const expectedDigest = req.body?.digest;
  if (!/^owl-workstream:[\w-]+$/.test(id) ||
      typeof signature !== "string" || !signature ||
      typeof expectedDigest !== "string") {
    return res.status(400).json({ ok: false, error: { code: "MISSION_APPROVAL_PAYLOAD_INVALID" } });
  }
  const owner = plannerContinuation.get(id);
  const proposed = missionApprovalScope(owner,null);
  const ids = req.body?.enabledPermissionIds;
  let scope;
  try {
    scope = ids === undefined ? proposed : selectMissionExecutionPermissions(proposed,ids);
  } catch (error) {
    return res.status(400).json({ok:false,error:{code:error?.code||"MISSION_PERMISSION_SELECTION_INVALID"}});
  }
  if (!owner?.workstream || owner.workstream.status === "completed" ||
      !scope?.workspaceRoot || !scope.allowedRepositories.includes(path.basename(scope.workspaceRoot))) {
    return res.status(409).json({ ok: false, error: { code: "MISSION_SCOPE_INCOMPLETE" } });
  }
  if (expectedDigest !== missionApprovalDigest(scope)) {
    return res.status(409).json({ ok: false, error: { code: "MISSION_SCOPE_CHANGED_DURING_REVIEW" } });
  }
  try {
    const result = plannerContinuation.attachMissionApproval(
      id,signature,undefined,
      ids === undefined ? {} : {enabledPermissionIds:ids},
    );
    record("info", "mission", "Human-signed mission approval verified by Connection Host", {
      workstreamId: id, digest: result.digest,
    });
    res.json({ ok: true, result });
  } catch (error) {
    res.status(409).json({ ok: false, error: { code: error?.code || "MISSION_APPROVAL_REJECTED" } });
  }
});

app.post("/missions/reviews/:workstreamId/revoke", (req, res) => {
  const id=req.params.workstreamId;
  if(!/^owl-workstream:[\w-]+$/.test(id))
    return res.status(400).json({ok:false,error:{code:"MISSION_WORKSTREAM_ID_REQUIRED"}});
  try{
    const result=plannerContinuation.revokeMissionApproval(id);
    record("info","mission","Inline permission switch revoked mission approval",{workstreamId:id});
    res.json({ok:true,result});
  }catch(error){
    res.status(409).json({ok:false,error:{code:error?.code||"MISSION_REVOKE_FAILED"}});
  }
});

app.get("/events", (req, res) => {
  const afterSeq = Math.max(0, Number(req.query.afterSeq ?? 0) || 0);
  const limit = Math.min(
    Math.max(Number(req.query.limit ?? 80) || 80, 1),
    200,
  );
  const rows = events
    .filter((event) => Number(event.seq ?? 0) > afterSeq)
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    .slice(0, limit);
  res.json({
    ok: true,
    cursor:
      rows.length > 0
        ? Number(rows[rows.length - 1].seq ?? afterSeq)
        : afterSeq,
    latestCursor: eventSequence,
    events: rows,
  });
});

app.get("/diagnostics", (_req, res) => {
  res.json({
    ok: true,
    service: "owl-connection-host",
    pid: process.pid,
    startedAt,
    runtimeBaseUrl,
    mcp: {
      status: "running",
      url: mcpServer.url,
      ...mcpServer.snapshot(),
    },
    tunnel: tunnelSupervisor.status(),
    cloudMcp: {
      configured: Boolean(cloudMcpConfig),
      config: cloudMcpConfig,
      consumer: cloudMcpConsumer?.snapshot?.() ?? null,
      completionStore: cloudMcpCompletionStore.snapshot(),
    },
    eventCursor: eventSequence,
    events: events.slice(0, 120),
  });
});

app.post("/connectivity/wake-recheck", async (_req, res) => {
  const result = await recheckConnectivityAfterWake({ tunnelSupervisor, cloudMcpConsumer });
  record("info", "wake-recovery", "Connectivity Host re-probed after resume", {
    tunnelChecked: result.tunnelChecked,
    cloudMcpChecked: result.cloudMcpChecked,
    tunnelReady: result.tunnel?.ready ?? null,
    cloudMcpReady: result.cloudMcp?.ready ?? null,
    errors: result.errors,
  });
  res.json({ ok: true, result });
});

app.post("/tunnel/start", async (req, res) => {
  try {
    const result = await tunnelSupervisor.start(req.body ?? {});
    res.json({ ok: true, result });
  } catch (error) {
    res.status(400).json({
      ok: false,
      error: {
        code: error?.code ?? "TUNNEL_START_FAILED",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
});

app.post("/tunnel/restart", async (req, res) => {
  try {
    const result = await tunnelSupervisor.restart(req.body ?? {});
    res.json({ ok: true, result });
  } catch (error) {
    res.status(400).json({
      ok: false,
      error: {
        code: error?.code ?? "TUNNEL_RESTART_FAILED",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
});

app.post("/tunnel/stop", async (_req, res) => {
  const result = await tunnelSupervisor.stop();
  res.json({ ok: true, result });
});

app.post("/cloud-mcp/configure", async (req, res) => {
  try {
    const result = await configureCloudMcpConsumer(req.body ?? {});
    res.json({ ok: true, result });
  } catch (error) {
    res.status(400).json({
      ok: false,
      error: {
        code: error?.code ?? "CLOUD_MCP_CONFIGURE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
});

app.post("/cloud-mcp/wake", (_req, res) => {
  res.json({ ok: true, accepted: cloudMcpConsumer?.wake() ?? false });
});

app.post("/cloud-mcp/stop", async (_req, res) => {
  await stopCloudMcpConsumer();
  res.json({ ok: true, result: { state: "stopped" } });
});

const startedAt = new Date().toISOString();
const listener = await new Promise((resolve, reject) => {
  const candidate = app.listen(controlPort, "127.0.0.1", () =>
    resolve(candidate),
  );
  candidate.once("error", reject);
});
record("info", "connection-host", "OWL Connection Host started", {
  pid: process.pid,
  controlPort,
  mcpUrl: mcpServer.url,
});

console.log(
  `OWL Connection Host listening on http://127.0.0.1:${controlPort} · MCP ${mcpServer.url}`,
);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  record("info", "connection-host", "OWL Connection Host stopping", { signal });

  const results = await Promise.allSettled([
    boundedStep(
      "Connection Host HTTP listener close",
      () =>
        new Promise((resolve, reject) => {
          listener.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
      2_500,
    ),
    boundedStep("Tunnel stop", () => tunnelSupervisor.stop(), 6_000),
    boundedStep("Cloud MCP consumer stop", () => stopCloudMcpConsumer(), 5_000),
    boundedStep("OWL MCP close", () => mcpServer.close(), 5_000),
    boundedStep("User Chrome native bridge close", () => userChromeBridge?.close(), 3_000),
    boundedStep("Native Messaging broker close", () => nativeChromeBroker?.close(), 3_000),
    boundedStep("Upload file staging cleanup", () => uploadBroker.close(), 5_000),
  ]);

  const labels = ["listener", "tunnel", "cloud-mcp", "mcp", "user-chrome-native", "native-messaging-broker", "upload-file-cleanup"];
  results.forEach((result, index) => {
    if (result.status !== "rejected") return;
    record("warn", "connection-host", "Shutdown step did not complete cleanly", {
      step: labels[index],
      message:
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason),
      code: result.reason?.code ?? null,
    });
  });

  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
