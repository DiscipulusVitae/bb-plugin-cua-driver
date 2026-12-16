---
name: cua-computer-use
description: Drive native desktop apps and browser windows on the thread's machine through the cua_* tools (Cua Driver). Use when the user asks to operate, automate, test, or inspect a real GUI application, or when a task's outcome lives in a window rather than in files or a shell.
---

# Computer use with Cua Driver

The `cua_*` tools run on the machine that owns this thread's environment.
They act in the background by default: no focus steal, no cursor hijack, except
for the scoped VPS `GUI_OPERATOR` preferred-foreground lane in **Route and host
preflight**.
This skill is condensed from the upstream Cua Driver skill pack (MIT, Cua AI,
Inc.); tool names here carry the `cua_` prefix.

## Route and host preflight

Choose by the actual execution host and registered route, never permission mode. A sandbox-local
shell, missing local CDP, or `UNAVAILABLE` describes only that executor namespace; it is not VPS
outage evidence. Honor approval gates, do not change permissions to open a route, and verify action
postconditions. Existing standing authorization still lets an agent select a supported route and
delivery mode without extra approval ceremony.

- **General GUI work:** BB `cua_*` bridge tools and native provider `mcp__cua_driver__*` are
  separate routes. Bind the exact authorized app/window target. Prefer background except where
  the scoped validated VPS `GUI_OPERATOR` lane below prefers foreground under standing
  authorization; otherwise foreground is allowed only when that route supports it and existing
  escalation rules and user authorization permit it. `dom_event` is synthetic and cannot prove
  trusted input. A refusal is an ordinary result, not success; report the actual refusal and
  practical supported alternatives without bypassing gates.
- **Validated VPS Chrome (agent) existing-profile lane only:** use the authorized BB VPS
  host-terminal route for `agent-chrome-operator --status --json`; require exit 0 with
  `HEADLESS_SERVICE` or `GUI_OPERATOR`, then require a current `authorized-host` ready endpoint
  and exact target. Check `cua_status` and `cua_list_windows`; re-attest owner PID, exact window ID,
  generation, and fresh WinRects geometry, and stop on missing/ambiguous identity or refusal.
  Attach an existing profile in the background (no launch) with
  `cua_browser_prepare({pid,window_id,strategy:{kind:'existing_profile'},delivery_mode:'background',allow_launch:false})`
  and bind the exact authorized tab from that selected window. After owner handoff or session
  expiry, attach/bind again with fresh state.
- **Delivery mode for supported browser input:** mode selection applies only to `browser_click`
  and `browser_pointer` on that existing-profile `authorized-host` lane with the exact selected
  tab and fresh owner/WinRects gates. With Signed-in browser profiles enabled, `GUI_OPERATOR`
  prefers `delivery_mode: "foreground"` (trusted input) under standing authorization;
  `HEADLESS_SERVICE` keeps `background` as the default and supports explicit `foreground` when
  the target is verified (live-confirmed on VPS against an owned fixture: default background click
  returned pre-dispatch `browser_input_trust_unavailable` with no effect, then explicit foreground
  click and pointer hover produced trusted readbacks with zero unintended clicks). Other actions, modes,
  and hosts keep their existing supported behavior; foreground is not implied everywhere, and no
  blanket ban is added.
