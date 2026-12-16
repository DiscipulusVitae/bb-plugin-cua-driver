import { describe, expect, it } from "vitest";
import {
  CATALOG,
  CATALOG_BY_NAME,
  TARGETED_BROWSER_TOOLS,
  UPSTREAM_TOOL_POLICY,
  advertisedSchema,
  classifyUpstreamTool,
  checkAuthorizedHostToolRestriction,
  preferredAuthorizedHostDeliveryMode,
  withDeliveryModeDefault,
  overridableSchema,
  sanitizeProviderSchema,
  schemaAcceptsSession,
  toolNamesForGroups,
  upstreamSchemaAcceptsSession,
} from "./catalog.js";
import { UPSTREAM_DRIVER_VERSION, UPSTREAM_SCHEMAS } from "./upstream-schemas.generated.js";

function propertyNames(schema: Record<string, unknown>): string[] {
  const properties = schema.properties;
  return typeof properties === "object" && properties !== null ? Object.keys(properties).sort() : [];
}

describe("catalog", () => {
  it("enforces the authorized-host browser boundary across discovery and typed tool policy", () => {
    expect(TARGETED_BROWSER_TOOLS.has("browser_motion_policy")).toBe(true);
    expect(checkAuthorizedHostToolRestriction("browser_pointer", { delivery_mode: "foreground" })).toMatch(/Delivery mode/);
    expect(
      checkAuthorizedHostToolRestriction("browser_pointer", { delivery_mode: "foreground" }, { allowForegroundBrowserInput: true }),
    ).toBeNull();
    expect(
      checkAuthorizedHostToolRestriction("browser_click", { delivery_mode: "foreground", input_route: "dom_event" }, { allowForegroundBrowserInput: true }),
    ).toMatch(/synthetic/);
    expect(
      checkAuthorizedHostToolRestriction("browser_pointer", { delivery_mode: "foreground", input_route: "dom_event" }, { allowForegroundBrowserInput: true }),
    ).toMatch(/synthetic/);
    expect(checkAuthorizedHostToolRestriction("browser_prepare", { delivery_mode: "foreground" }, { allowForegroundBrowserInput: true })).toMatch(
      /Delivery mode/,
    );
    expect(checkAuthorizedHostToolRestriction("get_window_state", { delivery_mode: "foreground" }, { allowForegroundBrowserInput: true })).toMatch(
      /Desktop input, capture/,
    );
    expect(checkAuthorizedHostToolRestriction("get_window_state", {})).toMatch(/Desktop input, capture/);
    expect(checkAuthorizedHostToolRestriction("page", {})).toMatch(/Legacy "page" tool is blocked/);
    expect(checkAuthorizedHostToolRestriction("browser_prepare", {})).toMatch(/exact canonical Chrome.*pid and window_id/);
    expect(checkAuthorizedHostToolRestriction("get_browser_state", {})).toMatch(/exact canonical Chrome.*pid and window_id/);
    expect(checkAuthorizedHostToolRestriction("get_browser_state", { target_id: "target-1" })).toBeNull();
    expect(
      checkAuthorizedHostToolRestriction("browser_prepare", {
        pid: 1,
        window_id: 1,
        strategy: { kind: "existing_profile" },
        allow_launch: true,
      }),
    ).toMatch(/Isolated browser launch/);
    expect(
      checkAuthorizedHostToolRestriction("browser_prepare", {
        pid: 1,
        window_id: 1,
        strategy: { kind: "existing_profile", fallback: "isolated_new" },
      }),
    ).toMatch(/Only strategy/);
    expect(
      checkAuthorizedHostToolRestriction("browser_prepare", { pid: 1, window_id: 1, strategy: { kind: "existing_profile" } }),
    ).toBeNull();
  });

  it("prefers foreground only for GUI operator with the signed-profile grant and exact verified geometry", () => {
    expect(preferredAuthorizedHostDeliveryMode("browser_click", "GUI_OPERATOR", true, true)).toBe("foreground");
    expect(preferredAuthorizedHostDeliveryMode("browser_pointer", "GUI_OPERATOR", true, true)).toBe("foreground");
    expect(preferredAuthorizedHostDeliveryMode("browser_click", "GUI_OPERATOR", true, false)).toBeNull();
    expect(preferredAuthorizedHostDeliveryMode("browser_click", "HEADLESS_SERVICE", true, true)).toBeNull();
    expect(preferredAuthorizedHostDeliveryMode("browser_click", "GUI_OPERATOR", false, true)).toBeNull();
    expect(preferredAuthorizedHostDeliveryMode("browser_type", "GUI_OPERATOR", true, true)).toBeNull();
    expect(withDeliveryModeDefault(UPSTREAM_SCHEMAS.browser_click!, "foreground").properties).toMatchObject({
      delivery_mode: expect.objectContaining({ default: "foreground" }),
    });
    expect(withDeliveryModeDefault(UPSTREAM_SCHEMAS.browser_click!, "background").properties).toMatchObject({
      delivery_mode: expect.objectContaining({ default: "background" }),
    });
  });

  it("advertises Cua Driver's own schema for every upstream tool, without the plugin-owned session", () => {
    for (const entry of CATALOG) {
      if (entry.upstream === null) continue;
      const upstream = UPSTREAM_SCHEMAS[entry.upstream];
      expect(upstream, entry.name).toBeDefined();
      expect(propertyNames(entry.inputSchema), entry.name).toEqual(
        propertyNames(upstream!).filter((name) => name !== "session"),
      );
      expect((entry.inputSchema.required as string[] | undefined) ?? [], entry.name).not.toContain("session");
      expect(entry.inputSchema.type, entry.name).toBe("object");
      expect(entry.parameters, entry.name).toBeNull();
    }
  });

  it("keeps the rest of a required list when the upstream tool also requires session", () => {
    expect(UPSTREAM_SCHEMAS.browser_download?.required).toContain("session");
    const download = CATALOG_BY_NAME.get("cua_browser_download");
    expect(download?.inputSchema.required).toEqual(
      expect.arrayContaining(["target_id", "tab_id", "ref", "destination_root"]),
    );
    expect(download?.inputSchema.required).not.toContain("session");
  });

  it("validates only the plugin's own meta tools", () => {
    for (const name of ["cua_call", "cua_describe", "cua_status"]) {
      const entry = CATALOG_BY_NAME.get(name);
      expect(entry?.parameters, name).not.toBeNull();
      expect(entry?.inputSchema.type, name).toBe("object");
    }
  });

  it("uses unique cua_-prefixed names and upstream names without the prefix", () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    for (const entry of CATALOG) {
      expect(entry.name.startsWith("cua_")).toBe(true);
      if (entry.upstream !== null) expect(entry.name).toBe(`cua_${entry.upstream}`);
      expect(entry.labels.pending.length).toBeLessThanOrEqual(80);
      expect(entry.labels.completed.length).toBeLessThanOrEqual(80);
    }
  });

  it("keeps desktop tools in every group selection", () => {
    expect(toolNamesForGroups(new Set(["desktop"]))).toContain("cua_click");
    expect(toolNamesForGroups(new Set(["desktop"]))).toContain("cua_get_accessibility_tree");
    expect(toolNamesForGroups(new Set(["desktop"]))).not.toContain("cua_browser_click");
    expect(toolNamesForGroups(new Set(["browser"]))).toEqual(
      expect.arrayContaining(["cua_browser_download", "cua_browser_set_input_files", "cua_browser_select", "cua_browser_motion_policy"]),
    );
    expect(toolNamesForGroups(new Set(["desktop", "meta"]))).toContain("cua_call");
  });

  it("covers all 0.73.7 upstream schemas 1:1 in UPSTREAM_TOOL_POLICY and blocks privileged/unsafe tools", () => {
    expect(UPSTREAM_DRIVER_VERSION).toBe("0.73.7");
    expect(Object.keys(UPSTREAM_TOOL_POLICY).sort()).toEqual(Object.keys(UPSTREAM_SCHEMAS).sort());
    for (const denied of [
      "install_extension",
      "run_script",
      "run_steps",
      "parallel_mouse_drag",
      "set_config",
      "kill_app",
      "install_ffmpeg",
      "replay_trajectory",
      "list_sessions",
      "get_config",
    ]) {
      expect(classifyUpstreamTool(denied)?.group, denied).toBe("denied");
      expect(CATALOG_BY_NAME.has(`cua_${denied}`), denied).toBe(false);
    }
    expect(classifyUpstreamTool("page")?.group).toBe("browser");
    expect(classifyUpstreamTool("unknown_unlisted_tool")).toBeNull();
  });

  it("validates every advertised and bundled 0.73.7 schema for Gemini compatibility and session removal", () => {
    function assertGeminiSafe(value: unknown, trail: string): void {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach((child, index) => assertGeminiSafe(child, `${trail}[${index}]`));
        return;
      }
      const record = value as Record<string, unknown>;
      expect(record.$ref, `${trail}.$ref`).toBeUndefined();
      expect(record.$dynamicRef, `${trail}.$dynamicRef`).toBeUndefined();
      if ("enum" in record) {
        expect(Array.isArray(record.enum), `${trail}.enum`).toBe(true);
        const members = record.enum as unknown[];
        expect(members.length, `${trail}.enum`).toBeGreaterThan(0);
        for (const member of members) {
          expect(typeof member, `${trail}.enum`).toBe("string");
          expect((member as string).trim().length, `${trail}.enum`).toBeGreaterThan(0);
        }
      }
      for (const [key, child] of Object.entries(record)) {
        assertGeminiSafe(child, `${trail}.${key}`);
      }
    }

    for (const entry of CATALOG) {
      assertGeminiSafe(entry.inputSchema, entry.name);
      expect(new TextEncoder().encode(JSON.stringify(entry.inputSchema)).byteLength, entry.name).toBeLessThanOrEqual(
        128 * 1024,
      );
    }
    for (const [name, raw] of Object.entries(UPSTREAM_SCHEMAS)) {
      const sanitized = advertisedSchema(raw);
      assertGeminiSafe(sanitized, name);
      expect(Object.keys((sanitized.properties as Record<string, unknown>) ?? {})).not.toContain("session");
    }
  });

  it("falls back to the bundled schema for a live one bb would refuse as an override", () => {
    const plain = { type: "object", properties: { pid: { type: "integer" }, session: { type: "string" } }, required: ["pid", "session"] };
    expect(overridableSchema(plain)).toEqual({ type: "object", properties: { pid: { type: "integer" } }, required: ["pid"] });

    const recursive = { type: "object", properties: { node: { $ref: "#" } } };
    expect(overridableSchema(recursive)).toBeNull();

    const huge = { type: "object", properties: { pid: { type: "integer", description: "x".repeat(130 * 1024) } } };
    expect(overridableSchema(huge)).toBeNull();
  });

  it("normalizes schemas recursively for Gemini provider compatibility", () => {
    // 1. Non-string enum member (e.g. boolean [true]) is dropped; empty enum is omitted
    const booleanEnumSchema = {
      type: "object",
      properties: {
        element: {
          type: "object",
          properties: {
            exists: {
              type: "boolean",
              description: "Assert element exists",
              enum: [true],
            },
          },
        },
      },
    };
    const sanitizedBoolean = sanitizeProviderSchema(booleanEnumSchema) as Record<string, unknown>;
    const existsProp = ((sanitizedBoolean.properties as Record<string, unknown>).element as Record<string, unknown>)
      .properties as Record<string, Record<string, unknown>>;
    expect(existsProp.exists.type).toBe("boolean");
    expect(existsProp.exists.enum).toBeUndefined();

    // 2. Empty string / whitespace-only enum members are dropped while valid strings are kept
    const mixedEnumSchema = {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["", "fast", "  ", "slow"],
        },
      },
    };
    const sanitizedMixed = sanitizeProviderSchema(mixedEnumSchema) as Record<string, unknown>;
    const modeProp = (sanitizedMixed.properties as Record<string, Record<string, unknown>>).mode;
    expect(modeProp.enum).toEqual(["fast", "slow"]);

    // 3. Enum containing only empty/invalid strings is omitted
    const emptyStringEnumSchema = {
      type: "object",
      properties: {
        flag: {
          type: "string",
          enum: ["", "  "],
        },
      },
    };
    const sanitizedEmpty = sanitizeProviderSchema(emptyStringEnumSchema) as Record<string, unknown>;
    const flagProp = (sanitizedEmpty.properties as Record<string, Record<string, unknown>>).flag;
    expect(flagProp.enum).toBeUndefined();

    // 4. Standard valid string enum is preserved
    const validStringEnumSchema = {
      type: "object",
      properties: {
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
        },
      },
    };
    const sanitizedValid = sanitizeProviderSchema(validStringEnumSchema) as Record<string, unknown>;
    const buttonProp = (sanitizedValid.properties as Record<string, Record<string, unknown>>).button;
    expect(buttonProp.enum).toEqual(["left", "right", "middle"]);
  });

  it("ensures cua_verify_state advertised schema has no invalid enum on exists", () => {
    // 0.73.7 upstream schema keeps exists as boolean; advertised catalog schema remains Gemini-safe
    const rawVerifyState = UPSTREAM_SCHEMAS.verify_state as Record<string, any>;
    const rawExists = rawVerifyState?.properties?.expect?.items?.properties?.element?.properties?.exists;
    expect(rawExists?.type).toBe("boolean");

    // Advertised catalog schema has invalid boolean enum stripped for provider safety
    const catalogVerifyState = CATALOG_BY_NAME.get("cua_verify_state");
    expect(catalogVerifyState).toBeDefined();
    const advertisedExists = (catalogVerifyState?.inputSchema as any)?.properties?.expect?.items?.properties?.element?.properties?.exists;
    expect(advertisedExists?.type).toBe("boolean");
    expect(advertisedExists?.enum).toBeUndefined();
  });

  it("sanitizes live schema overrides with invalid enums through overridableSchema", () => {
    const liveBadSchema = {
      type: "object",
      properties: {
        session: { type: "string" },
        expect: {
          type: "array",
          items: {
            type: "object",
            properties: {
              element: {
                type: "object",
                properties: {
                  exists: {
                    type: "boolean",
                    enum: [true],
                  },
                },
              },
            },
          },
        },
      },
      required: ["session", "expect"],
    };

    const sanitized = overridableSchema(liveBadSchema) as any;
    expect(sanitized).not.toBeNull();
    expect(sanitized.properties.session).toBeUndefined();
    expect(sanitized.required).toEqual(["expect"]);
    expect(sanitized.properties.expect.items.properties.element.properties.exists.enum).toBeUndefined();
    expect(sanitized.properties.expect.items.properties.element.properties.exists.type).toBe("boolean");
  });

  it("enforces requiresScopedSession against verified 0.73.7 schemas and denies global session/config introspection", () => {
    expect(classifyUpstreamTool("list_sessions")?.group).toBe("denied");
    expect(classifyUpstreamTool("get_config")?.group).toBe("denied");
    expect(upstreamSchemaAcceptsSession("list_sessions")).toBe(false);
    expect(upstreamSchemaAcceptsSession("unknown_tool")).toBe(false);
    expect(schemaAcceptsSession(undefined)).toBe(false);
    expect(schemaAcceptsSession({ type: "object", properties: { target: { type: "string" } } })).toBe(false);

    for (const [name, policy] of Object.entries(UPSTREAM_TOOL_POLICY)) {
      if (policy.requiresScopedSession) {
        expect(upstreamSchemaAcceptsSession(name), `${name} must declare session in 0.73.7 schema`).toBe(true);
      }
    }
  });
});
