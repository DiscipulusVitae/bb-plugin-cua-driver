import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  CATALOG,
  CATALOG_BY_NAME,
  PLUGIN_MANAGED_ARGUMENTS,
  TARGETED_BROWSER_TOOLS,
  advertisedSchema,
  checkAuthorizedHostToolRestriction,
  classifyUpstreamTool,
  preferredAuthorizedHostDeliveryMode,
  withDeliveryModeDefault,
  overridableSchema,
  toolNamesForGroups,
  upstreamSchemaAcceptsSession,
  type CatalogEntry,
  type ToolGroup,
} from "./src/catalog.js";
import {
  IDLE_INSTALL_STATE,
  catalogToolSchema,
  driverStatusSchema,
  hostContract,
  hostSignals,
  installStateSchema,
  type DriverGrant,
  type DriverStatus,
  type InstallState,
  type ToolCallResult,
} from "./src/contract.js";
import {
  DEFAULT_POLICY,
  PROVIDER_OVERRIDES,
  ROUTING_MODES,
  describeDecision,
  hasNativeComputerUse,
  normalizePolicy,
  resolveProviderDecision,
  type ProviderOverride,
  type RoutingMode,
  type RoutingPolicy,
} from "./src/policy.js";
import { UPSTREAM_DRIVER_VERSION, UPSTREAM_SCHEMAS } from "./src/upstream-schemas.generated.js";

const OVERRIDES_KEY = "policy-overrides";
const STATUS_KEY_PREFIX = "driver-status:";
const SKILL_NAME = "cua-computer-use";
const REALTIME_CHANNEL = "state-changed";
const SESSION_LABEL_MAX = 125;
const STATUS_FRESH_MS = 30_000;
const DEGRADED_STATUS_FRESH_MS = 5_000;
const SETTINGS_PATH = "/settings/plugins/cua-driver";

export const INSTALL_INSTRUCTIONS = [
  "Install Cua Driver on the machine that runs this thread:",
  "  macOS/Linux: /bin/bash -c \"$(curl -fsSL https://cua.ai/driver/install.sh)\"",
  "  Windows:     irm https://cua.ai/driver/install.ps1 | iex",
  "Then run `cua-driver doctor`. On macOS also run `cua-driver permissions grant` and approve Accessibility and Screen Recording.",
  "Docs: https://cua.ai/docs/how-to-guides/driver/install",
].join("\n");

const providerViewSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    available: z.boolean(),
    native: z.boolean(),
    override: z.enum(PROVIDER_OVERRIDES),
    decision: z.enum(["cua", "native", "off"]),
    decisionLabel: z.string(),
  })
  .strict();

const hostViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["connected", "disconnected"]),
    driver: driverStatusSchema.nullable(),
    install: installStateSchema,
  })
  .strict();

const stateSchema = z
  .object({
    mode: z.enum(ROUTING_MODES),
    groups: z.object({ browser: z.boolean(), clipboard: z.boolean(), passthrough: z.boolean() }).strict(),
    providers: z.array(providerViewSchema),
    hosts: z.array(hostViewSchema),
    toolNames: z.array(z.string()),
  })
  .strict();

export const rpcContract = defineRpcContract({
  getState: { input: z.null(), output: stateSchema },
  setMode: { input: z.object({ mode: z.enum(ROUTING_MODES) }).strict(), output: stateSchema },
  setOverride: {
    input: z.object({ providerId: z.string().min(1), override: z.enum(PROVIDER_OVERRIDES) }).strict(),
    output: stateSchema,
  },
  refreshStatus: {
    input: z.object({ hostId: z.string().min(1) }).strict(),
    output: driverStatusSchema,
  },
  listTools: {
    input: z.object({ hostId: z.string().min(1) }).strict(),
    output: z.object({ tools: z.array(catalogToolSchema) }).strict(),
  },
  installDriver: {
    input: z.object({ hostId: z.string().min(1) }).strict(),
    output: installStateSchema,
  },
  installState: {
    input: z.object({ hostId: z.string().min(1) }).strict(),
    output: installStateSchema,
  },
  grantPermissions: {
    input: z.object({ hostId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), output: z.string() }).strict(),
  },
});

type State = z.infer<typeof stateSchema>;

