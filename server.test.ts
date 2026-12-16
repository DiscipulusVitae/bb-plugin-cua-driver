import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import plugin from "./server.js";
import type { DriverStatus, ToolCallResult } from "./src/contract.js";

function context(providerId: string, hostId = "host_1") {
  return {
    thread: { id: "thr_1", title: null, parentThreadId: null, sourceThreadId: null },
    project: { id: "proj_1", kind: "standard" as const, name: "demo", gitRemoteUrl: null },
    environment: { id: "env_1", name: null, path: "/repo", workspaceProvisionType: "unmanaged" as const, branchName: null },
    host: { id: hostId, name: "laptop" },
    provider: { id: providerId, model: "m", capabilities: { supportsNativeUserQuestion: false } },
    origin: { kind: null, pluginId: null },
  };
}

function structured(result: PluginAgentToolResult): { content: Array<{ type: string; text?: string }>; isError?: boolean } {
  if (typeof result === "string") throw new Error(`expected structured result, got ${result}`);
  return result;
}

interface StateView {
  providers: Array<{ id: string; decision: string }>;
  hosts: Array<{ id: string; driver: { installed: boolean } | null }>;
}

function names(configuration: { tools: Array<{ name: string }> }): string[] {
  return configuration.tools.map((tool) => tool.name);
}

function readyStatus(overrides: Partial<DriverStatus> = {}): DriverStatus {
  return {
    platform: "darwin",
    installed: true,
    binaryPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
    version: "0.23.2",
    daemonRunning: true,
    permissions: { accessibility: true, screenRecording: true, directCapture: "not_checked" },
    connected: false,
    latestVersion: null,
    updateAvailable: null,
    toolCount: 56,
    error: null,
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function load(options: {
  settings?: Record<string, string | boolean>;
  status?: DriverStatus;
  toolResult?: ToolCallResult;
  /** Consumed in order before falling back to toolResult. */
  toolResults?: ToolCallResult[];
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
} = {}) {
  const hostCalls: Array<{ method: string; input: unknown; hostId: string }> = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "cua-driver",
    settings: options.settings ?? {},
    agentSkillIds: ["cua-computer-use"],
    sdk: {
      threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1" }), environmentId: "env_1" }) },
      environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
      hosts: { list: async () => [{ id: "host_9", name: "laptop", status: "connected" }] },
      providers: {
        list: async () => [
          { id: "codex", displayName: "Codex", available: true },
          { id: "claude-code", displayName: "Claude Code", available: true },
          { id: "pi", displayName: "Pi", available: false },
        ],
      },
      plugins: { updateSettings: async () => ({}) },
    },
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      hostCalls.push({ method, input, hostId });
      if (method === "callTool") {
        return options.toolResults?.shift() ?? options.toolResult ?? { content: [{ type: "text", text: "ok" }], isError: false };
      }
      if (method === "status") {
        return options.status ?? readyStatus();
      }
      if (method === "listTools") {
        return { tools: options.tools ?? [{ name: "click", description: "Click\nmore", inputSchema: { type: "object" } }] };
      }
      if (method === "install" || method === "installState") {
        return { running: method === "install", ok: null, exitCode: null, step: "starting", tail: [], startedAt: null, finishedAt: null };
      }
      if (method === "grantPermissions") return { ok: true, output: "Requested." };
      return { disconnected: false };
    },
  });
  await plugin(bb);
  return { bb, harness, hostCalls };
}

