import { PassThrough } from "node:stream";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { describe, expect, it, vi } from "vitest";
import {
  candidateBinaryPaths,
  createCuaHostEntry,
  mapContent,
  parseDaemonGrants,
  parseHealthReport,
  parsePermissions,
  parseUpdateCheck,
  parseWindowsDaemonGrants,
  resolveHostEndpoint,
  type ExecResult,
  type SocketOwnerProvenance,
} from "./host.js";
import type { McpChild } from "./src/mcp-client.js";

function releaseOkStdout(args: readonly string[]): string {
  return JSON.stringify({
    released: true,
    ownerId: args[args.indexOf("--owner") + 1] ?? "",
    leaseId: args[args.indexOf("--lease") + 1] ?? "",
    generation: args[args.indexOf("--generation") + 1] ?? "",
  });
}

function fakeMcpServer(tools: Array<{ name: string; inputSchema: Record<string, unknown> }>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const listeners = new Map<string, (...args: unknown[]) => void>();
  stdin.on("data", (chunk: Buffer) => {
    for (const line of String(chunk).split("\n")) {
      if (line.trim().length === 0) continue;
      const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
      if (message.method === "initialize") {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } })}\n`);
      } else if (message.method === "tools/list") {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools } })}\n`);
      } else if (message.method === "tools/call") {
        const params = message.params as { name: string; arguments: Record<string, unknown> };
        calls.push(params);
        stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: `ran ${params.name}` }, { type: "image", data: "QUJD", mimeType: "image/png" }],
              isError: params.name === "fail" || params.arguments?.triggerError === true,
              structuredContent: { echo: params.arguments },
            },
          })}\n`,
        );
      }
    }
  });
  const child: McpChild = {
    stdin,
    stdout,
    stderr: null,
    kill: vi.fn(() => {
      listeners.get("exit")?.(0);
      return true;
    }),
    once(event, listener) {
      listeners.set(event, listener);
      return this;
    },
  };
  return { child, calls };
}

function deps(overrides: Partial<Parameters<typeof createCuaHostEntry>[0]> & { installed?: boolean; server?: ReturnType<typeof fakeMcpServer> }) {
  const installed = overrides.installed ?? true;
  const daemonCommand = { current: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve" };
  const daemonPid = { current: 999 };
  const server = overrides.server ?? fakeMcpServer([]);
  const exec = vi.fn(async (_command: string, args: readonly string[]): Promise<ExecResult> => {
    if (_command === "ps") {
      return { code: 0, stdout: `0 1 /usr/sbin/cfprefsd agent\n501 ${daemonPid.current} ${daemonCommand.current}\n`, stderr: "" };
    }
    if (_command === "open") {
      daemonPid.current = 1000;
      daemonCommand.current = `/Applications/CuaDriver.app/Contents/MacOS/cua-driver ${args.slice(args.indexOf("--args") + 1).join(" ")}`;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "stop") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "--version") return { code: 0, stdout: "cua-driver 0.23.2\n", stderr: "" };
    if (args[0] === "status") return { code: 0, stdout: `Cua Driver daemon is running\n  pid: ${daemonPid.current}\n`, stderr: "" };
    if (args[0] === "check-update") {
      return {
        code: 0,
        stdout: JSON.stringify({ current_version: "0.23.2", latest_version: "0.28.2", update_available: true }),
        stderr: "",
      };
    }
    if (args[0] === "permissions") {
      return { code: 0, stdout: JSON.stringify({ accessibility: { granted: true }, screen_recording: { granted: false } }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unknown" };
  });
  const spawnMcp = vi.fn(() => server.child);
  const written: Array<{ path: string; content: string }> = [];
  const processes: Array<{ command: string; args: readonly string[]; child: ReturnType<typeof fakeProcess> }> = [];
  const installedRef = { current: installed };
  return {
    entry: createCuaHostEntry({
      platform: "darwin",
      uid: 501,
      env: { PATH: "/usr/bin", HOME: "/Users/test" },
      homeDir: "/Users/test",
      now: () => 1_000,
      sleep: async () => undefined,
      fileExists: async (path) => installedRef.current && path === "/Users/test/.local/bin/cua-driver",
      exec,
      spawnMcp,
      fetchText: async (url) => `#!/bin/bash\necho installing from ${url}\n`,
      writeFile: async (path, content) => {
        written.push({ path, content });
      },
      spawnProcess: (command, args) => {
        const child = fakeProcess();
        processes.push({ command, args, child });
        return child;
      },
      ...overrides,
    }),
    exec,
    spawnMcp,
    server,
    written,
    processes,
    installedRef,
    daemonCommand,
  };
}

function fakeProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    stdout,
    stderr,
    once(event: "exit" | "error", listener: (...args: unknown[]) => void) {
      listeners.set(event, listener);
      return this;
    },
    emitLine(line: string) {
      stdout.write(`${line}\n`);
    },
    exit(code: number) {
      listeners.get("exit")?.(code);
    },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("candidateBinaryPaths", () => {
  it("prefers CUA_DRIVER_PATH, then PATH, then the installer location per platform", () => {
    expect(
      candidateBinaryPaths({ platform: "darwin", env: { CUA_DRIVER_PATH: "/opt/cua", PATH: "/a:/b" }, homeDir: "/h" }),
    ).toEqual(["/opt/cua", "/a/cua-driver", "/b/cua-driver", "/h/.local/bin/cua-driver"]);
    expect(candidateBinaryPaths({ platform: "win32", env: { PATH: "C:\\x", LOCALAPPDATA: "C:\\L" }, homeDir: "C:\\U" })).toContain(
      "C:\\L\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe",
    );
  });
});

describe("parsePermissions / mapContent", () => {
  it("reads nested grant objects and tolerates unknown shapes", () => {
    expect(
      parsePermissions(
        JSON.stringify({
          permissions: { accessibility: "granted", screen_recording: false },
          direct_capture_status: "not_checked",
        }),
      ),
    ).toEqual({
      accessibility: true,
      screenRecording: false,
      directCapture: "not_checked",
    });
    expect(parsePermissions("not json")).toEqual({ accessibility: null, screenRecording: null, directCapture: null });
  });

  it("reads cua-driver 0.28.2's permissions payload exactly as the daemon prints it", () => {
    const live = JSON.stringify({
      accessibility: true,
      direct_capture_error: null,
      direct_capture_status: "not_checked",
      screen_recording: true,
      screen_recording_capturable: null,
      source: {
        attribution: "driver-daemon",
        bundle_id: "com.trycua.driver",
        disclaim_env: false,
        executable: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
        pid: 90248,
        responsible_ppid: 1,
      },
    });
    expect(parsePermissions(live)).toEqual({ accessibility: true, screenRecording: true, directCapture: "not_checked" });
  });

  it("reads the grants a running daemon was started with and scopes by UID, PID, and socket", () => {
    expect(parseDaemonGrants("/bin/zsh\n/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve --grant existing-profile\n")).toEqual([
      "existing-profile",
    ]);
    expect(parseDaemonGrants("/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve\n")).toEqual([]);
    expect(parseDaemonGrants("/Applications/CuaDriver.app/Contents/MacOS/cua-driver mcp\n")).toBeNull();

    const multiDaemonPs = [
      "1000 111 /home/other/.local/bin/cua-driver serve --grant existing-profile",
      "1002 222 /home/d/.local/bin/cua-driver serve",
      "1002 333 /home/d/.local/bin/cua-driver serve --socket /tmp/isolated.sock --grant existing-profile",
    ].join("\n");
    // Scoped to default endpoint for uid 1002 -> rejects foreign uid 1000 and custom-socket daemon 333
    expect(parseDaemonGrants(multiDaemonPs, { uid: 1002, socketPath: null })).toEqual([]);
    // Scoped to custom socket for uid 1002 -> requires BOTH matching socket AND pid (rejects mismatched socket even if pid matches)
    expect(parseDaemonGrants(multiDaemonPs, { uid: 1002, socketPath: "/tmp/isolated.sock", pid: 333 })).toEqual([
      "existing-profile",
    ]);
    expect(parseDaemonGrants(multiDaemonPs, { uid: 1002, socketPath: "/tmp/other.sock", pid: 333 })).toBeNull();
    // strictIdentity rejects rows missing UID/PID columns
    expect(
      parseDaemonGrants("/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve --grant existing-profile\n", {
        uid: 1002,
        socketPath: null,
        strictIdentity: true,
      }),
    ).toBeNull();
    // Foreign UID only -> fails closed (null)
    expect(parseDaemonGrants("1000 111 cua-driver serve --grant existing-profile\n", { uid: 1002, socketPath: null })).toBeNull();
    // Ambiguous multiple daemons matching default socket without PID -> fails closed (null)
    expect(
      parseDaemonGrants("1002 10 cua-driver serve --grant existing-profile\n1002 11 cua-driver serve\n", { uid: 1002, socketPath: null }),
    ).toBeNull();

    // Windows Get-CimInstance grant parsing (quoted and unquoted paths with spaces)
    expect(
      parseWindowsDaemonGrants(
        JSON.stringify([
          { ProcessId: 100, CommandLine: "\"C:\\Program Files\\Cua\\cua-driver.exe\" serve --socket \\\\.\\pipe\\other --grant existing-profile" },
          { ProcessId: 200, CommandLine: "\"C:\\Program Files\\Cua Driver\\cua-driver.exe\" serve --grant existing-profile" },
        ]),
        { socketPath: null, pid: 200 },
      ),
    ).toEqual(["existing-profile"]);
    expect(
      parseWindowsDaemonGrants(
        JSON.stringify({ ProcessId: 100, CommandLine: "C:\\Program Files\\cua-driver.exe serve --socket \\\\.\\pipe\\other --grant existing-profile" }),
        { socketPath: null, pid: 100 },
      ),
    ).toBeNull();
  });

  it("parses Linux health_report JSON cleanly without side effects", () => {
    const degraded = parseHealthReport(
      JSON.stringify({
        overall: "degraded",
        checks: [
          { name: "ax_capability", status: "fail", message: "No org.a11y.Bus" },
          { name: "screen_capture_capability", status: "fail", message: "No capture backend" },
          { name: "wayland_backend", status: "fail", message: "No compositor" },
        ],
      }),
    );
    expect(degraded).toMatchObject({
      overall: "degraded",
      capabilities: { accessibility: false, capture: false, input: false },
    });
    expect(parseHealthReport("not json")).toBeNull();
  });

  it("reads check-update and reports nothing for an unreadable answer", () => {
    expect(parseUpdateCheck(JSON.stringify({ latest_version: "0.28.2", update_available: false }))).toEqual({
      latestVersion: "0.28.2",
      updateAvailable: false,
    });
    expect(parseUpdateCheck("not json")).toEqual({ latestVersion: null, updateAvailable: null });
  });

  it("keeps images, appends structured content, and never returns empty content", () => {
    const mapped = mapContent([{ type: "image", data: "AA", mimeType: "image/jpeg" }], { a: 1 });
    expect(mapped).toEqual([
      { type: "image", data: "AA", mimeType: "image/jpeg" },
      { type: "text", text: 'structuredContent:\n{"a":1}' },
    ]);
    expect(mapContent([], null)).toEqual([{ type: "text", text: "(empty result)" }]);
  });
});