interface SettingsSnapshot {
  mode: RoutingMode;
  browserTools: boolean;
  clipboardTools: boolean;
  passthroughTools: boolean;
  signedInBrowserProfiles: boolean;
  sessionPrefix: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionLabel(prefix: string, threadId: string): string {
  const raw = `${prefix}-${threadId}`.replace(/[^A-Za-z0-9._-]+/g, "-");
  return raw.slice(0, SESSION_LABEL_MAX);
}

function missingMacPermissions(status: DriverStatus): string[] {
  if (status.platform !== "darwin" || !status.installed) return [];
  const missing: string[] = [];
  if (status.permissions?.accessibility !== true) missing.push("Accessibility");
  if (status.permissions?.screenRecording !== true) missing.push("Screen Recording");
  return missing;
}

function isHelperStandby(status: DriverStatus | null | undefined): boolean {
  const mode = status?.endpoint?.mode;
  return (mode === "on-demand" || mode === "authorized-host") && status?.daemonRunning === false && status?.health?.overall === "standby";
}

function hasAuthorizedHostWindowGeometry(status: DriverStatus | null | undefined): boolean {
  const endpoint = status?.endpoint;
  return endpoint?.mode === "authorized-host" &&
    typeof endpoint.ownerGeneration === "string" && endpoint.ownerGeneration.length > 0 &&
    typeof endpoint.chromePid === "number" && endpoint.chromePid > 0 &&
    Array.isArray(endpoint.allowedWindowIds) && endpoint.allowedWindowIds.length > 0;
}

function readinessLine(status: DriverStatus | null): string {
  if (status === null) {
    return `Cua Driver readiness on this machine is unknown; call cua_status before the first desktop action. Setup: ${SETTINGS_PATH}`;
  }
  if (!status.installed) return `Cua Driver is NOT installed on this machine. ${INSTALL_INSTRUCTIONS}`;
  const parts = [`Cua Driver ${status.version ?? "(unknown version)"} is installed.`];
  const missing = missingMacPermissions(status);
  if (missing.length > 0) {
    parts.push(
      `macOS permissions are missing or unconfirmed: ${missing.join(", ")}. Open ${SETTINGS_PATH}, expand this machine, and select Grant macOS permissions.`,
    );
  }
  if (isHelperStandby(status)) {
    parts.push(
      status.endpoint?.mode === "authorized-host"
        ? "Authorized Chrome (agent) CUA runtime is idle (starts automatically on the first CUA tool call)."
        : "On-demand CUA runtime is idle (starts automatically on the first CUA tool call).",
    );
  } else if (status.health?.overall === "unavailable" || status.health?.overall === "degraded") {
    parts.push(
      `Computer Use is NOT ready (${status.health?.summary ?? "runtime health degraded"}). Run \`bb cua status\` or open ${SETTINGS_PATH}.`,
    );
  } else if (status.daemonRunning === false) {
    parts.push("The driver service was not running at last check; the first call starts it on demand.");
  } else if (status.ready === false) {
    parts.push(
      `Computer Use is NOT ready (${status.health?.summary ?? "runtime health degraded"}). Run \`bb cua status\` or open ${SETTINGS_PATH}.`,
    );
  }
  if (status.updateAvailable === true && status.latestVersion !== null) {
    parts.push(`Cua Driver ${status.latestVersion} is available; tell the user they can update from ${SETTINGS_PATH} or with \`bb cua update --yes\`.`);
  }
  return parts.join(" ");
}

function setupGuidance(status: DriverStatus, hostId: string, upstream?: string): string | null {
  if (!status.installed) {
    return [
      "Computer Use setup is required because Cua Driver is not installed on this machine.",
      `[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, and select **Install Cua Driver**.`,
      `CLI alternative: \`bb cua install --yes --host ${hostId}\`. Retry the tool after the checklist shows Ready.`,
    ].join("\n\n");
  }
  const missing = missingMacPermissions(status);
  if (missing.length > 0) {
    return [
      `Computer Use setup is required. macOS permissions are missing or unconfirmed: **${missing.join(", ")}**.`,
      `[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, and select **Grant macOS permissions**. Approve the system prompts; a one-time direct-capture prompt may also appear on the first screenshot.`,
      `CLI alternative: \`bb cua grant --host ${hostId}\`. Retry the tool after the checklist shows Ready.`,
    ].join("\n\n");
  }
  if (isHelperStandby(status)) {
    return null;
  }
  if (status.health !== undefined && status.health !== null && status.health.overall === "unavailable") {
    return [
      `Computer Use is unavailable on ${hostId} and cannot run \`${upstream ?? "this tool"}\`: ${status.health.summary ?? "runtime helper error"}.`,
      `[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, check its setup, or run \`bb cua status --host ${hostId}\`.`,
    ].join("\n\n");
  }
  if (status.health !== undefined && status.health !== null && status.health.overall === "degraded") {
    const policy = upstream !== undefined ? classifyUpstreamTool(upstream) : null;
    if (policy?.capability === "read" && (upstream === "health_report" || upstream === "check_permissions" || upstream === "check_for_update" || upstream === "get_guide" || upstream === "get_config")) {
      return null;
    }
    const caps = status.health.capabilities;
    const noDisplay = caps !== undefined && caps.accessibility === false && caps.capture === false;
    const needsCapture = policy?.capability === "capture" && caps?.capture === false;
    const needsInput = policy?.capability === "input" && caps?.input === false;
    if (noDisplay || needsCapture || needsInput || (status.ready === false && caps === undefined)) {
      return [
        `Computer Use is degraded on ${hostId} and cannot run \`${upstream ?? "this tool"}\`: ${status.health.summary ?? "runtime unhealthy"}.`,
        `[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, check its setup, or run \`bb cua status --host ${hostId}\`.`,
      ].join("\n\n");
    }
  }
  return null;
}

function toolResultText(result: ToolCallResult): string {
  const content = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  if (result.structured === undefined) return content;
  try {
    return `${content}\n${JSON.stringify(result.structured)}`;
  } catch {
    return content;
  }
}

export function stripManagedArguments(raw: Record<string, unknown>): Record<string, unknown> {
  const value: Record<string, unknown> = { ...raw };
  for (const key of PLUGIN_MANAGED_ARGUMENTS) delete value[key];
  return value;
}

/**
 * What reaches Cua Driver. Meta tools validate their own small schemas; every
 * upstream tool forwards the agent's object untouched (minus arguments the
 * plugin owns), so Cua Driver is the single validator of its own API.
 */
export function forwardableArguments(
  entry: CatalogEntry,
  raw: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (entry.parameters !== null) {
    const parsed = entry.parameters.safeParse(raw ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: `Invalid arguments for ${entry.name}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`,
      };
    }
    return { ok: true, value: parsed.data as Record<string, unknown> };
  }
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `Arguments for ${entry.name} must be a JSON object.` };
  }
  return { ok: true, value: stripManagedArguments(raw as Record<string, unknown>) };
}

/** True when a browser_prepare call asks to attach to a person's own signed-in profile. */
export function requestsExistingProfile(tool: string, args: Readonly<Record<string, unknown>>): boolean {
  if (tool !== "browser_prepare") return false;
  const strategy = args.strategy;
  return typeof strategy === "object" && strategy !== null && (strategy as { kind?: unknown }).kind === "existing_profile";
}

/** Cua Driver ends a session with its transport; reusing the label is then refused. */
export function isEndedSessionFailure(result: ToolCallResult): boolean {
  return result.isError && /session '[^']*' has ended/i.test(toolResultText(result));
}