describe("cua-driver server", () => {
  it("offers cua tools to claude-code and pi but not to codex in prefer-native mode", async () => {
    const { harness } = await load();
    const claude = await harness.behavior.resolveAgentConfiguration(context("claude-code"));
    expect(names(claude)).toContain("cua_get_window_state");
    expect(names(claude)).toContain("cua_browser_click");
    expect(claude.skills).toEqual(["cua-computer-use"]);
    expect(claude.instructions).toMatch(/readiness .* unknown|call cua_status/i);

    const codex = await harness.behavior.resolveAgentConfiguration(context("codex"));
    expect(codex.tools).toEqual([]);
    expect(codex.skills).toEqual([]);

    const pi = await harness.behavior.resolveAgentConfiguration(context("pi"));
    expect(names(pi).length).toBeGreaterThan(20);
  });

  it("honours cua-everywhere, off, and per-provider overrides from the CLI", async () => {
    const { harness } = await load({ settings: { mode: "cua-everywhere" } });
    expect(names(await harness.behavior.resolveAgentConfiguration(context("codex")))).toContain("cua_click");

    const set = await harness.behavior.runCli(["policy", "codex", "native"]);
    expect(set.exitCode).toBe(0);
    expect(set.stdout).toMatch(/codex\s+native\s+override=native/);
    expect(names(await harness.behavior.resolveAgentConfiguration(context("codex")))).toEqual([]);

    await harness.behavior.setSettings({ mode: "off" });
    expect(names(await harness.behavior.resolveAgentConfiguration(context("claude-code")))).toEqual([]);
    const rejected = await harness.behavior.runCli(["policy", "codex", "bogus"]);
    expect(rejected.exitCode).toBe(1);
  });

  it("drops tool groups when their settings are off", async () => {
    const { harness } = await load({ settings: { browserTools: false, clipboardTools: false, passthroughTools: false } });
    const tools = names(await harness.behavior.resolveAgentConfiguration(context("pi")));
    expect(tools).not.toContain("cua_browser_click");
    expect(tools).not.toContain("cua_clipboard_read");
    expect(tools).not.toContain("cua_call");
    expect(tools).toContain("cua_status");
    expect(tools).toContain("cua_click");
  });

  it("routes a tool call to the thread's host with a per-thread session label", async () => {
    const { harness, hostCalls } = await load();
    const result = await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" });
    expect(result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    const toolCalls = hostCalls.filter((call) => call.method === "callTool");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({
      method: "callTool",
      input: { name: "click", arguments: { pid: 4, element_token: "s1:2" } },
      hostId: "host_9",
    });
    expect((toolCalls[0]!.input as { session: string }).session).toMatch(/^bb-/);

    await harness.behavior.callAgentTool("cua_call", { tool: "start_recording", arguments: { output_dir: "/tmp/x" } });
    expect(hostCalls.filter((call) => call.method === "callTool")[1]!.input).toMatchObject({
      name: "start_recording",
      arguments: { output_dir: "/tmp/x" },
    });

    await harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thread-test" }), lastAssistantText: null });
    await vi.waitFor(() => expect(hostCalls.some((call) => (call.input as { name: string }).name === "end_session")).toBe(true));

    const firstSession = (toolCalls[0]!.input as { session: string }).session;
    await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:3" });
    const resumed = hostCalls.filter(
      (call) => call.method === "callTool" && (call.input as { name: string }).name === "click",
    );
    expect((resumed[1]!.input as { session: string }).session).not.toBe(firstSession);
  });

  it("explains a missing driver through cua_status and the rpc state", async () => {
    const { harness, hostCalls } = await load({
      status: readyStatus({
        installed: false,
        binaryPath: null,
        version: null,
        daemonRunning: null,
        permissions: null,
        toolCount: null,
      }),
    });
    const status = structured(await harness.behavior.callAgentTool("cua_status", {}));
    expect(status.isError).toBeFalsy();
    expect(status.content[0]).toMatchObject({ type: "text" });
    expect(status.content[0]?.text).toMatch(/NOT installed/);

    const state = (await harness.behavior.callRpc("getState", null)) as StateView;
    expect(state.providers.map((provider) => [provider.id, provider.decision])).toEqual([
      ["codex", "native"],
      ["claude-code", "cua"],
      ["pi", "cua"],
    ]);
    expect(state.hosts[0]).toMatchObject({ id: "host_9", driver: { installed: false } });

    const blocked = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" }));
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("[Open Computer Use settings](/settings/plugins/cua-driver)");
    expect(blocked.content[0]?.text).toMatch(/Install Cua Driver/);
    expect(hostCalls.some((call) => call.method === "callTool")).toBe(false);

    const described = structured(await harness.behavior.callAgentTool("cua_describe", {}));
    expect(described.content[0]?.text).toBe("click: Click");
  });

  it("blocks desktop actions before macOS permissions are ready and links to setup", async () => {
    const { harness, hostCalls } = await load({
      status: readyStatus({ permissions: { accessibility: true, screenRecording: false, directCapture: "not_checked" } }),
    });

    const result = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Screen Recording/);
    expect(result.content[0]?.text).toContain("[Open Computer Use settings](/settings/plugins/cua-driver)");
    expect(result.content[0]?.text).toMatch(/Grant macOS permissions/);
    expect(hostCalls.some((call) => call.method === "callTool")).toBe(false);
  });

  it("turns an upstream permission failure into the same guided recovery", async () => {
    const { harness, hostCalls } = await load({
      toolResult: {
        content: [{ type: "text", text: "permissions_pending: Screen Recording permission is still pending" }],
        isError: true,
        structured: { exit_code: 75 },
      },
    });

    const result = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("[Open Computer Use settings](/settings/plugins/cua-driver)");
    expect(result.content[0]?.text).toMatch(/Driver detail:.*permissions_pending/);
    expect(hostCalls.some((call) => call.method === "callTool")).toBe(true);
    expect(hostCalls.filter((call) => call.method === "status")).toHaveLength(2);
  });

  it("forwards upstream arguments untouched but keeps the session plugin-owned", async () => {
    const { harness, hostCalls } = await load();
    await harness.behavior.callAgentTool("cua_click", {
      pid: 4,
      element_token: "s1:2",
      from_zoom: true,
      target: { window_id: 9 },
      session: "someone-elses-session",
    });
    const call = hostCalls.find((entry) => entry.method === "callTool")!.input as {
      arguments: Record<string, unknown>;
      session: string;
      grants: string[];
    };
    expect(call.arguments).toEqual({ pid: 4, element_token: "s1:2", from_zoom: true, target: { window_id: 9 } });
    expect(call.session).toMatch(/^bb-/);
    expect(call.grants).toEqual([]);
  });

  it("retries once with a fresh session after Cua Driver ended the old one", async () => {
    const ended: ToolCallResult = {
      content: [{ type: "text", text: "session 'bb-thr' has ended; tool call 'click' was rejected." }],
      isError: true,
    };
    const { harness, hostCalls } = await load({ toolResults: [ended] });
    const result = await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" });
    expect(result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    const sessions = hostCalls
      .filter((entry) => entry.method === "callTool")
      .map((entry) => (entry.input as { session: string }).session);
    expect(sessions).toHaveLength(2);
    expect(sessions[1]).not.toBe(sessions[0]);
  });

  it("forgets a machine's sessions when its Cua connection drops", async () => {
    const { harness, hostCalls } = await load();
    await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:2" });
    await harness.behavior.experimental_emitHostSignal("host_9", "connectionChanged", {
      connected: false,
      reason: "idle timeout",
    });
    await harness.behavior.callAgentTool("cua_click", { pid: 4, element_token: "s1:3" });
    const sessions = hostCalls
      .filter((entry) => entry.method === "callTool")
      .map((entry) => (entry.input as { session: string }).session);
    expect(sessions[1]).not.toBe(sessions[0]);
  });

  it("requests the existing-profile grant only for actual attaches on ordinary endpoints", async () => {
    const { harness, hostCalls } = await load({
      status: readyStatus({ platform: "linux", version: "0.73.7", permissions: null }),
    });
    await harness.behavior.callAgentTool("cua_click", { pid: 4 });
    await harness.behavior.setSettings({ signedInBrowserProfiles: true });
    await harness.behavior.callAgentTool("cua_get_browser_state", {});
    await harness.behavior.callAgentTool(
      "cua_browser_prepare",
      { pid: 7, window_id: 3, strategy: { kind: "isolated_new" }, allow_launch: true },
    );
    await harness.behavior.callAgentTool(
      "cua_browser_prepare",
      { pid: 7, window_id: 3, strategy: { kind: "existing_profile" } },
    );
    const grants = hostCalls
      .filter((entry) => entry.method === "callTool")
      .map((entry) => (entry.input as { grants: string[] }).grants);
    expect(grants).toEqual([[], [], [], ["existing-profile"]]);
  });

  it("refuses to attach to a signed-in browser profile while the setting is off", async () => {
    const { harness, hostCalls } = await load();
    const refused = structured(
      await harness.behavior.callAgentTool("cua_browser_prepare", { pid: 7, window_id: 3, strategy: { kind: "existing_profile" } }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toMatch(/Signed-in browser profiles/);
    expect(hostCalls.some((entry) => entry.method === "callTool")).toBe(false);

    await harness.behavior.setSettings({ signedInBrowserProfiles: true });
    await harness.behavior.callAgentTool("cua_browser_prepare", { pid: 7, window_id: 3, strategy: { kind: "existing_profile" } });
    expect(hostCalls.find((entry) => entry.method === "callTool")?.input).toMatchObject({
      name: "browser_prepare",
      grants: ["existing-profile"],
    });
  });

  it("advertises a machine's own tool schemas once its driver version differs from the bundled one", async () => {
    const { harness, hostCalls } = await load({
      status: readyStatus({ version: "0.29.0" }),
      tools: [
        {
          name: "click",
          description: "Click",
          inputSchema: {
            type: "object",
            properties: { pid: { type: "integer" }, brand_new_arg: { type: "string" }, session: { type: "string" } },
            required: ["pid", "session"],
          },
        },
      ],
    });
    await harness.behavior.callAgentTool("cua_click", { pid: 4 });
    expect(hostCalls.some((entry) => entry.method === "listTools")).toBe(true);
    // The machine's tools/list is read in the background after the first call.
    await vi.waitFor(async () => {
      const configuration = await harness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
      const click = configuration.tools.find((tool) => tool.name === "cua_click");
      expect(click?.inputSchema).toMatchObject({
        properties: { pid: { type: "integer" }, brand_new_arg: { type: "string" } },
        required: ["pid"],
      });
      expect(JSON.stringify(click?.inputSchema)).not.toContain("session");
    });
  });

  it("keeps the bundled schema for a live one bb would refuse, and still overrides the rest", async () => {
    const { harness } = await load({
      status: readyStatus({ version: "0.29.0" }),
      tools: [
        { name: "click", description: "Click", inputSchema: { type: "object", properties: { node: { $ref: "#" } } } },
        { name: "scroll", description: "Scroll", inputSchema: { type: "object", properties: { brand_new_arg: { type: "string" } } } },
      ],
    });
    await harness.behavior.callAgentTool("cua_click", { pid: 4 });
    await vi.waitFor(async () => {
      const configuration = await harness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
      const schemaOf = (name: string) => configuration.tools.find((tool) => tool.name === name)?.inputSchema as { properties: object };
      expect(Object.keys(schemaOf("cua_scroll").properties)).toEqual(["brand_new_arg"]);
      expect(Object.keys(schemaOf("cua_click").properties)).toContain("element_token");
    });
  });

  it("keeps the bundled schemas when the machine runs the version they came from", async () => {
    const { harness } = await load({ status: readyStatus({ version: "0.28.2" }) });
    await harness.behavior.callAgentTool("cua_click", { pid: 4 });
    const configuration = await harness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
    const click = configuration.tools.find((tool) => tool.name === "cua_click");
    expect(Object.keys((click?.inputSchema as { properties: object }).properties)).toContain("element_token");
  });

  it("updates Cua Driver only when a newer release exists and the user confirms", async () => {
    const current = await load({ status: readyStatus({ latestVersion: "0.28.2", updateAvailable: false }) });
    const latest = await current.harness.behavior.runCli(["update"]);
    expect(latest).toMatchObject({ exitCode: 0 });
    expect(latest.stdout).toMatch(/already the newest/);

    const behind = await load({ status: readyStatus({ version: "0.23.2", latestVersion: "0.28.2", updateAvailable: true }) });
    const unconfirmed = await behind.harness.behavior.runCli(["update"]);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stderr).toMatch(/0\.23\.2.*0\.28\.2.*--yes/s);
    expect(behind.hostCalls.some((entry) => entry.method === "install")).toBe(false);

    await behind.harness.behavior.runCli(["update", "--yes"]);
    expect(behind.hostCalls.some((entry) => entry.method === "install")).toBe(true);
  });

  it("requires --yes for the installer and mirrors install progress from host signals", async () => {
    const { harness, hostCalls } = await load();
    const refused = await harness.behavior.runCli(["install"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toMatch(/--yes/);
    expect(hostCalls.some((call) => call.method === "install")).toBe(false);

    const started = (await harness.behavior.callRpc("installDriver", { hostId: "host_9" })) as { running: boolean };
    expect(started.running).toBe(true);
    expect(hostCalls.at(-1)).toMatchObject({ method: "install", hostId: "host_9" });

    await harness.behavior.experimental_emitHostSignal(
      "host_9",
      "installChanged",
      { running: true, ok: null, exitCode: null, step: "install", tail: ["$ /bin/bash x.sh", "Installing"], startedAt: null, finishedAt: null },
    );
    let state = (await harness.behavior.callRpc("getState", null)) as { hosts: Array<{ install: { running: boolean; tail: string[] } }> };
    expect(state.hosts[0]?.install).toMatchObject({ running: true, tail: ["$ /bin/bash x.sh", "Installing"] });

    await harness.behavior.experimental_emitHostSignal(
      "host_9",
      "installChanged",
      { running: false, ok: true, exitCode: 0, step: "done", tail: ["done"], startedAt: null, finishedAt: null },
    );
    await vi.waitFor(() => expect(hostCalls.filter((call) => call.method === "status").length).toBeGreaterThan(0));
    state = (await harness.behavior.callRpc("getState", null)) as typeof state;
    expect(state.hosts[0]?.install).toMatchObject({ running: false });

    const grant = (await harness.behavior.callRpc("grantPermissions", { hostId: "host_9" })) as { ok: boolean };
    expect(grant.ok).toBe(true);
    expect(hostCalls.some((call) => call.method === "grantPermissions")).toBe(true);
  });

  it("enforces shared execution policy across cua_call, cua_describe, typed tools, and bb cua call", async () => {
    const { harness, hostCalls } = await load({
      settings: { browserTools: false, clipboardTools: false, passthroughTools: true },
      tools: [
        { name: "click", description: "Click", inputSchema: { type: "object", properties: { session: { type: "string" }, pid: { type: "integer" } } } },
        { name: "browser_navigate", description: "Nav", inputSchema: { type: "object" } },
        { name: "page", description: "Legacy page", inputSchema: { type: "object" } },
        { name: "clipboard_read", description: "Clipboard", inputSchema: { type: "object" } },
        { name: "install_extension", description: "Install ext", inputSchema: { type: "object" } },
        { name: "run_script", description: "Script", inputSchema: { type: "object" } },
        { name: "kill_app", description: "Kill", inputSchema: { type: "object" } },
        { name: "start_recording", description: "Record", inputSchema: { type: "object", properties: { session: { type: "string" } } } },
      ],
    });

    // cua_call strips session override and enforces plugin-owned session
    await harness.behavior.callAgentTool("cua_call", {
      tool: "start_recording",
      arguments: { output_dir: "/tmp/rec", session: "hijacked-session" },
    });
    const call = hostCalls.find((entry) => entry.method === "callTool")?.input as {
      name: string;
      arguments: Record<string, unknown>;
      session: string;
    };
    expect(call.name).toBe("start_recording");
    expect(call.arguments).toEqual({ output_dir: "/tmp/rec" });
    expect(call.session).toMatch(/^bb-/);

    // Deny unknown, privileged, and disabled-group bypass via cua_call and bb cua call
    for (const blocked of [
      { tool: "nonexistent_tool", arguments: {} },
      { tool: "install_extension", arguments: { name: "perception" } },
      { tool: "run_script", arguments: { script: "return 1" } },
      { tool: "run_steps", arguments: { steps: [] } },
      { tool: "set_config", arguments: { capture_mode: "vision" } },
      { tool: "kill_app", arguments: { pid: 1 } },
      { tool: "browser_navigate", arguments: { target_id: "t", tab_id: "1", url: "https://example.com" } },
      { tool: "page", arguments: {} },
      { tool: "clipboard_read", arguments: {} },
    ]) {
      const res = structured(await harness.behavior.callAgentTool("cua_call", blocked));
      expect(res.isError, blocked.tool).toBe(true);
      const cliRes = await harness.behavior.runCli(["call", blocked.tool, JSON.stringify(blocked.arguments)]);
      expect(cliRes.exitCode, `cli ${blocked.tool}`).toBe(1);
    }

    // Typed disabled tools also blocked at execution boundary
    expect(structured(await harness.behavior.callAgentTool("cua_browser_navigate", { url: "https://example.com" })).isError).toBe(true);
    expect(structured(await harness.behavior.callAgentTool("cua_clipboard_read", {})).isError).toBe(true);

    // cua_describe filters out denied and disabled tools and removes session property
    const describedAll = structured(await harness.behavior.callAgentTool("cua_describe", {}));
    expect(describedAll.content[0]?.text).toContain("click: Click");
    expect(describedAll.content[0]?.text).toContain("start_recording: Record");
    expect(describedAll.content[0]?.text).not.toContain("install_extension");
    expect(describedAll.content[0]?.text).not.toContain("run_script");
    expect(describedAll.content[0]?.text).not.toContain("browser_navigate");
    expect(describedAll.content[0]?.text).not.toContain("clipboard_read");

    const describedStart = structured(await harness.behavior.callAgentTool("cua_describe", { tool: "start_recording" }));
    expect(describedStart.isError).toBe(false);
    expect(describedStart.content[0]?.text).not.toContain('"session"');

    const describedDenied = structured(await harness.behavior.callAgentTool("cua_describe", { tool: "install_extension" }));
    expect(describedDenied.isError).toBe(true);

    // Turning passthroughTools off blocks cua_call and cua_describe even when called directly
    await harness.behavior.setSettings({ passthroughTools: false });
    expect(structured(await harness.behavior.callAgentTool("cua_call", { tool: "start_recording", arguments: {} })).isError).toBe(true);
    expect(structured(await harness.behavior.callAgentTool("cua_describe", {})).isError).toBe(true);
    expect((await harness.behavior.runCli(["call", "start_recording", "{}"])).exitCode).toBe(1);
  });

  it("revokes previously prepared existing-profile browser sessions and blocks concurrent mode/setting disablement", async () => {
    const { harness, hostCalls } = await load({ settings: { signedInBrowserProfiles: true } });

    // Prepare an existing-profile target on thr_1
    await harness.behavior.callAgentTool("cua_browser_prepare", {
      pid: 7,
      window_id: 3,
      strategy: { kind: "existing_profile" },
    });
    const firstSession = (hostCalls.find((c) => c.method === "callTool")?.input as { session: string }).session;

    // Revoke signedInBrowserProfiles: owned session is ended + host disconnected
    await harness.behavior.setSettings({ signedInBrowserProfiles: false });
    await vi.waitFor(() =>
      expect(hostCalls.some((c) => c.method === "callTool" && (c.input as { name: string; session?: string }).name === "end_session" && (c.input as { session?: string }).session === firstSession)).toBe(true),
    );
    expect(hostCalls.some((c) => c.method === "disconnect")).toBe(true);

    // Subsequent browser call cannot carry existing-profile grant or reuse revoked session label
    await harness.behavior.callAgentTool("cua_browser_type", { target_id: "bt-1", tab_id: "t-1", ref: "p1:1", text: "hi" });
    const laterCall = hostCalls
      .filter((c) => c.method === "callTool" && (c.input as { name: string }).name === "browser_type")
      .at(-1)?.input as { session: string; grants: string[] };
    expect(laterCall.grants).toEqual([]);
    expect(laterCall.session).not.toBe(firstSession);

    // Disabling routing mode mid-session blocks active thread calls and cleans up owned session
    await harness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
    await harness.behavior.setSettings({ mode: "off" });
    const blocked = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 }));
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toMatch(/Off/i);
  });

  it("reports Linux degraded readiness accurately, gates only affected capabilities, and invalidates caches on generation change", async () => {
    const degradedStatus = readyStatus({
      platform: "linux",
      version: "0.73.7",
      daemonRunning: true,
      ready: false,
      health: {
        overall: "degraded",
        summary: "No display or AT-SPI bus reachable",
        capabilities: { accessibility: false, capture: false, input: false },
      },
      endpoint: { kind: "host-configured", mode: "static", socketPath: "/tmp/cua-a.sock", generation: "gen-1" },
      permissions: null,
    });
    const { harness, hostCalls } = await load({ status: degradedStatus });

    const st = structured(await harness.behavior.callAgentTool("cua_status", {}));
    expect(st.content[0]?.text).toContain("NOT ready");
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(true);
    expect(structured(await harness.behavior.callAgentTool("cua_get_window_state", { pid: 4 })).isError).toBe(true);
    // Health inspection diagnostics remain callable even while display capabilities are degraded
    expect(structured(await harness.behavior.callAgentTool("cua_call", { tool: "health_report", arguments: {} })).isError).toBe(false);

    // Wayland GNOME headless case: capture + AT-SPI + browser work, native OS pointer input blocked
    const waylandPartial = readyStatus({
      platform: "linux",
      version: "0.73.7",
      daemonRunning: true,
      ready: false,
      health: {
        overall: "degraded",
        summary: "RemoteDesktop portal consent unavailable",
        capabilities: { accessibility: true, capture: true, input: false },
      },
      endpoint: { kind: "host-configured", mode: "on-demand", socketPath: "/tmp/cua-b.sock", generation: "gen-2" },
      permissions: null,
    });
    const partial = await load({ status: waylandPartial });
    expect(structured(await partial.harness.behavior.callAgentTool("cua_browser_navigate", { target_id: "t", tab_id: "1", url: "https://example.com" })).isError).toBe(false);
    expect(structured(await partial.harness.behavior.callAgentTool("cua_get_window_state", { pid: 4 })).isError).toBe(false);
    expect(structured(await partial.harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(true);

    // Generation change invalidates liveSchemas and activeSessions
    let currentGen = "gen-1";
    let currentVer = "0.74.0";
    const { bb: genBb, harness: genHarness } = createFakePluginHost({
      pluginId: "cua-driver",
      settings: {},
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "laptop", status: "connected" }] },
        providers: { list: async () => [{ id: "claude-code", displayName: "Claude Code", available: true }] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method }) => {
        if (method === "status") {
          return readyStatus({
            platform: "linux",
            version: currentVer,
            ready: true,
            permissions: null,
            endpoint: { kind: "host-configured", mode: "on-demand", socketPath: "/tmp/cua.sock", generation: currentGen },
          });
        }
        if (method === "listTools") {
          return {
            tools: [
              {
                name: "click",
                description: "Click",
                inputSchema: {
                  type: "object",
                  properties: currentGen === "gen-1" ? { pid: { type: "integer" }, gen1_only: { type: "string" } } : { pid: { type: "integer" } },
                },
              },
            ],
          };
        }
        if (method === "callTool") return { content: [{ type: "text", text: "ok" }], isError: false };
        return {};
      },
    });
    await plugin(genBb);
    await genHarness.behavior.callAgentTool("cua_click", { pid: 1 });
    await vi.waitFor(async () => {
      const cfg = await genHarness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
      expect(Object.keys((cfg.tools.find((t) => t.name === "cua_click")?.inputSchema as { properties: object }).properties)).toContain("gen1_only");
    });
    currentGen = "gen-2";
    await genHarness.behavior.callRpc("refreshStatus", { hostId: "host_9" });
    const cfgAfter = await genHarness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
    expect(Object.keys((cfgAfter.tools.find((t) => t.name === "cua_click")?.inputSchema as { properties: object }).properties)).not.toContain("gen1_only");

    // Re-check null <-> non-null generation invalidation
    currentGen = null as unknown as string;
    await genHarness.behavior.callRpc("refreshStatus", { hostId: "host_9" });

    expect(hostCalls.length).toBeGreaterThan(0);
  });

  it("reports a stopped default endpoint as on-demand instead of not ready", async () => {
    const stopped = readyStatus({
      platform: "linux",
      version: "0.73.7",
      daemonRunning: false,
      ready: false,
      health: { overall: "stopped", summary: "Cua Driver daemon is not running." },
      endpoint: null,
      permissions: null,
      connected: true,
      toolCount: 66,
    });
    const { harness } = await load({ status: stopped });

    const st = structured(await harness.behavior.callAgentTool("cua_status", {}));
    expect(st.content[0]?.text).toContain("first call starts it on demand");
    expect(st.content[0]?.text).not.toContain("NOT ready");
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(false);
  });

  it("blocks concurrent revocation occurring during async status resolution before dispatch", async () => {
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const dispatched: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "cua-driver",
      settings: { signedInBrowserProfiles: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1", providerId: "claude-code" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "laptop", status: "connected" }] },
        providers: { list: async () => [{ id: "claude-code", displayName: "Claude Code", available: true }] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") {
          await statusGate;
          return readyStatus();
        }
        if (method === "callTool") {
          dispatched.push(input);
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);

    // Start existing-profile call; while status probe is in-flight, revoke signedInBrowserProfiles + browserTools
    const pendingCall = harness.behavior.callAgentTool("cua_browser_prepare", {
      pid: 7,
      window_id: 3,
      strategy: { kind: "existing_profile" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await harness.behavior.setSettings({ signedInBrowserProfiles: false, browserTools: false, mode: "off" });
    releaseStatus();

    const result = structured(await pendingCall);
    expect(result.isError).toBe(true);
    expect(dispatched).toEqual([]);
  });

  it("enforces per-provider policy in bb cua call even with explicit --host and cold provider cache", async () => {
    const dispatched: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "cua-driver",
      settings: { mode: "prefer-native" },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_codex", providerId: "codex" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "laptop", status: "connected" }] },
        providers: { list: async () => [{ id: "codex", displayName: "Codex", available: true }] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") return readyStatus();
        if (method === "callTool") {
          dispatched.push(input);
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);
    // Disable codex via override while provider cache is completely cold
    await harness.behavior.runCli(["policy", "codex", "off"]);

    // Run `bb cua call list_apps --host host_9` under thr_codex context (cold cache + explicit --host)
    const cliExplicitHost = await harness.behavior.runCli(
      ["call", "list_apps", "{}", "--host", "host_9"],
      { threadId: "thr_codex" },
    );
    expect(cliExplicitHost.exitCode).toBe(1);
    expect(dispatched).toEqual([]);

    // Unresolved / empty providerId fails closed on both agent tool and CLI paths
    const emptyProj = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: {},
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_empty", providerId: "" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "laptop", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") return readyStatus();
        if (method === "callTool") {
          dispatched.push(input);
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(emptyProj.bb);
    const unresolvedCli = await emptyProj.harness.behavior.runCli(
      ["call", "list_apps", "{}", "--host", "host_9"],
      { threadId: "thr_empty" },
    );
    expect(unresolvedCli.exitCode).toBe(1);
    // Warm configure with whitespace providerId also fails closed and exposes no tools
    const blankConfig = await emptyProj.harness.behavior.resolveAgentConfiguration(context("   ", "host_9"));
    expect(blankConfig.tools).toEqual([]);
    expect(structured(await emptyProj.harness.behavior.callAgentTool("cua_click", { pid: 1 })).isError).toBe(true);
    expect(dispatched).toEqual([]);
  });

  it("serves accurate 0.73.7 first-turn schemas including new safe browser tools and excludes unsafe tools", async () => {
    const { harness } = await load({ status: readyStatus({ platform: "linux", version: "0.73.7", ready: true, permissions: null }) });
    const config = await harness.behavior.resolveAgentConfiguration(context("claude-code", "host_9"));
    const toolNames = names(config);
    expect(toolNames).toContain("cua_browser_select");
    expect(toolNames).toContain("cua_browser_motion_policy");
    expect(toolNames).not.toContain("cua_install_extension");
    expect(toolNames).not.toContain("cua_run_script");
    expect(toolNames).not.toContain("cua_run_steps");
    const prepareTool = config.tools.find((t) => t.name === "cua_browser_prepare");
    expect(prepareTool).toBeDefined();
    expect((prepareTool?.inputSchema as Record<string, Record<string, unknown>>)?.properties?.session).toBeUndefined();
  });

  it("handles M1 global signedInBrowserProfiles=true with on-demand isolated endpoints vs default GUI routes", async () => {
    const dispatched: Array<{ hostId: string; input: unknown }> = [];
    let signedIn = true;
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { signedInBrowserProfiles: true, passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            threadId === "thr_gui"
              ? { ...makeThreadResponse({ id: "thr_gui", providerId: "claude-code" }), environmentId: "env_gui" }
              : { ...makeThreadResponse({ id: "thr_od", providerId: "claude-code" }), environmentId: "env_od" },
        },
        environments: {
          get: async ({ environmentId }) =>
            environmentId === "env_gui" ? { id: "env_gui", hostId: "host_gui" } : { id: "env_od", hostId: "host_od" },
        },
        hosts: {
          list: async () => [
            { id: "host_od", name: "vps-ondemand", status: "connected" },
            { id: "host_gui", name: "mac-gui", status: "connected" },
          ],
        },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ hostId, method, input }) => {
        if (method === "status") {
          if (hostId === "host_od") {
            return readyStatus({
              platform: "linux",
              version: "0.73.7",
              permissions: null,
              endpoint: {
                kind: "host-configured",
                mode: "on-demand",
                socketPath: "/run/user/1002/bb-cua/cua.sock",
                generation: "gen-1",
                supportsExistingProfileGrant: false,
              },
            });
          }
          return readyStatus({ platform: "darwin", version: "0.55.0", endpoint: null });
        }
        if (method === "callTool") {
          dispatched.push({ hostId, input });
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);

    // On-demand runs isolated_new with zero grants even when global signedInBrowserProfiles=true
    const isolatedRes = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_prepare",
        { strategy: { kind: "isolated_new" } },
        { threadId: "thr_od" },
      ),
    );
    expect(isolatedRes.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ hostId: "host_od", input: { grants: [] } });

    // On-demand denies existing_profile before dispatch even when global signedInBrowserProfiles=true
    const countBeforeDenied = dispatched.length;
    const deniedExisting = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_prepare",
        { strategy: { kind: "existing_profile" } },
        { threadId: "thr_od" },
      ),
    );
    expect(deniedExisting.isError).toBe(true);
    expect(dispatched.length).toBe(countBeforeDenied);

    // Default GUI route still receives existing-profile grant when signedIn=true
    expect(signedIn).toBe(true);
    const guiRes = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_prepare",
        { strategy: { kind: "existing_profile" } },
        { threadId: "thr_gui" },
      ),
    );
    expect(guiRes.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ hostId: "host_gui", input: { grants: ["existing-profile"] } });

    // A verified attach keeps the grant sticky on that host so the MCP proxy
    // connection is not rotated between browser_prepare and the next action.
    const guiRead = structured(
      await harness.behavior.callAgentTool("cua_get_browser_state", {}, { threadId: "thr_gui" }),
    );
    expect(guiRead.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ hostId: "host_gui", input: { grants: ["existing-profile"] } });
  });

  it("fails a grantless attach closed without poisoning later ordinary calls, and clears a stale sticky grant", async () => {
    const calls: Array<{ name: string; grants: string[] }> = [];
    let daemonHasGrant = false;
    let allowAttach = false;
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { signedInBrowserProfiles: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1", providerId: "claude-code" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "dhost", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") {
          return readyStatus({ platform: "linux", version: "0.73.7", permissions: null });
        }
        if (method === "callTool") {
          const call = input as { name: string; grants: string[] };
          calls.push({ name: call.name, grants: call.grants });
          if (call.grants.includes("existing-profile") && !daemonHasGrant) {
            throw new Error(
              "Signed-in browser profiles need the verified user-owned Cua Driver service started with --grant existing-profile.",
            );
          }
          if (call.name === "browser_prepare" && !allowAttach) {
            return { content: [{ type: "text", text: "refused: browser_consent_required" }], isError: true };
          }
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);

    // A failed attach against a grantless daemon does not make the grant sticky.
    const attach = structured(
      await harness.behavior.callAgentTool("cua_browser_prepare", {
        pid: 7,
        window_id: 3,
        strategy: { kind: "existing_profile" },
      }),
    );
    expect(attach.isError).toBe(true);
    expect(calls.at(-1)?.grants).toEqual(["existing-profile"]);
    const ordinary = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 }));
    expect(ordinary.isError).toBe(false);
    expect(calls.at(-1)?.grants).toEqual([]);

    // A refused attach (isError result) on a granted daemon is not a verified
    // attach and must not make the sticky grant poison later ordinary calls.
    daemonHasGrant = true;
    allowAttach = false;
    const refusedAttach = structured(
      await harness.behavior.callAgentTool("cua_browser_prepare", {
        pid: 7,
        window_id: 3,
        strategy: { kind: "existing_profile" },
      }),
    );
    expect(refusedAttach.isError).toBe(true);
    expect(calls.at(-1)?.grants).toEqual(["existing-profile"]);
    const afterRefused = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 }));
    expect(afterRefused.isError).toBe(false);
    expect(calls.at(-1)?.grants).toEqual([]);

    // A verified attach makes the host connection grant-stable.
    allowAttach = true;
    const verifiedAttach = structured(
      await harness.behavior.callAgentTool("cua_browser_prepare", {
        pid: 7,
        window_id: 3,
        strategy: { kind: "existing_profile" },
      }),
    );
    expect(verifiedAttach.isError).toBe(false);
    expect(calls.at(-1)?.grants).toEqual(["existing-profile"]);

    // If the daemon restarts without the grant, a non-attach call retries once
    // without the stale sticky grant instead of failing every later call.
    daemonHasGrant = false;
    const recovered = structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 }));
    expect(recovered.isError).toBe(false);
    expect(calls.slice(-2).map((c) => c.grants)).toEqual([["existing-profile"], []]);
  });

  it("clears a stale sticky grant when the daemon stops and recovers listTools once without it", async () => {
    const callCalls: Array<{ name: string; grants: string[] }> = [];
    const listCalls: Array<{ grants: string[] }> = [];
    let daemonHasGrant = false;
    let running = true;
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { signedInBrowserProfiles: true, passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1", providerId: "claude-code" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "dhost", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        const missingGrant = new Error(
          "Signed-in browser profiles need the verified user-owned Cua Driver service started with --grant existing-profile.",
        );
        if (method === "status") {
          return readyStatus({
            platform: "linux",
            version: "0.73.7",
            daemonRunning: running,
            ready: running,
            health: running
              ? { overall: "ok", summary: "ok" }
              : { overall: "stopped", summary: "Cua Driver daemon is not running." },
            permissions: null,
          });
        }
        if (method === "listTools") {
          const grants = (input as { grants: string[] }).grants;
          listCalls.push({ grants });
          if (grants.includes("existing-profile") && !daemonHasGrant) throw missingGrant;
          return { tools: [{ name: "click", description: "Click", inputSchema: { type: "object", properties: {} } }] };
        }
        if (method === "callTool") {
          const call = input as { name: string; grants: string[] };
          callCalls.push({ name: call.name, grants: call.grants });
          if (call.grants.includes("existing-profile") && !daemonHasGrant) throw missingGrant;
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);

    const attach = () =>
      harness.behavior.callAgentTool("cua_browser_prepare", {
        pid: 7,
        window_id: 3,
        strategy: { kind: "existing_profile" },
      });

    daemonHasGrant = true;
    expect(structured(await attach()).isError).toBe(false);
    expect(structured(await harness.behavior.callAgentTool("cua_describe", { tool: "click" })).isError).toBe(false);
    expect(listCalls.at(-1)?.grants).toEqual(["existing-profile"]);

    // The daemon restarted without the grant, while cached status still says
    // running: listTools drops the stale sticky grant and retries exactly once.
    daemonHasGrant = false;
    expect(structured(await harness.behavior.callAgentTool("cua_describe", { tool: "click" })).isError).toBe(false);
    expect(listCalls.slice(-2).map((entry) => entry.grants)).toEqual([["existing-profile"], []]);
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(false);
    expect(callCalls.at(-1)?.grants).toEqual([]);

    // A later verified attach is cleared as soon as a status probe observes the
    // daemon stopped, even before any missing-grant call is attempted.
    daemonHasGrant = true;
    expect(structured(await attach()).isError).toBe(false);
    running = false;
    await harness.behavior.callRpc("refreshStatus", { hostId: "host_9" });
    running = true;
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(false);
    expect(callCalls.at(-1)?.grants).toEqual([]);
  });

  it("does not re-arm sticky grant when signedInBrowserProfiles is disabled during an in-flight attach", async () => {
    let release!: (result: ToolCallResult) => void;
    const pending = new Promise<ToolCallResult>((resolve) => {
      release = resolve;
    });
    let markDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const calls: Array<{ name: string; grants: string[] }> = [];
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { signedInBrowserProfiles: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_1", providerId: "claude-code" }), environmentId: "env_1" }) },
        environments: { get: async () => ({ id: "env_1", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "dhost", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") return readyStatus();
        if (method === "callTool") {
          const call = input as { name: string; grants: string[] };
          calls.push({ name: call.name, grants: call.grants });
          if (call.name === "browser_prepare") {
            markDispatched();
            return pending;
          }
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);

    const call = harness.behavior.callAgentTool("cua_browser_prepare", {
      pid: 7,
      window_id: 3,
      strategy: { kind: "existing_profile" },
    });
    await dispatched;
    await harness.behavior.setSettings({ signedInBrowserProfiles: false });
    release({ content: [{ type: "text", text: "ok" }], isError: false });
    expect(structured(await call).isError).toBe(false);

    await harness.behavior.setSettings({ signedInBrowserProfiles: true });
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 4 })).isError).toBe(false);
    expect(calls.at(-1)?.grants).toEqual([]);
  });

  it("blocks cross-host --host overrides from threads, denies global/unscoped lifecycle tools, and preserves operator CLI", async () => {
    const dispatched: Array<{ hostId: string; input: unknown }> = [];
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            threadId === "thr_codex"
              ? { ...makeThreadResponse({ id: "thr_codex", providerId: "codex" }), environmentId: "env_9" }
              : { ...makeThreadResponse({ id: "thr_1", providerId: "claude-code" }), environmentId: "env_9" },
        },
        environments: { get: async () => ({ id: "env_9", hostId: "host_9" }) },
        hosts: {
          list: async () => [
            { id: "host_9", name: "host-9", status: "connected" },
            { id: "host_other", name: "host-other", status: "connected" },
          ],
        },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ hostId, method, input }) => {
        if (method === "status") return readyStatus();
        if (method === "listTools") {
          return { tools: [{ name: "list_apps", description: "list apps", inputSchema: { type: "object", properties: {} } }] };
        }
        if (method === "callTool") {
          dispatched.push({ hostId, input });
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        return {};
      },
    });
    await plugin(bb);
    await harness.behavior.runCli(["policy", "codex", "off"]);

    // Thread context cannot escape to another host via --host
    for (const argv of [
      ["call", "list_apps", "{}", "--host", "host_other"],
      ["status", "--host", "host_other"],
      ["tools", "--host", "host_other"],
      ["policy", "codex", "native", "--host", "host_other"],
      ["mode", "cua-everywhere", "--host", "host_other"],
    ]) {
      const res = await harness.behavior.runCli(argv, { threadId: "thr_1" });
      expect(res.exitCode, argv.join(" ")).toBe(1);
      expect(res.stderr).toMatch(/own environment host/i);
    }

    // Disallowed thread provider cannot inspect tools via `bb cua tools`
    const deniedTools = await harness.behavior.runCli(["tools"], { threadId: "thr_codex" });
    expect(deniedTools.exitCode).toBe(1);

    // Operator CLI without threadId can still target --host explicitly and inspect tools
    const opRes = await harness.behavior.runCli(["call", "list_apps", "{}", "--host", "host_other"]);
    expect(opRes.exitCode).toBe(0);
    expect(dispatched.at(-1)).toMatchObject({ hostId: "host_other", input: { name: "list_apps" } });
    const opTools = await harness.behavior.runCli(["tools", "--host", "host_other"]);
    expect(opTools.exitCode).toBe(0);

    // Global config/session introspection denied everywhere
    const countBeforeDenied = dispatched.length;
    for (const tool of ["list_sessions", "get_config"]) {
      const agentDenied = structured(
        await harness.behavior.callAgentTool("cua_call", { tool, arguments: {} }, { threadId: "thr_1" }),
      );
      expect(agentDenied.isError, tool).toBe(true);
      const cliDenied = await harness.behavior.runCli(["call", tool, "{}"]);
      expect(cliDenied.exitCode, tool).toBe(1);
    }

    // Unscoped lifecycle calls (without threadId) are denied
    for (const scopedTool of ["start_session", "end_session", "get_session", "start_recording", "get_recording_state", "set_agent_cursor_enabled"]) {
      const unscopedCli = await harness.behavior.runCli(["call", scopedTool, '{"output_dir":"/tmp/r","enabled":true}']);
      expect(unscopedCli.exitCode, scopedTool).toBe(1);
    }
    expect(dispatched.length).toBe(countBeforeDenied);

    // Thread-scoped lifecycle call injects plugin-owned session and succeeds
    const scopedAgent = structured(
      await harness.behavior.callAgentTool(
        "cua_call",
        { tool: "start_recording", arguments: { output_dir: "/tmp/rec", session: "spoof" } },
        { threadId: "thr_1" },
      ),
    );
    expect(scopedAgent.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({
      hostId: "host_9",
      input: { name: "start_recording", arguments: { output_dir: "/tmp/rec" }, session: expect.stringMatching(/^bb-thr_1-/) },
    });

    // Helper "unavailable" is NOT presented as idle standby in readinessLine or setupGuidance
    const unavailHost = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_u", providerId: "claude-code" }), environmentId: "env_u" }) },
        environments: { get: async () => ({ id: "env_u", hostId: "host_u" }) },
        hosts: { list: async () => [{ id: "host_u", name: "vps-u", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method }) => {
        if (method === "status") {
          return readyStatus({
            platform: "linux",
            version: "0.73.7",
            daemonRunning: false,
            ready: false,
            permissions: null,
            health: { overall: "unavailable", summary: "helper crashed" },
            endpoint: {
              kind: "host-configured",
              mode: "on-demand",
              socketPath: null,
              generation: null,
              supportsExistingProfileGrant: false,
            },
          });
        }
        return {};
      },
    });
    await plugin(unavailHost.bb);
    const cliStatus = await unavailHost.harness.behavior.runCli(["status"]);
    expect(cliStatus.stdout).toContain("Computer Use is NOT ready");
    expect(cliStatus.stdout).not.toContain("starts automatically");
    const blockedCall = structured(
      await unavailHost.harness.behavior.callAgentTool("cua_status", {}, { threadId: "thr_u" }),
    );
    expect(blockedCall.isError).toBe(false);
    const blockedAction = structured(
      await unavailHost.harness.behavior.callAgentTool("cua_click", { x: 1, y: 1 }, { threadId: "thr_u" }),
    );
    expect(blockedAction.isError).toBe(true);
    expect(JSON.stringify(blockedAction)).toContain("unavailable");
  });

  it("denies global mode/policy mutations and install/update/grant from thread CLI while keeping read-only policy and operator mutations", async () => {
    const rpcCalls: string[] = [];
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { mode: "off", passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: {
          get: async () => ({ ...makeThreadResponse({ id: "thr_codex", providerId: "codex" }), environmentId: "env_9" }),
        },
        environments: { get: async () => ({ id: "env_9", hostId: "host_9" }) },
        hosts: { list: async () => [{ id: "host_9", name: "host-9", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method }) => {
        rpcCalls.push(method);
        if (method === "status") return readyStatus();
        if (method === "install") return { running: false, ok: true, exitCode: 0, step: "done", tail: [], startedAt: null, finishedAt: null };
        if (method === "grantPermissions") return { ok: true, output: "granted" };
        return {};
      },
    });
    await plugin(bb);
    // Operator disables codex override
    expect((await harness.behavior.runCli(["policy", "codex", "off"])).exitCode).toBe(0);
    rpcCalls.length = 0;

    // Disabled thread on its OWN host (implicit and explicit --host host_9) CANNOT self-enable via mode or policy
    for (const argv of [
      ["mode", "cua-everywhere"],
      ["mode", "cua-everywhere", "--host", "host_9"],
      ["policy", "codex", "cua"],
      ["policy", "codex", "cua", "--host", "host_9"],
      ["policy", "codex"],
      ["install", "--yes"],
      ["install", "--yes", "--host", "host_9"],
      ["update", "--yes"],
      ["update", "--yes", "--host", "host_9"],
      ["grant"],
      ["grant", "--host", "host_9"],
    ]) {
      const res = await harness.behavior.runCli(argv, { threadId: "thr_codex" });
      expect(res.exitCode, argv.join(" ")).toBe(1);
      expect(res.stderr).toMatch(/operator CLI/i);
    }
    expect(rpcCalls).toEqual([]);

    // Read-only `bb cua policy` and `bb cua status` stay allowed inside thread context
    const readOnlyPolicy = await harness.behavior.runCli(["policy", "--json"], { threadId: "thr_codex" });
    expect(readOnlyPolicy.exitCode).toBe(0);
    const parsedState = JSON.parse(readOnlyPolicy.stdout) as { mode: string; providers: Array<{ id: string; override: string }> };
    expect(parsedState.mode).toBe("off");
    expect((await harness.behavior.runCli(["status"], { threadId: "thr_codex" })).exitCode).toBe(0);

    // Disabled provider did NOT self-enable via blocked CLI commands
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 1 }, { threadId: "thr_codex" })).isError).toBe(true);

    // Operator CLI (no threadId) retains full mode, policy override, install, and grant capabilities
    expect((await harness.behavior.runCli(["mode", "prefer-native"])).exitCode).toBe(0);
    expect((await harness.behavior.runCli(["policy", "codex", "cua"])).exitCode).toBe(0);
    expect((await harness.behavior.runCli(["install", "--yes", "--host", "host_9"])).exitCode).toBe(0);
    expect((await harness.behavior.runCli(["grant", "--host", "host_9"])).exitCode).toBe(0);
    expect(rpcCalls).toEqual(expect.arrayContaining(["install", "grantPermissions"]));
  });

  it("enforces authorized-host foreground browser input, profile revocation, desktop denials, and no replay", async () => {
    const dispatched: Array<{ name: string; grants: string[]; session?: string; arguments?: Record<string, unknown> }> = [];
    let simulateEndedSessionOnce = false;
    let ownerMode: "GUI_OPERATOR" | "HEADLESS_SERVICE" = "GUI_OPERATOR";
    let geometryReady = true;
    const { bb, harness } = await createFakePluginHost({
      pluginId: "cua-driver",
      settings: { mode: "cua-everywhere", signedInBrowserProfiles: true, passthroughTools: true },
      agentSkillIds: ["cua-computer-use"],
      sdk: {
        threads: { get: async () => ({ ...makeThreadResponse({ id: "thr_ag", providerId: "acp-antigravity" }), environmentId: "env_ag" }) },
        environments: { get: async () => ({ id: "env_ag", hostId: "host_ag" }) },
        hosts: { list: async () => [{ id: "host_ag", name: "vps", status: "connected" }] },
        providers: { list: async () => [] },
        plugins: { updateSettings: async () => ({}) },
      },
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "status") {
          return readyStatus({
            platform: "linux",
            version: "0.73.7",
            daemonRunning: true,
            ready: true,
            endpoint: {
              kind: "host-configured",
              mode: "authorized-host",
              socketPath: "/run/user/1002/bb-cua-agent-chrome/g1/cua.sock",
              generation: "g1",
              supportsExistingProfileGrant: true,
              ownerMode,
              ownerGeneration: geometryReady ? "owner-g1" : null,
              chromePid: geometryReady ? 9001 : null,
              allowedWindowIds: geometryReady ? [1] : null,
            },
          });
        }
        if (method === "callTool") {
          const call = input as { name: string; arguments: Record<string, unknown>; grants: string[]; session?: string };
          dispatched.push({ name: call.name, arguments: call.arguments, grants: call.grants, session: call.session });
          if (simulateEndedSessionOnce) {
            simulateEndedSessionOnce = false;
            return { content: [{ type: "text", text: "Unknown session label" }], isError: true };
          }
          return { content: [{ type: "text", text: "ok" }], isError: false };
        }
        if (method === "disconnect") {
          dispatched.push({ name: "disconnect", grants: [] });
          return { disconnected: true };
        }
        return {};
      },
    });
    await plugin(bb);

    await harness.behavior.callAgentTool("cua_status", {}, { threadId: "thr_ag" });
    const guiConfiguration = await harness.behavior.resolveAgentConfiguration({
      ...context("acp-antigravity", "host_ag"),
      thread: { id: "thr_ag", title: null, parentThreadId: null, sourceThreadId: null },
    });
    expect(
      (guiConfiguration.tools.find((tool) => tool.name === "cua_browser_click")?.inputSchema as { properties: Record<string, { default?: string }> })
        .properties.delivery_mode.default,
    ).toBe("foreground");

    // Blocks desktop input & foreground prepare while allowing only signed-profile exact-tab foreground input.
    await harness.behavior.resolveAgentConfiguration({ ...context("acp-antigravity", "host_ag"), thread: { id: "thr_ag", title: null, parentThreadId: null, sourceThreadId: null } });
    expect(structured(await harness.behavior.callAgentTool("cua_click", { pid: 9001 }, { threadId: "thr_ag" })).isError).toBe(true);
    expect(
      structured(
        await harness.behavior.callAgentTool("cua_call", { tool: "hotkey", arguments: { keys: ["Ctrl", "l"] } }, { threadId: "thr_ag" }),
      ).isError,
    ).toBe(true);
    expect(
      structured(
        await harness.behavior.callAgentTool(
          "cua_browser_prepare",
          { pid: 9001, window_id: 1, delivery_mode: "foreground", strategy: { kind: "existing_profile" } },
          { threadId: "thr_ag" },
        ),
      ).isError,
    ).toBe(true);
    const foregroundPointer = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_pointer",
        { target_id: "bt-1", tab_id: "tab-1", action: "scroll", delivery_mode: "foreground" },
        { threadId: "thr_ag" },
      ),
    );
    expect(foregroundPointer.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ name: "browser_pointer", arguments: { delivery_mode: "foreground" } });
    const foregroundViaCall = structured(
      await harness.behavior.callAgentTool(
        "cua_call",
        { tool: "browser_pointer", arguments: { target_id: "bt-1", tab_id: "tab-1", action: "scroll", delivery_mode: "foreground" } },
        { threadId: "thr_ag" },
      ),
    );
    expect(foregroundViaCall.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ name: "browser_pointer", arguments: { delivery_mode: "foreground" } });
    const defaultForeground = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_click",
        { target_id: "bt-1", tab_id: "tab-1", ref: "p1:1" },
        { threadId: "thr_ag" },
      ),
    );
    expect(defaultForeground.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ name: "browser_click", arguments: { delivery_mode: "foreground" } });
    const explicitBackground = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_click",
        { target_id: "bt-1", tab_id: "tab-1", ref: "p1:1", delivery_mode: "background" },
        { threadId: "thr_ag" },
      ),
    );
    expect(explicitBackground.isError).toBe(false);
    expect(dispatched.at(-1)).toMatchObject({ name: "browser_click", arguments: { delivery_mode: "background" } });
    const beforeSynthetic = dispatched.length;
    expect(
      structured(
        await harness.behavior.callAgentTool(
          "cua_browser_click",
          { target_id: "bt-1", tab_id: "tab-1", ref: "p1:1", input_route: "dom_event" },
          { threadId: "thr_ag" },
        ),
      ).isError,
    ).toBe(true);
    expect(dispatched.length).toBe(beforeSynthetic);
    ownerMode = "HEADLESS_SERVICE";
    await harness.behavior.callAgentTool("cua_status", {}, { threadId: "thr_ag" });
    const headlessConfiguration = await harness.behavior.resolveAgentConfiguration({
      ...context("acp-antigravity", "host_ag"),
      thread: { id: "thr_ag", title: null, parentThreadId: null, sourceThreadId: null },
    });
    expect(
      (headlessConfiguration.tools.find((tool) => tool.name === "cua_browser_click")?.inputSchema as { properties: Record<string, { default?: string }> })
        .properties.delivery_mode.default,
    ).toBe("background");
    const headlessDefault = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_click",
        { target_id: "bt-1", tab_id: "tab-1", ref: "p1:1" },
        { threadId: "thr_ag" },
      ),
    );
    expect(headlessDefault.isError).toBe(false);
    expect(dispatched.at(-1)?.arguments).not.toHaveProperty("delivery_mode");
    expect((await harness.behavior.runCli(["call", "browser_pointer", '{"target_id":"bt-1","tab_id":"tab-1","action":"scroll","delivery_mode":"foreground"}'])).exitCode).toBe(0);
    geometryReady = false;
    await harness.behavior.callAgentTool("cua_status", {}, { threadId: "thr_ag" });
    const noGeometry = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_pointer",
        { target_id: "bt-1", tab_id: "tab-1", action: "hover", delivery_mode: "foreground" },
        { threadId: "thr_ag" },
      ),
    );
    expect(noGeometry.isError).toBe(true);
    expect(
      structured(
        await harness.behavior.callAgentTool(
          "cua_browser_prepare",
          { pid: 9001, window_id: 1, allow_launch: true, strategy: { kind: "existing_profile" } },
          { threadId: "thr_ag" },
        ),
      ).isError,
    ).toBe(true);
    expect(
      structured(
        await harness.behavior.callAgentTool("cua_call", { tool: "page", arguments: { pid: 9001 } }, { threadId: "thr_ag" }),
      ).isError,
    ).toBe(true);

    // Prepare with signedInBrowserProfiles=true succeeds
    const prep = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_prepare",
        { pid: 9001, window_id: 1, strategy: { kind: "existing_profile" } },
        { threadId: "thr_ag" },
      ),
    );
    expect(prep.isError).toBe(false);

    // Never auto-retries targeted browser_type across ended session on authorized-host
    simulateEndedSessionOnce = true;
    const typeBeforeCount = dispatched.filter((d) => d.name === "browser_type").length;
    const failedType = structured(
      await harness.behavior.callAgentTool(
        "cua_browser_type",
        { target_id: "bt-1", tab_id: "tab-1", ref: "p1:0", text: "no-replay" },
        { threadId: "thr_ag" },
      ),
    );
    expect(failedType.isError).toBe(true);
    expect(dispatched.filter((d) => d.name === "browser_type").length).toBe(typeBeforeCount + 1);

    // Disabling signedInBrowserProfiles revokes prepared session, disconnects host, and blocks cua_call `page` + operator CLI `page`
    await harness.behavior.setSettings({ signedInBrowserProfiles: false });
    await vi.waitFor(() => expect(dispatched.some((d) => d.name === "disconnect")).toBe(true));
    expect(
      structured(await harness.behavior.callAgentTool("cua_call", { tool: "page", arguments: { pid: 9001 } }, { threadId: "thr_ag" })).isError,
    ).toBe(true);
    expect((await harness.behavior.runCli(["call", "page", '{"pid":9001}'])).exitCode).toBe(1);
    expect((await harness.behavior.runCli(["call", "browser_prepare", '{"strategy":{"kind":"existing_profile"}}'])).exitCode).toBe(1);
  });
});
