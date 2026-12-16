import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, readdir, readFile, readlink, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWorkerLease,
} from "@get-bb/plugin-sdk/host";
import {
  IDLE_INSTALL_STATE,
  hostContract,
  hostSignals,
  type CatalogTool,
  type DriverEndpoint,
  type DriverGrant,
  type DriverHealth,
  type DriverStatus,
  type InstallState,
  type ToolCallResult,
  type ToolContentPart,
} from "./src/contract.js";
import {
  PLUGIN_MANAGED_ARGUMENTS,
  TARGETED_BROWSER_TOOLS,
  AUTHORIZED_HOST_FOREGROUND_BROWSER_TOOLS,
  checkAuthorizedHostToolRestriction,
  classifyUpstreamTool,
  isAuthorizedChromeOwnerMode,
  schemaAcceptsSession,
  upstreamSchemaAcceptsSession,
} from "./src/catalog.js";
import { McpStdioClient, type McpChild, type McpContentPart } from "./src/mcp-client.js";

export const PLUGIN_VERSION = "0.3.0";
const BINARY_CACHE_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const GRANT_TIMEOUT_MS = 120_000;
const DAEMON_START_TIMEOUT_MS = 22_000;
const ON_DEMAND_RELEASE_TIMEOUT_MS = 12_000;
const DEFAULT_IDLE_DISCONNECT_MS = 10 * 60_000;
const STRUCTURED_TEXT_LIMIT = 200_000;
const INSTALL_TAIL_LINES = 80;

export const INSTALL_SCRIPT_URLS = {
  posix: "https://cua.ai/driver/install.sh",
  windows: "https://cua.ai/driver/install.ps1",
} as const;

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ProcessChild {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  once(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
}

export interface SocketOwnerProvenance {
  readonly uid: number;
  readonly pid: number;
  readonly startTimeTicks?: string | null;
  readonly socketPath: string;
}

export interface HostDependencies {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly uid?: number | null;
  readonly hostOwnerId?: string;
  readonly ownerPid?: number;
  readonly ownerStartTicks?: string | null;
  readonly idleDisconnectMs?: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  fileExists(path: string): Promise<boolean>;
  exec(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult>;
  spawnMcp(command: string, args: readonly string[]): McpChild;
  fetchText(url: string, signal: AbortSignal): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  spawnProcess(command: string, args: readonly string[]): ProcessChild;
  inspectSocketOwner?: (socketPath: string) => Promise<SocketOwnerProvenance | null>;
}

export interface ResolvedHostEndpoint {
  readonly kind: DriverEndpoint["kind"];
  readonly mode: DriverEndpoint["mode"];
  readonly socketPath: string | null;
  readonly helperBin: string | null;
  readonly supportsExistingProfileGrant: boolean;
}

function safeAbsoluteEndpointPath(raw: string | undefined, platform: NodeJS.Platform): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\0\r\n]/.test(trimmed)) return null;
  if (platform === "win32") {
    return /^(\\\\\.\\pipe\\|[A-Za-z]:\\)/.test(trimmed) ? trimmed : null;
  }
  return trimmed.startsWith("/") ? trimmed : null;
}

export function isHelperEndpointMode(mode: DriverEndpoint["mode"]): boolean {
  return mode === "on-demand" || mode === "authorized-host";
}

/**
 * Host-owned endpoint resolution. Reads only host-worker environment configuration
 * (never agent arguments or client RPC inputs) so `dhost`/macOS/Windows/GUI Linux
 * remain default unless an explicit host socket or helper endpoint is configured.
 * Unknown `BB_CUA_ENDPOINT_MODE` values fail closed instead of falling back to default.
 */
export function resolveHostEndpoint(
  deps: Pick<HostDependencies, "platform" | "env">,
): ResolvedHostEndpoint {
  const modeRaw = deps.env.BB_CUA_ENDPOINT_MODE?.trim();
  const rawSocket = deps.env.BB_CUA_SOCKET;
  const rawHelper = deps.env.BB_CUA_RUNTIME_HELPER;
  const socketPath = safeAbsoluteEndpointPath(rawSocket, deps.platform);
  const helperBin = safeAbsoluteEndpointPath(rawHelper, deps.platform);
  if (rawSocket !== undefined && rawSocket.trim().length > 0 && socketPath === null) {
    throw new Error("BB_CUA_SOCKET must be an absolute socket or named-pipe path without control characters.");
  }
  if (rawHelper !== undefined && rawHelper.trim().length > 0 && helperBin === null) {
    throw new Error("BB_CUA_RUNTIME_HELPER must be an absolute executable path without control characters.");
  }
  if (modeRaw === "on-demand") {
    if (helperBin === null) {
      throw new Error("BB_CUA_ENDPOINT_MODE=on-demand requires BB_CUA_RUNTIME_HELPER to be an absolute path.");
    }
    return {
      kind: "host-configured",
      mode: "on-demand",
      socketPath,
      helperBin,
      supportsExistingProfileGrant: false,
    };
  }
  if (modeRaw === "authorized-host") {
    if (helperBin === null) {
      throw new Error("BB_CUA_ENDPOINT_MODE=authorized-host requires BB_CUA_RUNTIME_HELPER to be an absolute path.");
    }
    return {
      kind: "host-configured",
      mode: "authorized-host",
      socketPath,
      helperBin,
      supportsExistingProfileGrant: true,
    };
  }
  if (modeRaw === "static") {
    if (socketPath === null) {
      throw new Error("BB_CUA_ENDPOINT_MODE=static requires BB_CUA_SOCKET to be an absolute path.");
    }
    return {
      kind: "host-configured",
      mode: "static",
      socketPath,
      helperBin: null,
      supportsExistingProfileGrant: false,
    };
  }
  if (deps.env.BB_CUA_ENDPOINT_MODE !== undefined && modeRaw !== "default") {
    throw new Error(`Unsupported BB_CUA_ENDPOINT_MODE value: ${modeRaw && modeRaw.length > 0 ? modeRaw : "<empty>"}.`);
  }
  if (modeRaw === "default") {
    if (socketPath !== null) {
      throw new Error("BB_CUA_ENDPOINT_MODE=default cannot be combined with BB_CUA_SOCKET.");
    }
    return {
      kind: "default",
      mode: "default",
      socketPath: null,
      helperBin: null,
      supportsExistingProfileGrant: true,
    };
  }
  if (socketPath !== null) {
    return {
      kind: "host-configured",
      mode: "static",
      socketPath,
      helperBin: null,
      supportsExistingProfileGrant: false,
    };
  }
  return {
    kind: "default",
    mode: "default",
    socketPath: null,
    helperBin: null,
    supportsExistingProfileGrant: true,
  };
}

export function isExistingProfileAttach(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName !== "browser_prepare") return false;
  const strategy = args.strategy;
  return typeof strategy === "object" && strategy !== null && (strategy as { kind?: unknown }).kind === "existing_profile";
}

function effectiveGrantsForEndpoint(endpoint: ResolvedHostEndpoint, grants: readonly DriverGrant[]): DriverGrant[] {
  return endpoint.supportsExistingProfileGrant ? [...grants] : grants.filter((grant) => grant !== "existing-profile");
}

interface InstallContext {
  experimental_retainWorker(): ExperimentalHostWorkerLease;
  experimental_paths: { tempDir: string };
  lifecycle: { signal: AbortSignal };
}