function isPermissionFailure(result: ToolCallResult): boolean {
  if (!result.isError) return false;
  return /permissions?_pending|permissions? (?:required|denied)|accessibility|screen[_ -]?recording|direct[_ -]?capture/i.test(
    toolResultText(result),
  );
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    mode: {
      type: "select",
      label: "Routing mode",
      description:
        "prefer-native: providers with their own computer use (Codex) keep it, everyone else gets Cua. cua-everywhere: Cua Driver for all providers. off: no Cua tools.",
      options: [...ROUTING_MODES],
      default: DEFAULT_POLICY.mode,
    },
    browserTools: {
      type: "boolean",
      label: "Browser tools",
      description: "Expose typed Chrome, Edge, and Electron page tools (get_browser_state, browser_click, browser_type, ...).",
      default: true,
    },
    clipboardTools: {
      type: "boolean",
      label: "Clipboard tools",
      description: "Expose clipboard_read and clipboard_write.",
      default: true,
    },
    passthroughTools: {
      type: "boolean",
      label: "Passthrough tools",
      description: "Expose cua_call and cua_describe so agents can reach every upstream tool, including recording and cursor themes.",
      default: true,
    },
    signedInBrowserProfiles: {
      type: "boolean",
      label: "Signed-in browser profiles",
      description:
        "Let browser tools attach to an existing, signed-in Chrome or Edge window. On authorized Chrome (agent), this also enables scoped foreground browser clicks and pointer actions on explicitly bound tabs. It does not enable desktop input/capture, new profile launches, or bypass system/browser confirmations. On macOS this restarts Cua Driver with --grant existing-profile. Turning it off blocks those attaches at once; the running service keeps the grant until it restarts (cua-driver stop).",
      default: false,
    },
    sessionPrefix: {
      type: "string",
      label: "Session label prefix",
      description: "Each active bb thread run gets its own Cua session label beginning with <prefix>-<threadId>, shown in the agent cursor badge.",
      default: "bb",
    },
  });

  function toSnapshot(values: {
    mode: string;
    browserTools: boolean;
    clipboardTools: boolean;
    passthroughTools: boolean;
    signedInBrowserProfiles: boolean;
    sessionPrefix: string;
  }): SettingsSnapshot {
    return {
      mode: ROUTING_MODES.includes(values.mode as RoutingMode) ? (values.mode as RoutingMode) : DEFAULT_POLICY.mode,
      browserTools: values.browserTools,
      clipboardTools: values.clipboardTools,
      passthroughTools: values.passthroughTools,
      signedInBrowserProfiles: values.signedInBrowserProfiles,
      sessionPrefix: values.sessionPrefix.trim().length > 0 ? values.sessionPrefix.trim() : "bb",
    };
  }

  let snapshot: SettingsSnapshot = toSnapshot(await settings.get());

  let overrides = normalizePolicy({
    mode: snapshot.mode,
    overrides: await bb.storage.kv.get<unknown>(OVERRIDES_KEY),
  }).overrides;
  const statusCache = new Map<string, DriverStatus>();
  const statusRefreshedAt = new Map<string, number>();
  const installByHost = new Map<string, InstallState>();
  const hostByThread = new Map<string, string>();
  const providerByThread = new Map<string, string>();
  const activeSessions = new Map<string, { hostId: string; label: string; usedExistingProfile: boolean }>();
  /** Hosts whose driver verified and served an existing-profile attach; keep the connection grant-stable. */
  const profileGrantHosts = new Set<string>();
  /** Bumped whenever sticky grants are invalidated so in-flight attaches cannot re-arm them. */
  const profileGrantHostEpochs = new Map<string, number>();
  let profileGrantSettingsEpoch = 0;
  const sessionEpoch = Date.now().toString(36);
  let sessionCounter = 0;
  /** tools/list as each machine reported it, keyed by host, for per-session schemas. */
  const liveSchemas = new Map<
    string,
    { version: string | null; generation: string | null; schemas: Map<string, Record<string, unknown>> }
  >();

  function endpointSupportsExistingProfileGrant(status: DriverStatus | undefined): boolean {
    const endpoint = status?.endpoint;
    if (endpoint === null || endpoint === undefined) return true;
    if (endpoint.supportsExistingProfileGrant !== undefined) return endpoint.supportsExistingProfileGrant;
    return endpoint.mode === "default";
  }

  function grantsForHost(hostId: string, toolName?: string, args: Record<string, unknown> = {}): DriverGrant[] {
    if (!snapshot.signedInBrowserProfiles) return [];
    const status = statusCache.get(hostId);
    if (!endpointSupportsExistingProfileGrant(status)) return [];
    // Authorized Chrome endpoints are provisioned with the mandatory launch grant
    // and verify it on every call, including targeted and foreground browser input.
    if (status?.endpoint?.mode === "authorized-host") return ["existing-profile"];
    // On ordinary desktop endpoints, request the driver launch grant only for an
    // actual existing-profile attach, or while an attached host connection is live
    // (changing grants mid-connection would rotate the proxy and end its sessions).
    // Native and isolated browser calls must keep working when the operator has
    // not started the daemon with the grant.
    if (toolName !== undefined && requestsExistingProfile(toolName, args)) return ["existing-profile"];
    return profileGrantHosts.has(hostId) ? ["existing-profile"] : [];
  }

  function clearHostProfileGrant(hostId: string): void {
    profileGrantHosts.delete(hostId);
    profileGrantHostEpochs.set(hostId, (profileGrantHostEpochs.get(hostId) ?? 0) + 1);
  }

  /** A dropped connection ended every session it carried; mint new labels next time. */
  function forgetHostSessions(hostId: string): void {
    for (const [threadId, session] of activeSessions) {
      if (session.hostId === hostId) activeSessions.delete(threadId);
    }
    clearHostProfileGrant(hostId);
  }

  function rememberSchemas(hostId: string, tools: ReadonlyArray<{ name: string; inputSchema: Record<string, unknown> }>): void {
    const cached = statusCache.get(hostId);
    liveSchemas.set(hostId, {
      version: cached?.version ?? null,
      generation: cached?.endpoint?.generation ?? null,
      schemas: new Map(
        tools.flatMap((tool) => {
          const schema = overridableSchema(tool.inputSchema);
          return schema === null ? [] : [[tool.name, schema] as const];
        }),
      ),
    });
  }

  async function listHostTools(hostId: string, signal?: AbortSignal) {
    if (!statusCache.has(hostId)) {
      await refreshStatus(hostId, true, signal).catch(() => null);
    }
    const callList = (grants: DriverGrant[]) =>
      host.call("listTools", { grants }, { hostId, ...(signal ? { signal } : {}) });
    const grants = grantsForHost(hostId);
    try {
      const result = await callList(grants);
      rememberSchemas(hostId, result.tools);
      return result;
    } catch (error) {
      if (
        isMissingExistingProfileGrantError(error) &&
        statusCache.get(hostId)?.endpoint?.mode !== "authorized-host" &&
        grants.length > 0
      ) {
        clearHostProfileGrant(hostId);
        const retryGrants = grantsForHost(hostId);
        if (retryGrants.length !== grants.length) {
          const result = await callList(retryGrants);
          rememberSchemas(hostId, result.tools);
          return result;
        }
      }
      throw error;
    }
  }

  function endSessionsMatching(predicate: (threadId: string, session: { hostId: string; label: string; usedExistingProfile: boolean }) => boolean, disconnectHost = false): void {
    const hostsToDisconnect = new Set<string>();
    for (const [threadId, session] of activeSessions) {
      if (!predicate(threadId, session)) continue;
      if (disconnectHost) hostsToDisconnect.add(session.hostId);
      endSession(threadId);
    }
    if (disconnectHost) {
      for (const hostId of hostsToDisconnect) {
        void host.call("disconnect", null, { hostId }).catch(() => undefined);
      }
    }
  }

  function applySettingsTransition(prev: SettingsSnapshot, next: SettingsSnapshot): void {
    if (prev.signedInBrowserProfiles && !next.signedInBrowserProfiles) {
      profileGrantSettingsEpoch += 1;
      profileGrantHosts.clear();
      endSessionsMatching((_tid, s) => s.usedExistingProfile, true);
      for (const [hostId, cached] of statusCache) {
        if (cached.endpoint?.mode === "authorized-host") {
          forgetHostSessions(hostId);
          void host.call("disconnect", null, { hostId }).catch(() => undefined);
        }
      }
    }
    if (prev.browserTools && !next.browserTools) {
      const disconnectNeeded = [...activeSessions.values()].some((s) => s.usedExistingProfile);
      endSessionsMatching(() => true, disconnectNeeded);
    }
    if (prev.mode !== "off" && next.mode === "off") {
      const disconnectNeeded = [...activeSessions.values()].some((s) => s.usedExistingProfile);
      endSessionsMatching(() => true, disconnectNeeded);
    }
  }

  settings.onChange((next) => {
    const prev = snapshot;
    snapshot = toSnapshot(next);
    applySettingsTransition(prev, snapshot);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "settings" });
  });

  for (const key of await bb.storage.kv.list(STATUS_KEY_PREFIX)) {
    const parsed = driverStatusSchema.safeParse(await bb.storage.kv.get<unknown>(key));
    if (parsed.success) statusCache.set(key.slice(STATUS_KEY_PREFIX.length), parsed.data);
  }

  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });

  host.experimental_onSignal("connectionChanged", ({ hostId, payload }) => {
    if (!payload.connected) forgetHostSessions(hostId);
    const cached = statusCache.get(hostId);
    if (cached !== undefined) {
      const next = { ...cached, connected: payload.connected };
      statusCache.set(hostId, next);
      void bb.storage.kv.set(`${STATUS_KEY_PREFIX}${hostId}`, next);
    }
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "connection", hostId });
  });
  host.experimental_onSignal("installChanged", ({ hostId, payload }) => {
    const previous = installByHost.get(hostId);
    installByHost.set(hostId, payload);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "install", hostId });
    if (previous?.running === true && !payload.running) {
      bb.log.info(`Cua Driver install on host ${hostId} finished: ${payload.ok ? "ok" : "failed"}`);
      void refreshStatus(hostId, true).catch((error: unknown) =>
        bb.log.warn(`status refresh after install failed on ${hostId}: ${errorMessage(error)}`),
      );
    }
  });
  host.experimental_onWorkerExit(({ hostId }) => {
    forgetHostSessions(hostId);
    const cached = statusCache.get(hostId);
    if (cached !== undefined) statusCache.set(hostId, { ...cached, connected: false });
    const install = installByHost.get(hostId);
    if (install?.running === true) {
      installByHost.set(hostId, {
        ...install,
        running: false,
        ok: false,
        step: "failed",
        tail: [...install.tail, "The host worker exited while the installer was running."],
      });
    }
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "worker-exit", hostId });
  });

  function policy(): RoutingPolicy {
    return { mode: snapshot.mode, overrides };
  }

  function enabledGroups(): Set<ToolGroup> {
    const groups = new Set<ToolGroup>(["desktop"]);
    if (snapshot.browserTools) groups.add("browser");
    if (snapshot.clipboardTools) groups.add("clipboard");
    if (snapshot.passthroughTools) groups.add("meta");
    return groups;
  }

  function enabledToolNames(): string[] {
    const names = toolNamesForGroups(enabledGroups());
    return snapshot.passthroughTools ? names : [...names, "cua_status"];
  }

  async function refreshStatus(hostId: string, probeDaemon: boolean, signal?: AbortSignal): Promise<DriverStatus> {
    const previous = statusCache.get(hostId);
    const status = await host.call("status", { probeDaemon }, { hostId, ...(signal ? { signal } : {}) });
    const prevGen = previous?.endpoint?.generation ?? null;
    const nextGen = status.endpoint?.generation ?? null;
    if (previous !== undefined && (previous.version !== status.version || prevGen !== nextGen)) {
      liveSchemas.delete(hostId);
      forgetHostSessions(hostId);
    }
    if (status.daemonRunning === false) clearHostProfileGrant(hostId);
    statusCache.set(hostId, status);
    statusRefreshedAt.set(hostId, Date.now());
    await bb.storage.kv.set(`${STATUS_KEY_PREFIX}${hostId}`, status);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "status", hostId });
    return status;
  }

  function rememberThreadProvider(threadId: string, rawProviderId: unknown): string | null {
    if (typeof rawProviderId !== "string") {
      providerByThread.delete(threadId);
      return null;
    }
    const trimmed = rawProviderId.trim();
    if (trimmed.length === 0) {
      providerByThread.delete(threadId);
      return null;
    }
    providerByThread.set(threadId, trimmed);
    if (providerByThread.size > 4096) {
      const oldest = providerByThread.keys().next().value;
      if (oldest !== undefined) providerByThread.delete(oldest);
    }
    return trimmed;
  }

  async function resolveHostId(threadId: string): Promise<string> {
    const cached = hostByThread.get(threadId);
    if (cached !== undefined && providerByThread.has(threadId)) return cached;
    const thread = await bb.sdk.threads.get({ threadId });
    if (!providerByThread.has(threadId)) rememberThreadProvider(threadId, thread.providerId);
    if (cached !== undefined) return cached;
    if (thread.environmentId === null) {
      throw new Error("This thread has no environment, so there is no machine to drive.");
    }
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    hostByThread.set(threadId, environment.hostId);
    if (hostByThread.size > 4096) {
      const oldest = hostByThread.keys().next().value;
      if (oldest !== undefined) hostByThread.delete(oldest);
    }
    return environment.hostId;
  }

  async function primaryHostId(): Promise<string> {
    const hosts = await bb.sdk.hosts.list();
    const connected = hosts.find((entry) => entry.status === "connected") ?? hosts[0];
    if (connected === undefined) throw new Error("No bb host is available.");
    return connected.id;
  }

  function sessionFor(threadId: string, hostId: string): { label: string; usedExistingProfile: boolean } {
    const active = activeSessions.get(threadId);
    if (active?.hostId === hostId) return active;
    sessionCounter += 1;
    const label = sessionLabel(snapshot.sessionPrefix, `${threadId}-${sessionEpoch}-${sessionCounter.toString(36)}`);
    const next = { hostId, label, usedExistingProfile: false };
    activeSessions.set(threadId, next);
    return next;
  }

  function checkUpstreamAuthorization(
    upstream: string,
    args: Record<string, unknown>,
    options: { threadId?: string; viaPassthrough?: boolean; hostId?: string },
  ): string | null {
    const viaPassthrough = options.viaPassthrough ?? false;
    if (viaPassthrough && !snapshot.passthroughTools) {
      return "Passthrough tools (cua_call) are disabled in Computer Use settings.";
    }
    if (snapshot.mode === "off") {
      return "Computer Use routing mode is Off.";
    }
    if (options.threadId !== undefined) {
      const providerId = providerByThread.get(options.threadId);
      if (providerId === undefined || providerId.trim().length === 0) {
        return "Thread provider identity could not be resolved; Computer Use request denied.";
      }
      if (resolveProviderDecision(policy(), providerId) !== "cua") {
        return `Computer Use is not enabled for provider ${providerId}.`;
      }
    }
    const toolPolicy = classifyUpstreamTool(upstream);
    if (toolPolicy === null) {
      return `Upstream tool "${upstream}" is not in the Computer Use allowlist.`;
    }
    if (toolPolicy.group === "denied") {
      return `Upstream tool "${upstream}" is disabled by Computer Use security policy.`;
    }
    if (!toolPolicy.typed && !snapshot.passthroughTools) {
      return `Upstream tool "${upstream}" requires Passthrough tools to be enabled.`;
    }
    if (toolPolicy.requiresScopedSession) {
      if (options.threadId === undefined) {
        return `Upstream tool "${upstream}" requires a scoped thread session and cannot run unscoped.`;
      }
      if (!upstreamSchemaAcceptsSession(upstream)) {
        return `Upstream tool "${upstream}" does not declare a scoped session parameter in its schema.`;
      }
    }
    if (toolPolicy.group === "browser" && !snapshot.browserTools) {
      return "Browser tools are disabled in Computer Use settings.";
    }
    if (toolPolicy.group === "clipboard" && !snapshot.clipboardTools) {
      return "Clipboard tools are disabled in Computer Use settings.";
    }
    if (options.hostId !== undefined && statusCache.get(options.hostId)?.endpoint?.mode === "authorized-host") {
      const status = statusCache.get(options.hostId);
      const allowForegroundBrowserInput =
        snapshot.signedInBrowserProfiles &&
        status?.endpoint?.mode === "authorized-host" &&
        (status.endpoint.ownerMode === "GUI_OPERATOR" || status.endpoint.ownerMode === "HEADLESS_SERVICE") &&
        hasAuthorizedHostWindowGeometry(status);
      const restricted = checkAuthorizedHostToolRestriction(upstream, args, { allowForegroundBrowserInput });
      if (restricted !== null) return restricted;
      if (!snapshot.signedInBrowserProfiles && upstream === "page") {
        return `Signed-in browser profiles are turned off; "${upstream}" cannot inspect the shared browser without explicit approval.`;
      }
    }
    if (options.threadId !== undefined) {
      const session = activeSessions.get(options.threadId);
      if (session?.usedExistingProfile && !snapshot.signedInBrowserProfiles && toolPolicy.group === "browser") {
        endSession(options.threadId);
        return `Signed-in browser profiles were turned off, revoking this session's prepared browser target. Turn on **Signed-in browser profiles** in [Computer Use settings](${SETTINGS_PATH}) or retry in a fresh isolated browser session.`;
      }
    }
    if (requestsExistingProfile(upstream, args)) {
      if (options.hostId !== undefined && !endpointSupportsExistingProfileGrant(statusCache.get(options.hostId))) {
        return "Attaching to a signed-in browser profile (existing_profile) is not allowed on isolated/on-demand Cua Driver endpoints; use isolated_new instead.";
      }
      if (!snapshot.signedInBrowserProfiles) {
        return `Attaching to a signed-in browser profile is turned off. Ask the user to turn on **Signed-in browser profiles** in [Computer Use settings](${SETTINGS_PATH}) if they want this, or work in a separate browser.`;
      }
    }
    return null;
  }

  function isMissingExistingProfileGrantError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /--grant existing-profile|does not carry the requested grants/i.test(message);
  }

  async function callDriver(
    hostId: string,
    name: string,
    args: Record<string, unknown>,
    options: { threadId?: string; signal?: AbortSignal; viaPassthrough?: boolean },
  ): Promise<ToolCallResult> {
    const cleanArgs = stripManagedArguments(args);
    const sendAuthorized = async (label: string | undefined): Promise<ToolCallResult> => {
      // Re-verify authorization immediately prior to host dispatch so concurrent
      // settings/policy revocations during async status probes cannot race past.
      const revoked = checkUpstreamAuthorization(name, cleanArgs, { ...options, hostId });
      if (revoked !== null) return failure(revoked);
      const needsGrant = requestsExistingProfile(name, cleanArgs);
      const activeGrants = grantsForHost(hostId, name, cleanArgs);
      if (needsGrant && !activeGrants.includes("existing-profile")) {
        return failure(
          `Attaching to a signed-in browser profile is turned off or disallowed on this endpoint. Work in a separate browser (isolated_new), or check [Computer Use settings](${SETTINGS_PATH}).`,
        );
      }
      const settingsGrantEpoch = profileGrantSettingsEpoch;
      const hostGrantEpoch = profileGrantHostEpochs.get(hostId) ?? 0;
      const payload = { name, arguments: cleanArgs, grants: activeGrants, ...(label === undefined ? {} : { session: label }) };
      let result: ToolCallResult;
      try {
        result = await host.call(
          "callTool",
          payload,
          { hostId, ...(options.signal ? { signal: options.signal } : {}) },
        );
      } catch (error) {
        // A desktop daemon may have restarted without the launch grant while a
        // previously granted connection was open. Drop the stale sticky grant and
        // retry a non-attach call once without it; attaches keep failing closed.
        if (
          isMissingExistingProfileGrantError(error) &&
          statusCache.get(hostId)?.endpoint?.mode !== "authorized-host"
        ) {
          clearHostProfileGrant(hostId);
          if (!needsGrant) {
            const retryRevoked = checkUpstreamAuthorization(name, cleanArgs, { ...options, hostId });
            if (retryRevoked !== null) return failure(retryRevoked);
            const retryGrants = grantsForHost(hostId, name, cleanArgs);
            if (retryGrants.length !== activeGrants.length) {
              return host.call(
                "callTool",
                { ...payload, grants: retryGrants },
                { hostId, ...(options.signal ? { signal: options.signal } : {}) },
              );
            }
          }
        }
        throw error;
      }
      if (
        needsGrant &&
        !result.isError &&
        snapshot.signedInBrowserProfiles &&
        profileGrantSettingsEpoch === settingsGrantEpoch &&
        (profileGrantHostEpochs.get(hostId) ?? 0) === hostGrantEpoch
      ) {
        profileGrantHosts.add(hostId);
      }
      return result;
    };
    if (options.threadId === undefined) return sendAuthorized(undefined);
    const currentSession = sessionFor(options.threadId, hostId);
    if (requestsExistingProfile(name, cleanArgs) && endpointSupportsExistingProfileGrant(statusCache.get(hostId)) && snapshot.signedInBrowserProfiles) {
      currentSession.usedExistingProfile = true;
    }
    const result = await sendAuthorized(currentSession.label);
    if (!isEndedSessionFailure(result)) return result;
    const isAuthorizedHost = statusCache.get(hostId)?.endpoint?.mode === "authorized-host";
    const isTargetedBrowser =
      TARGETED_BROWSER_TOOLS.has(name) ||
      (name === "get_browser_state" && typeof cleanArgs.target_id === "string") ||
      name === "page";
    if (isAuthorizedHost && isTargetedBrowser) {
      return result;
    }
    // The driver ended this thread's session (for example after an idle
    // disconnect); a fresh label starts a new one. Retry exactly once after re-checking policy.
    activeSessions.delete(options.threadId);
    const retryDenied = checkUpstreamAuthorization(name, cleanArgs, { ...options, hostId });
    if (retryDenied !== null) return failure(retryDenied);
    const freshSession = sessionFor(options.threadId, hostId);
    if (requestsExistingProfile(name, cleanArgs) && endpointSupportsExistingProfileGrant(statusCache.get(hostId)) && snapshot.signedInBrowserProfiles) {
      freshSession.usedExistingProfile = true;
    }
    return sendAuthorized(freshSession.label);
  }

  function failure(text: string): ToolCallResult {
    return { content: [{ type: "text", text }], isError: true };
  }

  async function statusForTool(hostId: string, signal?: AbortSignal): Promise<DriverStatus> {
    const cached = statusCache.get(hostId);
    const refreshedAt = statusRefreshedAt.get(hostId);
    const ttl = cached?.ready === false || cached?.health?.overall === "degraded" ? DEGRADED_STATUS_FRESH_MS : STATUS_FRESH_MS;
    if (cached !== undefined && refreshedAt !== undefined && Date.now() - refreshedAt < ttl) return cached;
    return refreshStatus(hostId, true, signal);
  }

  async function ensureThreadProvider(threadId: string): Promise<void> {
    if (providerByThread.has(threadId)) return;
    const thread = await bb.sdk.threads.get({ threadId });
    rememberThreadProvider(threadId, thread.providerId);
    if (!hostByThread.has(threadId) && thread.environmentId !== null) {
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      hostByThread.set(threadId, environment.hostId);
    }
  }

  async function callConfiguredDriver(
    hostId: string,
    name: string,
    args: Record<string, unknown>,
    options: { threadId?: string; signal?: AbortSignal; viaPassthrough?: boolean },
  ): Promise<ToolCallResult> {
    if (options.threadId !== undefined) {
      await ensureThreadProvider(options.threadId);
    }
    const cleanArgs = stripManagedArguments(args);
    const denied = checkUpstreamAuthorization(name, cleanArgs, options);
    if (denied !== null) return failure(denied);

    const status = await statusForTool(hostId, options.signal);
    const endpointDenied = checkUpstreamAuthorization(name, cleanArgs, { ...options, hostId });
    if (endpointDenied !== null) return failure(endpointDenied);
    const guidance = setupGuidance(status, hostId, name);
    if (guidance !== null) return failure(guidance);

    const deliveryMode = preferredAuthorizedHostDeliveryMode(
      name,
      status.endpoint?.mode === "authorized-host" ? status.endpoint.ownerMode : null,
      snapshot.signedInBrowserProfiles,
      hasAuthorizedHostWindowGeometry(status),
    );
    const effectiveArgs =
      cleanArgs.delivery_mode === undefined && deliveryMode !== null
        ? { ...cleanArgs, delivery_mode: deliveryMode }
        : cleanArgs;
    if (status.endpoint?.mode === "authorized-host") {
      const restriction = checkAuthorizedHostToolRestriction(name, effectiveArgs, {
        allowForegroundBrowserInput:
          snapshot.signedInBrowserProfiles &&
          (status.endpoint.ownerMode === "GUI_OPERATOR" || status.endpoint.ownerMode === "HEADLESS_SERVICE") &&
          hasAuthorizedHostWindowGeometry(status),
      });
      if (restriction !== null) return failure(restriction);
    }
    const result = await callDriver(hostId, name, effectiveArgs, options);
    if (!isPermissionFailure(result)) return result;

    const refreshed = await refreshStatus(hostId, true, options.signal).catch(() => status);
    const recovery =
      setupGuidance(refreshed, hostId, name) ??
      [
        "Computer Use was blocked by a system permission while using Cua Driver.",
        `[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, run **Grant macOS permissions**, and retry after the checklist shows Ready.`,
        `CLI alternative: \`bb cua grant --host ${hostId}\`.`,
      ].join("\n\n");
    return failure(`${recovery}\n\nDriver detail: ${toolResultText(result).trim().slice(0, 500)}`);
  }

  function filterAllowedDescribeTools(
    tools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>,
    threadId?: string,
  ) {
    return tools
      .filter((tool) => checkUpstreamAuthorization(tool.name, {}, { threadId, viaPassthrough: true }) === null)
      .map((tool) => ({ ...tool, inputSchema: advertisedSchema(tool.inputSchema) }));
  }

  async function executeCatalogTool(
    toolName: string,
    args: Record<string, unknown>,
    context: { threadId: string; signal: AbortSignal },
  ): Promise<ToolCallResult> {
    const entry = CATALOG_BY_NAME.get(toolName);
    if (entry === undefined) return failure(`Unknown tool ${toolName}.`);
    let hostId: string;
    try {
      hostId = await resolveHostId(context.threadId);
    } catch (error) {
      return failure(errorMessage(error));
    }
    try {
      if (entry.name === "cua_status") {
        const status = await refreshStatus(hostId, true, context.signal);
        return { content: [{ type: "text", text: `${readinessLine(status)}\n\n${JSON.stringify(status, null, 2)}` }], isError: false };
      }
      if (entry.name === "cua_describe") {
        if (!snapshot.passthroughTools) {
          return failure("Passthrough tools (cua_describe) are disabled in Computer Use settings.");
        }
        const cachedStatus = statusCache.get(hostId);
        let rawTools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
        if (isHelperStandby(cachedStatus)) {
          rawTools = Object.entries(UPSTREAM_SCHEMAS).map(([name, schema]) => ({
            name,
            description: CATALOG_BY_NAME.get(`cua_${name}`)?.description ?? `${name} (bundled ${UPSTREAM_DRIVER_VERSION})`,
            inputSchema: schema,
          }));
        } else {
          rawTools = (await listHostTools(hostId, context.signal)).tools;
        }
        const allowed = filterAllowedDescribeTools(rawTools, context.threadId);
        const wanted = typeof args.tool === "string" ? args.tool : null;
        if (wanted === null) {
          return {
            content: [{ type: "text", text: allowed.map((tool) => `${tool.name}: ${tool.description.split("\n")[0] ?? ""}`).join("\n") }],
            isError: false,
          };
        }
        const blocked = checkUpstreamAuthorization(wanted, {}, { threadId: context.threadId, viaPassthrough: true });
        if (blocked !== null) return failure(blocked);
        const found = allowed.find((tool) => tool.name === wanted);
        if (found === undefined) return failure(`Cua Driver has no available tool named ${wanted}.`);
        return { content: [{ type: "text", text: JSON.stringify(found, null, 2) }], isError: false };
      }
      if (entry.name === "cua_call") {
        const upstream = typeof args.tool === "string" ? args.tool : "";
        const forwarded =
          typeof args.arguments === "object" && args.arguments !== null && !Array.isArray(args.arguments)
            ? stripManagedArguments(args.arguments as Record<string, unknown>)
            : {};
        return await callConfiguredDriver(hostId, upstream, forwarded, { ...context, viaPassthrough: true });
      }
      if (entry.upstream === null) return failure(`Tool ${toolName} has no upstream mapping.`);
      const result = await callConfiguredDriver(hostId, entry.upstream, args, { ...context, viaPassthrough: false });
      const status = statusCache.get(hostId);
      const version = status?.version ?? null;
      const generation = status?.endpoint?.generation ?? null;
      const cachedLive = liveSchemas.get(hostId);
      if (
        version !== null &&
        version !== UPSTREAM_DRIVER_VERSION &&
        (cachedLive?.version !== version || (generation !== null && cachedLive?.generation !== generation))
      ) {
        void listHostTools(hostId).catch((error: unknown) =>
          bb.log.debug(`reading tools/list from ${hostId} failed: ${errorMessage(error)}`),
        );
      }
      return result;
    } catch (error) {
      const message = errorMessage(error);
      bb.log.warn(`${toolName} failed on host ${hostId}: ${message}`);
      return failure(
        `${message}\n\n[Open Computer Use settings](${SETTINGS_PATH}), expand this machine, check its setup, and retry.`,
      );
    }
  }

  for (const entry of CATALOG) {
    bb.agents.registerTool({
      name: entry.name,
      description: entry.description,
      parameters: entry.inputSchema,
      presentation: { label: entry.labels },
      async execute(rawArgs, context) {
        const args = forwardableArguments(entry, rawArgs);
        if (!args.ok) return failure(args.error);
        return executeCatalogTool(entry.name, args.value, context);
      },
    });
  }

  /**
   * The schema a provider sees for one tool on one machine: the bundled
   * snapshot while the machine runs the version it was taken from, otherwise
   * that machine's own tools/list once it has been read.
   */
  function toolSelection(name: string, hostId: string): string | { name: string; parameters: Record<string, unknown> } {
    const entry = CATALOG_BY_NAME.get(name);
    if (entry === undefined || entry.upstream === null) return name;
    const status = statusCache.get(hostId);
    const version = status?.version ?? null;
    const preferredMode = preferredAuthorizedHostDeliveryMode(
      entry.upstream,
      status?.endpoint?.mode === "authorized-host" ? status.endpoint.ownerMode : null,
      snapshot.signedInBrowserProfiles,
      hasAuthorizedHostWindowGeometry(status),
    );
    if (version === null || version === UPSTREAM_DRIVER_VERSION) {
      if (preferredMode === null) return name;
      return { name, parameters: withDeliveryModeDefault(advertisedSchema(entry.inputSchema), preferredMode) };
    }
    const generation = status?.endpoint?.generation ?? null;
    const live = liveSchemas.get(hostId);
    if (live?.version !== version) return name;
    if (live.generation !== generation) return name;
    const schema = live.schemas.get(entry.upstream);
    if (schema !== undefined) {
      const advertised = advertisedSchema(schema);
      return preferredMode === null
        ? { name, parameters: advertised }
        : { name, parameters: withDeliveryModeDefault(advertised, preferredMode) };
    }
    if (preferredMode !== null) {
      return { name, parameters: withDeliveryModeDefault(advertisedSchema(entry.inputSchema), preferredMode) };
    }
    return name;
  }

  bb.agents.configure((context) => {
    const providerId = rememberThreadProvider(context.thread.id, context.provider.id);
    if (providerId === null) return { tools: [], skills: [] };
    const decision = resolveProviderDecision(policy(), providerId);
    if (decision !== "cua") return { tools: [], skills: [] };
    const status = statusCache.get(context.host.id) ?? null;
    return {
      tools: enabledToolNames().map((name) => toolSelection(name, context.host.id)),
      skills: [SKILL_NAME],
      instructions: [
        `Cua Driver computer use is available on ${context.host.name} through the cua_* tools.`,
        readinessLine(status),
        "On authorized Chrome (agent), browser_click and browser_pointer are limited to an exact, selected tab. GUI_OPERATOR defaults these tools to foreground when owner and WinRects geometry are verified; HEADLESS_SERVICE defaults to background, with explicit foreground available when requested. If background returns a structured pre-dispatch trust refusal, you may choose foreground explicitly; never retry when dispatch may have occurred.",
        `If a tool reports that setup is required, stop and give the user its ${SETTINGS_PATH} link instead of retrying.`,
        "Follow the cua-computer-use skill: snapshot with cua_get_window_state before every element action and verify afterwards.",
      ].join("\n"),
    };
  });

  async function buildState(): Promise<State> {
    const current = policy();
    const [providers, hosts] = await Promise.all([bb.sdk.providers.list(), bb.sdk.hosts.list()]);
    return {
      mode: current.mode,
      groups: { browser: snapshot.browserTools, clipboard: snapshot.clipboardTools, passthrough: snapshot.passthroughTools },
      providers: providers.map((provider) => {
        const decision = resolveProviderDecision(current, provider.id);
        return {
          id: provider.id,
          displayName: provider.displayName,
          available: provider.available,
          native: hasNativeComputerUse(provider.id),
          override: current.overrides[provider.id] ?? "inherit",
          decision,
          decisionLabel: describeDecision(decision),
        };
      }),
      hosts: hosts.map((entry) => ({
        id: entry.id,
        name: entry.name,
        status: entry.status === "connected" ? "connected" : "disconnected",
        driver: statusCache.get(entry.id) ?? null,
        install: installByHost.get(entry.id) ?? IDLE_INSTALL_STATE,
      })),
      toolNames: enabledToolNames(),
    };
  }

  function revokeDisabledProviders(): void {
    const current = policy();
    endSessionsMatching(
      (threadId) => {
        const providerId = providerByThread.get(threadId);
        return providerId !== undefined && resolveProviderDecision(current, providerId) !== "cua";
      },
      true,
    );
  }

  async function saveOverride(providerId: string, override: ProviderOverride): Promise<void> {
    const next = { ...overrides };
    if (override === "inherit") delete next[providerId];
    else next[providerId] = override;
    overrides = next;
    await bb.storage.kv.set(OVERRIDES_KEY, next);
    revokeDisabledProviders();
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "policy" });
  }

  async function saveMode(mode: RoutingMode): Promise<void> {
    const prev = snapshot;
    await bb.sdk.plugins.updateSettings({ pluginId: bb.pluginId, values: { mode } });
    snapshot = { ...snapshot, mode };
    applySettingsTransition(prev, snapshot);
    revokeDisabledProviders();
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "policy" });
  }

  bb.rpc.register(rpcContract, {
    getState: buildState,
    async setMode({ mode }) {
      await saveMode(mode);
      return buildState();
    },
    async setOverride({ providerId, override }) {
      await saveOverride(providerId, override);
      return buildState();
    },
    refreshStatus: ({ hostId }) => refreshStatus(hostId, true),
    async listTools({ hostId }) {
      return listHostTools(hostId);
    },
    installDriver: ({ hostId }) => startInstall(hostId),
    installState: ({ hostId }) => readInstallState(hostId),
    grantPermissions: ({ hostId }) => grantPermissions(hostId),
  });

  async function startInstall(hostId: string): Promise<InstallState> {
    const state = await host.call("install", null, { hostId });
    installByHost.set(hostId, state);
    bb.log.info(`Cua Driver install started on host ${hostId} (user-initiated)`);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "install", hostId });
    return state;
  }

  async function readInstallState(hostId: string): Promise<InstallState> {
    const state = await host.call("installState", null, { hostId });
    installByHost.set(hostId, state);
    return state;
  }

  async function grantPermissions(hostId: string): Promise<{ ok: boolean; output: string }> {
    const result = await host.call("grantPermissions", null, { hostId });
    await refreshStatus(hostId, true).catch(() => null);
    return result;
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const USAGE = [
    "Usage:",
    "  bb cua status [--host <id>] [--json]        Driver readiness on a machine",
    "  bb cua policy [<providerId> <cua|native|off|inherit>] [--json]",
    "  bb cua mode <prefer-native|cua-everywhere|off>",
    "  bb cua tools [--host <id>]                   Upstream tool catalog",
    "  bb cua call <tool> [<json-args>] [--host <id>]",
    "  bb cua install --yes [--host <id>]           Run Cua's official installer on a machine",
    "  bb cua update --yes [--host <id>]            Update Cua Driver to the newest release on its channel",
    "  bb cua grant [--host <id>]                   Request macOS Accessibility + Screen Recording",
  ].join("\n");

  bb.cli.register({
    name: "cua",
    summary: "Cua Driver computer use: readiness, routing policy, and raw tool calls",
    commands: [
      { name: "status", summary: "Show Cua Driver readiness for a machine", usage: "bb cua status [--host <id>] [--json]" },
      { name: "policy", summary: "Show or set per-provider routing overrides", usage: "bb cua policy [<providerId> <cua|native|off|inherit>] [--json]" },
      { name: "mode", summary: "Set the routing mode", usage: "bb cua mode <prefer-native|cua-everywhere|off>" },
      { name: "tools", summary: "List the upstream Cua Driver tool catalog", usage: "bb cua tools [--host <id>]" },
      { name: "call", summary: "Call any Cua Driver tool with JSON arguments", usage: "bb cua call <tool> [<json-args>] [--host <id>]" },
      { name: "install", summary: "Run Cua's official installer on a machine (requires --yes)", usage: "bb cua install --yes [--host <id>]" },
      { name: "update", summary: "Update Cua Driver to the newest release on its channel (requires --yes)", usage: "bb cua update --yes [--host <id>]" },
      { name: "grant", summary: "Request macOS Accessibility and Screen Recording for CuaDriver.app", usage: "bb cua grant [--host <id>]" },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const yes = argv.includes("--yes");
      const hostFlag = argv.indexOf("--host");
      const explicitHost = hostFlag >= 0 ? argv[hostFlag + 1] : undefined;
      const args = argv.filter(
        (arg, index) =>
          arg !== "--json" && arg !== "--yes" && arg !== "--host" && (hostFlag < 0 || index !== hostFlag + 1),
      );
      const [command, ...rest] = args;
      async function targetHost(): Promise<string> {
        if (ctx.threadId !== undefined) {
          const threadHostId = await resolveHostId(ctx.threadId);
          if (explicitHost !== undefined && explicitHost !== threadHostId) {
            throw new Error(
              `Thread context cannot target host ${explicitHost} via --host; threads may only access their own environment host (${threadHostId}).`,
            );
          }
          return threadHostId;
        }
        if (explicitHost !== undefined) return explicitHost;
        return primaryHostId();
      }
      try {
        if (ctx.threadId !== undefined && explicitHost !== undefined) {
          await targetHost();
        }
        if (command === "status") {
          const status = await refreshStatus(await targetHost(), true);
          return { exitCode: 0, stdout: json ? JSON.stringify(status) : `${readinessLine(status)}\n${JSON.stringify(status, null, 2)}` };
        }
        if (command === "policy") {
          if (ctx.threadId !== undefined && rest.length !== 0) {
            return {
              exitCode: 1,
              stderr: "Provider policy override changes are restricted to operator CLI (outside thread context).",
            };
          }
          if (rest.length === 2) {
            const [providerId, override] = rest;
            if (!PROVIDER_OVERRIDES.includes(override as ProviderOverride)) {
              return { exitCode: 1, stderr: `Override must be one of ${PROVIDER_OVERRIDES.join(", ")}.` };
            }
            await saveOverride(providerId!, override as ProviderOverride);
          } else if (rest.length !== 0) {
            return { exitCode: 1, stderr: USAGE };
          }
          const state = await buildState();
          const lines = state.providers.map(
            (provider) => `${provider.id.padEnd(16)} ${provider.decision.padEnd(7)} override=${provider.override}${provider.native ? " (native computer use)" : ""}`,
          );
          return { exitCode: 0, stdout: json ? JSON.stringify(state) : [`mode: ${state.mode}`, ...lines].join("\n") };
        }
        if (command === "mode") {
          if (ctx.threadId !== undefined) {
            return {
              exitCode: 1,
              stderr: "Global Computer Use routing mode changes are restricted to operator CLI (outside thread context).",
            };
          }
          const mode = rest[0];
          if (!ROUTING_MODES.includes(mode as RoutingMode)) {
            return { exitCode: 1, stderr: `Mode must be one of ${ROUTING_MODES.join(", ")}.` };
          }
          await saveMode(mode as RoutingMode);
          return { exitCode: 0, stdout: `mode: ${mode}` };
        }
        if (command === "tools") {
          const hostId = await targetHost();
          if (ctx.threadId !== undefined) {
            await ensureThreadProvider(ctx.threadId);
            const blocked = checkUpstreamAuthorization("health_report", {}, { threadId: ctx.threadId, viaPassthrough: true, hostId });
            if (blocked !== null) return { exitCode: 1, stderr: blocked };
          }
          const { tools } = await listHostTools(hostId);
          const visible = ctx.threadId !== undefined ? filterAllowedDescribeTools(tools, ctx.threadId) : tools;
          return {
            exitCode: 0,
            stdout: json ? JSON.stringify(visible) : visible.map((tool) => `${tool.name}: ${tool.description.split("\n")[0] ?? ""}`).join("\n"),
          };
        }
        if (command === "call") {
          const [tool, rawArgs] = rest;
          if (tool === undefined) return { exitCode: 1, stderr: USAGE };
          let parsed: Record<string, unknown> = {};
          if (rawArgs !== undefined) {
            const value: unknown = JSON.parse(rawArgs);
            if (typeof value !== "object" || value === null || Array.isArray(value)) {
              return { exitCode: 1, stderr: "Arguments must be a JSON object." };
            }
            parsed = value as Record<string, unknown>;
          }
          const result = await callConfiguredDriver(
            await targetHost(),
            tool,
            stripManagedArguments(parsed),
            { ...(ctx.threadId === undefined ? {} : { threadId: ctx.threadId }), viaPassthrough: true },
          );
          const text = result.content
            .map((part) => (part.type === "text" ? part.text : `[image ${part.mimeType}, ${part.data.length} base64 chars]`))
            .join("\n");
          return { exitCode: result.isError ? 1 : 0, stdout: json ? JSON.stringify(result) : text };
        }
        if (command === "update") {
          if (ctx.threadId !== undefined) {
            return {
              exitCode: 1,
              stderr: "Driver update is restricted to operator CLI (outside thread context).",
            };
          }
          const hostId = await targetHost();
          const status = await refreshStatus(hostId, true);
          if (!status.installed) return { exitCode: 1, stderr: "Cua Driver is not installed on that machine; run `bb cua install --yes` first." };
          if (status.updateAvailable !== true) {
            return {
              exitCode: 0,
              stdout: status.updateAvailable === false
                ? `Cua Driver ${status.version ?? ""} is already the newest release.`
                : "Could not check for a newer Cua Driver release; try again later.",
            };
          }
          if (!yes) {
            return {
              exitCode: 1,
              stderr: `This stops Cua Driver ${status.version ?? ""} and runs Cua's official installer to install ${status.latestVersion ?? "the newest release"}. Re-run with --yes to confirm.`,
            };
          }
        }
        if (command === "install" || command === "update") {
          if (ctx.threadId !== undefined) {
            return {
              exitCode: 1,
              stderr: "Driver install and update are restricted to operator CLI (outside thread context).",
            };
          }
          if (!yes) {
            return {
              exitCode: 1,
              stderr:
                "This downloads and runs Cua's official installer (https://cua.ai/driver/install.sh or install.ps1) on the target machine. Re-run with --yes to confirm.",
            };
          }
          const hostId = await targetHost();
          let state = await startInstall(hostId);
          const deadline = Date.now() + 15 * 60_000;
          while (state.running && Date.now() < deadline) {
            await sleep(2_000);
            state = await readInstallState(hostId);
          }
          if (!state.running) await refreshStatus(hostId, true).catch(() => null);
          const summary = state.running
            ? "Installer still running after 15 minutes; check `bb cua status` later."
            : state.ok
              ? "Install finished."
              : "Install failed.";
          return {
            exitCode: state.ok === true ? 0 : 1,
            stdout: json ? JSON.stringify(state) : [summary, ...state.tail].join("\n"),
          };
        }
        if (command === "grant") {
          if (ctx.threadId !== undefined) {
            return {
              exitCode: 1,
              stderr: "Driver permission grant is restricted to operator CLI (outside thread context).",
            };
          }
          const result = await grantPermissions(await targetHost());
          return { exitCode: result.ok ? 0 : 1, stdout: json ? JSON.stringify(result) : result.output };
        }
        return { exitCode: command === undefined || command === "help" ? 0 : 1, stdout: USAGE };
      } catch (error) {
        return { exitCode: 1, stderr: errorMessage(error) };
      }
    },
  });

  function endSession(threadId: string): void {
    const active = activeSessions.get(threadId);
    if (active === undefined) return;
    activeSessions.delete(threadId);
    void host
      .call(
        "callTool",
        { name: "end_session", arguments: {}, session: active.label, grants: grantsForHost(active.hostId, "end_session") },
        { hostId: active.hostId },
      )
      .catch((error: unknown) => bb.log.debug(`end_session for ${threadId} failed: ${errorMessage(error)}`));
  }
  bb.events.on("thread.idle", ({ thread }) => endSession(thread.id));
  bb.events.on("thread.failed", ({ thread }) => endSession(thread.id));
  bb.events.on("thread.archived", ({ thread }) => endSession(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    endSession(thread.id);
    hostByThread.delete(thread.id);
    providerByThread.delete(thread.id);
  });

  bb.onDispose(() => {
    activeSessions.clear();
    profileGrantHosts.clear();
    profileGrantHostEpochs.clear();
    hostByThread.clear();
    providerByThread.clear();
    statusRefreshedAt.clear();
  });
}