- **Verified GNOME 50 native Wayland limit:** live-confirmed on GNOME Shell 50.1, cua-driver
  0.73.7 reports the Wayland backend skipped and rootless Xwayland exposes no native Wayland windows
  to `cua_list_windows`. The bundled WinRects helper (`winrects@cua`) supports GNOME Shell 45–49
  and explicitly refuses to load on 50+ for session safety (also true in upstream 0.76.3; upstream
  issue trycua/cua#3985), so keep it disabled and do not expect a logout/relogin to enable it.
  Native Wayland capture/foreground input and driver-launched isolated browser binding stay
  unavailable on such hosts. An app explicitly forced to XWayland (`GDK_BACKEND=x11` or
  `--ozone-platform=x11`) can still be enumerated and driven through X11/AT-SPI, with the same
  background pointer limits and foreground verification rules as other hosts.
- **Refusals and replay:** a structured pre-dispatch refusal such as
  `browser_input_trust_unavailable` proves no input was dispatched. Choosing explicit `foreground`
  after such a refusal is a deliberate supported selection, not automatic fallback or replay;
  `dom_event` remains synthetic and is not a trusted-input substitute. An ambiguous or unknown
  outcome is never replayed; stop and report the actual state.
- `chrome_devtools` is persistent Chrome tab transport, not native CUA. Use exact authorized
  targets. For smoke tests, use the existing `new_page` / `close_page` tools and create or close
  only owned fixtures; ordinary browser tasks follow the `agent-browser` skill. Normal whole-window X
  is a Developer action supervised by
  the operator, not an agent close command.

See the [agent-browser VPS owner-status contract](https://github.com/DiscipulusVitae/agent-wrappers/blob/main/src/agent_wrappers/skills/agent-browser/SKILL.md#required-vps-owner-status-preflight) and [VPS runbook PR #75](https://github.com/DiscipulusVitae/vps/pull/75), reviewed at HEAD `d8110b8cba5d2a24c48f6000aec1a112b63b3ea1`.

## Pick the narrowest route first

1. Non-GUI outcome (file move, data export, build) → use your shell, files,
   or an API. Do not imitate a user for something a command can do.
2. Typed outcome → `cua_set_window_frame`, `cua_invoke_menu`, browser tools,
   clipboard tools. Verify in the same domain.
3. Background accessibility action → `cua_click`, `cua_type_text`,
   `cua_set_value`, `cua_press_key` with an `element_token`.
4. Background pixel action → same tools with window-local `x`, `y` taken from
   the screenshot you already have.
5. Foreground delivery → `delivery_mode: "foreground"`, only after a refusal
   or a confirmed no-op, and only if the user accepts visible control.
   Scoped exception: the validated VPS `GUI_OPERATOR` existing-profile
   `authorized-host` lane, with Signed-in browser profiles enabled and its exact
   selected-tab/target/owner/geometry gates, prefers foreground for
   `browser_click`/`browser_pointer` under standing authorization without prior
   refusal/no-op or extra per-action consent (see Route and host preflight).
6. Desktop scope → `cua_get_desktop_state` plus `scope: "desktop"` as a last
   resort for screen-absolute work.

## The invariant: snapshot before, verify after

- Before any element action call `cua_get_window_state({pid, window_id})`.
  It returns the accessibility tree with `element_token`s and a screenshot.
  Tokens die on the next snapshot; never reuse one across snapshots.
- After the action call `cua_verify_state` with a bounded predicate, or take
  a fresh snapshot and read it. `unknown` never means success.
- Read the action result: `effect` is `confirmed`, `partial`, `unverifiable`,
  `suspected_noop`, or `refused`. `escalation.recommended` tells you the next
  rung (`pixel`, `foreground`, `page`). Escalate on a real signal only.

## Canonical loop

```
cua_list_apps                                  # find pid (or cua_launch_app)
cua_list_windows {pid}                         # pick window_id by title / z_index
cua_get_window_state {pid, window_id}          # tree + screenshot
cua_click {pid, element_token}                 # act by token
cua_verify_state {pid, window_id, expect:[{element:{selector:{label_contains:"Saved"},exists:true}}]}
```

Pass `pid` on keyboard tools (`cua_press_key`, `cua_hotkey`,
`cua_type_text`) so input reaches that process without changing focus.

## Browser windows (Chrome, Edge, Electron)

Bind the native window once with `cua_get_browser_state({pid, window_id})`,
then act through `cua_browser_click`, `cua_browser_type`,
`cua_browser_navigate`, and `cua_browser_pointer` using the returned
`target_id`, `tab_id`, and `ref`. Refs expire on the next snapshot; take them
from `refs` in a `snapshot_format: "semantic_v2"` read, narrowed with `query`.

- A Chrome or Edge window people use daily is a signed-in profile. Attaching
  needs `cua_browser_prepare({pid, window_id, strategy: {kind:
  "existing_profile"}})` and the **Signed-in browser profiles** setting; if the
  tool says the setting is off, ask the user instead of working around it.
- On macOS, background clicks need `input_route: "dom_event"`; the default
  trusted route is refused unless the window may come to the front.
- `cua_browser_download` saves into an existing absolute directory the user
  approved (`destination_root`); confirm the folder before downloading.
- Refusals come back as ordinary results reading `refused (<code>)` with a
  `next_action`; read them, they are not successes. If the driver refuses,
  say so instead of retrying the same call.

## Readiness and errors

- `cua_status` reports install, version, service, and macOS permissions for
  this thread's machine. Run it once when a tool reports the driver is not
  installed or refuses with `permission_required`.
- `No cached AX state` or `stale_element_token`: re-snapshot, then act.
- `ambiguous_window_target`: pass an explicit `window_id`.
- `AXPress returned -25204` right after launching an app: the app is still
  busy; re-snapshot and retry once.
- Sessions are managed for you: every call in this thread shares one Cua
  session, renewed automatically if the driver ended it.
- Long tail tools (recording, cursor themes, sessions, `page`) are reachable
  through `cua_call {tool, arguments}`; read the schema with `cua_describe`.

## Things to avoid

- Do not launch apps or run destructive GUI steps (delete, send, submit,
  close unsaved work) without explicit user intent for that step.
- Do not compute pixel coordinates from the tree; take them from the image.
- Use foreground delivery only where Route and host preflight permits it. In
  particular, the scoped VPS `GUI_OPERATOR` existing-profile `authorized-host`
  lane with Signed-in browser profiles enabled prefers it for
  `browser_click`/`browser_pointer` under standing authorization; elsewhere do
  not use it to "just make it work" because it steals focus from the user.
- Do not replace verified Cua actions with shell scripts that poke the UI.
