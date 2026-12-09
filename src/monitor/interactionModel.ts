import type { ActivityEntry } from "../types";

export type McpInteraction = {
  id: string;
  tool: string;
  clientKind: string | null;
  clientLabel: string;
  transportSessionId: string | null;
  runtimeSessionId: string | null;
  workstreamId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  status: "running" | "success" | "error" | "progress" | "interrupted";
  durationMs: number | null;
  requestPreview: string | null;
  responsePreview: string | null;
  errorCode: string | null;
  traceId?: string | null;
  ownerSource?: string | null;
  ownerStable?: boolean | null;
  browserOwnerId?: string | null;
  browserOwnerSource?: string | null;
  browserPageId?: number | null;
  processId?: string | null;
  resourceLane?: string | null;
  browserDeliveryPhase?: string | null;
  outcomeUncertain?: boolean;
  pairing?: "paired" | "request-only" | "response-only";
  queueWaitMs?: number | null;
  executionDurationMs?: number | null;
  executionPhase?: string | null;
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function clientLabel(kind: string | null, explicit: string | null): string {
  if (explicit?.trim()) return explicit.trim();
  switch (kind) {
    case "chatgpt":
      return "ChatGPT";
    case "worker":
      return "Worker";
    case "cloud":
      return "OWL Cloud";
    case "agent":
      return "Agent";
    case "desktop":
    case "mcp":
    default:
      return "MCP client";
  }
}

export function buildMcpInteractionFeed(
  activity: ActivityEntry[],
  limit = 30,
  now = Date.now(),
  runningStaleMs = 30_000,
): McpInteraction[] {
  const byId = new Map<string, McpInteraction>();

  for (const entry of activity) {
    if (entry.source !== "mcp") continue;
    const meta = entry.meta ?? {};
    if (meta.eventKind !== "mcp_interaction") continue;
    const id = text(meta.interactionId);
    const tool = text(meta.tool);
    const phase = text(meta.phase);
    if (!id || !tool || (phase !== "request" && phase !== "response")) continue;

    const existing =
      byId.get(id) ??
      ({
        id,
        tool,
        clientKind: text(meta.clientKind),
        clientLabel: clientLabel(text(meta.clientKind), text(meta.clientLabel)),
        transportSessionId: text(meta.transportSessionId),
        runtimeSessionId: text(meta.runtimeSessionId),
        workstreamId: text(meta.workstreamId),
        startedAt: null,
        completedAt: null,
        status: "running",
        durationMs: null,
        requestPreview: null,
        responsePreview: null,
        errorCode: null,
      } satisfies McpInteraction);

    existing.clientKind = text(meta.clientKind) ?? existing.clientKind;
    existing.clientLabel = clientLabel(
      existing.clientKind,
      text(meta.clientLabel) ?? existing.clientLabel,
    );
    existing.transportSessionId =
      text(meta.transportSessionId) ?? existing.transportSessionId;
    existing.runtimeSessionId =
      text(meta.runtimeSessionId) ?? existing.runtimeSessionId;
    existing.workstreamId = text(meta.workstreamId) ?? existing.workstreamId;
    existing.traceId = text(meta.traceId) ?? existing.traceId ?? null;
    existing.ownerSource = text(meta.ownerSource) ?? existing.ownerSource ?? null;
    existing.ownerStable = typeof meta.ownerStable==="boolean" ? meta.ownerStable : existing.ownerStable ?? null;
    existing.browserOwnerId = text(meta.browserOwnerId) ?? existing.browserOwnerId ?? null;
    existing.browserOwnerSource = text(meta.browserOwnerSource) ?? existing.browserOwnerSource ?? null;
    existing.browserPageId = typeof meta.browserPageId==="number" ? meta.browserPageId : existing.browserPageId ?? null;
    existing.processId = text(meta.processId) ?? existing.processId ?? null;
    existing.resourceLane = text(meta.resourceLane) ?? existing.resourceLane ?? null;
    existing.browserDeliveryPhase = text(meta.browserDeliveryPhase) ?? existing.browserDeliveryPhase ?? null;
    existing.outcomeUncertain = meta.outcomeUncertain===true || existing.outcomeUncertain===true;

    if (phase === "request") {
      existing.startedAt = entry.at;
      existing.requestPreview = text(meta.payload);
    } else {
      existing.completedAt = entry.at;
      existing.responsePreview = text(meta.payload);
      existing.durationMs =
        typeof meta.durationMs === "number" ? meta.durationMs : null;
      existing.queueWaitMs =
        typeof meta.queueWaitMs === "number" ? meta.queueWaitMs : null;
      existing.executionDurationMs =
        typeof meta.executionDurationMs === "number" ? meta.executionDurationMs : null;
      existing.executionPhase = text(meta.executionPhase);
      existing.status =
        meta.status === "error"
          ? "error"
          : meta.status === "progress_required"
            ? "progress"
            : "success";
      existing.errorCode =
        existing.status === "error" ? text(meta.code) : null;
    }
    byId.set(id, existing);
  }

  for (const interaction of byId.values()) {
    interaction.pairing = interaction.startedAt && interaction.completedAt ? "paired" : interaction.startedAt ? "request-only" : "response-only";
    if (interaction.status !== "running") continue;
    const startedAt = Date.parse(interaction.startedAt ?? "");
    if (!Number.isFinite(startedAt) || now - startedAt <= runningStaleMs) continue;
    interaction.status = "interrupted";
    // A stale observation is not a completed, failed or cancelled command.
    interaction.outcomeUncertain = true;
    interaction.errorCode = "MCP_RESPONSE_NOT_OBSERVED";
    interaction.responsePreview =
      "No response event observed. Actual execution/delivery remains unverified; inspect the original operation before retrying.";
  }

  return [...byId.values()]
    .sort((a, b) => {
      const at = Date.parse(a.completedAt ?? a.startedAt ?? "") || 0;
      const bt = Date.parse(b.completedAt ?? b.startedAt ?? "") || 0;
      return bt - at;
    })
    .slice(0, Math.max(1, limit));
}
