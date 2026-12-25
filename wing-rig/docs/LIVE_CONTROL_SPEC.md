# WING Rig Visualizer — Live Console Control & LAN Bridge Architecture

> **Status:** Design finalized · **Phase 1, Phase 2 & Phase 3 implemented** (Read-Only Live Sync, Ch 3 Metering, Kill-Switch Safety Modes, Persistent Audit/Undo, Tiered Live Writes, PIN-Armed Patch Studio Push, and Phase 3 `/mix` Musicians' IEM App with Offline Demo Mode)
> **Protocol:** Behringer WING Native Binary Protocol (`TCP 2222` + `UDP 2222` discovery)
> **Deployment:** Always-on LAN bridge (`wing-rig/bridge/`) serving `wing-rig` and `/mix/` on Stage Wi-Fi / local Ethernet, while GitHub Pages remains 100% static and offline-capable (including playable `/mix/?demo=1` Demo Mode).

---

## 1. Goals & Phased Roadmap

WING Rig Visualizer extends from an offline `.snap` documentation and patching tool into a **live, volunteer-safe console companion** in three strict phases:

| Phase | Scope | Console Writes? | Key Capabilities |
|---|---|---|---|
| **Phase 1** *(Complete)* | **Live Read-Only Mirror, Shared Booth Rig, Ch 3 Metering & Agent API/MCP** | **Disabled (Read-Only Default)** | LAN bridge (`wing-rig/bridge/`) discovers WING consoles via UDP `2222`, connects via Native TCP `2222`, syncs Layer 1 routing/labels/gains/`+48V`/mutes/faders/strips/buses/DCAs live into `RigDocument`, streams opt-in Channel 3 (`0xdf 0xd3`) peak+RMS meters to `ConsoleStripsView`, persists shared Layer 2 annotations on disk, and exposes bearer-authenticated `/api/v1/*` REST & Streamable HTTP `/mcp` diagnostic tools. |
| **Phase 2** *(Complete)* | **Safety Modes (Kill Switch), Tiered Live Writes, Persistent Audit/Undo & Staged Push** | **Opt-In (`rehearsal` Mode Only) + PIN-Armed / `confirmToken`-Gated** | Three-state bridge safety modes (`read-only` default, `rehearsal`, `service-lock`, plus `--read-only` hard lock), persistent append-only `audit.jsonl` with 1-click Undo across restarts, Tier 1 bounded live mix controls (mute, `±6 dB` fader, bus sends, gate/dyn/insert bypass), Tier 2 staged preview + single-use 5-min `confirmToken` (`+48V`, preamp gain, large jumps, main/mtx/dca mutes, non-headamp-owner guard, and linked dual-console routing), Booth UI TopBar mode/kill-switch pill, and Activity Feed & Undo drawer. |
| **Phase 3** *(Complete)* | **Musicians' `/mix` IEM App, Per-Bus Sandbox & Offline Demo Mode** | **Monitor Console Bus Sends Only (active in `service-lock`; blocked by `--read-only`)** | Dark OLED stage web app at `/mix/` (chat + 2×2 Quick Actions + 16-bus drawer + shared Session History/Undo/Reset + responsive 48-channel WING-Q-style live fader mixer), Hard Per-Bus Sandbox Validator on Monitor Console sends only, pluggable `MixIntentResolver` (`LocalRuleResolver`, signed `WebhookLlmResolver` fallback, `LocalLlmResolver` slot), unified per-bus `audit.jsonl` rollback, and full offline/GitHub Pages Demo Mode (`wing-rig/mix/?demo=1`). |

---

## 2. Architecture Overview

```mermaid
flowchart LR
  subgraph AudioLAN["Audio VLAN / Booth LAN"]
    Stage["Stage WING\nTCP/UDP 2222"]
    FOH["FOH WING\nTCP/UDP 2222"]
    Bridge["wing-bridge (Node.js / TypeScript)\n- UDP 2222 Discovery\n- Native TCP 2222 Clients\n- Shared RigDocument Store\n- Static HTTP + WebSocket /ws"]
    Stage <-->|"Native Binary TCP 2222"| Bridge
    FOH <-->|"Native Binary TCP 2222"| Bridge
  end

  subgraph Clients["Booth & Stage Devices (Same LAN)"]
    Laptop["FOH Laptop\nBrowser"]
    iPad["Volunteer iPad\nRead-Only Default"]
    Phone["Stage Tech Phone\nRead-Only Default"]
  end

  Bridge <-->|"HTTP static dist/ + ws:// /ws"| Laptop
  Bridge <-->|"HTTP static dist/ + ws:// /ws"| iPad
  Bridge <-->|"HTTP static dist/ + ws:// /ws"| Phone
```

### Why a LAN Bridge Instead of Direct Browser Connections?
1. **Browser socket restriction:** Web browsers cannot open raw TCP `2222` or UDP `2222` sockets to LAN hardware.
2. **Zero mixed-content TLS friction:** By serving the compiled `wing-rig/dist/` static bundle directly from the LAN bridge (`http://<bridge-host>:8765`), laptops, iPads, and phones on booth Wi-Fi load the app and connect to `ws://<bridge-host>:8765/ws` on the same origin with zero self-signed certificate warnings.
3. **GitHub Pages stays 100% static & private:** `https://chortt.github.io/horton-apps-public/wing-rig/` continues to work completely offline with zero automatic LAN probes and zero backend dependencies.

---

## 3. Behringer WING Native Protocol (`TCP 2222` / `UDP 2222`)

### Why Native TCP `2222` Instead of OSC (`UDP 2223`)?
- **No single-subscriber conflict:** Behringer WING only allows **one** active OSC subscription on UDP `2223`. Using OSC would fight with Bitfocus Companion / Stream Deck or other OSC controllers. Native TCP `2222` (the same protocol used by WING Edit, WING Q, and Mixing Station) supports up to **24 simultaneous connected clients**, each receiving real-time console changes automatically.
- **Reliable transport:** TCP prevents packet loss during large initial I/O and routing state reads.
- **Live metering (Channel 3 / `0xdf 0xd3`):** Native Channel 3 (`WING_CH_METERS`) delivers compact signed 8.8 fixed-point dBFS frames on demand (only when UI clients opt in via `subscribe_meters` or `/api/v1/meters` / `/mcp` samples a short window), keeping idle TCP `2222` connections quiet.

### Verified Wire Format (from Behringer WING Remote Protocols Spec)
- **Discovery (`UDP 2222`):**
  - Client broadcasts 5 ASCII bytes: `WING?`
  - Every WING console replies: `WING,<ip>,<name>,<model>,<serial>,<firmware>`
- **Transport Channel Framing (`TCP 2222`):**
  - Escape byte: `0xdf`
  - Switch channel: `0xdf, 0xd0 + chId`
    - Channel 2 (`chId = 1` → `0xdf 0xd1`): Audio Engine & Control requests
    - Channel 3 (`chId = 3` → `0xdf 0xd3`): Metering requests
  - Payload byte `0xdf` followed by `0xd0..0xdf` (or at end of transmission) is escaped by inserting `0xde` immediately after `0xdf`.
- **Keepalive:** Open TCP connections time out after 10 seconds of inactivity; the bridge sends a lightweight read heartbeat every 4–5 seconds.
- **Channel 2 Stream Tokens:**
  - `0xda` root, `0xdb` up one level
  - `0xc0..0xcf` node name (1..16 chars), `0x40..0x7f` node index (1..64), `0xd2` + uint16be node index (1..65536)
  - `0xd7` + int32be 32-bit node hash
  - `0xdc` request subtree data, `0xdd` request node definitions (`0xdf` response frames with `parent`, `hash`, `index`, `name`, `longname`, `flags`), `0xde` end of data/definition response
  - Values: `0x00` false/0, `0x01` true/1, `0x02..0x3f` int 2..63, `0x80..0xbf` string 1..64, `0xd0` empty string, `0xd1` + len string 1..256, `0xd3` int16be, `0xd4` int32be, `0xd5` float32be, `0xd6` raw float32be.
- **Dynamic Firmware-Safe Hash Resolution:** On initial connect, the client requests `0xdd` node definitions for the tracked subtrees (`io.in`, `io.out`, `ch`, `aux`, `bus`, `main`, `mtx`, `cfg.mon`, `$syscfg.tcplock`) to build a live `hash ↔ dotted path` lookup table directly from the connected console's firmware rather than hardcoding firmware-dependent hashes.

---

## 4. Console Discovery & Identity Binding

To prevent DHCP IP changes from ever sending Stage WING edits to FOH WING (or vice versa):
1. The bridge discovers consoles via `WING?` UDP `2222` broadcast, plus optional untracked local static IP entries for routed VLANs where broadcast does not cross subnets.
2. Each logical console node in `RigDocument` (e.g., `stage-wing`, `foh-wing`) is bound to a physical console by **hardware serial number** (and optional MAC / expected console name) — never by IP address alone.
3. If a console's IP changes via DHCP, discovery re-matches it seamlessly by serial number. If an unexpected serial/name appears at a configured IP, the bridge refuses to bind or write and raises a mismatch alert.

---

## 5. Two-Layer Sync & Shared Booth Store

- **Layer 1 (Live Console Facts):** Owned by the connected WING consoles. Incoming initial dumps and real-time change events update each console's in-memory `ae_data` mirror, which runs through the exact existing [`parseWingSnap()`](../src/parser/wingSnapParser.ts) + [`applySnapMerge()`](../src/parser/merge.ts) pipeline.
- **Layer 2 (Human Annotations & Manual Gear):** Owned by the bridge's shared local JSON store (`wing-rig/bridge/.local/rig-state.json`, strictly gitignored). Friendly names, cable tags, notes, manual hardware (wireless racks, IEM transmitters, amps), and canvas `(x, y)` coordinates are preserved across every live update and broadcast to all connected booth laptops, iPads, and phones.
- **Portable Backups:** Users can still export/import `.wingrig.json` bundles and `.rig.json` files at any time.

---

## 6. Safety Guardrails & Conflict Detection

1. **Read-Only by Default:** Every browser opens in Read-Only mode. In Phase 1, the bridge enforces `readOnlyEnforced: true` at the transport layer and sends zero write tokens to consoles.
2. **Bridge-Enforced PIN (Phase 2):** Arming live writes requires unlocking a session token against a locally stored salted PIN hash on the bridge, with automatic inactivity lock timeout (default 15 minutes).
3. **Console `tcplock` Awareness:** The bridge monitors `$syscfg.tcplock` on each desk and displays a prominent console-locked indicator when the desk itself is blocking remote changes.
4. **High-Risk Confirmation Gates (Phase 2):**
   - Changes where `StagedPatchEntry.touchesPhantom48v` is true require explicit `+48V` acknowledgement.
   - Output routing (`set-output`) and changes touching the non-owner console under `ConsoleLinkConfig.headampOwnerConsoleId` require explicit confirmation.
5. **Staged-Patch Drift Detection (Phase 2):** If a physical desk parameter changes externally while a staged patch targeting that same path is queued in Patch Studio, the UI highlights the live desk value and requires confirmation before overwriting.
6. **Automatic Pre-Push Rollback (Phase 2):** Immediately before pushing a batch of `SnapPatchOp` commands, the bridge reads and snapshots the exact current values of every targeted parameter so a 1-click **Undo Live Push** can restore them immediately.

---

## 7. Public Repository Hygiene & Isolation

Because `cHortt/horton-apps-public` is a public repository:
- **Zero venue data in git:** Local bridge config (static IPs, serial bindings, PIN hash) and runtime rig state live strictly under `wing-rig/bridge/.local/` (gitignored).
- **Zero GitHub Pages regressions:** The frontend bundle (`wing-rig/dist/`) imports only pure TypeScript types from `src/schema/live.ts`, never Node built-ins or bridge server code. When hosted on GitHub Pages, `useLiveBridge` makes **zero** automatic network calls unless the user manually initiates a local bridge connection.

---

## 8. Local Development & Hardware Verification Workflow

1. **Offline Simulation (`npm run bridge:sim`):**
   - Starts a fixture-backed Mock Dual-WING Server (`SHC-MONITOR` seeded from `fixtures/snapshots/SHC-Monitor.snap` + `SHC-FOH` companion) speaking real UDP `2222` discovery and Native TCP `2222` binary framing, plus the LAN bridge on `http://localhost:8765`.
   - Allows full end-to-end testing of discovery, binding, live Layer 1 sync, Layer 2 preservation, and multi-device updates without physical consoles.
2. **Safe On-Site Verification (`npm run bridge:probe`):**
   - Standalone **100% read-only** CLI tool to run on the church booth/stage LAN off-hours.
   - Discovers real WING consoles over UDP `2222`, tests the TCP `2222` `0xdf 0xd1` handshake, verifies `$syscfg.tcplock` and sample node reads (`io.in`, `ch`, `bus`), and prints a diagnostic report before Phase 2 writes are ever enabled.

---

## 9. Live Metering (Ch 3), Authenticated `/api/v1/*` & Read-Only `/mcp` Diagnostics

### 9.1 Native Channel 3 Metering (`WING_CH_METERS`, `0xdf 0xd3`)
- **Opt-In & On-Demand Only:** `WingTcpClient` transmits zero Channel 3 requests on idle connections. Throttled polling (~10 Hz) activates only while at least one WebSocket client has opted in via `{ type: "subscribe_meters" }` (e.g. `ConsoleStripsView`), or for a brief bounded burst during `/api/v1/meters` or `/api/v1/diagnose` sampling.
- **Rolling Window Peak + RMS:** Incoming signed 8.8 fixed-point dBFS samples (`input`, `preFader`, `postFader`) are retained in a lightweight ~2 s ring buffer per channel/aux/bus/main/matrix for non-blocking short-window peak & RMS dBFS calculations, signal-presence (`> -60 dBFS`), and clip (`>= -0.5 dBFS`) detection.
- **UI Live Meter Bars:** When connected to a local bridge, `ConsoleStripsView` subscribes automatically (with an explicit **Live Meters ON/OFF** toggle and clean unsubscribe on unmount/disconnect) and renders smooth dBFS bars with pre-fader ghost indicators when a channel is muted with live incoming audio. Static GitHub Pages deployments remain 100% offline with zero automatic network calls.

### 9.2 Constant-Time Salted-Hash Bearer Auth
- Every `/api/v1/*` and `/mcp` route requires `Authorization: Bearer <credential>`, verified via `crypto.timingSafeEqual` against a salted `scrypt` hash (`bridge/security/agentAuth.ts`). Missing, malformed, or invalid credentials always return HTTP `401 Unauthorized`.
- **Provisioning precedence:**
  1. CLI `--agent-token` or env `WING_BRIDGE_AGENT_TOKEN` (hashed immediately; persisted as a salted hash in `bridge/.local/bridge-config.json` when `--data-dir` is active; never logged in live mode).
  2. Persisted salted hash loaded from `bridge/.local/bridge-config.json`.
  3. `--sim` simulator mode **only**: falls back to a deterministic offline dev credential printed in the simulator startup banner (**never** active in live mode; live mode fails closed with `401` if unconfigured).

### 9.3 Tier 0 Read-Only & Phase 2 Tiered Live Control REST & MCP Endpoints
Both `/api/v1/*` and `/mcp` share the same `AgentReadOnlyService` (`bridge/api/agentService.ts`), modular signal-flow diagnostic engine (`bridge/api/diagnostics/*`), and `BridgeWriteService` (`bridge/api/writeService.ts`).

#### Tier 0 — Read-Only Inspection, Metering & Diagnostics
- `GET /api/v1/health` — authenticated bridge status, `controlMode`, `readOnlyEnforced`, bound console summary, and meter streaming state.
- `GET /api/v1/rig` (and MCP `get_rig`) — Layer 1 + Layer 2 `RigDocument`, `LiveConsoleStatus[]`, and active `controlMode` (supports `?compact=1` / `compact: true`).
- `GET /api/v1/meters` (and MCP `get_meters`) — short-window peak + RMS dBFS readings with optional `consoleId`, `channels`, and `windowMs`.
- `GET` / `POST /api/v1/diagnose` (and MCP `diagnose_signal_flow`) — traces natural-language or channel queries (`"keys"`, `"ch 12"`, `"lead vox"`, `"stage-wing ch 11"`) across Stage & FOH consoles. Defaults to `compact: true` (`maxMatches: 5`, max `20`) with `totalMatches` and `truncated` metadata; pass `compact: false` for full untruncated traces.

#### Safety Modes & Kill Switch (`read-only` | `rehearsal` | `service-lock`)
- **`read-only` (default on boot):** All agent and UI live console writes are rejected (`403`). Tier 0 reads, meters, and diagnostics remain allowed.
- **`rehearsal` (PIN-armed):** Tier 1 bounded live mix writes, Tier 2 staged+confirmed writes, and Booth UI PIN-armed Patch Studio pushes are allowed.
- **`service-lock`:** Live-event safety lock blocking all Tier 1 agent writes and all Tier 2 writes.
- **Hard `--read-only` lock:** Starting the bridge with `--read-only` or `WING_BRIDGE_READ_ONLY=1` permanently locks mode to `read-only` across UI, WS, REST, and MCP.
- **Non-escalatable by agents:** `GET /api/v1/mode` (MCP `get_bridge_mode`) reads the current mode; `POST /api/v1/mode` (MCP `set_safety_lock`) may only de-escalate to `read-only` or `service-lock`. Any agent attempt to escalate into `rehearsal` or unlock `service-lock` is rejected with `403`.
- **Booth UI 1-click kill switch:** Dropping down to `Service Lock` or `Read-Only` from the TopBar mode pill requires zero PIN. Escalating into `Rehearsal` or unlocking `Service Lock` requires PIN arming over `/ws`.

#### Tier 1 — Structured Bounded Live Mix Writes (`rehearsal` mode only)
All Tier 1 calls require Bearer auth, a non-empty `reason`, `controlMode === 'rehearsal'`, `!readOnlyEnforced`, live/synced target console, and `$syscfg.tcplock !== true`. No raw path writes are exposed:
- `POST /api/v1/tier1/mute` (MCP `set_channel_mute`) — mute/unmute `ch`, `aux`, or `bus` (`main`/`mtx`/`dca` reject with `TIER2_REQUIRED`).
- `POST /api/v1/tier1/fader` (MCP `set_fader_level`) — absolute `levelDb` or relative `deltaDb` on `ch`, `aux`, or `bus`, strictly capped at `±6 dB` per call within `-90..+10 dB` (larger moves escalate to Tier 2).
- `POST /api/v1/tier1/send` (MCP `set_bus_send`) — `ch`/`aux` → `bus` send on/off and/or bounded `±6 dB` send level adjustment.
- `POST /api/v1/tier1/processing` (MCP `set_channel_processing`) — toggle `ch.<N>.{gate,dyn,preins,postins}.on`.

#### Tier 2 — Staged Preview + Single-Use `confirmToken` (5-Minute TTL)
Covers `+48V` phantom power (`io.in.<GRP>.<N>.vph`), preamp gain (`io.in.<GRP>.<N>.g`), large fader/send jumps (`> ±6 dB`), `main`/`mtx`/`dca` mutes, non-headamp-owner writes (detected via `inferConsoleLinkConfig(rig)`), and coordinated dual-console routing (`StagedPatchEntry[]` compiled with `wingPatchCompiler.ts` + verified with `snapVerifier.ts` + drift checks):
1. `POST /api/v1/tier2/stage` (MCP `stage_high_risk_change`) — performs **zero** console writes; returns exact before → after diffs, risk flags (`touchesPhantom48v`, `touchesOutputRouting`, `touchesLargeGainJump`, `touchesMasterOrDcaMute`, `touchesNonHeadampOwner`, `hasDriftConflicts`), path warnings, and a cryptographically random, single-use `confirmToken` (5-minute TTL).
2. `POST /api/v1/tier2/confirm` (MCP `confirm_staged_change`) — requires `confirmToken`, `reason`, and explicit confirmation booleans matching every triggered risk flag (`confirmPhantom48v`, `confirmOutputRouting`, `confirmLargeGainJump`, `confirmMasterOrDcaMute`, `confirmNonHeadampOwner`, `acknowledgeDrift`). Consumes the token, writes across target console(s), and records a single atomic `rollbackId` in `audit.jsonl`.

#### Persistent Append-Only Audit Log & 1-Click Undo (`bridge/.local/audit.jsonl`)
- Every console write (Agent Tier 1/Tier 2, Booth UI Patch Studio push, and Undo) appends an NDJSON `BridgeAuditEntry` record to `<dataDir>/audit.jsonl` (gitignored, zero native dependencies) and streams live to connected booth UIs (`ActivityFeedDrawer`).
- `GET /api/v1/audit` returns recent audit entries; `POST /api/v1/undo` (MCP `undo_action`, WS `undo_audit`) snapshots current live values, restores exact pre-write values across one or multiple consoles, appends an `actor: 'undo'` record (`revertsRollbackId`), and survives bridge restarts.

### 9.4 Private Remote Access via Tailscale Serve
For private off-LAN diagnostic or rehearsal access over HTTPS without opening inbound firewall ports:
1. Run `wing-bridge` with `WING_BRIDGE_AGENT_TOKEN` set (e.g., `export WING_BRIDGE_AGENT_TOKEN=$(openssl rand -hex 24)`) and `--host 127.0.0.1 --port 8765` (add `--read-only` for strictly read-only deployments).
2. Publish privately to your tailnet with `tailscale serve --bg http://127.0.0.1:8765` (never `tailscale funnel`), exposing `/mcp` and `/api/v1/*` strictly to authorized tailnet peers holding the bearer credential.

---

## 10. Phase 3 — Musicians' `/mix` IEM App, Per-Bus Sandbox & Offline Demo Mode

### 10.1 Dark OLED Stage App (`/mix/`)
Served directly from the Bridge Host on Stage Wi-Fi (`http://<bridge-host>:8765/mix/`) and built as a static multi-page entry for GitHub Pages (`wing-rig/mix/` and `wing-rig/mix/?demo=1`):
- **Free Bus Selection (No PIN):** Musicians select any of the 16 monitor buses (`Bus 1`–`Bus 16`) by tapping the top-center bus pill (**Select Your Mix** picker) or via `/mix/?bus=N` deep links. Switching buses clears the chat log cleanly so each bus starts with a fresh chat context. Selected bus and preferences persist under `localStorage` key `wing-rig:mix:prefs:v1`.
- **Chat + 2×2 Quick Actions & Inline Undo:** Musicians type or dictate requests (`Ask for a mix change...`) and receive channel-colored confirmations (`Done on Bus N:`) or inline ambiguity clarification chips (e.g. `"More guitar"` → `[Acoustic Gtr] [Electric Gtr 1] [All]`). The bottom-right bus-tinted ring opens a compact 2×2 **Quick Actions · Bus N** pop-up (`More/Less Me`, `More/Less Click`) following the configured `±1 / ±2 / ±3 dB` step size. Every assistant bubble that changed the mix carries an inline **Undo** button targeting its own `rollbackId` (transitioning to a disabled **Undone** state with a confirmation reply once reverted). Reset to session start remains available via chat (`"reset my mix"`).
- **Responsive Live Fader Mixer (WING-Q-style) + Pinned Master Control:** Displays 4–5 vertical strips in portrait and 8+ strips in landscape across all 40 channels + 8 auxes (48 total), with WING `col` top bars, live dB readouts, vertical fader tracks, live green signal meters, subtle `ON` toggle pills, `"Me"` channel markers, and a pinned right-edge **Master** fader strip (`bus.<selectedBus>.fdr`, clamped to `-90..+3 dB` / `-∞`). Manual fader drags, `ON` toggles, and manual master moves apply live without creating undo/history entries.
- **Direct Top-Left Options Modal:** Tapping the top-left gear button (or the Demo Mode banner's Options link) opens Options directly: `"Me"` multi-channel override, Quick-Action step size (`±1 / ±2 / ±3 dB`), `Auto-send after dictation` (off by default), Connection & Sync (`Refresh Console Labels` / `Reconnect` / `Demo Mode` toggle), `Clear Chat Screen` (local bubbles only), and `Hide unused/unlabeled channels`.

### 10.2 Offline / Demo Mode
- Playable completely offline on GitHub Pages (`wing-rig/mix/` and `wing-rig/mix/?demo=1`) with zero network probes to any bridge.
- Pre-populated with 16 generic stereo monitor buses and 48 sources (40 channels + 8 auxes, including unused/unlabeled strips), animated pre-fader meters, the real `LocalRuleResolver`, a clearly labeled simulated webhook fallback, live fader & bus master drags, and full per-bus inline Undo / Reset persisted under `wing-rig:mix:demo-state:v1`.
- Automatically falls back to Demo Mode with a non-intrusive banner whenever no Bridge Host is reachable.

### 10.3 Bridge Musician Endpoints, Hard Per-Bus Sandbox & Safety Guardrails
- **Monitor Console Only:** Musician endpoints strictly target the Monitor Console and never the FOH console.
- **Always Active in Rehearsal & Services:** Musician writes are **not** frozen by `service-lock` and do not require `rehearsal` mode or a PIN. The hard startup lock (`--read-only` / `WING_BRIDGE_READ_ONLY=1`) and console `$syscfg.tcplock` still block all writes, including musician writes. Musician endpoints can never change bridge control mode.
- **Hard Per-Bus Sandbox Validator (`src/mix/sandbox.ts`):** Enforced server-side on every write. Permits `ch.<1..40>.send.<bus>.(lvl|on)` and `aux.<1..8>.send.<bus>.(lvl|on)` for sends, plus manual-only `bus.<bus>.fdr` (`-90..+3 dB` / `-∞`) for the selected monitor bus master. Rejects cross-bus writes (sends or masters), `bus.<N>.mute`, FOH/main/matrix/DCA, routing, preamps, EQ/dynamics, and channel faders.
- **Pluggable `MixIntentResolver`:**
  1. `LocalRuleResolver` (`src/mix/resolver.ts`): aliases, stereo pairs, `±1 / ±2 / ±4 dB` steps, hard **`±6 dB` per-request cap**, **`+3 dB` ear-safety ceiling**, mute/unmute, ambiguity prompts, undo, and reset.
  2. `LocalLlmResolver`: future local-model slot behind the same interface.
  3. `WebhookLlmResolver` (`bridge/api/webhookResolver.ts`): optional HMAC-SHA256 signed webhook fallback configured strictly via `WING_MIX_WEBHOOK_URL` and `WING_MIX_WEBHOOK_SECRET` environment variables (never committed). All returned actions pass through the same `±6 dB` cap, `+3 dB` ceiling, and Hard Per-Bus Sandbox Validator.
- **Unified Audit & Rollback (`audit.jsonl`):** Chat, Quick Actions, manual faders, Undo, and Reset append `actor: 'musician'` entries tagged with `busIndex` into the shared `audit.jsonl` store, visible in the Booth Activity Feed without breaking existing Agent/Booth UI Undo.



