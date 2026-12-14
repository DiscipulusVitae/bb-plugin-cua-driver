import { execFile, spawn } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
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
import { PLUGIN_MANAGED_ARGUMENTS, classifyUpstreamTool } from "./src/catalog.js";
import { McpStdioClient, type McpChild, type McpContentPart } from "./src/mcp-client.js";

export const PLUGIN_VERSION = "0.3.0";
const BINARY_CACHE_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const GRANT_TIMEOUT_MS = 120_000;
const DAEMON_START_TIMEOUT_MS = 10_000;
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

export interface HostDependencies {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly uid?: number | null;
  readonly idleDisconnectMs?: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  fileExists(path: string): Promise<boolean>;
  exec(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult>;
  spawnMcp(command: string, args: readonly string[]): McpChild;
  fetchText(url: string, signal: AbortSignal): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  spawnProcess(command: string, args: readonly string[]): ProcessChild;
}

export interface ResolvedHostEndpoint {
  readonly kind: DriverEndpoint["kind"];
  readonly mode: DriverEndpoint["mode"];
  readonly socketPath: string | null;
  readonly helperBin: string | null;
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

/**
 * Host-owned endpoint resolution. Reads only host-worker environment configuration
 * (never agent arguments or client RPC inputs) so `dhost`/macOS/Windows/GUI Linux
 * remain default unless an explicit host socket or on-demand helper is configured.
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
    return { kind: "host-configured", mode: "on-demand", socketPath, helperBin };
  }
  if (socketPath !== null) {
    return { kind: "host-configured", mode: "static", socketPath, helperBin: null };
  }
  return { kind: "default", mode: "default", socketPath: null, helperBin: null };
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
  const found = checks.find((c) => names.includes(c.name));
  if (found === undefined || found.status === "skip") return null;
  if (found.status === "pass") return true;
  if (found.status === "fail") return false;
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

export function createCuaHostEntry(deps: HostDependencies) {
  const idleDisconnectMs = deps.idleDisconnectMs ?? DEFAULT_IDLE_DISCONNECT_MS;
  const hostOwnerId = `bb-host-${process.pid}`;
  let binaryCache: { path: string | null; at: number } | null = null;
  let client: McpStdioClient | null = null;
  let connecting: Promise<McpStdioClient> | null = null;
  let connectedArgs: string | null = null;
  let connectedSocketPath: string | null = null;
  let connectedGeneration: string | null = null;
  let connectEpoch = 0;
  let externalDisconnectEpoch = 0;
  let ownedRuntimeActive = false;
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

  async function inspectHelperStatus(endpoint: ResolvedHostEndpoint): Promise<{
    active: boolean;
    socketPath: string | null;
    generation: string | null;
    pid: number | null;
  }> {
    if (endpoint.helperBin === null) {
      return { active: false, socketPath: endpoint.socketPath, generation: null, pid: null };
    }
    const res = await deps.exec(endpoint.helperBin, ["status", "--owner", hostOwnerId], PROBE_TIMEOUT_MS).catch(
      (): ExecResult => ({ code: null, stdout: "", stderr: "" }),
    );
    if (res.code !== 0) {
      return { active: false, socketPath: endpoint.socketPath, generation: null, pid: null };
    }
    try {
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      const socketPath =
        typeof parsed.socketPath === "string" && parsed.socketPath.trim().length > 0
          ? safeAbsoluteEndpointPath(parsed.socketPath, deps.platform)
          : endpoint.socketPath;
      const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
      const generation = typeof parsed.generation === "string" && parsed.generation.length > 0 ? parsed.generation : null;
      return { active: parsed.active === true, socketPath, generation, pid };
    } catch {
      return { active: false, socketPath: endpoint.socketPath, generation: null, pid: null };
    }
  }

  async function ensureOnDemandRuntime(endpoint: ResolvedHostEndpoint): Promise<{
    socketPath: string;
    generation: string | null;
    pid: number | null;
  }> {
    if (endpoint.helperBin === null) {
      throw new Error("On-demand CUA endpoint has no runtime helper configured.");
    }
    const res = await deps.exec(endpoint.helperBin, ["ensure", "--owner", hostOwnerId], DAEMON_START_TIMEOUT_MS);
    if (res.code !== 0) {
      throw new Error(`On-demand CUA runtime helper failed: ${res.stderr.trim() || res.stdout.trim() || String(res.code)}`);
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    } catch {
      throw new Error("On-demand CUA runtime helper returned invalid JSON.");
    }
    const resolvedSock =
      typeof parsed.socketPath === "string" ? safeAbsoluteEndpointPath(parsed.socketPath, deps.platform) : null;
    if (resolvedSock === null) {
      throw new Error("On-demand CUA runtime helper did not return a valid absolute socketPath.");
    }
    const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
    const generation =
      typeof parsed.generation === "string" && parsed.generation.length > 0
        ? parsed.generation
        : pid !== null
          ? `${resolvedSock}:${String(pid)}`
          : null;
    ownedRuntimeActive = true;
    return { socketPath: resolvedSock, generation, pid };
  }

  function releaseOnDemandRuntime(endpoint: ResolvedHostEndpoint): void {
    if (!ownedRuntimeActive || endpoint.helperBin === null) return;
    ownedRuntimeActive = false;
    void deps.exec(endpoint.helperBin, ["release", "--owner", hostOwnerId], PROBE_TIMEOUT_MS).catch(() => undefined);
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
    idleTimer = setTimeout(() => disconnect("idle timeout"), idleDisconnectMs);
  }

  function disconnect(reason: string, options?: { internalRotate?: boolean }): boolean {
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
    try {
      releaseOnDemandRuntime(safeEndpoint());
    } catch {
      ownedRuntimeActive = false;
    }
    if (active === null) return false;
    active.close(reason);
    return true;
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
   * Makes sure the exact target daemon carries every requested grant, scoped by
   * UID, PID, and socket path. Fails closed on foreign, unverified, or ambiguous daemons.
   */
  async function ensureDaemonGrants(
    binary: string,
    grants: readonly DriverGrant[],
    socketPath: string | null,
    expectedPid: number | null,
  ): Promise<number | null> {
    const socketArgs = socketPath !== null ? ["--socket", socketPath] : [];
    const uid = currentUid();
    let pid = expectedPid;
    if (pid === null) {
      const status = await deps
        .exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS)
        .catch((): ExecResult => ({ code: null, stdout: "", stderr: "" }));
      if (status.code === 0) {
        pid = parseDaemonStatusMetadata(status.stdout).pid;
      }
    }
    if (grants.length === 0) return pid;

