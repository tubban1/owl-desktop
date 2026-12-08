import { createHash } from "node:crypto";

export const OWL_OWNER_HEADER = "x-owl-owner-id";
export const LEGACY_OWNER_HEADER = "x-computer-mcp-owner-id";
export const OWL_CLIENT_KIND_HEADER = "x-owl-client-kind";
export const OWL_CLIENT_LABEL_HEADER = "x-owl-client-label";

function firstHeader(headers, name) {
  const value = headers?.[name];
  const candidate = Array.isArray(value) ? value[0] : value;
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (!trimmed || trimmed.length > 512) return undefined;
  return trimmed;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function clientMetadata(headers, fallbackKind) {
  const requestedKind = firstHeader(headers, OWL_CLIENT_KIND_HEADER);
  const allowedKinds = new Set([
    "chatgpt",
    "worker",
    "cloud",
    "desktop",
    "agent",
    "mcp",
  ]);
  const clientKind = allowedKinds.has(requestedKind)
    ? requestedKind
    : fallbackKind;
  const requestedLabel = firstHeader(headers, OWL_CLIENT_LABEL_HEADER);
  return {
    clientKind,
    clientLabel: requestedLabel ? requestedLabel.slice(0, 80) : null,
  };
}

export function resolveOwnerIdentity(
  headers,
  transportSessionId,
  fallbackOwnerId,
) {
  const explicit =
    firstHeader(headers, OWL_OWNER_HEADER) ??
    firstHeader(headers, LEGACY_OWNER_HEADER);

  if (explicit) {
    return {
      runtimeSessionId: `owl-owner:${digest(explicit)}`,
      stable: true,
      source: explicit.startsWith("cloud-call:") ? "cloud-call" : "explicit-header",
      ...clientMetadata(headers, "chatgpt"),
    };
  }

  const requestedKind = firstHeader(headers, OWL_CLIENT_KIND_HEADER);
  const fallback =
    typeof fallbackOwnerId === "string" ? fallbackOwnerId.trim() : "";
  if (fallback && fallback.length <= 512 && requestedKind === "desktop") {
    return {
      runtimeSessionId: `owl-owner:${digest(fallback)}`,
      stable: true,
      source: "desktop-session",
      ...clientMetadata(headers, "desktop"),
    };
  }

  const transport =
    typeof transportSessionId === "string" ? transportSessionId.trim() : "";
  if (transport && !transport.startsWith("bootstrap:")) {
    return {
      runtimeSessionId: `owl-owner:${digest(`mcp-session:${transport}`)}`,
      // A transport session is useful for connection isolation, but it is not
      // a durable logical owner. ChatGPT/Tunnel may create a fresh transport
      // between tool calls or after reconnect. Treating that identity as
      // stable fragments one logical workflow into many Runtime owners.
      stable: false,
      source: "transport-session",
      ...clientMetadata(headers, "mcp"),
    };
  }

  return {
    runtimeSessionId: `owl-mcp:${transport || "bootstrap"}`,
    stable: false,
    source: "transport-bootstrap",
    ...clientMetadata(headers, "mcp"),
  };
}