export function candidateBinaryPaths(deps: Pick<HostDependencies, "platform" | "env" | "homeDir">): string[] {
  const isWindows = deps.platform === "win32";
  const path = isWindows ? win32 : posix;
  const executable = isWindows ? "cua-driver.exe" : "cua-driver";
  const candidates: string[] = [];
  const explicit = deps.env.CUA_DRIVER_PATH;
  if (explicit !== undefined && explicit.length > 0) candidates.push(explicit);
  const pathEntries = (deps.env.PATH ?? "").split(path.delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) candidates.push(path.join(entry, executable));
  if (isWindows) {
    const localAppData = deps.env.LOCALAPPDATA;
    if (localAppData !== undefined && localAppData.length > 0) {
      candidates.push(path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", executable));
    }
  } else {
    candidates.push(path.join(deps.homeDir, ".local", "bin", executable));
  }
  return [...new Set(candidates)];
}

function normalizePlatform(platform: NodeJS.Platform): DriverStatus["platform"] {
  return platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "other";
}

function findBoolean(value: unknown, keyPattern: RegExp, depth = 0): boolean | null {
  if (depth > 4 || typeof value !== "object" || value === null) return null;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (keyPattern.test(key)) {
      if (typeof entry === "boolean") return entry;
      if (typeof entry === "string") {
        if (/^(granted|authorized|true|yes|ok)$/i.test(entry)) return true;
        if (/^(denied|not_granted|false|no|missing)$/i.test(entry)) return false;
      }
      if (typeof entry === "object" && entry !== null) {
        const nested = findBoolean(entry, /^(granted|authorized|status)$/i, depth + 1);
        if (nested !== null) return nested;
      }
    }
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    const nested = findBoolean(entry, keyPattern, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

function findString(value: unknown, keyPattern: RegExp, depth = 0): string | null {
  if (depth > 4 || typeof value !== "object" || value === null) return null;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (keyPattern.test(key) && typeof entry === "string") return entry;
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    const nested = findString(entry, keyPattern, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

export function parsePermissions(stdout: string): DriverStatus["permissions"] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return {
      accessibility: findBoolean(parsed, /accessibility/i),
      screenRecording: findBoolean(parsed, /screen[_-]?recording/i),
      directCapture: findString(parsed, /direct[_-]?capture[_-]?status/i),
    };
  } catch {
    return { accessibility: null, screenRecording: null, directCapture: null };
  }
}

/** Reads `cua-driver check-update --json`; unknown shapes report nothing rather than guess. */
export function parseUpdateCheck(stdout: string): { latestVersion: string | null; updateAvailable: boolean | null } {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null) return { latestVersion: null, updateAvailable: null };
    const record = parsed as Record<string, unknown>;
    return {
      latestVersion: typeof record.latest_version === "string" ? record.latest_version : null,
      updateAvailable: typeof record.update_available === "boolean" ? record.update_available : null,
    };
  } catch {
    return { latestVersion: null, updateAvailable: null };
  }
}

export interface DaemonProcessEntry {
  readonly uid: number | null;
  readonly pid: number | null;
  readonly command: string;
  readonly socketArg: string | null;
}

export interface DaemonGrantsFilter {
  readonly socketPath?: string | null;
  readonly uid?: number | null;
  readonly pid?: number | null;
  readonly strictIdentity?: boolean;
}

function parseProcessRows(psOutput: string): DaemonProcessEntry[] {
  const rows: DaemonProcessEntry[] = [];
  for (const rawLine of psOutput.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let uid: number | null = null;
    let pid: number | null = null;
    let command = trimmed;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (match !== null) {
      uid = Number.parseInt(match[1]!, 10);
      pid = Number.parseInt(match[2]!, 10);
      command = match[3]!.trim();
    }
    if (!/(?:^|[\s/\\"'])cua-driver(?:\.exe)?["']?\s+serve(?:\s|$)/i.test(command)) continue;
    const sockMatch = /--socket(?:=|\s+)(\S+)/.exec(command);
    rows.push({ uid, pid, command, socketArg: sockMatch?.[1] ?? null });
  }
  return rows;
}

export function parseWindowsDaemonGrants(stdout: string, filter?: DaemonGrantsFilter): string[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    const matching: Array<{ pid: number; command: string }> = [];
    for (const item of entries) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      const pid = typeof record.ProcessId === "number" ? record.ProcessId : null;
      const command = typeof record.CommandLine === "string" ? record.CommandLine : "";
      if (!/(?:^|[\s/\\"'])cua-driver(?:\.exe)?["']?\s+serve(?:\s|$)/i.test(command)) continue;
      if (filter?.pid != null && pid !== filter.pid) continue;
      const sockMatch = /--socket(?:=|\s+)(\S+)/.exec(command);
      const sockArg = sockMatch?.[1] ?? null;
      if (filter?.socketPath !== undefined) {
        if (filter.socketPath !== null && sockArg !== filter.socketPath) continue;
        if (filter.socketPath === null && sockArg !== null) continue;
      }
      if (pid !== null) matching.push({ pid, command });
    }
    if (matching.length !== 1) return null;
    return [...matching[0]!.command.matchAll(/--grant(?:=|\s+)(\S+)/g)].map((m) => m[1] ?? "").filter(Boolean).sort();
  } catch {
    return null;
  }
}

/**
 * Grants a running `cua-driver serve` daemon was started with, scoped by exact
 * UID, PID, and endpoint socket; fails closed (null) on missing, foreign-UID,
 * socket-mismatched, missing identity columns (strictIdentity), or ambiguous daemons.
 */
export function parseDaemonGrants(psOutput: string, filter?: DaemonGrantsFilter): string[] | null {
  let rows = parseProcessRows(psOutput);
  if (rows.length === 0) return null;
  if (filter?.strictIdentity) {
    if (filter.uid === undefined || filter.uid === null) return null;
    if (rows.some((row) => row.uid === null || row.pid === null)) return null;
  }
  if (filter?.uid !== undefined && filter.uid !== null) {
    const hasUidColumn = rows.some((row) => row.uid !== null);
    if (hasUidColumn) rows = rows.filter((row) => row.uid === filter.uid);
    else if (filter.strictIdentity) return null;
  }
  if (filter?.pid !== undefined && filter.pid !== null) {
    const hasPidColumn = rows.some((row) => row.pid !== null);
    if (hasPidColumn) rows = rows.filter((row) => row.pid === filter.pid);
    else if (filter.strictIdentity) return null;
  }
  if (filter?.socketPath !== undefined) {
    if (filter.socketPath !== null) {
      rows = rows.filter((row) => row.socketArg === filter.socketPath);
    } else {
      rows = rows.filter((row) => row.socketArg === null);
    }
  }
  if (rows.length !== 1) return null;
  const line = rows[0]!.command;
  return [...line.matchAll(/--grant(?:=|\s+)(\S+)/g)].map((match) => match[1] ?? "").filter(Boolean).sort();
}

export function parseDaemonStatusMetadata(stdout: string): { pid: number | null; socket: string | null } {
  const pidMatch = /^\s*pid:\s*(\d+)\s*$/m.exec(stdout);
  const socketMatch = /^\s*socket:\s*(.+?)\s*$/m.exec(stdout);
  return {
    pid: pidMatch !== null ? Number.parseInt(pidMatch[1]!, 10) : null,
    socket: socketMatch !== null ? socketMatch[1]!.trim() : null,
  };
}

function checkStatusToBool(checks: ReadonlyArray<{ name: string; status: string }>, names: readonly string[]): boolean | null {
  // Prefer a decisive check over an inapplicable ("skip") alias, regardless of
  // the order the driver reports them in (Windows lists skipped TCC checks
  // before the active ax_capability/screen_capture_capability checks).
  for (const name of names) {
    const found = checks.find((c) => c.name === name);
    if (found === undefined || found.status === "skip") continue;
    if (found.status === "pass") return true;
    if (found.status === "fail") return false;
  }
  return null;
}

/** Parses read-only `cua-driver call health_report` JSON output without guessing. */
export function parseHealthReport(stdout: string): DriverHealth | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.overall !== "string") return null;
    const rawChecks = Array.isArray(record.checks) ? record.checks : [];
    const checks = rawChecks
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null && typeof (c as Record<string, unknown>).name === "string" && typeof (c as Record<string, unknown>).status === "string")
      .map((c) => ({
        name: String(c.name),
        status: String(c.status),
        ...(typeof c.message === "string" ? { message: c.message.slice(0, 240) } : {}),
      }));
    const failing = checks.filter((c) => c.status === "fail");
    const summary =
      failing.length > 0
        ? failing.map((c) => c.message ?? `${c.name}: ${c.status}`).join("; ").slice(0, 400)
        : record.overall === "ok"
          ? "All driver health checks passed."
          : `Driver health status: ${record.overall}`;
    const accessibility = checkStatusToBool(checks, ["ax_capability", "tcc_accessibility"]);
    const capture = checkStatusToBool(checks, ["screen_capture_capability", "tcc_screen_recording"]);
    const input = checkStatusToBool(checks, ["wayland_backend", "x11_backend", "input_capability"]);
    return {
      overall: record.overall,
      summary,
      ...(checks.length > 0 ? { capabilities: { accessibility, capture, input }, checks } : {}),
    };
  } catch {
    return null;
  }
}

export function mapContent(parts: McpContentPart[], structured: unknown): ToolContentPart[] {
  const mapped: ToolContentPart[] = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      mapped.push({ type: "text", text: part.text });
    } else if (part.type === "image" && typeof part.data === "string") {
      mapped.push({ type: "image", data: part.data, mimeType: part.mimeType ?? "image/png" });
    } else {
      mapped.push({ type: "text", text: JSON.stringify(part) });
    }
  }
  if (structured !== null && structured !== undefined) {
    const json = JSON.stringify(structured);
    mapped.push({
      type: "text",
      text:
        json.length > STRUCTURED_TEXT_LIMIT
          ? `structuredContent (truncated):\n${json.slice(0, STRUCTURED_TEXT_LIMIT)}`
          : `structuredContent:\n${json}`,
    });
  }
  if (mapped.length === 0) mapped.push({ type: "text", text: "(empty result)" });
  return mapped;
}

interface OwnedRuntimeLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly socketPath: string;
  readonly pid: number;
  readonly generation: string;
  readonly startTimeTicks: string | null;
  readonly ownerMode?: string | null;
  readonly ownerGeneration?: string | null;
  readonly chromePid?: number | null;
  readonly allowedWindowIds?: readonly number[] | null;
}

interface AuthorizedTargetBinding {
  readonly sessionKey: string;
  readonly ownerGeneration: string;
  readonly chromePid: number;
  readonly windowId: number;
  readonly targetId: string;
  readonly discoveredTabIds: Set<string>;
  readonly tabIds: Set<string>;
}

function authorizedTargetBindingKey(sessionKey: string, targetId: string): string {
  return JSON.stringify([sessionKey, targetId]);
}

class NonRetryableHostError extends Error {}

type HelperStatusResult =
  | {
      readonly status: "idle";
      readonly ownerMode?: string | null;
      readonly ownerGeneration?: string | null;
      readonly chromePid?: number | null;
      readonly allowedWindowIds?: readonly number[] | null;
    }
  | { readonly status: "recoverable_orphan"; readonly summary: string; readonly ownerGeneration?: string | null }
  | { readonly status: "busy"; readonly summary: string }
  | {
      readonly status: "active";
      readonly ownerId: string;
      readonly leaseId: string;
      readonly socketPath: string;
      readonly pid: number;
      readonly generation: string;
      readonly ownerMode?: string | null;
      readonly ownerGeneration?: string | null;
      readonly chromePid?: number | null;
      readonly allowedWindowIds?: readonly number[] | null;
    }
  | { readonly status: "error"; readonly summary: string };