describe("cua host entry", () => {
  it("reports not installed without probing anything", async () => {
    const { entry, exec } = deps({ installed: false });
    const harness = experimental_createHostEntryHarness(entry);
    const status = await harness.experimental_call("status", { probeDaemon: true });
    expect(status).toMatchObject({ installed: false, binaryPath: null, version: null, platform: "darwin" });
    expect(exec).not.toHaveBeenCalled();
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(/not installed/);
    await harness.experimental_dispose();
  });

  it("probes version, service, and macOS permissions", async () => {
    const { entry } = deps({});
    const harness = experimental_createHostEntryHarness(entry);
    const status = await harness.experimental_call("status", { probeDaemon: true });
    expect(status).toMatchObject({
      installed: true,
      binaryPath: "/Users/test/.local/bin/cua-driver",
      version: "0.23.2",
      daemonRunning: true,
      permissions: { accessibility: true, screenRecording: false },
      connected: false,
      latestVersion: "0.28.2",
      updateAvailable: true,
    });
    await harness.experimental_dispose();
  });

  it("connects once, injects the session only when the tool accepts it, and retains the worker", async () => {
    const server = fakeMcpServer([
      { name: "click", inputSchema: { type: "object", properties: { session: { type: "string" }, pid: {} } } },
      { name: "list_apps", inputSchema: { type: "object", properties: {} } },
    ]);
    const { entry, spawnMcp } = deps({ server });
    const harness = experimental_createHostEntryHarness(entry);

    const first = await harness.experimental_call("callTool", { name: "click", arguments: { pid: 1 }, session: "bb-thr_1", grants: [] });
    expect(first.content[0]).toEqual({ type: "text", text: "ran click" });
    expect(first.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });
    expect(first.isError).toBe(false);
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, session: "bb-thr_1", grants: [] });
    const failed = await harness.experimental_call("callTool", { name: "scroll", arguments: { triggerError: true }, grants: [] });
    expect(failed.isError).toBe(true);

    expect(spawnMcp).toHaveBeenCalledTimes(1);
    expect(spawnMcp).toHaveBeenCalledWith("/Users/test/.local/bin/cua-driver", ["mcp"]);
    expect(server.calls).toEqual([
      { name: "click", arguments: { pid: 1, session: "bb-thr_1" } },
      { name: "list_apps", arguments: {} },
      { name: "scroll", arguments: { triggerError: true } },
    ]);
    expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(1);

    const listed = await harness.experimental_call("listTools", { grants: [] });
    expect(listed.tools.map((tool) => tool.name)).toEqual(["click", "list_apps"]);
    const status = await harness.experimental_call("status", { probeDaemon: false });
    expect(status).toMatchObject({ connected: true, toolCount: 2, daemonRunning: null });

    expect(await harness.experimental_call("disconnect", null)).toEqual({ disconnected: true });
    expect(server.child.kill).toHaveBeenCalled();
    expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await harness.experimental_dispose();
  });

  it("runs the official installer from a temp script, streams output, and re-resolves the binary", async () => {
    const { entry, written, processes, installedRef } = deps({ installed: false });
    const harness = experimental_createHostEntryHarness(entry);

    const started = await harness.experimental_call("install", null);
    expect(started).toMatchObject({ running: true, ok: null, step: "starting" });
    expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(1);
    await flush();
    expect(written[0]?.path).toMatch(/cua-driver-install\.sh$/);
    expect(written[0]?.content).toContain("https://cua.ai/driver/install.sh");
    expect(processes[0]).toMatchObject({ command: "/bin/bash", args: [written[0]!.path] });

    processes[0]!.child.emitLine("Installed cua-driver 0.23.2");
    installedRef.current = true;
    processes[0]!.child.exit(0);
    await flush();
    expect(processes[1]).toMatchObject({ command: "open", args: ["-n", "-g", "-a", "CuaDriver", "--args", "serve"] });
    processes[1]!.child.exit(0);
    await flush();

    const state = await harness.experimental_call("installState", null);
    expect(state).toMatchObject({ running: false, ok: true, exitCode: 0, step: "done" });
    expect(state.tail).toContain("Installed cua-driver 0.23.2");
    expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    expect(await harness.experimental_call("status", { probeDaemon: false })).toMatchObject({ installed: true });
    await harness.experimental_dispose();
  });

  it("restarts the daemon with a requested grant and never passes it to mcp", async () => {
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const { entry, spawnMcp, exec, daemonCommand } = deps({ server });
    const harness = experimental_createHostEntryHarness(entry);

    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    expect(exec).not.toHaveBeenCalledWith("open", expect.anything(), expect.anything());

    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: ["existing-profile"] });
    expect(exec).toHaveBeenCalledWith("/Users/test/.local/bin/cua-driver", ["stop"], expect.any(Number));
    expect(exec).toHaveBeenCalledWith(
      "open",
      ["-n", "-g", "-a", "CuaDriver", "--args", "serve", "--grant", "existing-profile"],
      expect.any(Number),
    );
    expect(daemonCommand.current).toContain("serve --grant existing-profile");
    expect(spawnMcp).toHaveBeenCalledTimes(2);
    expect(spawnMcp).toHaveBeenNthCalledWith(1, "/Users/test/.local/bin/cua-driver", ["mcp"]);
    expect(spawnMcp).toHaveBeenNthCalledWith(2, "/Users/test/.local/bin/cua-driver", ["mcp"]);
    await harness.experimental_dispose();
  });

  it("leaves a daemon that already carries the grant alone", async () => {
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const { entry, exec, daemonCommand } = deps({ server });
    daemonCommand.current = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve --grant existing-profile";
    const harness = experimental_createHostEntryHarness(entry);
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: ["existing-profile"] });
    expect(exec).not.toHaveBeenCalledWith("open", expect.anything(), expect.anything());
    expect(exec).not.toHaveBeenCalledWith(expect.any(String), ["stop"], expect.any(Number));
    await harness.experimental_dispose();
  });

  it("stops the running driver before an update replaces it", async () => {
    const { entry, processes, written } = deps({ installed: true });
    const harness = experimental_createHostEntryHarness(entry);
    await harness.experimental_call("install", null);
    await flush();
    expect(processes[0]).toMatchObject({ command: "/Users/test/.local/bin/cua-driver", args: ["stop"] });
    processes[0]!.child.exit(0);
    await flush();
    expect(processes[1]).toMatchObject({ command: "/bin/bash", args: [written[0]!.path] });
    processes[1]!.child.exit(0);
    await flush();
    expect(processes[2]).toMatchObject({ command: "open", args: ["-n", "-g", "-a", "CuaDriver", "--args", "serve"] });
    processes[2]!.child.exit(0);
    await flush();
    expect(await harness.experimental_call("installState", null)).toMatchObject({ ok: true, step: "done" });
    await harness.experimental_dispose();
  });

  it("marks a failed installer run and keeps the machine uninstalled", async () => {
    const { entry, processes } = deps({ installed: false });
    const harness = experimental_createHostEntryHarness(entry);
    await harness.experimental_call("install", null);
    await flush();
    processes[0]!.child.emitLine("curl: (6) Could not resolve host");
    processes[0]!.child.exit(6);
    await flush();
    const state = await harness.experimental_call("installState", null);
    expect(state).toMatchObject({ running: false, ok: false, exitCode: 6, step: "failed" });
    expect(state.tail.at(-1)).toMatch(/installer exited with 6/);
    await harness.experimental_dispose();
  });

  it("requests macOS permissions through the installed binary", async () => {
    const { entry, exec } = deps({});
    exec.mockImplementationOnce(async () => ({ code: 0, stdout: "", stderr: "" }));
    const harness = experimental_createHostEntryHarness(entry);
    const result = await harness.experimental_call("grantPermissions", null);
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/Approve the macOS prompts/);
    expect(exec).toHaveBeenCalledWith("/Users/test/.local/bin/cua-driver", ["permissions", "grant"], expect.any(Number));
    await harness.experimental_dispose();
  });

  it("enforces plugin-owned session and blocked tools at the host boundary and disconnects when grants shrink", async () => {
    const server = fakeMcpServer([
      { name: "click", inputSchema: { type: "object", properties: { session: { type: "string" }, pid: {} } } },
      { name: "list_apps", inputSchema: { type: "object", properties: {} } },
    ]);
    const { entry, spawnMcp } = deps({ server });
    const harness = experimental_createHostEntryHarness(entry);

    // Overrides any spoofed session in arguments with plugin-owned session
    await harness.experimental_call("callTool", {
      name: "click",
      arguments: { pid: 1, session: "spoofed-session" },
      session: "bb-owned",
      grants: [],
    });
    expect(server.calls.at(-1)).toEqual({ name: "click", arguments: { pid: 1, session: "bb-owned" } });

    // Strips spoofed session even when no session is provided
    await harness.experimental_call("callTool", {
      name: "list_apps",
      arguments: { session: "spoofed-session" },
      grants: [],
    });
    expect(server.calls.at(-1)).toEqual({ name: "list_apps", arguments: {} });

    // Blocks unknown and privileged tools at host boundary
    await expect(
      harness.experimental_call("callTool", { name: "unknown_host_tool", arguments: {}, grants: [] }),
    ).rejects.toThrow(/security policy/i);
    await expect(
      harness.experimental_call("callTool", { name: "install_extension", arguments: { name: "perception" }, grants: [] }),
    ).rejects.toThrow(/security policy/i);
    await expect(
      harness.experimental_call("callTool", { name: "run_script", arguments: { script: "return 1" }, grants: [] }),
    ).rejects.toThrow(/security policy/i);

    // Growing and shrinking grants both rotate the MCP client cleanly
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: ["existing-profile"] });
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    expect(spawnMcp).toHaveBeenCalledTimes(3);
    await harness.experimental_dispose();
  });

  it("rejects invalid explicit endpoint paths instead of falling back to default and avoids starting idle on-demand on end_session", async () => {
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_SOCKET: "relative/cua.sock" } })).toThrow(/BB_CUA_SOCKET/);
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_RUNTIME_HELPER: "bin/helper" } })).toThrow(/BB_CUA_RUNTIME_HELPER/);

    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin && args[0] === "status") {
        return { code: 0, stdout: JSON.stringify({ active: false }), stderr: "" };
      }
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    const { entry } = deps({
      platform: "linux",
      uid: 1002,
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
    });
    const harness = experimental_createHostEntryHarness(entry);
    await expect(
      harness.experimental_call("callTool", { name: "end_session", arguments: {}, grants: [] }),
    ).rejects.toThrow(/scoped session/i);
    const endRes = await harness.experimental_call("callTool", {
      name: "end_session",
      arguments: {},
      session: "bb-owned",
      grants: [],
    });
    expect(endRes.isError).toBe(false);
    expect(exec).not.toHaveBeenCalledWith(helperBin, expect.arrayContaining(["ensure"]), expect.any(Number));
    await harness.experimental_dispose();
  });

  it("handles failed Linux health_report fail-closed and cancels stale initialize if disconnected mid-flight", async () => {
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const exec = vi.fn(async (_cmd: string, args: readonly string[]): Promise<ExecResult> => {
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: "pid: 555\n", stderr: "" };
      if (args.includes("health_report")) return { code: 1, stdout: "", stderr: "error" };
      return { code: 1, stdout: "", stderr: "" };
    });
    const { entry } = deps({
      platform: "linux",
      uid: 1002,
      env: { PATH: "/usr/bin", HOME: "/home/d" },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
      server,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 4444,
        startTimeTicks: "9001",
        socketPath,
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);
    const failedHealthStatus = await harness.experimental_call("status", { probeDaemon: true });
    expect(failedHealthStatus).toMatchObject({
      daemonRunning: true,
      ready: false,
      health: { overall: "unknown" },
    });
    await harness.experimental_dispose();
  });

  it("uses Windows health_report for readiness instead of trusting daemonRunning", async () => {
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    let statusCode = 0;
    let health: ExecResult = {
      code: 0,
      stdout: JSON.stringify({
        overall: "ok",
        checks: [
          { name: "binary_version", status: "pass", message: "cua-driver 0.73.7" },
          { name: "platform_supported", status: "pass" },
          { name: "session_active", status: "pass", message: "MCP session is active." },
          { name: "bundle_identity", status: "skip", message: "not applicable on Windows" },
          { name: "tcc_accessibility", status: "skip", message: "not applicable on Windows" },
          { name: "tcc_screen_recording", status: "skip", message: "not applicable on Windows" },
          { name: "ax_capability", status: "pass" },
          { name: "screen_capture_capability", status: "pass" },
        ],
      }),
      stderr: "",
    };
    const binaryPath = "C:\\Users\\D\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe";
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command !== binaryPath) return { code: 1, stdout: "", stderr: "" };
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) {
        return statusCode === 0
          ? { code: 0, stdout: "Cua Driver daemon is running\n  socket: \\\\.\\pipe\\cua-driver\n  pid: 23732\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "" };
      }
      if (args.includes("health_report")) return health;
      if (args.includes("check-update")) {
        return { code: 0, stdout: JSON.stringify({ latest_version: "0.73.7", update_available: false }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    });
    const { entry } = deps({
      platform: "win32",
      uid: null,
      env: { PATH: "", LOCALAPPDATA: "C:\\Users\\D\\AppData\\Local" },
      homeDir: "C:\\Users\\D",
      fileExists: async (path) => path === binaryPath,
      exec,
      server,
    });
    const harness = experimental_createHostEntryHarness(entry);

    const healthy = await harness.experimental_call("status", { probeDaemon: true });
    expect(healthy).toMatchObject({
      platform: "win32",
      installed: true,
      version: "0.73.7",
      daemonRunning: true,
      ready: true,
      health: { overall: "ok", capabilities: { accessibility: true, capture: true, input: null } },
    });
    expect(exec).toHaveBeenCalledWith(binaryPath, ["call", "health_report"], expect.any(Number));

    health = {
      code: 0,
      stdout: JSON.stringify({
        overall: "degraded",
        checks: [{ name: "ax_capability", status: "fail", message: "UIAutomation unavailable" }],
      }),
      stderr: "",
    };
    const degraded = await harness.experimental_call("status", { probeDaemon: true });
    expect(degraded).toMatchObject({
      daemonRunning: true,
      ready: false,
      health: { overall: "degraded", capabilities: { accessibility: false } },
    });

    health = { code: 1, stdout: "", stderr: "probe failed" };
    const unknown = await harness.experimental_call("status", { probeDaemon: true });
    expect(unknown).toMatchObject({
      daemonRunning: true,
      ready: false,
      health: { overall: "unknown" },
    });

    statusCode = 1;
    const stopped = await harness.experimental_call("status", { probeDaemon: true });
    expect(stopped).toMatchObject({
      daemonRunning: false,
      ready: false,
      health: { overall: "stopped" },
    });
    await harness.experimental_dispose();
  });

  it("keeps default Linux endpoints usable without a launch grant while failing existing_profile attach closed", async () => {
    const server = fakeMcpServer([
      { name: "list_apps", inputSchema: { type: "object", properties: {} } },
      { name: "browser_prepare", inputSchema: { type: "object", properties: { session: { type: "string" }, strategy: { type: "object" } } } },
    ]);
    let daemonArgs = "serve";
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === "ps") {
        return { code: 0, stdout: `1002 4444 /home/d/.local/bin/cua-driver ${daemonArgs}\n`, stderr: "" };
      }
      if (command === "/home/d/.local/bin/cua-driver") {
        if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
        if (args[0] === "status") return { code: 0, stdout: "Cua Driver daemon is running\n  pid: 4444\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    });
    const { entry, spawnMcp } = deps({
      platform: "linux",
      uid: 1002,
      env: { PATH: "/usr/bin", HOME: "/home/d" },
      homeDir: "/home/d",
      fileExists: async (path) => path === "/home/d/.local/bin/cua-driver",
      exec,
      server,
    });
    const harness = experimental_createHostEntryHarness(entry);

    await expect(
      harness.experimental_call("callTool", {
        name: "list_apps",
        arguments: {},
        session: "bb-owned",
        grants: [],
      }),
    ).resolves.toMatchObject({ isError: false });
    expect(spawnMcp).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalledWith("powershell.exe", expect.anything(), expect.anything());

    await expect(
      harness.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { strategy: { kind: "existing_profile" } },
        session: "bb-owned",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/--grant existing-profile/);
    expect(spawnMcp).toHaveBeenCalledTimes(1);

    // The failed privileged attach did not break the ordinary connection.
    await expect(
      harness.experimental_call("callTool", {
        name: "list_apps",
        arguments: {},
        session: "bb-owned",
        grants: [],
      }),
    ).resolves.toMatchObject({ isError: false });
    expect(spawnMcp).toHaveBeenCalledTimes(1);

    daemonArgs = "serve --grant existing-profile";
    await expect(
      harness.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { strategy: { kind: "existing_profile" } },
        session: "bb-owned",
        grants: ["existing-profile"],
      }),
    ).resolves.toMatchObject({ isError: false });
    expect(spawnMcp).toHaveBeenCalledTimes(2);
    await harness.experimental_dispose();
  });

  it("cancels in-flight connect on explicit disconnect instead of retrying stale privileged grants", async () => {
    const server = fakeMcpServer([{ name: "browser_prepare", inputSchema: { type: "object", properties: {} } }]);
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const calls: string[] = [];
    stdin.on("data", (chunk: Buffer) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method: string; params?: { name?: string } };
        if (msg.method === "initialize") {
          void initGate.then(() => {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n`);
          });
        } else if (msg.method === "tools/list") {
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n`);
        } else if (msg.method === "tools/call") {
          calls.push(msg.params?.name ?? "");
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [], isError: false } })}\n`);
        }
      }
    });
    const pausedChild: McpChild = {
      stdin,
      stdout,
      stderr: null,
      kill: vi.fn(() => true),
      once: () => pausedChild,
    };
    let spawnCount = 0;
    const { entry, daemonCommand } = deps({
      server,
      spawnMcp: vi.fn(() => {
        spawnCount += 1;
        return spawnCount === 1 ? pausedChild : server.child;
      }),
    });
    daemonCommand.current = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve --grant existing-profile";
    const harness = experimental_createHostEntryHarness(entry);

    const pending = harness.experimental_call("callTool", {
      name: "browser_prepare",
      arguments: { strategy: { kind: "existing_profile" }, pid: 7, window_id: 3 },
      grants: ["existing-profile"],
    });
    await flush();
    await harness.experimental_call("disconnect", null);
    releaseInit();

    await expect(pending).rejects.toThrow(/disconnected|superseded/i);
    expect(spawnCount).toBe(1);
    expect(calls).toEqual([]);
    expect(server.calls).toEqual([]);
    await harness.experimental_dispose();
  });

  it("probes Linux health_report without side effects and supports host-owned on-demand endpoints", async () => {
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_ENDPOINT_MODE: "on-demand" } })).toThrow(/BB_CUA_RUNTIME_HELPER/);
    expect(resolveHostEndpoint({ platform: "linux", env: {} })).toEqual({
      kind: "default",
      mode: "default",
      socketPath: null,
      helperBin: null,
      supportsExistingProfileGrant: true,
    });

    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    let helperRunning = false;
    let helperGeneration = "gen-1";
    let activeOwnerId = "";
    let activeLeaseId = "";
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin) {
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify(
              helperRunning
                ? {
                    active: true,
                    ownerId: activeOwnerId,
                    leaseId: activeLeaseId,
                    socketPath: "/run/user/1002/bb-cua/cua.sock",
                    pid: 4444,
                    generation: helperGeneration,
                  }
                : { active: false },
            ),
            stderr: "",
          };
        }
        if (args[0] === "ensure") {
          helperRunning = true;
          activeOwnerId = args[args.indexOf("--owner") + 1] ?? "";
          activeLeaseId = args[args.indexOf("--lease") + 1] ?? "";
          return {
            code: 0,
            stdout: JSON.stringify({
              ownerId: activeOwnerId,
              leaseId: activeLeaseId,
              socketPath: "/run/user/1002/bb-cua/cua.sock",
              pid: 4444,
              generation: helperGeneration,
            }),
            stderr: "",
          };
        }
        if (args[0] === "release") {
          helperRunning = false;
          return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
        }
      }
      if (command === "ps") {
        return {
          code: 0,
          stdout: "1002 4444 /home/d/.local/bin/cua-driver serve --socket /run/user/1002/bb-cua/cua.sock\n",
          stderr: "",
        };
      }
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: "socket: /run/user/1002/bb-cua/cua.sock\npid: 4444\n", stderr: "" };
      if (args.includes("health_report")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            overall: "ok",
            checks: [
              { name: "ax_capability", status: "pass" },
              { name: "screen_capture_capability", status: "pass" },
              { name: "wayland_backend", status: "pass" },
            ],
          }),
          stderr: "",
        };
      }
      if (args.includes("check-update")) return { code: 0, stdout: JSON.stringify({ latest_version: "0.73.7", update_available: false }), stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });

    const { entry, spawnMcp } = deps({
      platform: "linux",
      uid: 1002,
      env: {
        PATH: "/usr/bin",
        HOME: "/home/d",
        BB_CUA_ENDPOINT_MODE: "on-demand",
        BB_CUA_RUNTIME_HELPER: helperBin,
      },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
      server,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 4444,
        startTimeTicks: "9001",
        socketPath,
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);

    // Status probe NEVER triggers helper ensure
    const standby = await harness.experimental_call("status", { probeDaemon: true });
    expect(standby).toMatchObject({
      installed: true,
      daemonRunning: false,
      ready: false,
      endpoint: { kind: "host-configured", mode: "on-demand" },
    });
    expect(exec).not.toHaveBeenCalledWith(helperBin, expect.arrayContaining(["ensure"]), expect.any(Number));

    // Actual tool call triggers ensure and passes --socket to cua-driver mcp
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    expect(exec).toHaveBeenCalledWith(helperBin, expect.arrayContaining(["ensure"]), expect.any(Number));
    expect(spawnMcp).toHaveBeenCalledWith("/home/d/.local/bin/cua-driver", ["mcp", "--socket", "/run/user/1002/bb-cua/cua.sock"]);

    // Active status runs health_report with --socket and reports ready=true
    const activeStatus = await harness.experimental_call("status", { probeDaemon: true });
    expect(activeStatus).toMatchObject({
      daemonRunning: true,
      ready: true,
      health: { overall: "ok" },
      endpoint: { generation: "gen-1", socketPath: "/run/user/1002/bb-cua/cua.sock" },
    });

    // Generation mismatch without local disconnect fails closed (no guessed adoption), releasing stale lease cleanly;
    // next call after helper becomes idle starts fresh gen-2 cleanly.
    helperGeneration = "gen-2";
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(
      /mismatch/i,
    );
    expect(helperRunning).toBe(false);
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    expect(spawnMcp).toHaveBeenCalledTimes(2);

    // Dispose releases only the owned on-demand runtime
    await harness.experimental_dispose();
    expect(exec).toHaveBeenCalledWith(helperBin, expect.arrayContaining(["release"]), expect.any(Number));
  });

  it("strips existing-profile grant on isolated endpoints, rejects existing_profile attach, and blocks unexpected existing-profile daemons", async () => {
    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    const sockPath = "/run/user/1002/bb-cua/cua.sock";
    let daemonArgs = `serve --socket ${sockPath}`;
    let helperRunning = false;
    let activeOwnerId = "";
    let activeLeaseId = "";
    const server = fakeMcpServer([
      { name: "list_apps", inputSchema: { type: "object", properties: {} } },
      { name: "browser_prepare", inputSchema: { type: "object", properties: { session: { type: "string" }, strategy: { type: "object" } } } },
    ]);
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin) {
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify(
              helperRunning
                ? { active: true, ownerId: activeOwnerId, leaseId: activeLeaseId, socketPath: sockPath, pid: 4444, generation: "gen-1" }
                : { active: false },
            ),
            stderr: "",
          };
        }
        if (args[0] === "ensure") {
          helperRunning = true;
          activeOwnerId = args[args.indexOf("--owner") + 1] ?? "";
          activeLeaseId = args[args.indexOf("--lease") + 1] ?? "";
          return {
            code: 0,
            stdout: JSON.stringify({ ownerId: activeOwnerId, leaseId: activeLeaseId, socketPath: sockPath, pid: 4444, generation: "gen-1" }),
            stderr: "",
          };
        }
        if (args[0] === "release") {
          helperRunning = false;
          return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
        }
      }
      if (command === "ps") return { code: 0, stdout: `1002 4444 /home/d/.local/bin/cua-driver ${daemonArgs}\n`, stderr: "" };
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockPath}\npid: 4444\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    const { entry } = deps({
      platform: "linux",
      uid: 1002,
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
      server,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 4444,
        startTimeTicks: "555",
        socketPath,
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);

    // Even if grants contains existing-profile, on-demand strips it cleanly for safe isolated work
    await expect(
      harness.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { strategy: { kind: "isolated_new" } },
        session: "bb-owned",
        grants: ["existing-profile"],
      }),
    ).resolves.toMatchObject({ isError: false });

    // Direct existing_profile attach fails closed at host boundary
    await expect(
      harness.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { strategy: { kind: "existing_profile" } },
        session: "bb-owned",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/existing_profile|isolated/i);

    await harness.experimental_call("disconnect", null);

    // Isolated endpoint daemon unexpectedly carrying --grant existing-profile fails closed
    daemonArgs = `serve --socket ${sockPath} --grant existing-profile`;
    await expect(
      harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
    ).rejects.toThrow(/unexpectedly carries the existing-profile grant/i);
    await harness.experimental_dispose();
  });

  it("serializes on-demand ensure/release, coalesces concurrent calls, handles delayed ensure/release & rotation/close/idle-active", async () => {
    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    const sockPath = "/run/user/1002/bb-cua/cua.sock";
    let helperRunning = false;
    let currentGenNum = 0;
    let activePid = 4400;
    let activeOwnerId = "";
    let activeLeaseId = "";
    const timeline: string[] = [];
    let releaseEnsureGate: (() => void) | null = null;
    let releaseGate: (() => void) | null = null;
    let nextSpawnFailsInit = false;
    const spawnedChildren: Array<{ child: McpChild; closeUnexpectedly: () => void }> = [];

    const makeDynamicChild = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const failInit = nextSpawnFailsInit;
      nextSpawnFailsInit = false;
      stdin.on("data", (chunk: Buffer) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          if (msg.method === "initialize") {
            if (failInit) {
              listeners.get("exit")?.(1);
              stdout.end();
            } else {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n`);
            }
          } else if (msg.method === "tools/list") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { tools: [{ name: "list_apps", inputSchema: { type: "object", properties: {} } }] },
              })}\n`,
            );
          } else if (msg.method === "tools/call") {
            const delayMs = typeof msg.params?.arguments?.delayMs === "number" ? msg.params.arguments.delayMs : 0;
            setTimeout(() => {
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }], isError: false } })}\n`,
              );
            }, delayMs);
          }
        }
      });
      const child: McpChild = {
        stdin,
        stdout,
        stderr: null,
        kill: vi.fn(() => {
          listeners.get("exit")?.(0);
          return true;
        }),
        once(event, listener) {
          listeners.set(event, listener);
          return this;
        },
      };
      const entry = {
        child,
        closeUnexpectedly: () => {
          stdout.end();
          listeners.get("exit")?.(1);
        },
      };
      spawnedChildren.push(entry);
      return child;
    };

    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin) {
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify(
              helperRunning
                ? { active: true, ownerId: activeOwnerId, leaseId: activeLeaseId, socketPath: sockPath, pid: activePid, generation: `gen-${currentGenNum}` }
                : { active: false },
            ),
            stderr: "",
          };
        }
        if (args[0] === "ensure") {
          timeline.push("ensure:start");
          if (releaseEnsureGate !== null) {
            await new Promise<void>((resolve) => {
              const prev = releaseEnsureGate!;
              releaseEnsureGate = () => {
                prev();
                resolve();
              };
            });
          }
          currentGenNum += 1;
          activePid += 1;
          helperRunning = true;
          activeOwnerId = args[args.indexOf("--owner") + 1] ?? "";
          activeLeaseId = args[args.indexOf("--lease") + 1] ?? "";
          timeline.push(`ensure:done:gen-${currentGenNum}`);
          return {
            code: 0,
            stdout: JSON.stringify({
              ownerId: activeOwnerId,
              leaseId: activeLeaseId,
              socketPath: sockPath,
              pid: activePid,
              generation: `gen-${currentGenNum}`,
            }),
            stderr: "",
          };
        }
        if (args[0] === "release") {
          const gen = args[args.indexOf("--generation") + 1];
          timeline.push(`release:start:${gen}`);
          if (releaseGate !== null) {
            await new Promise<void>((resolve) => {
              const prev = releaseGate!;
              releaseGate = () => {
                prev();
                resolve();
              };
            });
          }
          if (gen === `gen-${currentGenNum}`) helperRunning = false;
          timeline.push(`release:done:${gen}`);
          return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
        }
      }
      if (command === "ps") {
        return { code: 0, stdout: `1002 ${activePid} /home/d/.local/bin/cua-driver serve --socket ${sockPath}\n`, stderr: "" };
      }
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockPath}\npid: ${activePid}\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });

    const spawnMcp = vi.fn(() => makeDynamicChild());
    const { entry } = deps({
      platform: "linux",
      uid: 1002,
      idleDisconnectMs: 35,
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
      spawnMcp,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: activePid,
        startTimeTicks: `ticks-${activePid}`,
        socketPath,
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);

    // 1. Delayed ensure + disconnect mid-flight cleans up immediately without orphan runtime
    releaseEnsureGate = () => {
      releaseEnsureGate = null;
    };
    const pendingDisconnected = harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    await flush();
    const disconn = harness.experimental_call("disconnect", null);
    releaseEnsureGate();
    await expect(pendingDisconnected).rejects.toThrow(/disconnected/i);
    await disconn;
    expect(helperRunning).toBe(false);
    expect(timeline.some((e) => e.startsWith("release:done:gen-1"))).toBe(true);
    timeline.length = 0;

    // 2. Concurrent calls coalesce cleanly to 1 ensure & 1 spawnMcp
    const spawnBeforeConcurrent = spawnMcp.mock.calls.length;
    await Promise.all([
      harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
      harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
      harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
    ]);
    expect(spawnMcp.mock.calls.length - spawnBeforeConcurrent).toBe(1);
    expect(timeline.filter((e) => e.startsWith("ensure:start")).length).toBe(1);

    // 3. Long-running active call (> idleDisconnectMs 35ms) is NOT interrupted; disconnects after idle post-completion
    const slowRes = await harness.experimental_call("callTool", {
      name: "list_apps",
      arguments: { delayMs: 70 },
      grants: [],
    });
    expect(slowRes.isError).toBe(false);
    expect(helperRunning).toBe(true);
    await new Promise((r) => setTimeout(r, 70));
    expect(helperRunning).toBe(false);
    timeline.length = 0;

    // 4. Delayed release vs subsequent ensure: serialized so old release completes BEFORE next ensure and never kills gen-3
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    releaseGate = () => {
      releaseGate = null;
    };
    const slowReleaseCall = harness.experimental_call("disconnect", null);
    await flush();
    const nextEnsureCall = harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    await flush();
    expect(timeline.filter((e) => e.startsWith("ensure:start")).length).toBe(1);
    releaseGate!();
    await slowReleaseCall;
    await nextEnsureCall;
    expect(helperRunning).toBe(true);
    expect(timeline.indexOf(`release:done:gen-3`)).toBeLessThan(timeline.indexOf(`ensure:start`, 1));

    // 5. Unexpected MCP child close triggers runtime release
    spawnedChildren.at(-1)!.closeUnexpectedly();
    await flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(helperRunning).toBe(false);

    // 6. Failed mcp.initialize() after ensure immediately releases the orphaned lease
    nextSpawnFailsInit = true;
    await expect(
      harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
    ).rejects.toThrow(/did not start/i);
    expect(helperRunning).toBe(false);
    await harness.experimental_dispose();
  });

  it("verifies socket owner UID/PID/reuse on no-grant on-demand and marks helper errors unavailable rather than standby", async () => {
    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    const sockPath = "/run/user/1002/bb-cua/cua.sock";
    let helperMode: "idle" | "ok" | "error" | "badjson" | "missing_pid" | "missing_lease" = "error";
    let activeOwnerId = "";
    let activeLeaseId = "";
    let provenance: SocketOwnerProvenance | null = { uid: 9999, pid: 4444, startTimeTicks: "11", socketPath: sockPath };
    const server = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const exec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin && args[0] === "status") {
        if (helperMode === "error") return { code: 1, stdout: "", stderr: "systemd socket missing" };
        if (helperMode === "badjson") return { code: 0, stdout: "{bad", stderr: "" };
        if (helperMode === "missing_pid") return { code: 0, stdout: JSON.stringify({ active: true, socketPath: sockPath }), stderr: "" };
        if (helperMode === "missing_lease") return { code: 0, stdout: JSON.stringify({ active: true, socketPath: sockPath, pid: 4444, generation: "gen-1" }), stderr: "" };
        if (helperMode === "idle") return { code: 0, stdout: JSON.stringify({ active: false }), stderr: "" };
        return {
          code: 0,
          stdout: JSON.stringify({
            active: true,
            ownerId: activeOwnerId || "bb-host-test-fixed",
            leaseId: activeLeaseId || "bb-host-test-fixed-L1",
            socketPath: sockPath,
            pid: 4444,
            generation: "gen-1",
          }),
          stderr: "",
        };
      }
      if (command === helperBin && args[0] === "ensure") {
        activeOwnerId = args[args.indexOf("--owner") + 1] ?? "";
        activeLeaseId = args[args.indexOf("--lease") + 1] ?? "";
        helperMode = "ok";
        return {
          code: 0,
          stdout: JSON.stringify({
            ownerId: activeOwnerId,
            leaseId: activeLeaseId,
            socketPath: sockPath,
            pid: 4444,
            generation: "gen-1",
          }),
          stderr: "",
        };
      }
      if (command === helperBin && args[0] === "release") {
        helperMode = "idle";
        return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
      }
      if (command === "ps") return { code: 0, stdout: `1002 4444 /home/d/.local/bin/cua-driver serve --socket ${sockPath}\n`, stderr: "" };
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockPath}\npid: 4444\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });

    const { entry } = deps({
      platform: "linux",
      uid: 1002,
      hostOwnerId: "bb-host-test-fixed",
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec,
      server,
      inspectSocketOwner: async () => provenance,
    });
    const harness = experimental_createHostEntryHarness(entry);

    // Helper errors/malformed JSON/incomplete active metadata become unavailable, never standby
    for (const mode of ["error", "badjson", "missing_pid", "missing_lease"] as const) {
      helperMode = mode;
      const st = await harness.experimental_call("status", { probeDaemon: true });
      expect(st).toMatchObject({ daemonRunning: false, ready: false, health: { overall: "unavailable" } });
    }

    // With helper idle -> ensure checks foreign UID, mismatched PID, missing provenance
    helperMode = "idle";
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(/owned by uid 9999/i);

    // Release clean, reset provenance test
    await harness.experimental_call("disconnect", null).catch(() => undefined);
    helperMode = "idle";
    provenance = { uid: 1002, pid: 7777, startTimeTicks: "11", socketPath: sockPath };
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(/owned by pid 7777/i);

    await harness.experimental_call("disconnect", null).catch(() => undefined);
    helperMode = "idle";
    provenance = null;
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(/kernel socket ownership/i);

    // Valid provenance connects; subsequent PID reuse (same gen/pid, changed startTimeTicks) fails closed
    await harness.experimental_call("disconnect", null).catch(() => undefined);
    helperMode = "idle";
    provenance = { uid: 1002, pid: 4444, startTimeTicks: "11", socketPath: sockPath };
    await harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    provenance = { uid: 1002, pid: 4444, startTimeTicks: "22", socketPath: sockPath };
    await expect(harness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(/PID reuse/i);

    await harness.experimental_dispose();
  });

  it("re-verifies static endpoints on every call, releases exact lease on rotation, awaits delayed ensure on dispose, and requires live descriptor for scoped session tools", async () => {
    // 1. Static endpoint detects subsequent PID reuse / UID change without dropping first call
    const sockStatic = "/run/user/1002/bb-cua/static.sock";
    let staticTicks = "100";
    let staticUid = 1002;
    const staticServer = fakeMcpServer([
      { name: "list_apps", inputSchema: { type: "object", properties: {} } },
      // Deliberately OMIT `start_recording` from live tools list to test fail-closed missing descriptor
    ]);
    const staticExec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === "ps") return { code: 0, stdout: `1002 5151 /home/d/.local/bin/cua-driver serve --socket ${sockStatic}\n`, stderr: "" };
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockStatic}\npid: 5151\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    const staticHost = deps({
      platform: "linux",
      uid: 1002,
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_SOCKET: sockStatic },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec: staticExec,
      server: staticServer,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: staticUid,
        pid: 5151,
        startTimeTicks: staticTicks,
        socketPath,
      }),
    });
    const staticHarness = experimental_createHostEntryHarness(staticHost.entry);
    await staticHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    // Missing live descriptor on connected client fails closed even though bundled schema has session
    await expect(
      staticHarness.experimental_call("callTool", {
        name: "start_recording",
        arguments: { output_dir: "/tmp/rec" },
        session: "bb-owned",
        grants: [],
      }),
    ).rejects.toThrow(/does not accept a scoped session|omits required scoped session descriptor/i);
    // Disconnected start where freshly connected daemon omits `start_recording` also fails closed post-connect
    await staticHarness.experimental_call("disconnect", null);
    await expect(
      staticHarness.experimental_call("callTool", {
        name: "start_recording",
        arguments: { output_dir: "/tmp/rec" },
        session: "bb-owned",
        grants: [],
      }),
    ).rejects.toThrow(/omits required scoped session descriptor/i);
    // Subsequent PID reuse on cached static client fails closed instead of hitting fast path
    staticTicks = "200";
    await expect(
      staticHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
    ).rejects.toThrow(/PID reuse/i);
    // Subsequent UID mismatch on cached static client fails closed
    staticTicks = "100";
    staticUid = 9999;
    await expect(
      staticHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] }),
    ).rejects.toThrow(/owned by uid 9999/i);
    await staticHarness.experimental_dispose();

    // 2. Strict owner/lease contract + exact release on disconnect/generation mismatch + dispose awaits delayed ensure + release failure surfacing
    const helperBin = "/usr/local/libexec/bb-cua-runtime";
    const sockA = "/run/user/1002/bb-cua/a.sock";
    let helperRunning = false;
    let statusOverride: Record<string, unknown> | null = null;
    let ensureOverride: Record<string, unknown> | null = null;
    let releaseFails = false;
    let ensureCalls = 0;
    let delayedEnsureGate: (() => void) | null = null;
    const releasedCalls: Array<{ owner: string; lease: string; gen: string; sock: string; pid: string }> = [];
    let lastEnsureOwner = "";
    let lastEnsureLease = "";

    const odExec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin) {
        if (args[0] === "status") {
          if (statusOverride !== null) return { code: 0, stdout: JSON.stringify(statusOverride), stderr: "" };
          if (!helperRunning) return { code: 0, stdout: JSON.stringify({ active: false }), stderr: "" };
          return {
            code: 0,
            stdout: JSON.stringify({
              active: true,
              ownerId: lastEnsureOwner,
              leaseId: lastEnsureLease,
              socketPath: sockA,
              pid: 123,
              generation: "g1",
            }),
            stderr: "",
          };
        }
        if (args[0] === "ensure") {
          ensureCalls += 1;
          if (delayedEnsureGate !== null) {
            await new Promise<void>((resolve) => {
              const prev = delayedEnsureGate!;
              delayedEnsureGate = () => {
                prev();
                resolve();
              };
            });
          }
          if (ensureOverride !== null) return { code: 0, stdout: JSON.stringify(ensureOverride), stderr: "" };
          helperRunning = true;
          lastEnsureOwner = args[args.indexOf("--owner") + 1] ?? "";
          lastEnsureLease = args[args.indexOf("--lease") + 1] ?? "";
          return {
            code: 0,
            stdout: JSON.stringify({ ownerId: lastEnsureOwner, leaseId: lastEnsureLease, socketPath: sockA, pid: 123, generation: "g1" }),
            stderr: "",
          };
        }
        if (args[0] === "release") {
          if (releaseFails) {
            return { code: 1, stdout: JSON.stringify({ released: false, error: "systemd stop failed" }), stderr: "systemd stop failed" };
          }
          releasedCalls.push({
            owner: args[args.indexOf("--owner") + 1] ?? "",
            lease: args[args.indexOf("--lease") + 1] ?? "",
            gen: args[args.indexOf("--generation") + 1] ?? "",
            sock: args[args.indexOf("--socket") + 1] ?? "",
            pid: args[args.indexOf("--pid") + 1] ?? "",
          });
          helperRunning = false;
          return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
        }
      }
      if (command === "ps") {
        return { code: 0, stdout: `1002 123 /home/d/.local/bin/cua-driver serve --socket ${sockA}\n`, stderr: "" };
      }
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockA}\npid: 123\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    const odServer = fakeMcpServer([{ name: "list_apps", inputSchema: { type: "object", properties: {} } }]);
    const odHost = deps({
      platform: "linux",
      uid: 1002,
      hostOwnerId: "bb-host-v7-A",
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec: odExec,
      server: odServer,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 123,
        startTimeTicks: "111",
        socketPath,
      }),
    });
    const odHarness = experimental_createHostEntryHarness(odHost.entry);

    // Refuses to adopt unexpected active lease with no local ownership or wrong owner/missing leaseId
    statusOverride = { active: true, ownerId: "bb-host-v7-A", leaseId: "unowned-L9", socketPath: sockA, pid: 123, generation: "g1" };
    ensureCalls = 0;
    await expect(odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(
      /refusing guessed adoption/i,
    );
    expect(ensureCalls).toBe(0);

    statusOverride = { active: true, ownerId: "foreign-owner", leaseId: "L9", socketPath: sockA, pid: 123, generation: "g1" };
    await expect(odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(
      /different owner/i,
    );

    // Refuses ensure returning missing/mismatched leaseId without unbounded retries
    statusOverride = null;
    helperRunning = false;
    ensureOverride = { ownerId: "bb-host-v7-A", leaseId: "wrong-lease", socketPath: sockA, pid: 123, generation: "g1" };
    ensureCalls = 0;
    await expect(odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(
      /mismatched requested lease/i,
    );
    expect(ensureCalls).toBe(1);

    // Valid ensure succeeds, then generation/lease mismatch triggers 1-shot release of exact old lease and fails closed
    ensureOverride = null;
    await odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    statusOverride = { active: true, ownerId: "bb-host-v7-A", leaseId: lastEnsureLease, socketPath: sockA, pid: 123, generation: "g-mutated" };
    await expect(odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).rejects.toThrow(
      /lease mismatch/i,
    );
    expect(releasedCalls).toContainEqual({
      owner: "bb-host-v7-A",
      lease: lastEnsureLease,
      gen: "g1",
      sock: sockA,
      pid: "123",
    });

    // Release failure surfaces explicitly on disconnect, RETAINS recoverable lease, and succeeds on subsequent dispose/retry
    statusOverride = null;
    helperRunning = false;
    await odHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    releasedCalls.length = 0;
    releaseFails = true;
    await expect(odHarness.experimental_call("disconnect", null)).rejects.toThrow(/release failed/i);
    helperRunning = false;
    const afterFailedRelease = await odHarness.experimental_call("status", { probeDaemon: true });
    expect(afterFailedRelease).toMatchObject({ ready: false, health: { overall: "unavailable" } });
    releaseFails = false;
    await odHarness.experimental_dispose();
    expect(releasedCalls).toContainEqual({
      owner: "bb-host-v7-A",
      lease: lastEnsureLease,
      gen: "g1",
      sock: sockA,
      pid: "123",
    });

    // V8 #1 & #3: recoverable_orphan recovers via ensure, busy fails closed, empty/missing-generation release fails closed retaining lease
    let orphanReleaseOverride: string | null = null;
    const recExec = vi.fn(async (command: string, args: readonly string[]): Promise<ExecResult> => {
      if (command === helperBin) {
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify(
              helperRunning
                ? {
                    active: true,
                    state: "owned",
                    ownerId: "bb-host-v8-rec",
                    leaseId: lastEnsureLease,
                    socketPath: sockA,
                    pid: 123,
                    generation: "g-rec",
                  }
                : { active: true, state: "recoverable_orphan", ownerId: "dead-prev", leaseId: "dead-L1", generation: "g-dead" },
            ),
            stderr: "",
          };
        }
        if (args[0] === "ensure") {
          expect(args).toContain("--owner-pid");
          helperRunning = true;
          lastEnsureOwner = args[args.indexOf("--owner") + 1] ?? "";
          lastEnsureLease = args[args.indexOf("--lease") + 1] ?? "";
          return {
            code: 0,
            stdout: JSON.stringify({ ownerId: lastEnsureOwner, leaseId: lastEnsureLease, socketPath: sockA, pid: 123, generation: "g-rec" }),
            stderr: "",
          };
        }
        if (args[0] === "release") {
          if (orphanReleaseOverride !== null) return { code: 0, stdout: orphanReleaseOverride, stderr: "" };
          helperRunning = false;
          return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
        }
      }
      if (command === "ps") return { code: 0, stdout: `1002 123 /home/d/.local/bin/cua-driver serve --socket ${sockA}\n`, stderr: "" };
      if (args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (args.includes("status")) return { code: 0, stdout: `socket: ${sockA}\npid: 123\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    helperRunning = false;
    const recHost = deps({
      platform: "linux",
      uid: 1002,
      hostOwnerId: "bb-host-v8-rec",
      ownerPid: process.pid,
      ownerStartTicks: "5555",
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec: recExec,
      server: odServer,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 123,
        startTimeTicks: "111",
        socketPath,
      }),
    });
    const recHarness = experimental_createHostEntryHarness(recHost.entry);
    // status on recoverable_orphan stays standby without invoking ensure
    expect(await recHarness.experimental_call("status", { probeDaemon: true })).toMatchObject({
      daemonRunning: false,
      ready: false,
      health: { overall: "standby" },
    });
    expect(recExec).not.toHaveBeenCalledWith(helperBin, expect.arrayContaining(["ensure"]), expect.any(Number));
    // callTool recovers the crashed orphan via ensure
    await expect(recHarness.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] })).resolves.toMatchObject({
      isError: false,
    });
    // Empty stdout or missing generation from release MUST fail closed and retain recoverable lease
    orphanReleaseOverride = "";
    await expect(recHarness.experimental_call("disconnect", null)).rejects.toThrow(/empty stdout/i);
    orphanReleaseOverride = JSON.stringify({ released: true, ownerId: "bb-host-v8-rec", leaseId: lastEnsureLease });
    await expect(recHarness.experimental_call("disconnect", null)).rejects.toThrow(/generation mismatch/i);
    // Clear override -> subsequent dispose recovers retained lease cleanly
    orphanReleaseOverride = null;
    await recHarness.experimental_dispose();
    expect(helperRunning).toBe(false);

    // 3. dispose() waits for delayed ensure and releases orphan before resolving
    releasedCalls.length = 0;
    helperRunning = false;
    const odHost2 = deps({
      platform: "linux",
      uid: 1002,
      hostOwnerId: "bb-host-v7-B",
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "on-demand", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec: odExec,
      server: odServer,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 123,
        startTimeTicks: "111",
        socketPath,
      }),
    });
    const odHarness2 = experimental_createHostEntryHarness(odHost2.entry);
    delayedEnsureGate = () => {
      delayedEnsureGate = null;
    };
    const pendingCall = odHarness2.experimental_call("callTool", { name: "list_apps", arguments: {}, grants: [] });
    await flush();
    let disposeDone = false;
    const disposePromise = odHarness2.experimental_dispose().then(() => {
      disposeDone = true;
    });
    await flush();
    expect(disposeDone).toBe(false);
    delayedEnsureGate();
    await disposePromise;
    expect(disposeDone).toBe(true);
    expect(helperRunning).toBe(false);
    expect(releasedCalls).toContainEqual({
      owner: "bb-host-v7-B",
      lease: "bb-host-v7-B-L1",
      gen: "g1",
      sock: sockA,
      pid: "123",
    });
    await expect(pendingCall).rejects.toThrow(/disconnected/i);
  });

  it("enforces V11 authorized-host mode, rejects unknown modes/static grants, pins Chrome pid/window/tab, and blocks handoff replay & revocation", async () => {
    // 1. Endpoint config guardrails: fail closed on unknown/blank explicit mode, keep static/on-demand unprivileged, default intact
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_ENDPOINT_MODE: "bogus-mode" } })).toThrow(/Unsupported BB_CUA_ENDPOINT_MODE/);
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_ENDPOINT_MODE: "" } })).toThrow(/Unsupported BB_CUA_ENDPOINT_MODE/);
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_ENDPOINT_MODE: "   " } })).toThrow(/Unsupported BB_CUA_ENDPOINT_MODE/);
    expect(() => resolveHostEndpoint({ platform: "linux", env: { BB_CUA_ENDPOINT_MODE: "authorized-host" } })).toThrow(/BB_CUA_RUNTIME_HELPER/);
    expect(resolveHostEndpoint({ platform: "linux", env: { BB_CUA_SOCKET: "/tmp/custom.sock" } }).supportsExistingProfileGrant).toBe(false);
    expect(resolveHostEndpoint({ platform: "linux", env: {} })).toEqual({
      kind: "default",
      mode: "default",
      socketPath: null,
      helperBin: null,
      supportsExistingProfileGrant: true,
    });

    const helperBin = "/home/d/.local/bin/bb-cua-agent-chrome";
    const sock1 = "/run/user/1002/bb-cua-agent-chrome/g1/cua.sock";
    const sock2 = "/run/user/1002/bb-cua-agent-chrome/g2/cua.sock";
    let helperRunning = false;
    let activeSocket = sock1;
    let activeGen = "g1";
    let activeLeaseId = "bb-host-auth-L1";
    let activeOwnerGen = "own-headless-1";
    let activeOwnerMode = "HEADLESS_SERVICE";
    let activeChromePid = 9001;
    let activeWinIds = [10, 11];
    let daemonGrants = "--grant existing-profile";
    let ownerUnavailable: string | null = null;
    const mcpDispatches: string[] = [];
    const mcpArguments: Array<{ name: string; arguments: Record<string, unknown> }> = [];

    const authExec = async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
      if (cmd === helperBin && args[0] === "status") {
        if (ownerUnavailable !== null) {
          return { code: 0, stdout: JSON.stringify({ active: false, state: "unavailable", error: ownerUnavailable }), stderr: "" };
        }
        if (!helperRunning) {
          return {
            code: 0,
            stdout: JSON.stringify({
              active: false,
              state: "idle",
              ownerMode: activeOwnerMode,
              ownerGeneration: activeOwnerGen,
              chromePid: activeChromePid,
              allowedWindowIds: activeWinIds,
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            active: true,
            state: "owned",
            ownerId: args[2],
            leaseId: activeLeaseId,
            socketPath: activeSocket,
            pid: 333,
            generation: activeGen,
            ownerMode: activeOwnerMode,
            ownerGeneration: activeOwnerGen,
            chromePid: activeChromePid,
            allowedWindowIds: activeWinIds,
          }),
          stderr: "",
        };
      }
      if (cmd === helperBin && args[0] === "ensure") {
        if (ownerUnavailable !== null) return { code: 1, stdout: "", stderr: ownerUnavailable };
        helperRunning = true;
        activeLeaseId = args[4]!;
        return {
          code: 0,
          stdout: JSON.stringify({
            ownerId: args[2],
            leaseId: activeLeaseId,
            socketPath: activeSocket,
            pid: 333,
            generation: activeGen,
            ownerMode: activeOwnerMode,
            ownerGeneration: activeOwnerGen,
            chromePid: activeChromePid,
            allowedWindowIds: activeWinIds,
          }),
          stderr: "",
        };
      }
      if (cmd === helperBin && args[0] === "release") {
        helperRunning = false;
        return { code: 0, stdout: releaseOkStdout(args), stderr: "" };
      }
      if (cmd.endsWith("cua-driver") && args.includes("--version")) return { code: 0, stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (cmd.endsWith("cua-driver") && args.includes("status")) {
        return { code: 0, stdout: `Cua Driver daemon is running\n  socket: ${activeSocket}\n  pid: 333\n`, stderr: "" };
      }
      if (cmd === "ps") {
        return { code: 0, stdout: `1002 333 /home/d/.local/bin/cua-driver serve --socket ${activeSocket} ${daemonGrants}\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };

    const mcpTools = [
      { name: "list_windows", description: "list", inputSchema: { type: "object", properties: {} } },
      { name: "click", description: "click", inputSchema: { type: "object", properties: { pid: { type: "integer" } } } },
      { name: "browser_click", description: "browser click", inputSchema: { type: "object", properties: { target_id: { type: "string" }, tab_id: { type: "string" }, delivery_mode: { type: "string" }, input_route: { type: "string" } } } },
      { name: "browser_pointer", description: "browser pointer", inputSchema: { type: "object", properties: { target_id: { type: "string" }, tab_id: { type: "string" }, action: { type: "string" }, delivery_mode: { type: "string" }, input_route: { type: "string" } } } },
      {
        name: "browser_prepare",
        description: "prep",
        inputSchema: {
          type: "object",
          properties: {
            pid: { type: "integer" },
            window_id: { type: "integer" },
            delivery_mode: { type: "string" },
            strategy: { type: "object" },
            session: { type: "string" },
          },
        },
      },
      {
        name: "get_browser_state",
        description: "state",
        inputSchema: {
          type: "object",
          properties: {
            pid: { type: "integer" },
            window_id: { type: "integer" },
            target_id: { type: "string" },
            tab_id: { type: "string" },
            session: { type: "string" },
          },
        },
      },
      {
        name: "browser_type",
        description: "type",
        inputSchema: {
          type: "object",
          properties: {
            target_id: { type: "string" },
            tab_id: { type: "string" },
            ref: { type: "string" },
            text: { type: "string" },
            session: { type: "string" },
          },
        },
      },
      { name: "page", description: "page", inputSchema: { type: "object", properties: { pid: { type: "integer" }, target_id: { type: "string" }, session: { type: "string" } } } },
    ];

    const makeAuthChild = (): McpChild => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const listeners = new Map<string, (...args: unknown[]) => void>();
      stdin.on("data", (chunk: Buffer) => {
        for (const line of String(chunk).split("\n")) {
          if (line.trim().length === 0) continue;
          const msg = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          if (msg.method === "initialize") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n`);
          } else if (msg.method === "tools/list") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: mcpTools } })}\n`);
          } else if (msg.method === "tools/call") {
            const p = msg.params as { name: string; arguments: Record<string, unknown> };
            mcpDispatches.push(p.name);
            mcpArguments.push({ name: p.name, arguments: p.arguments });
            const result =
              p.name === "get_browser_state" &&
              (typeof p.arguments.pid === "number" || typeof p.arguments.target_id === "string")
                ? {
                    content: [{ type: "text", text: "bound" }],
                    isError: false,
                    structuredContent: {
                      target_id: `bt-${activeGen}`,
                      ...(typeof p.arguments.tab_id === "string" ? { tab_id: p.arguments.tab_id } : {}),
                      tabs:
                        typeof p.arguments.tab_id === "string"
                          ? [{ tab_id: p.arguments.tab_id, url: "http://127.0.0.1/probe", active: false }]
                          : [
                              { tab_id: `tab-safe-${activeGen}`, url: "http://127.0.0.1/probe", active: false },
                              { tab_id: `tab-protected-${activeGen}`, url: "https://chatgpt.com/", active: true },
                            ],
                    },
                  }
                : { content: [{ type: "text", text: "ok" }], isError: false };
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
          }
        }
      });
      return {
        stdin,
        stdout,
        stderr: null,
        kill: vi.fn(() => {
          listeners.get("exit")?.(0);
          return true;
        }),
        once(event, listener) {
          listeners.set(event, listener);
          return this;
        },
      };
    };

    const host = deps({
      platform: "linux",
      uid: 1002,
      hostOwnerId: "bb-host-auth",
      env: { PATH: "/usr/bin", HOME: "/home/d", BB_CUA_ENDPOINT_MODE: "authorized-host", BB_CUA_RUNTIME_HELPER: helperBin },
      fileExists: async (p) => p === "/home/d/.local/bin/cua-driver",
      homeDir: "/home/d",
      exec: authExec,
      spawnMcp: makeAuthChild,
      inspectSocketOwner: async (socketPath): Promise<SocketOwnerProvenance> => ({
        uid: 1002,
        pid: 333,
        startTimeTicks: "111",
        socketPath,
      }),
    });
    const h = experimental_createHostEntryHarness(host.entry);

    // Standby status must not start helper
    const stStandby = await h.experimental_call("status", { probeDaemon: true });
    expect(stStandby.health?.overall).toBe("standby");
    expect(stStandby.endpoint?.supportsExistingProfileGrant).toBe(true);
    expect(stStandby.endpoint?.ownerMode).toBe("HEADLESS_SERVICE");
    expect(stStandby.endpoint?.allowedWindowIds).toEqual([10, 11]);
    expect(helperRunning).toBe(false);

    // HANDOFF_ACTIVE -> unavailable, fails closed without starting
    ownerUnavailable = "Chrome (agent) owner state='HANDOFF_ACTIVE'";
    const stUnavail = await h.experimental_call("status", { probeDaemon: true });
    expect(stUnavail.health?.overall).toBe("unavailable");
    await expect(h.experimental_call("callTool", { name: "list_windows", arguments: {}, grants: ["existing-profile"] })).rejects.toThrow(/HANDOFF_ACTIVE/);
    expect(helperRunning).toBe(false);
    ownerUnavailable = null;

    // Missing --grant existing-profile on daemon -> fails closed
    daemonGrants = "--no-overlay";
    await expect(h.experimental_call("callTool", { name: "list_windows", arguments: {}, grants: ["existing-profile"] })).rejects.toThrow(/missing mandatory --grant existing-profile/);
    daemonGrants = "--grant existing-profile";

    // Blocks desktop input and foreground attach; foreground input still requires a selected exact tab.
    await expect(h.experimental_call("callTool", { name: "click", arguments: { pid: 9001 }, grants: ["existing-profile"] })).rejects.toThrow(/Desktop input/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { pid: 9001, window_id: 10, delivery_mode: "foreground", strategy: { kind: "existing_profile" } },
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/Delivery mode/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_pointer",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", action: "scroll", delivery_mode: "foreground" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/Foreground browser input|Target capability|not been explicitly selected/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { pid: 9001, window_id: 10, allow_launch: true, strategy: { kind: "existing_profile" } },
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/Isolated browser launch/);
    await expect(
      h.experimental_call("callTool", { name: "browser_prepare", arguments: { pid: 9001, window_id: 10 }, grants: ["existing-profile"] }),
    ).rejects.toThrow(/Only strategy/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_prepare",
        arguments: { strategy: { kind: "existing_profile" } },
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/exact canonical Chrome.*pid and window_id/);
    await expect(
      h.experimental_call("callTool", { name: "page", arguments: { pid: 9001 }, grants: ["existing-profile"] }),
    ).rejects.toThrow(/Legacy "page" tool is blocked/);
    await expect(
      h.experimental_call("callTool", { name: "get_browser_state", arguments: {}, session: "sess-1", grants: ["existing-profile"] }),
    ).rejects.toThrow(/bind mode requires the exact canonical Chrome.*pid and window_id/);

    // Empty grants (signedInBrowserProfiles=false) blocks existing_profile attach, generic page, and non-isolated browser bind
    await expect(
      h.experimental_call("callTool", { name: "browser_prepare", arguments: { pid: 9001, window_id: 10, strategy: { kind: "existing_profile" } }, grants: [] }),
    ).rejects.toThrow(/Signed-in browser profile permission is disabled/);
    await expect(h.experimental_call("callTool", { name: "page", arguments: { pid: 9001 }, grants: [] })).rejects.toThrow(
      /Legacy "page" tool is blocked/,
    );
    await expect(h.experimental_call("callTool", { name: "get_browser_state", arguments: { pid: 9001, window_id: 10 }, grants: [] })).rejects.toThrow(
      /Signed-in browser profile permission is disabled/,
    );

    // Valid authorized attach -> foreign PID/window rejected -> discovery without implicit tab authorization
    await h.experimental_call("callTool", {
      name: "browser_prepare",
      arguments: { pid: 9001, window_id: 10, strategy: { kind: "existing_profile" } },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    await expect(
      h.experimental_call("callTool", {
        name: "get_browser_state",
        arguments: { pid: 9999, window_id: 10 },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/canonical Chrome/);
    await expect(
      h.experimental_call("callTool", {
        name: "get_browser_state",
        arguments: { pid: 9001, window_id: 999 },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/verified window/);

    await h.experimental_call("callTool", {
      name: "get_browser_state",
      arguments: { pid: 9001, window_id: 10 },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    // Discovery is read-only; an enumerated tab becomes usable only after explicit selection.
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", ref: "p1:0", text: "unselected" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/not been explicitly selected/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-protected-g1", ref: "p1:0", text: "protected" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/not been explicitly selected/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "   ", ref: "p1:0", text: "blank" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/explicit non-empty tab_id/);
    await h.experimental_call("callTool", {
      name: "get_browser_state",
      arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1" },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    await h.experimental_call("callTool", {
      name: "browser_click",
      arguments: {
        target_id: "bt-g1",
        tab_id: "tab-safe-g1",
        delivery_mode: "foreground",
        input_route: "trusted",
        ref: "p1:0",
      },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    expect(mcpArguments.at(-1)).toMatchObject({ name: "browser_click", arguments: { delivery_mode: "foreground" } });
    const beforeSyntheticInput = mcpDispatches.length;
    await expect(
      h.experimental_call("callTool", {
        name: "browser_pointer",
        arguments: {
          target_id: "bt-g1",
          tab_id: "tab-safe-g1",
          action: "hover",
          delivery_mode: "foreground",
          input_route: "dom_event",
        },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/synthetic/);
    expect(mcpDispatches.length).toBe(beforeSyntheticInput);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_motion_policy",
        arguments: { target_id: "bt-g1", tab_id: "" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/explicit non-empty tab_id selection/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", pid: 9001, window_id: 11, ref: "p1:0", text: "wrong-window" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/not bound to the current canonical Chrome \(agent\) PID\/window/);
    // Opaque target IDs are scoped by the plugin session, even if a driver reuses a value.
    await h.experimental_call("callTool", {
      name: "get_browser_state",
      arguments: { pid: 9001, window_id: 10 },
      session: "sess-2",
      grants: ["existing-profile"],
    });
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", ref: "p1:0", text: "cross-session" },
        session: "sess-2",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/not been explicitly selected/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", ref: "p1:0", text: "hi" },
        session: "sess-FOREIGN",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/belongs to another session/);
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-VISOR-UNBOUND", ref: "p1:0", text: "hi" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/not been explicitly selected/);

    await h.experimental_call("callTool", {
      name: "browser_type",
      arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", ref: "p1:0", text: "hi" },
      session: "sess-1",
      grants: ["existing-profile"],
    });

    // Owner generation rotation invalidates prepared targets cleanly and prevents replay of mutating tool
    activeSocket = sock2;
    activeGen = "g2";
    activeOwnerGen = "own-gui-2";
    activeChromePid = 9002;
    activeWinIds = [22];
    const preRotCount = mcpDispatches.length;
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g1", tab_id: "tab-safe-g1", ref: "p1:0", text: "replay" },
        session: "sess-1",
        grants: ["existing-profile"],
      }),
    ).rejects.toThrow(/ownership or generation changed/i);
    expect(mcpDispatches.length).toBe(preRotCount);

    // Revoking grants afterwards disconnects & blocks previously prepared target and generic page
    await h.experimental_call("callTool", {
      name: "browser_prepare",
      arguments: { pid: 9002, window_id: 22, strategy: { kind: "existing_profile" } },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    await h.experimental_call("callTool", {
      name: "get_browser_state",
      arguments: { pid: 9002, window_id: 22 },
      session: "sess-1",
      grants: ["existing-profile"],
    });
    await expect(
      h.experimental_call("callTool", {
        name: "browser_type",
        arguments: { target_id: "bt-g2", tab_id: "tab-safe-g2", ref: "p1:0", text: "revoked" },
        session: "sess-1",
        grants: [],
      }),
    ).rejects.toThrow(/Signed-in browser profile permission is disabled/);
    expect((await h.experimental_call("status", { probeDaemon: false })).connected).toBe(false);
    await h.experimental_dispose();
  });
});