    const current = await readDaemonGrants(socketPath, uid, pid);
    if (current !== null && grants.every((grant) => current.includes(grant))) return pid;

    const flags = [...new Set([...(current ?? []), ...grants])].sort().flatMap((grant) => ["--grant", grant]);
    if (deps.platform !== "darwin") {
      const scopeHint = socketPath !== null ? ` --socket ${socketPath}` : "";
      throw new Error(
        `Signed-in browser profiles need the verified user-owned Cua Driver service started with ${flags.join(" ")}${scopeHint}. Run \`cua-driver${scopeHint} stop\` and then \`cua-driver serve${scopeHint} ${flags.join(" ")}\` on this machine.`,
      );
    }
    if (current !== null) await deps.exec(binary, [...socketArgs, "stop"], PROBE_TIMEOUT_MS);
    // LaunchServices, so the daemon keeps CuaDriver.app's own macOS permissions.
    await deps.exec("open", ["-n", "-g", "-a", "CuaDriver", "--args", "serve", ...socketArgs, ...flags], PROBE_TIMEOUT_MS);
    const deadline = deps.now() + DAEMON_START_TIMEOUT_MS;
    while (deps.now() < deadline) {
      const status = await deps.exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS);
      if (status.code === 0) {
        const restartedPid = parseDaemonStatusMetadata(status.stdout).pid ?? pid;
        const verified = await readDaemonGrants(socketPath, uid, restartedPid);
        if (verified !== null && grants.every((grant) => verified.includes(grant))) {
          return restartedPid;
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
    const wanted = [...grants].sort().join(",");
    const entryExternalEpoch = externalDisconnectEpoch;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (externalDisconnectEpoch !== entryExternalEpoch) {
        throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
      }
      const endpoint = safeEndpoint();
      let targetSocket = endpoint.socketPath;
      let helperGeneration: string | null = null;
      let helperPid: number | null = null;

      if (endpoint.mode === "on-demand") {
        const currentHelper = await inspectHelperStatus(endpoint);
        if (currentHelper.active && currentHelper.socketPath !== null) {
          targetSocket = currentHelper.socketPath;
          helperGeneration = currentHelper.generation;
          helperPid = currentHelper.pid;
        } else if (options.allowOnDemandStart) {
          const started = await ensureOnDemandRuntime(endpoint);
          targetSocket = started.socketPath;
          helperGeneration = started.generation;
          helperPid = started.pid;
        } else {
          throw new Error("On-demand CUA runtime is currently idle; it will start on the first CUA tool action.");
        }
      }

      const binary = await resolveBinary();
      if (binary === null) {
        throw new Error(
          "cua-driver is not installed on this machine. Install it from https://cua.ai/docs/how-to-guides/driver/install and run `cua-driver doctor`.",
        );
      }

      const daemonPid = await ensureDaemonGrants(binary, grants, targetSocket, helperPid);
      if (externalDisconnectEpoch !== entryExternalEpoch) {
        throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
      }
      const targetGeneration = computeGeneration(targetSocket, daemonPid, helperGeneration);

      if (connecting !== null) {
        await connecting.catch(() => undefined);
        if (externalDisconnectEpoch !== entryExternalEpoch) {
          throw new Error("Cua Driver connection was disconnected or revoked while connecting.");
        }
        continue;
      }
      if (
        client !== null &&
        !client.isClosed &&
        (connectedArgs !== wanted || connectedSocketPath !== targetSocket || connectedGeneration !== targetGeneration)
      ) {
        disconnect("driver endpoint, grants, or generation changed", { internalRotate: true });
      }
      if (client !== null && !client.isClosed) {
        armIdleTimer();
        return client;
      }
      const startEpoch = connectEpoch;
      connecting = (async () => {
        const mcpArgs = targetSocket !== null ? ["mcp", "--socket", targetSocket] : ["mcp"];
        const child = deps.spawnMcp(binary, mcpArgs);
        const next = new McpStdioClient(child);
        next.onClose((reason) => {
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
            emitConnection?.(false, reason);
          }
        });
        try {
          await next.initialize("bb-plugin-cua-driver", PLUGIN_VERSION);
          const listed = await next.listTools();
          if (startEpoch !== connectEpoch || client !== null) {
            next.close("superseded during initialization");
            throw new Error("Cua Driver connection was superseded during initialization.");
          }
          tools = listed;
        } catch (error) {
          const stderr = next.recentStderr;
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
        lease ??= context.experimental_retainWorker();
        armIdleTimer();
        emitConnection?.(true, "connected");
        return next;
      })();
      try {
        return await connecting;
      } catch (error) {
        if (externalDisconnectEpoch === entryExternalEpoch && startEpoch !== connectEpoch && attempt < 3) continue;
        throw error;
      } finally {
        connecting = null;
      }
    }
    throw new Error("Cua Driver connection could not stabilize after concurrent changes.");
  }