function readOwnProcStartTicksSync(platform: NodeJS.Platform): string | null {
  if (platform !== "linux") return null;
  try {
    const raw = readFileSync("/proc/self/stat", "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return null;
    const ticks = raw.slice(closeParen + 2).trim().split(/\s+/)[19];
    return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

export function createCuaHostEntry(deps: HostDependencies) {
  const idleDisconnectMs = deps.idleDisconnectMs ?? DEFAULT_IDLE_DISCONNECT_MS;
  const hostOwnerId = deps.hostOwnerId ?? `bb-host-${randomUUID()}`;
  const hostOwnerPid = deps.ownerPid ?? process.pid;
  const hostOwnerStartTicks =
    deps.ownerStartTicks !== undefined
      ? deps.ownerStartTicks
      : hostOwnerPid === process.pid
        ? readOwnProcStartTicksSync(deps.platform)
        : null;
  let binaryCache: { path: string | null; at: number } | null = null;
  let client: McpStdioClient | null = null;
  let connecting: Promise<McpStdioClient> | null = null;
  let connectedArgs: string | null = null;
  let connectedSocketPath: string | null = null;
  let connectedGeneration: string | null = null;
  let connectedPid: number | null = null;
  let connectedStartTimeTicks: string | null = null;
  let connectedChromeOwnerGen: string | null = null;
  let connectedChromeOwnerMode: string | null = null;
  let connectedChromePid: number | null = null;
  let connectedAllowedWindowIds: readonly number[] | null = null;
  const authorizedTargetBindings = new Map<string, AuthorizedTargetBinding>();
  const authorizedSessionsUsedExistingProfile = new Set<string>();
  let connectEpoch = 0;

  function resetAuthorizedSessionState(): void {
    connectedChromeOwnerGen = null;
    connectedChromeOwnerMode = null;
    connectedChromePid = null;
    connectedAllowedWindowIds = null;
    authorizedTargetBindings.clear();
    authorizedSessionsUsedExistingProfile.clear();
  }
  let externalDisconnectEpoch = 0;
  let ownedLease: OwnedRuntimeLease | null = null;
  let lastReleaseError: string | null = null;
  let leaseSeq = 0;
  let runtimeOpQueue: Promise<unknown> = Promise.resolve();
  let activeCalls = 0;
  const intentionallyClosing = new WeakSet<McpStdioClient>();
  let tools: CatalogTool[] = [];
  let lease: ExperimentalHostWorkerLease | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let lifecycleBound = false;
  let emitConnection: ((connected: boolean, reason: string) => void) | null = null;
  let emitInstall: ((state: InstallState) => void) | null = null;
  let installState: InstallState = { ...IDLE_INSTALL_STATE, tail: [] };

  function currentUid(): number | null {
    if (deps.uid !== undefined) return deps.uid;
    return typeof process.getuid === "function" ? process.getuid() : null;
  }

  function safeEndpoint(): ResolvedHostEndpoint {
    return resolveHostEndpoint(deps);
  }

  function runSerializedRuntimeOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = runtimeOpQueue.then(fn, fn);
    runtimeOpQueue = next.catch(() => undefined);
    return next;
  }

  function parseOwnerAnchor(parsed: Record<string, unknown>): {
    ownerMode: string | null;
    ownerGeneration: string | null;
    chromePid: number | null;
    allowedWindowIds: number[] | null;
  } {
    const ownerMode = typeof parsed.ownerMode === "string" && parsed.ownerMode.trim().length > 0 ? parsed.ownerMode.trim() : null;
    const ownerGeneration =
      typeof parsed.ownerGeneration === "string" && parsed.ownerGeneration.trim().length > 0 ? parsed.ownerGeneration.trim() : null;
    const chromePid = typeof parsed.chromePid === "number" && Number.isInteger(parsed.chromePid) && parsed.chromePid > 0 ? parsed.chromePid : null;
    const allowedWindowIds = Array.isArray(parsed.allowedWindowIds)
      ? parsed.allowedWindowIds.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)
      : null;
    return { ownerMode, ownerGeneration, chromePid, allowedWindowIds };
  }

  async function inspectHelperStatus(endpoint: ResolvedHostEndpoint): Promise<HelperStatusResult> {
    if (endpoint.helperBin === null) {
      return { status: "error", summary: "Host-configured CUA endpoint has no runtime helper configured." };
    }
    const res = await deps.exec(endpoint.helperBin, ["status", "--owner", hostOwnerId], PROBE_TIMEOUT_MS).catch(
      (error: unknown): ExecResult => ({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) }),
    );
    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || (res.code === null ? "exec failed" : `exit ${String(res.code)}`);
      return { status: "error", summary: `CUA runtime helper status failed: ${detail}` };
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(res.stdout);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { status: "error", summary: "CUA runtime helper status returned non-object JSON." };
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      return { status: "error", summary: "CUA runtime helper status returned invalid JSON." };
    }
    if (typeof parsed.active !== "boolean") {
      return { status: "error", summary: "CUA runtime helper status missing boolean active field." };
    }
    const rawState = typeof parsed.state === "string" ? parsed.state.trim() : null;
    const anchor = parseOwnerAnchor(parsed);
    if (rawState === "error" || rawState === "unavailable") {
      const msg = typeof parsed.error === "string" && parsed.error.trim().length > 0 ? parsed.error.trim() : "CUA runtime helper reported error.";
      return { status: "error", summary: msg };
    }
    if (rawState === "recoverable_orphan") {
      return {
        status: "recoverable_orphan",
        summary: "Previous CUA runtime owner exited; runtime will recover automatically on the next CUA tool call.",
        ownerGeneration: anchor.ownerGeneration,
      };
    }
    if (rawState === "busy") {
      const ownerLabel = typeof parsed.ownerId === "string" && parsed.ownerId.trim().length > 0 ? parsed.ownerId.trim() : "another owner";
      return {
        status: "busy",
        summary: `CUA runtime is busy under ${ownerLabel}.`,
      };
    }
    if (!parsed.active) {
      return {
        status: "idle",
        ownerMode: anchor.ownerMode,
        ownerGeneration: anchor.ownerGeneration,
        chromePid: anchor.chromePid,
        allowedWindowIds: anchor.allowedWindowIds,
      };
    }
    const ownerId = typeof parsed.ownerId === "string" && parsed.ownerId.trim().length > 0 ? parsed.ownerId.trim() : null;
    const socketPath = typeof parsed.socketPath === "string" ? safeAbsoluteEndpointPath(parsed.socketPath, deps.platform) : null;
    const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const generation = typeof parsed.generation === "string" && parsed.generation.trim().length > 0 ? parsed.generation.trim() : null;
    const leaseId = typeof parsed.leaseId === "string" && parsed.leaseId.trim().length > 0 ? parsed.leaseId.trim() : null;
    if (ownerId === null || leaseId === null || socketPath === null || pid === null || generation === null) {
      return {
        status: "error",
        summary: "CUA runtime helper active status is missing mandatory ownerId, leaseId, socketPath, pid, or generation.",
      };
    }
    if (
      endpoint.mode === "authorized-host" &&
      (anchor.ownerGeneration === null || anchor.chromePid === null || anchor.allowedWindowIds === null || anchor.allowedWindowIds.length === 0)
    ) {
      return {
        status: "error",
        summary: "Authorized Chrome CUA helper active status missing canonical chromePid, ownerGeneration, or allowedWindowIds.",
      };
    }
    if (ownerId !== hostOwnerId) {
      return {
        status: "busy",
        summary: `CUA runtime active status belongs to a different owner (${ownerId}).`,
      };
    }
    return {
      status: "active",
      ownerId,
      leaseId,
      socketPath,
      pid,
      generation,
      ownerMode: anchor.ownerMode,
      ownerGeneration: anchor.ownerGeneration,
      chromePid: anchor.chromePid,
      allowedWindowIds: anchor.allowedWindowIds,
    };
  }

  async function releaseLeaseNow(helperBin: string, targetLease: OwnedRuntimeLease): Promise<void> {
    let res: ExecResult;
    try {
      res = await deps.exec(
        helperBin,
        [
          "release",
          "--owner",
          targetLease.ownerId,
          "--lease",
          targetLease.leaseId,
          "--generation",
          targetLease.generation,
          "--socket",
          targetLease.socketPath,
          "--pid",
          String(targetLease.pid),
        ],
        ON_DEMAND_RELEASE_TIMEOUT_MS,
      );
    } catch (error) {
      const detail = `On-demand CUA runtime release exec failed (${targetLease.leaseId}): ${
        error instanceof Error ? error.message : String(error)
      }`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    if (res.code !== 0) {
      const detail = `On-demand CUA runtime release failed (${targetLease.leaseId}): ${
        res.stderr.trim() || res.stdout.trim() || (res.code === null ? "timed out or signal-killed" : `exit ${String(res.code)}`)
      }`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    const trimmedStdout = res.stdout.trim();
    if (trimmedStdout.length === 0) {
      const detail = `On-demand CUA runtime release returned empty stdout (${targetLease.leaseId}); expected JSON confirmation.`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(trimmedStdout);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new Error("non-object JSON");
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      const detail = `On-demand CUA runtime release returned invalid non-JSON stdout (${targetLease.leaseId}).`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    if (parsed.released !== true) {
      const detail = `On-demand CUA runtime release did not confirm released=true (${targetLease.leaseId}): ${
        typeof parsed.error === "string" ? parsed.error : String(parsed.released)
      }`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    if (typeof parsed.ownerId !== "string" || parsed.ownerId.trim() !== targetLease.ownerId) {
      const detail = `On-demand CUA runtime release ownerId mismatch (expected ${targetLease.ownerId}, got ${String(parsed.ownerId)}).`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    if (typeof parsed.leaseId !== "string" || parsed.leaseId.trim() !== targetLease.leaseId) {
      const detail = `On-demand CUA runtime release leaseId mismatch (expected ${targetLease.leaseId}, got ${String(parsed.leaseId)}).`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    if (typeof parsed.generation !== "string" || parsed.generation.trim() !== targetLease.generation) {
      const detail = `On-demand CUA runtime release generation mismatch (expected ${targetLease.generation}, got ${String(parsed.generation)}).`;
      lastReleaseError = detail;
      throw new NonRetryableHostError(detail);
    }
    lastReleaseError = null;
  }

  function enqueueLeaseRelease(helperBin: string | null, expectedLease?: OwnedRuntimeLease | null): Promise<void> {
    if (helperBin === null) return Promise.resolve();
    if (expectedLease === null) return Promise.resolve();
    return runSerializedRuntimeOp(async () => {
      if (expectedLease !== undefined) {
        if (ownedLease?.leaseId !== expectedLease.leaseId) return;
        await releaseLeaseNow(helperBin, expectedLease);
        ownedLease = null;
        return;
      }
      if (ownedLease !== null) {
        const current = ownedLease;
        await releaseLeaseNow(helperBin, current);
        ownedLease = null;
      }
    });
  }

  async function ensureHelperLeaseLocked(
    endpoint: ResolvedHostEndpoint,
    options: { allowOnDemandStart: boolean; entryExternalEpoch: number },
  ): Promise<OwnedRuntimeLease> {
    if (endpoint.helperBin === null) {
      throw new NonRetryableHostError("Host-configured CUA endpoint has no runtime helper configured.");
    }
    if (externalDisconnectEpoch !== options.entryExternalEpoch) {
      throw new NonRetryableHostError("Cua Driver connection was disconnected or revoked while connecting.");
    }
    if (ownedLease !== null && lastReleaseError !== null) {
      const pendingRelease = ownedLease;
      await releaseLeaseNow(endpoint.helperBin, pendingRelease);
      ownedLease = null;
    }
    const status = await inspectHelperStatus(endpoint);
    if (status.status === "error" || status.status === "busy") {
      throw new NonRetryableHostError(status.summary);
    }
    if (status.status === "active") {
      if (ownedLease === null) {
        throw new NonRetryableHostError(
          `On-demand CUA helper reported active lease ${status.leaseId} without local host ownership; refusing guessed adoption.`,
        );
      }
      if (
        ownedLease.ownerId !== status.ownerId ||
        ownedLease.leaseId !== status.leaseId ||
        ownedLease.socketPath !== status.socketPath ||
        ownedLease.pid !== status.pid ||
        ownedLease.generation !== status.generation ||
        (endpoint.mode === "authorized-host" &&
          (ownedLease.ownerGeneration !== status.ownerGeneration || ownedLease.ownerMode !== status.ownerMode))
      ) {
        const staleLease = ownedLease;
        await releaseLeaseNow(endpoint.helperBin, staleLease).catch(() => undefined);
        if (lastReleaseError === null) ownedLease = null;
        throw new NonRetryableHostError(
          `On-demand CUA lease mismatch (owned ${staleLease.leaseId}/${staleLease.generation}, active ${status.leaseId}/${status.generation}).`,
        );
      }
      return {
        ...ownedLease,
        ownerMode: status.ownerMode ?? ownedLease.ownerMode ?? null,
        ownerGeneration: status.ownerGeneration ?? ownedLease.ownerGeneration ?? null,
        chromePid: status.chromePid ?? ownedLease.chromePid ?? null,
        allowedWindowIds: status.allowedWindowIds ?? ownedLease.allowedWindowIds ?? null,
      };
    }
    if (!options.allowOnDemandStart) {
      throw new NonRetryableHostError("On-demand CUA runtime is currently idle; it will start on the first CUA tool action.");
    }
    leaseSeq += 1;
    const candidateLeaseId = `${hostOwnerId}-L${String(leaseSeq)}`;
    const ensureArgs = [
      "ensure",
      "--owner",
      hostOwnerId,
      "--lease",
      candidateLeaseId,
      "--owner-pid",
      String(hostOwnerPid),
      ...(hostOwnerStartTicks !== null ? ["--owner-start-ticks", hostOwnerStartTicks] : []),
    ];
    const res = await deps.exec(endpoint.helperBin, ensureArgs, DAEMON_START_TIMEOUT_MS);
    if (res.code !== 0) {
      throw new NonRetryableHostError(
        `CUA runtime helper failed: ${res.stderr.trim() || res.stdout.trim() || String(res.code)}`,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(res.stdout);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new Error("non-object JSON");
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      throw new NonRetryableHostError("CUA runtime helper returned invalid JSON.");
    }
    const resolvedSock = typeof parsed.socketPath === "string" ? safeAbsoluteEndpointPath(parsed.socketPath, deps.platform) : null;
    const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const generation = typeof parsed.generation === "string" && parsed.generation.trim().length > 0 ? parsed.generation.trim() : null;
    const resolvedLeaseId = typeof parsed.leaseId === "string" && parsed.leaseId.trim().length > 0 ? parsed.leaseId.trim() : null;
    const resolvedOwnerId = typeof parsed.ownerId === "string" && parsed.ownerId.trim().length > 0 ? parsed.ownerId.trim() : null;
    const anchor = parseOwnerAnchor(parsed);
    if (resolvedSock === null || pid === null || generation === null || resolvedLeaseId === null || resolvedOwnerId === null) {
      throw new NonRetryableHostError(
        "CUA runtime helper ensure did not return mandatory ownerId, leaseId, socketPath, pid, and generation.",
      );
    }
    if (
      endpoint.mode === "authorized-host" &&
      (anchor.ownerGeneration === null || anchor.chromePid === null || anchor.allowedWindowIds === null || anchor.allowedWindowIds.length === 0)
    ) {
      throw new NonRetryableHostError(
        "Authorized Chrome CUA helper ensure did not return mandatory ownerGeneration, chromePid, or allowedWindowIds.",
      );
    }
    if (resolvedOwnerId !== hostOwnerId || resolvedLeaseId !== candidateLeaseId) {
      throw new NonRetryableHostError(
        `CUA runtime helper ensure mismatched requested lease (expected ${hostOwnerId}/${candidateLeaseId}, got ${resolvedOwnerId}/${resolvedLeaseId}).`,
      );
    }
    const minted: OwnedRuntimeLease = {
      leaseId: resolvedLeaseId,
      ownerId: resolvedOwnerId,
      socketPath: resolvedSock,
      pid,
      generation,
      startTimeTicks: null,
      ownerMode: anchor.ownerMode,
      ownerGeneration: anchor.ownerGeneration,
      chromePid: anchor.chromePid,
      allowedWindowIds: anchor.allowedWindowIds,
    };
    if (externalDisconnectEpoch !== options.entryExternalEpoch) {
      await releaseLeaseNow(endpoint.helperBin, minted);
      throw new NonRetryableHostError("Cua Driver connection was disconnected or revoked while connecting.");
    }
    lastReleaseError = null;
    ownedLease = minted;
    return minted;
  }

  function computeGeneration(socketPath: string | null, pid: number | null, helperGen: string | null): string | null {
    if (helperGen !== null) return helperGen;
    if (pid !== null) return `${socketPath ?? "default"}:${String(pid)}`;
    return socketPath;
  }

  async function resolveBinary(): Promise<string | null> {
    if (binaryCache !== null && deps.now() - binaryCache.at < BINARY_CACHE_MS) {
      return binaryCache.path;
    }
    let found: string | null = null;
    for (const candidate of candidateBinaryPaths(deps)) {
      if (await deps.fileExists(candidate)) {
        found = candidate;
        break;
      }
    }
    binaryCache = { path: found, at: deps.now() };
    return found;
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdleTimer(): void {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (activeCalls > 0) return;
      void disconnectAsync("idle timeout").catch(() => undefined);
    }, idleDisconnectMs);
  }

  function closeClientState(reason: string, options?: { internalRotate?: boolean }): boolean {
    connectEpoch += 1;
    if (!options?.internalRotate) externalDisconnectEpoch += 1;
    clearIdleTimer();
    const active = client;
    client = null;
    tools = [];
    const activeLease = lease;
    lease = null;
    void activeLease?.dispose();
    connectedArgs = null;
    connectedSocketPath = null;
    connectedGeneration = null;
    connectedPid = null;
    connectedStartTimeTicks = null;
    resetAuthorizedSessionState();
    if (active === null) return false;
    intentionallyClosing.add(active);
    active.close(reason);
    return true;
  }

  function disconnect(reason: string, options?: { internalRotate?: boolean; expectedLease?: OwnedRuntimeLease | null }): {
    disconnected: boolean;
    releasePromise: Promise<void>;
  } {
    const disconnected = closeClientState(reason, options);
    let helperBin: string | null = null;
    try {
      helperBin = safeEndpoint().helperBin;
    } catch {
      helperBin = null;
    }
    const releasePromise = enqueueLeaseRelease(helperBin, options?.expectedLease);
    return { disconnected, releasePromise };
  }

  async function disconnectAsync(reason: string): Promise<boolean> {
    const { disconnected, releasePromise } = disconnect(reason);
    await releasePromise;
    return disconnected;
  }

  async function readDaemonGrants(
    socketPath: string | null,
    uid: number | null,
    pid: number | null,
  ): Promise<string[] | null> {
    if (deps.platform === "win32") {
      const listing = await deps
        .exec(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"name = 'cua-driver.exe'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json",
          ],
          PROBE_TIMEOUT_MS,
        )
        .catch((): ExecResult => ({ code: null, stdout: "", stderr: "" }));
      return listing.code === 0 ? parseWindowsDaemonGrants(listing.stdout, { socketPath, pid }) : null;
    }
    const listing = await deps.exec("ps", ["-axo", "uid=,pid=,command="], PROBE_TIMEOUT_MS);
    return listing.code === 0 ? parseDaemonGrants(listing.stdout, { socketPath, uid, pid, strictIdentity: true }) : null;
  }

  /**
   * Verifies endpoint provenance (socket owner UID/PID/generation via kernel/helper status)
   * and requested grants, failing closed on missing, foreign, stale, or mismatched daemons.
   */
  async function verifyAndEnsureEndpointIdentity(
    binary: string,
    endpoint: ResolvedHostEndpoint,
    grants: readonly DriverGrant[],
    targetSocket: string | null,
    expectedPid: number | null,
    expectedGeneration: string | null,
  ): Promise<{ pid: number | null; startTimeTicks: string | null }> {
    const effectiveGrants = effectiveGrantsForEndpoint(endpoint, grants);
    const socketArgs = targetSocket !== null ? ["--socket", targetSocket] : [];
    const uid = currentUid();

    if (endpoint.kind === "host-configured") {
      if (targetSocket === null) {
        throw new NonRetryableHostError("Host-configured Cua Driver endpoint is missing a resolved socket path.");
      }
      const status = await deps
        .exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS)
        .catch((): ExecResult => ({ code: null, stdout: "", stderr: "" }));
      if (status.code !== 0) {
        throw new NonRetryableHostError(`Configured Cua Driver endpoint (${targetSocket}) status check failed.`);
      }
      const meta = parseDaemonStatusMetadata(status.stdout);
      if (meta.pid === null) {
        throw new NonRetryableHostError(`Configured Cua Driver endpoint (${targetSocket}) did not report a valid daemon pid.`);
      }
      if (meta.socket !== null && meta.socket !== targetSocket) {
        throw new NonRetryableHostError(
          `Configured Cua Driver endpoint socket mismatch: expected ${targetSocket}, got ${meta.socket}.`,
        );
      }
      if (expectedPid !== null && meta.pid !== expectedPid) {
        throw new NonRetryableHostError(
          `Configured Cua Driver endpoint PID mismatch: helper reported ${String(expectedPid)}, daemon status reported ${String(meta.pid)}.`,
        );
      }
      const verifiedPid = expectedPid ?? meta.pid;

      let startTimeTicks: string | null = null;
      if (deps.platform === "linux" || deps.platform === "darwin") {
        const provenance =
          deps.inspectSocketOwner !== undefined ? await deps.inspectSocketOwner(targetSocket) : null;
        if (provenance === null) {
          throw new NonRetryableHostError(`Could not verify kernel socket ownership for Cua Driver endpoint ${targetSocket}.`);
        }
        if (provenance.socketPath !== targetSocket) {
          throw new NonRetryableHostError(`Socket provenance mismatch: expected ${targetSocket}, got ${provenance.socketPath}.`);
        }
        if (uid !== null && provenance.uid !== uid) {
          throw new NonRetryableHostError(
            `Cua Driver socket ${targetSocket} is owned by uid ${String(provenance.uid)}, expected ${String(uid)}.`,
          );
        }
        if (provenance.pid !== verifiedPid) {
          throw new NonRetryableHostError(
            `Cua Driver socket ${targetSocket} is owned by pid ${String(provenance.pid)}, expected ${String(verifiedPid)}.`,
          );
        }
        startTimeTicks = provenance.startTimeTicks ?? null;
        const knownPidReuse =
          (ownedLease !== null &&
            ownedLease.pid === verifiedPid &&
            ownedLease.generation === expectedGeneration &&
            ownedLease.startTimeTicks !== null &&
            startTimeTicks !== null &&
            ownedLease.startTimeTicks !== startTimeTicks) ||
          (connectedSocketPath === targetSocket &&
            connectedPid === verifiedPid &&
            connectedStartTimeTicks !== null &&
            startTimeTicks !== null &&
            connectedStartTimeTicks !== startTimeTicks);
        if (knownPidReuse) {
          throw new NonRetryableHostError(`Detected PID reuse on Cua Driver endpoint ${targetSocket} (pid ${String(verifiedPid)}).`);
        }
      }

      const current = await readDaemonGrants(targetSocket, uid, verifiedPid);
      if (current === null) {
        throw new NonRetryableHostError(`Could not verify process identity for Cua Driver endpoint ${targetSocket} (pid ${String(verifiedPid)}).`);
      }
      if (!endpoint.supportsExistingProfileGrant && current.includes("existing-profile")) {
        throw new NonRetryableHostError(`Isolated Cua Driver endpoint ${targetSocket} unexpectedly carries the existing-profile grant.`);
      }
      if (endpoint.mode === "authorized-host" && !current.includes("existing-profile")) {
        throw new NonRetryableHostError(`Authorized Chrome Cua Driver endpoint ${targetSocket} is missing mandatory --grant existing-profile.`);
      }
      if (!effectiveGrants.every((grant) => current.includes(grant))) {
        throw new NonRetryableHostError(`Configured Cua Driver endpoint ${targetSocket} does not carry the requested grants.`);
      }
      return { pid: verifiedPid, startTimeTicks };
    }

    let pid = expectedPid;
    if (pid === null) {
      const status = await deps
        .exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS)
        .catch((): ExecResult => ({ code: null, stdout: "", stderr: "" }));
      if (status.code === 0) {
        pid = parseDaemonStatusMetadata(status.stdout).pid;
      }
    }
    if (effectiveGrants.length === 0) return { pid, startTimeTicks: null };

    const current = await readDaemonGrants(targetSocket, uid, pid);
    if (current !== null && effectiveGrants.every((grant) => current.includes(grant))) {
      return { pid, startTimeTicks: null };
    }

    const flags = [...new Set([...(current ?? []), ...effectiveGrants])].sort().flatMap((grant) => ["--grant", grant]);
    if (deps.platform !== "darwin") {
      throw new Error(
        `Signed-in browser profiles need the verified user-owned Cua Driver service started with ${flags.join(" ")}. Run \`cua-driver stop\` and then \`cua-driver serve ${flags.join(" ")}\` on this machine.`,
      );
    }
    if (current !== null) await deps.exec(binary, ["stop"], PROBE_TIMEOUT_MS);
    // LaunchServices, so the daemon keeps CuaDriver.app's own macOS permissions.
    await deps.exec("open", ["-n", "-g", "-a", "CuaDriver", "--args", "serve", ...flags], PROBE_TIMEOUT_MS);
    const deadline = deps.now() + DAEMON_START_TIMEOUT_MS;
    while (deps.now() < deadline) {
      const status = await deps.exec(binary, ["status"], PROBE_TIMEOUT_MS);
      if (status.code === 0) {
        const restartedPid = parseDaemonStatusMetadata(status.stdout).pid ?? pid;
        const verified = await readDaemonGrants(targetSocket, uid, restartedPid);
        if (verified !== null && effectiveGrants.every((grant) => verified.includes(grant))) {
          return { pid: restartedPid, startTimeTicks: null };
        }
      }
      await deps.sleep(250);
    }
    throw new Error(`The Cua Driver service did not come back with verified grants (${flags.join(" ")}).`);
  }

  async function connect(
    context: { experimental_retainWorker(): ExperimentalHostWorkerLease },
    grants: readonly DriverGrant[],
    options: { allowOnDemandStart: boolean },
  ): Promise<McpStdioClient> {
    const entryExternalEpoch = externalDisconnectEpoch;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (externalDisconnectEpoch !== entryExternalEpoch) {
        throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
      }
      if (connecting !== null) {
        await connecting.catch(() => undefined);
        if (externalDisconnectEpoch !== entryExternalEpoch) {
          throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
        }
        continue;
      }

      const endpoint = safeEndpoint();
      const effectiveGrants = effectiveGrantsForEndpoint(endpoint, grants);
      const wanted = [...effectiveGrants].sort().join(",");
      if (client !== null && !client.isClosed && connectedArgs === wanted && endpoint.mode === "default") {
        armIdleTimer();
        return client;
      }

      let expectedEpoch = connectEpoch;
      let createdOnDemandLease: OwnedRuntimeLease | null = null;
      const attemptPromise = (async () => {
        const binary = await resolveBinary();
        if (binary === null) {
          throw new Error(
            "cua-driver is not installed on this machine. Install it from https://cua.ai/docs/how-to-guides/driver/install and run `cua-driver doctor`.",
          );
        }

        const prevOwnedLease = ownedLease;
        let targetSocket = endpoint.socketPath;
        let helperGeneration: string | null = null;
        let helperPid: number | null = null;
        let helperOwnerGen: string | null = null;
        let helperOwnerMode: string | null = null;
        let helperChromePid: number | null = null;
        let helperAllowedWindows: readonly number[] | null = null;
        if (isHelperEndpointMode(endpoint.mode)) {
          const prevLeaseId = prevOwnedLease?.leaseId ?? null;
          const ensured = await runSerializedRuntimeOp(() =>
            ensureHelperLeaseLocked(endpoint, {
              allowOnDemandStart: options.allowOnDemandStart,
              entryExternalEpoch,
            }),
          );
          if (ensured.leaseId !== prevLeaseId) {
            createdOnDemandLease = ensured;
          }
          targetSocket = ensured.socketPath;
          helperGeneration = ensured.generation;
          helperPid = ensured.pid;
          helperOwnerGen = ensured.ownerGeneration ?? null;
          helperOwnerMode = ensured.ownerMode ?? null;
          helperChromePid = ensured.chromePid ?? null;
          helperAllowedWindows = ensured.allowedWindowIds ?? null;
        }

        let verified;
        try {
          verified = await verifyAndEnsureEndpointIdentity(
            binary,
            endpoint,
            effectiveGrants,
            targetSocket,
            helperPid,
            helperGeneration,
          );
        } catch (error) {
          if (client !== null && !client.isClosed && endpoint.kind === "host-configured") {
            closeClientState("endpoint verification failed", { internalRotate: true });
            expectedEpoch = connectEpoch;
          }
          throw error;
        }
        if (externalDisconnectEpoch !== entryExternalEpoch) {
          throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
        }
        if (ownedLease !== null && verified.startTimeTicks !== null && ownedLease.startTimeTicks === null) {
          ownedLease = { ...ownedLease, startTimeTicks: verified.startTimeTicks };
        }
        const targetGeneration = computeGeneration(targetSocket, verified.pid, helperGeneration);

        if (
          client !== null &&
          !client.isClosed &&
          connectedArgs === wanted &&
          connectedSocketPath === targetSocket &&
          connectedGeneration === targetGeneration &&
          connectedPid === verified.pid &&
          (endpoint.mode !== "authorized-host" ||
            (connectedChromeOwnerGen === helperOwnerGen && connectedChromeOwnerMode === helperOwnerMode))
        ) {
          if (verified.startTimeTicks !== null) connectedStartTimeTicks = verified.startTimeTicks;
          if (endpoint.mode === "authorized-host") {
            connectedChromePid = helperChromePid;
            connectedChromeOwnerMode = helperOwnerMode;
            connectedAllowedWindowIds = helperAllowedWindows;
          }
          if (activeCalls === 0) armIdleTimer();
          return client;
        }

        if (client !== null && !client.isClosed) {
          const prevSocketPath = connectedSocketPath;
          const prevGeneration = connectedGeneration;
          closeClientState(
            prevSocketPath !== targetSocket || prevGeneration !== targetGeneration
              ? "driver endpoint or generation changed"
              : "driver grants changed",
            { internalRotate: true },
          );
          expectedEpoch = connectEpoch;
          if (
            prevOwnedLease !== null &&
            endpoint.helperBin !== null &&
            (prevOwnedLease.socketPath !== targetSocket ||
              prevOwnedLease.generation !== targetGeneration ||
              prevOwnedLease.leaseId !== ownedLease?.leaseId)
          ) {
            await runSerializedRuntimeOp(() => releaseLeaseNow(endpoint.helperBin!, prevOwnedLease));
          }
        }

        const mcpArgs = targetSocket !== null ? ["mcp", "--socket", targetSocket] : ["mcp"];
        const child = deps.spawnMcp(binary, mcpArgs);
        const next = new McpStdioClient(child);
        next.onClose((reason) => {
          if (intentionallyClosing.has(next)) return;
          if (client === next) {
            client = null;
            tools = [];
            clearIdleTimer();
            const activeLease = lease;
            lease = null;
            void activeLease?.dispose();
            connectedArgs = null;
            connectedSocketPath = null;
            connectedGeneration = null;
            connectedPid = null;
            connectedStartTimeTicks = null;
            resetAuthorizedSessionState();
            void enqueueLeaseRelease(endpoint.helperBin, ownedLease).catch(() => undefined);
            emitConnection?.(false, reason);
          }
        });
        try {
          await next.initialize("bb-plugin-cua-driver", PLUGIN_VERSION);
          const listed = await next.listTools();
          if (expectedEpoch !== connectEpoch || externalDisconnectEpoch !== entryExternalEpoch || client !== null) {
            intentionallyClosing.add(next);
            next.close("superseded during initialization");
            throw new Error("Cua Driver connection was superseded during initialization.");
          }
          tools = listed;
        } catch (error) {
          const stderr = next.recentStderr;
          intentionallyClosing.add(next);
          next.close("initialize failed");
          throw new Error(
            `cua-driver mcp did not start: ${error instanceof Error ? error.message : String(error)}${
              stderr.length > 0 ? `\n${stderr}` : ""
            }`,
          );
        }
        client = next;
        connectedArgs = wanted;
        connectedSocketPath = targetSocket;
        connectedGeneration = targetGeneration;
        connectedPid = verified.pid;
        connectedStartTimeTicks = verified.startTimeTicks;
        connectedChromeOwnerGen = helperOwnerGen;
        connectedChromeOwnerMode = helperOwnerMode;
        connectedChromePid = helperChromePid;
        connectedAllowedWindowIds = helperAllowedWindows;
        lease ??= context.experimental_retainWorker();
        if (activeCalls === 0) armIdleTimer();
        emitConnection?.(true, "connected");
        return next;
      })();

      connecting = attemptPromise;
      try {
        return await attemptPromise;
      } catch (error) {
        if (createdOnDemandLease !== null) {
          try {
            await enqueueLeaseRelease(endpoint.helperBin, createdOnDemandLease);
          } catch (releaseErr) {
            const msg = error instanceof Error ? error.message : String(error);
            const relMsg = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
            throw new NonRetryableHostError(`${msg}; runtime cleanup failed: ${relMsg}`);
          }
        }
        if (error instanceof NonRetryableHostError) throw error;
        if (externalDisconnectEpoch === entryExternalEpoch && expectedEpoch !== connectEpoch && attempt < 3) continue;
        throw error;
      } finally {
        if (connecting === attemptPromise) connecting = null;
      }
    }
    throw new Error("Cua Driver connection could not stabilize after concurrent changes.");
  }

  function bindLifecycle(signal: AbortSignal): void {
    if (lifecycleBound) return;
    lifecycleBound = true;
    signal.addEventListener("abort", () => {
      void disconnectAsync("worker disposed").catch(() => undefined);
    }, { once: true });
  }

  async function probeStatus(probeDaemon: boolean): Promise<DriverStatus> {
    const platform = normalizePlatform(deps.platform);
    const checkedAt = new Date(deps.now()).toISOString();
    let endpoint: ResolvedHostEndpoint = {
      kind: "default",
      mode: "default",
      socketPath: null,
      helperBin: null,
      supportsExistingProfileGrant: true,
    };
    let endpointConfigError: string | null = null;
    try {
      endpoint = safeEndpoint();
    } catch (error) {
      endpointConfigError = error instanceof Error ? error.message : String(error);
    }

    const binary = await resolveBinary();
    const base: DriverStatus = {
      platform,
      installed: binary !== null,
      binaryPath: binary,
      version: null,
      daemonRunning: null,
      ready: null,
      health: null,
      endpoint:
        endpoint.kind === "host-configured"
          ? {
              kind: endpoint.kind,
              mode: endpoint.mode,
              socketPath: connectedSocketPath ?? endpoint.socketPath,
              generation: connectedGeneration,
              supportsExistingProfileGrant: endpoint.supportsExistingProfileGrant,
              ownerMode: null,
              ownerGeneration: null,
              chromePid: null,
              allowedWindowIds: null,
            }
          : null,
      permissions: null,
      connected: client !== null && !client.isClosed,
      latestVersion: null,
      updateAvailable: null,
      toolCount: tools.length > 0 ? tools.length : null,
      error: endpointConfigError,
      checkedAt,
    };
    if (binary === null) {
      base.ready = false;
      return base;
    }
    const errors: string[] = endpointConfigError !== null ? [endpointConfigError] : [];
    const version = await deps.exec(binary, ["--version"], PROBE_TIMEOUT_MS).catch(
      (error: unknown): ExecResult => ({
        code: null,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      }),
    );
    if (version.code === 0) {
      base.version = version.stdout.trim().replace(/^cua-driver\s+/i, "") || null;
    } else {
      errors.push(`--version failed: ${version.stderr.trim() || String(version.code)}`);
    }
    if (probeDaemon && endpointConfigError === null) {
      let targetSocket = endpoint.socketPath;
      let helperGen: string | null = null;
      let helperPid: number | null = null;
      let helperStatus: HelperStatusResult | null = null;
      if (isHelperEndpointMode(endpoint.mode)) {
        helperStatus = await inspectHelperStatus(endpoint);
        if (base.endpoint !== null && base.endpoint !== undefined && (helperStatus.status === "active" || helperStatus.status === "idle")) {
          base.endpoint = {
            ...base.endpoint,
            ownerMode: isAuthorizedChromeOwnerMode(helperStatus.ownerMode) ? helperStatus.ownerMode : null,
            ownerGeneration: helperStatus.ownerGeneration ?? null,
            chromePid: helperStatus.chromePid ?? null,
            allowedWindowIds: helperStatus.allowedWindowIds === null || helperStatus.allowedWindowIds === undefined
              ? null
              : [...helperStatus.allowedWindowIds],
          };
        }
        if (helperStatus.status === "active") {
          targetSocket = helperStatus.socketPath;
          helperGen = helperStatus.generation;
          helperPid = helperStatus.pid;
        }
      }

      if (helperStatus?.status === "error" || helperStatus?.status === "busy") {
        base.daemonRunning = helperStatus.status === "busy";
        base.ready = false;
        base.health = {
          overall: "unavailable",
          summary: helperStatus.summary,
        };
        errors.push(helperStatus.summary);
      } else if (helperStatus?.status === "idle" || helperStatus?.status === "recoverable_orphan") {
        base.daemonRunning = false;
        base.ready = false;
        if (lastReleaseError !== null) {
          base.health = {
            overall: "unavailable",
            summary: lastReleaseError,
          };
          errors.push(lastReleaseError);
        } else {
          base.health = {
            overall: "standby",
            summary:
              helperStatus.status === "recoverable_orphan"
                ? helperStatus.summary
                : endpoint.mode === "authorized-host"
                  ? "Authorized Chrome (agent) CUA runtime is ready on demand (starts on first CUA tool call)."
                  : "On-demand CUA runtime is idle (starts on first CUA tool call).",
          };
        }
      } else {
        const socketArgs = targetSocket !== null ? ["--socket", targetSocket] : [];
        const status = await deps.exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS).catch(
          (): ExecResult => ({ code: null, stdout: "", stderr: "" }),
        );
        base.daemonRunning = status.code === 0;
        const meta = status.code === 0 ? parseDaemonStatusMetadata(status.stdout) : { pid: null, socket: null };
        const effectiveSocket = targetSocket ?? meta.socket;
        const generation = computeGeneration(effectiveSocket, helperPid ?? meta.pid, helperGen);
        if (base.endpoint !== null && base.endpoint !== undefined) {
          base.endpoint = {
            ...base.endpoint,
            socketPath: effectiveSocket,
            generation,
            supportsExistingProfileGrant: endpoint.supportsExistingProfileGrant,
          };
        }

        if (platform === "linux" || platform === "win32") {
          if (base.daemonRunning) {
            const hr = await deps.exec(binary, [...socketArgs, "call", "health_report"], PROBE_TIMEOUT_MS).catch(
              (): ExecResult => ({ code: null, stdout: "", stderr: "" }),
            );
            if (hr.code === 0) {
              base.health = parseHealthReport(hr.stdout);
              if (base.health !== null) base.ready = base.health.overall === "ok";
            }
            if (base.health === null) {
              base.ready = false;
              base.health = {
                overall: "unknown",
                summary: "Health report probe failed or is unavailable on this daemon.",
              };
            }
          } else {
            base.ready = false;
            base.health = { overall: "stopped", summary: "Cua Driver daemon is not running." };
          }
        }
      }

      // cua-driver caches this answer on disk for 20 hours, so probing often is cheap.
      const update = await deps.exec(binary, ["check-update", "--json"], PROBE_TIMEOUT_MS).catch(
        (): ExecResult => ({ code: null, stdout: "", stderr: "" }),
      );
      if (update.code === 0) Object.assign(base, parseUpdateCheck(update.stdout));
    }
    if (platform === "darwin") {
      const permissions = await deps
        .exec(binary, ["permissions", "status", "--json"], PROBE_TIMEOUT_MS)
        .catch((): ExecResult => ({ code: null, stdout: "", stderr: "" }));
      base.permissions =
        permissions.code === 0
          ? parsePermissions(permissions.stdout)
          : { accessibility: null, screenRecording: null };
      if (probeDaemon) {
        base.ready =
          base.daemonRunning === true &&
          base.permissions?.accessibility === true &&
          base.permissions?.screenRecording === true;
      }
    }
    if (lastReleaseError !== null) {
      if (!errors.includes(lastReleaseError)) errors.push(lastReleaseError);
      base.ready = false;
      base.health = { overall: "unavailable", summary: lastReleaseError };
    }
    base.error = errors.length > 0 ? errors.join("; ") : null;
    return base;
  }

  function pushInstallLine(line: string, step?: string): void {
    const tail = [...installState.tail, line].slice(-INSTALL_TAIL_LINES);
    installState = { ...installState, tail, ...(step === undefined ? {} : { step }) };
    emitInstall?.(installState);
  }

  function runStep(command: string, args: readonly string[], step: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
      pushInstallLine(`$ ${[command, ...args].join(" ")}`, step);
      let child: ProcessChild;
      try {
        child = deps.spawnProcess(command, args);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const stream of [child.stdout, child.stderr]) {
        if (stream === null) continue;
        createInterface({ input: stream }).on("line", (line) => {
          if (line.trim().length > 0) pushInstallLine(line);
        });
      }
      child.once("error", (error) => reject(error instanceof Error ? error : new Error(String(error))));
      child.once("exit", (code) => resolve(typeof code === "number" ? code : null));
    });
  }

  async function runInstall(context: InstallContext): Promise<void> {
    const installLease = context.experimental_retainWorker();
    const isWindows = deps.platform === "win32";
    try {
      const existing = await resolveBinary();
      if (existing !== null) {
        // Updating in place: release the old binary before the installer replaces it.
        await disconnectAsync("updating cua-driver");
        await runStep(existing, ["stop"], "stop-service").catch(() => null);
      }
      const url = isWindows ? INSTALL_SCRIPT_URLS.windows : INSTALL_SCRIPT_URLS.posix;
      pushInstallLine(`Downloading ${url}`, "download");
      const script = await deps.fetchText(url, context.lifecycle.signal);
      const scriptPath = (isWindows ? win32 : posix).join(
        context.experimental_paths.tempDir,
        isWindows ? "cua-driver-install.ps1" : "cua-driver-install.sh",
      );
      await deps.writeFile(scriptPath, script);
      const code = isWindows
        ? await runStep("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath], "install")
        : await runStep("/bin/bash", [scriptPath], "install");
      if (code !== 0) {
        installState = { ...installState, exitCode: code };
        throw new Error(`installer exited with ${String(code)}`);
      }
      binaryCache = null;
      const binary = await resolveBinary();
      if (binary === null) {
        throw new Error("installer finished but cua-driver was not found on PATH or in the installer location");
      }
      if (isWindows) {
        await runStep(binary, ["autostart", "kick"], "autostart").catch(() => null);
      } else if (deps.platform === "darwin") {
        await runStep("open", ["-n", "-g", "-a", "CuaDriver", "--args", "serve"], "start-service").catch(() => null);
      }
      installState = {
        ...installState,
        running: false,
        ok: true,
        exitCode: 0,
        step: "done",
        finishedAt: new Date(deps.now()).toISOString(),
      };
      pushInstallLine("Install finished. On macOS, grant Accessibility and Screen Recording next.");
    } catch (error) {
      installState = {
        ...installState,
        running: false,
        ok: false,
        step: "failed",
        finishedAt: new Date(deps.now()).toISOString(),
      };
      pushInstallLine(`Install failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      void installLease.dispose();
    }
  }

  function startInstall(context: InstallContext): InstallState {
    if (installState.running) return installState;
    if (normalizePlatform(deps.platform) === "other") {
      throw new Error(`Cua Driver has no installer for platform ${deps.platform}.`);
    }
    installState = {
      running: true,
      ok: null,
      exitCode: null,
      step: "starting",
      tail: [],
      startedAt: new Date(deps.now()).toISOString(),
      finishedAt: null,
    };
    emitInstall?.(installState);
    void runInstall(context);
    return installState;
  }

  function preConnectAcceptsSession(name: string): boolean {
    if (client !== null && !client.isClosed) {
      return connectedAcceptsSession(name);
    }
    return upstreamSchemaAcceptsSession(name);
  }

  function connectedAcceptsSession(name: string): boolean {
    const descriptor = tools.find((entry) => entry.name === name);
    if (descriptor === undefined) return false;
    return schemaAcceptsSession(descriptor.inputSchema);
  }

  return experimental_defineHostEntry({
    contract: hostContract,
    experimental_signals: hostSignals,
    handlers: {
      install(_input, context) {
        bindLifecycle(context.lifecycle.signal);
        emitInstall ??= (state) => {
          void context.experimental_emitSignal("installChanged", state);
        };
        return startInstall(context);
      },
      installState() {
        return installState;
      },
      async grantPermissions(_input, context) {
        bindLifecycle(context.lifecycle.signal);
        if (deps.platform !== "darwin") {
          return { ok: false, output: "Permission grants are only needed on macOS." };
        }
        const binary = await resolveBinary();
        if (binary === null) return { ok: false, output: "cua-driver is not installed." };
        const result = await deps.exec(binary, ["permissions", "grant"], GRANT_TIMEOUT_MS);
        const output = `${result.stdout}${result.stderr}`.trim().slice(-4000);
        if (output.length > 0) return { ok: result.code === 0, output };
        return {
          ok: result.code === 0,
          output:
            result.code === 0
              ? "Requested. Approve the macOS prompts, then fully relaunch CuaDriver.app."
              : `permissions grant exited with ${String(result.code)}`,
        };
      },
      async status(input, context) {
        bindLifecycle(context.lifecycle.signal);
        return probeStatus(input.probeDaemon);
      },
      async listTools(input, context) {
        bindLifecycle(context.lifecycle.signal);
        emitConnection ??= (connected, reason) => {
          void context.experimental_emitSignal("connectionChanged", { connected, reason });
        };
        await connect(context, input.grants, { allowOnDemandStart: false });
        return { tools };
      },
      async callTool(input, context): Promise<ToolCallResult> {
        bindLifecycle(context.lifecycle.signal);
        emitConnection ??= (connected, reason) => {
          void context.experimental_emitSignal("connectionChanged", { connected, reason });
        };
        const policy = classifyUpstreamTool(input.name);
        if (policy === null || policy.group === "denied") {
          throw new Error(`Tool ${input.name} is blocked by Computer Use security policy.`);
        }
        const endpoint = safeEndpoint();
        if (!endpoint.supportsExistingProfileGrant && isExistingProfileAttach(input.name, input.arguments)) {
          throw new Error(`Tool ${input.name} with strategy existing_profile is blocked on isolated host-configured endpoints.`);
        }
        if (policy.requiresScopedSession) {
          if (typeof input.session !== "string" || input.session.trim().length === 0) {
            throw new Error(`Tool ${input.name} requires a plugin-owned scoped session.`);
          }
          if (!preConnectAcceptsSession(input.name)) {
            throw new Error(`Tool ${input.name} does not accept a scoped session in its schema.`);
          }
        }
        if (input.name === "end_session" && (client === null || client.isClosed)) {
          if (isHelperEndpointMode(endpoint.mode)) {
            const currentHelper = await inspectHelperStatus(endpoint);
            if (currentHelper.status === "idle" || currentHelper.status === "recoverable_orphan") {
              return { content: [{ type: "text", text: "session already ended (runtime idle)" }], isError: false };
            }
            if (currentHelper.status === "error" || currentHelper.status === "busy") {
              throw new NonRetryableHostError(currentHelper.summary);
            }
          }
        }
        const sessionKey = input.session ?? "__default__";
        if (endpoint.mode === "authorized-host") {
          const wantsForeground = input.arguments.delivery_mode === "foreground";
          const restriction = checkAuthorizedHostToolRestriction(input.name, input.arguments, {
            allowForegroundBrowserInput: wantsForeground && input.grants.includes("existing-profile"),
          });
          if (restriction !== null) {
            throw new NonRetryableHostError(restriction);
          }
          const reqTarget = typeof input.arguments.target_id === "string" ? input.arguments.target_id : null;
          const reqPid = typeof input.arguments.pid === "number" ? input.arguments.pid : null;
          if (!input.grants.includes("existing-profile")) {
            if (
              isExistingProfileAttach(input.name, input.arguments) ||
              input.name === "page" ||
              input.name === "get_browser_state" ||
              TARGETED_BROWSER_TOOLS.has(input.name)
            ) {
              if (client !== null && !client.isClosed) {
                await disconnectAsync("existing-profile permission disabled").catch(() => undefined);
              }
              throw new NonRetryableHostError(
                "Signed-in browser profile permission is disabled; attach and existing-profile browser actions are blocked.",
              );
            }
          }
          if (input.name !== "end_session") {
            const liveHelper = await runSerializedRuntimeOp(() => inspectHelperStatus(endpoint));
            if (liveHelper.status === "error" || liveHelper.status === "busy") {
              await disconnectAsync(liveHelper.summary).catch(() => undefined);
              throw new NonRetryableHostError(liveHelper.summary);
            }
            const generationChanged =
              connectedChromeOwnerGen !== null &&
              (liveHelper.status === "idle" ||
                liveHelper.status === "recoverable_orphan" ||
                (liveHelper.status === "active" &&
                  (liveHelper.ownerGeneration !== connectedChromeOwnerGen || liveHelper.ownerMode !== connectedChromeOwnerMode)));
            if (generationChanged) {
              await disconnectAsync("Chrome (agent) ownership or generation changed").catch(() => undefined);
              if (
                TARGETED_BROWSER_TOOLS.has(input.name) ||
                (input.name === "get_browser_state" && reqTarget !== null) ||
                input.name === "page"
              ) {
                throw new NonRetryableHostError(
                  "Chrome (agent) ownership or generation changed; stale browser targets invalidated. Re-run browser_prepare and get_browser_state (no automatic mutation replay).",
                );
              }
            }
            if (wantsForeground) {
              const ownerIsBoundOrAvailable =
                liveHelper.status === "active" ||
                (liveHelper.status === "idle" &&
                  liveHelper.ownerGeneration !== null &&
                  liveHelper.chromePid !== null &&
                  liveHelper.allowedWindowIds !== null &&
                  liveHelper.allowedWindowIds !== undefined &&
                  liveHelper.allowedWindowIds.length > 0);
              if (
                !AUTHORIZED_HOST_FOREGROUND_BROWSER_TOOLS.has(input.name) ||
                !input.grants.includes("existing-profile") ||
                !ownerIsBoundOrAvailable ||
                !isAuthorizedChromeOwnerMode(liveHelper.ownerMode) ||
                (connectedChromeOwnerMode !== null && liveHelper.ownerMode !== connectedChromeOwnerMode) ||
                (connectedChromeOwnerGen !== null && liveHelper.ownerGeneration !== connectedChromeOwnerGen) ||
                (connectedChromePid !== null && liveHelper.chromePid !== connectedChromePid) ||
                liveHelper.allowedWindowIds === null ||
                liveHelper.allowedWindowIds === undefined ||
                liveHelper.allowedWindowIds.length === 0
              ) {
                throw new NonRetryableHostError(
                  "Foreground browser input requires the current authorized Chrome owner, exact session target, and verified window geometry; refresh status and bind again.",
                );
              }
            }
          }
        }

        const active = await connect(context, input.grants, { allowOnDemandStart: input.name !== "end_session" });
        if (policy.requiresScopedSession && !connectedAcceptsSession(input.name)) {
          throw new Error(`Connected daemon schema for ${input.name} omits required scoped session descriptor.`);
        }
        const args: Record<string, unknown> = { ...input.arguments };
        for (const managedKey of PLUGIN_MANAGED_ARGUMENTS) delete args[managedKey];
        if (input.session !== undefined && connectedAcceptsSession(input.name)) {
          args.session = input.session;
        }
        if (endpoint.mode === "authorized-host") {
          const argPid = typeof args.pid === "number" ? args.pid : null;
          const argWindowId = typeof args.window_id === "number" ? args.window_id : null;
          const argTargetId = typeof args.target_id === "string" ? args.target_id : null;
          const argTabId = typeof args.tab_id === "string" ? args.tab_id : null;
          if (input.name === "browser_prepare" && (argPid === null || argWindowId === null)) {
            throw new NonRetryableHostError(
              "browser_prepare on authorized-host requires the exact canonical Chrome (agent) pid and window_id.",
            );
          }
          if (input.name === "get_browser_state" && argTargetId === null && (argPid === null || argWindowId === null)) {
            throw new NonRetryableHostError(
              "get_browser_state bind mode requires an exact pid and window_id from the canonical Chrome (agent) owner.",
            );
          }
          if (argPid !== null) {
            if (connectedChromePid === null || argPid !== connectedChromePid) {
              throw new NonRetryableHostError(
                `Requested pid ${String(argPid)} does not match verified canonical Chrome (agent) pid ${String(connectedChromePid)}.`,
              );
            }
          }
          if (argWindowId !== null) {
            if (connectedAllowedWindowIds === null || !connectedAllowedWindowIds.includes(argWindowId)) {
              throw new NonRetryableHostError(
                `Requested window_id ${String(argWindowId)} is not a verified window of canonical Chrome (agent).`,
              );
            }
          }
          if (TARGETED_BROWSER_TOOLS.has(input.name) || (input.name === "get_browser_state" && argTargetId !== null)) {
            if (argTargetId === null || argTargetId.trim().length === 0) {
              throw new NonRetryableHostError(`Tool ${input.name} requires a non-empty session-bound target_id.`);
            }
            const binding = authorizedTargetBindings.get(authorizedTargetBindingKey(sessionKey, argTargetId));
            const expectedGen = connectedChromeOwnerGen ?? "";
            if (binding === undefined || binding.sessionKey !== sessionKey || binding.ownerGeneration !== expectedGen) {
              throw new NonRetryableHostError(
                `Target capability ${argTargetId} is missing, belongs to another session, or expired after Chrome (agent) handoff.`,
              );
            }
            if (
              connectedChromePid === null ||
              binding.chromePid !== connectedChromePid ||
              connectedAllowedWindowIds === null ||
              !connectedAllowedWindowIds.includes(binding.windowId) ||
              (argPid !== null && argPid !== binding.chromePid) ||
              (argWindowId !== null && argWindowId !== binding.windowId)
            ) {
              throw new NonRetryableHostError(
                `Target capability ${argTargetId} is not bound to the current canonical Chrome (agent) PID/window.`,
              );
            }
            if (TARGETED_BROWSER_TOOLS.has(input.name)) {
              if (argTabId === null || argTabId.trim().length === 0) {
                throw new NonRetryableHostError(`Tool ${input.name} requires an explicit non-empty tab_id selection.`);
              }
              if (!binding.tabIds.has(argTabId)) {
                throw new NonRetryableHostError(
                  `Tab capability ${argTabId} has not been explicitly selected for session target ${argTargetId}.`,
                );
              }
            } else if (input.name === "get_browser_state") {
              if (argTabId === null || argTabId.trim().length === 0) {
                throw new NonRetryableHostError("get_browser_state target mode requires an explicit non-empty tab_id selection.");
              }
              if (!binding.discoveredTabIds.has(argTabId)) {
                throw new NonRetryableHostError(`Tab ${argTabId} was not discovered for session target ${argTargetId}.`);
              }
            }
          } else if (input.name === "page") {
            if (!input.grants.includes("existing-profile")) {
              throw new NonRetryableHostError("Legacy page tool is blocked when signed-in browser profiles are disabled.");
            }
          }
        }
        if (endpoint.mode === "authorized-host" && input.arguments.delivery_mode === "foreground") {
          const liveOwner = await runSerializedRuntimeOp(() => inspectHelperStatus(endpoint));
          if (
            liveOwner.status !== "active" ||
            !isAuthorizedChromeOwnerMode(liveOwner.ownerMode) ||
            liveOwner.ownerMode !== connectedChromeOwnerMode ||
            liveOwner.ownerGeneration !== connectedChromeOwnerGen ||
            liveOwner.chromePid !== connectedChromePid ||
            liveOwner.allowedWindowIds === null ||
            liveOwner.allowedWindowIds === undefined ||
            liveOwner.allowedWindowIds.length === 0
          ) {
            await disconnectAsync("Chrome (agent) foreground target changed before dispatch").catch(() => undefined);
            throw new NonRetryableHostError(
              "Foreground browser input was not dispatched because the canonical Chrome owner changed or geometry became unavailable; bind again before retrying.",
            );
          }
          const targetId = typeof args.target_id === "string" ? args.target_id : null;
          const tabId = typeof args.tab_id === "string" ? args.tab_id : null;
          const binding = targetId === null ? undefined : authorizedTargetBindings.get(authorizedTargetBindingKey(sessionKey, targetId));
          if (
            binding === undefined ||
            binding.ownerGeneration !== liveOwner.ownerGeneration ||
            tabId === null ||
            !binding.tabIds.has(tabId) ||
            !liveOwner.allowedWindowIds.includes(binding.windowId)
          ) {
            throw new NonRetryableHostError(
              "Foreground browser input was not dispatched because the exact selected tab is no longer bound to the current verified window.",
            );
          }
        }
        activeCalls += 1;
        clearIdleTimer();
        let result;
        try {
          result = await active.callTool(input.name, args, context.signal);
        } finally {
          activeCalls -= 1;
          if (activeCalls === 0 && client !== null && !client.isClosed) armIdleTimer();
        }
        if (endpoint.mode === "authorized-host" && !result.isError && result.structuredContent !== null && typeof result.structuredContent === "object") {
          const structuredObj = result.structuredContent as Record<string, unknown>;
          if (input.name === "browser_prepare" && isExistingProfileAttach(input.name, args)) {
            authorizedSessionsUsedExistingProfile.add(sessionKey);
          }
          if (input.name === "get_browser_state" && typeof structuredObj.target_id === "string") {
            const mintedTargetId = structuredObj.target_id;
            const bindingKey = authorizedTargetBindingKey(sessionKey, mintedTargetId);
            const requestedTargetId = typeof args.target_id === "string" ? args.target_id : null;
            const requestedTabId = typeof args.tab_id === "string" && args.tab_id.trim().length > 0 ? args.tab_id : null;
            const prevBinding = authorizedTargetBindings.get(bindingKey);
            const discoveredTabIds = new Set<string>();
            if (Array.isArray(structuredObj.tabs)) {
              for (const tab of structuredObj.tabs) {
                if (
                  tab !== null &&
                  typeof tab === "object" &&
                  typeof (tab as { tab_id?: unknown }).tab_id === "string" &&
                  (tab as { tab_id: string }).tab_id.trim().length > 0
                ) {
                  discoveredTabIds.add((tab as { tab_id: string }).tab_id);
                }
              }
            }
            if (requestedTargetId !== null && requestedTargetId !== mintedTargetId) {
              throw new NonRetryableHostError("get_browser_state returned a different target_id than the explicitly selected target.");
            }
            if (requestedTabId !== null) {
              if (structuredObj.tab_id !== requestedTabId) {
                throw new NonRetryableHostError("get_browser_state did not confirm the explicitly selected tab_id.");
              }
              if (prevBinding === undefined || !prevBinding.discoveredTabIds.has(requestedTabId)) {
                throw new NonRetryableHostError("get_browser_state selected a tab that was not discovered for this session target.");
              }
              const selectedTabIds = new Set(prevBinding.tabIds);
              selectedTabIds.add(requestedTabId);
              authorizedTargetBindings.set(bindingKey, {
                ...prevBinding,
                tabIds: selectedTabIds,
              });
            } else {
              const bindPid = typeof args.pid === "number" ? args.pid : null;
              const bindWindowId = typeof args.window_id === "number" ? args.window_id : null;
              if (bindPid === null || bindWindowId === null) {
                throw new NonRetryableHostError("get_browser_state bind mode did not retain the verified canonical pid/window.");
              }
              authorizedTargetBindings.set(bindingKey, {
                sessionKey,
                ownerGeneration: connectedChromeOwnerGen ?? "",
                chromePid: bindPid,
                windowId: bindWindowId,
                targetId: mintedTargetId,
                discoveredTabIds,
                tabIds: new Set<string>(),
              });
            }
          }
        }
        return {
          content: mapContent(result.content, result.structuredContent),
          isError: result.isError,
          ...(result.structuredContent !== null ? { structured: result.structuredContent } : {}),
        };
      },
      async disconnect() {
        return { disconnected: await disconnectAsync("disconnect requested") };
      },
    },
    async dispose() {
      await disconnectAsync("host entry disposed");
    },
  });
}

async function defaultInspectSocketOwner(socketPath: string): Promise<SocketOwnerProvenance | null> {
  if (process.platform === "linux") {
    let sockStat;
    try {
      sockStat = await stat(socketPath);
    } catch {
      return null;
    }
    if (!sockStat.isSocket()) return null;
    let unixText: string;
    try {
      unixText = await readFile("/proc/net/unix", "utf8");
    } catch {
      return null;
    }
    const listeningInodes = new Set<string>();
    for (const rawLine of unixText.split("\n").slice(1)) {
      const cols = rawLine.trim().split(/\s+/);
      // /proc/net/unix: Num RefCount Protocol Flags Type St Inode [Path]
      if (cols.length < 8) continue;
      const flags = cols[3];
      const st = cols[5];
      const inode = cols[6];
      const path = cols.slice(7).join(" ");
      if (path === socketPath && flags === "00010000" && st === "01" && inode !== undefined && /^\d+$/.test(inode)) {
        listeningInodes.add(inode);
      }
    }
    if (listeningInodes.size !== 1) return null;
    const [targetInode] = listeningInodes;
    const targetLink = `socket:[${targetInode!}]`;
    let procEntries: string[];
    try {
      procEntries = await readdir("/proc");
    } catch {
      return null;
    }
    const matches: SocketOwnerProvenance[] = [];
    for (const entry of procEntries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number.parseInt(entry, 10);
      let procStat;
      try {
        procStat = await stat(`/proc/${entry}`);
      } catch {
        continue;
      }
      if (procStat.uid !== sockStat.uid) continue;
      let fds: string[];
      try {
        fds = await readdir(`/proc/${entry}/fd`);
      } catch {
        continue;
      }
      let ownsSocket = false;
      for (const fd of fds) {
        try {
          if ((await readlink(`/proc/${entry}/fd/${fd}`)) === targetLink) {
            ownsSocket = true;
            break;
          }
        } catch {
          // fd closed concurrently
        }
      }
      if (!ownsSocket) continue;
      let startTimeTicks: string | null = null;
      try {
        const statText = await readFile(`/proc/${entry}/stat`, "utf8");
        const closeParen = statText.lastIndexOf(")");
        if (closeParen >= 0) {
          const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
          startTimeTicks = fields[19] ?? null;
        }
      } catch {
        return null;
      }
      let effectiveUid = sockStat.uid;
      try {
        const statusText = await readFile(`/proc/${entry}/status`, "utf8");
        const uidMatch = /^Uid:\s+(\d+)\s+(\d+)/m.exec(statusText);
        if (uidMatch !== null) effectiveUid = Number.parseInt(uidMatch[2]!, 10);
      } catch {
        return null;
      }
      matches.push({ uid: effectiveUid, pid, startTimeTicks, socketPath });
      if (matches.length > 1) return null;
    }
    return matches.length === 1 ? matches[0]! : null;
  }

  if (process.platform === "darwin") {
    const lsof = await execCommand("lsof", ["-n", "-P", "-F", "up", socketPath], PROBE_TIMEOUT_MS);
    if (lsof.code !== 0) return null;
    const pids: Array<{ pid: number; uid: number | null }> = [];
    let current: { pid: number; uid: number | null } | null = null;
    for (const line of lsof.stdout.split("\n")) {
      if (line.startsWith("p")) {
        const pid = Number.parseInt(line.slice(1), 10);
        if (Number.isInteger(pid) && pid > 0) {
          current = { pid, uid: null };
          pids.push(current);
        }
      } else if (line.startsWith("u") && current !== null) {
        const uid = Number.parseInt(line.slice(1), 10);
        if (Number.isInteger(uid)) current.uid = uid;
      }
    }
    if (pids.length !== 1) return null;
    const found = pids[0]!;
    if (found.uid === null) return null;
    return { uid: found.uid, pid: found.pid, startTimeTicks: null, socketPath };
  }

  return null;
}

function execCommand(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code)
              : null;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    child.stdin?.end();
  });
}

export default createCuaHostEntry({
  platform: process.platform,
  env: process.env,
  homeDir: homedir(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  fileExists: (path) => access(path).then(() => true, () => false),
  exec: execCommand,
  spawnMcp(command, args) {
    return spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  },
  async fetchText(url, signal) {
    const response = await fetch(url, { signal, redirect: "follow" });
    if (!response.ok) throw new Error(`download failed: HTTP ${String(response.status)}`);
    return response.text();
  },
  writeFile: (path, content) => writeFile(path, content, { mode: 0o700 }),
  spawnProcess(command, args) {
    return spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, CI: "1" },
    });
  },
  inspectSocketOwner: defaultInspectSocketOwner,
});