  function bindLifecycle(signal: AbortSignal): void {
    if (lifecycleBound) return;
    lifecycleBound = true;
    signal.addEventListener("abort", () => disconnect("worker disposed"), { once: true });
  }

  async function probeStatus(probeDaemon: boolean): Promise<DriverStatus> {
    const platform = normalizePlatform(deps.platform);
    const checkedAt = new Date(deps.now()).toISOString();
    let endpoint: ResolvedHostEndpoint = { kind: "default", mode: "default", socketPath: null, helperBin: null };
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
      let helperActive = endpoint.mode !== "on-demand";
      let helperGen: string | null = null;
      let helperPid: number | null = null;
      if (endpoint.mode === "on-demand") {
        const helperStatus = await inspectHelperStatus(endpoint);
        helperActive = helperStatus.active;
        targetSocket = helperStatus.socketPath;
        helperGen = helperStatus.generation;
        helperPid = helperStatus.pid;
      }

      if (!helperActive) {
        base.daemonRunning = false;
        base.ready = false;
        base.health = {
          overall: "standby",
          summary: "On-demand CUA runtime is idle (starts on first CUA tool call).",
        };
      } else {
        const socketArgs = targetSocket !== null ? ["--socket", targetSocket] : [];
        const status = await deps.exec(binary, [...socketArgs, "status"], PROBE_TIMEOUT_MS).catch(
          (): ExecResult => ({ code: null, stdout: "", stderr: "" }),
        );
        base.daemonRunning = status.code === 0;
        const meta = status.code === 0 ? parseDaemonStatusMetadata(status.stdout) : { pid: null, socket: null };
        const generation = computeGeneration(targetSocket ?? meta.socket, helperPid ?? meta.pid, helperGen);
        if (base.endpoint !== null && base.endpoint !== undefined) {
          base.endpoint = { ...base.endpoint, socketPath: targetSocket ?? meta.socket, generation };
        } else if (generation !== null) {
          base.endpoint = { kind: endpoint.kind, mode: endpoint.mode, socketPath: targetSocket ?? meta.socket, generation };
        }

        if (platform === "linux") {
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
    } else if (platform === "win32" && probeDaemon) {
      base.ready = base.daemonRunning;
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
        disconnect("updating cua-driver");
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

  function acceptsSession(name: string): boolean {
    const descriptor = tools.find((entry) => entry.name === name);
    if (descriptor === undefined) return true;
    const properties = descriptor.inputSchema.properties;
    return typeof properties === "object" && properties !== null && "session" in properties;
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
        if (input.name === "end_session" && (client === null || client.isClosed)) {
          const endpoint = safeEndpoint();
          if (endpoint.mode === "on-demand") {
            const currentHelper = await inspectHelperStatus(endpoint);
            if (!currentHelper.active) {
              return { content: [{ type: "text", text: "session already ended (on-demand runtime idle)" }], isError: false };
            }
          }
        }
        const active = await connect(context, input.grants, { allowOnDemandStart: input.name !== "end_session" });
        const args: Record<string, unknown> = { ...input.arguments };
        for (const managedKey of PLUGIN_MANAGED_ARGUMENTS) delete args[managedKey];
        if (input.session !== undefined && acceptsSession(input.name)) {
          args.session = input.session;
        }
        const result = await active.callTool(input.name, args, context.signal);
        armIdleTimer();
        return {
          content: mapContent(result.content, result.structuredContent),
          isError: result.isError,
          ...(result.structuredContent !== null ? { structured: result.structuredContent } : {}),
        };
      },
      disconnect() {
        return { disconnected: disconnect("disconnect requested") };
      },
    },
    dispose() {
      disconnect("host entry disposed");
    },
  });
}

function execCommand(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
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
});
