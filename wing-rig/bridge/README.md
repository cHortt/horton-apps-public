# WING Rig LAN Bridge (`wing-bridge`)

Always-on Node.js + TypeScript LAN bridge for **WING Rig Visualizer** (Live Read-Only Sync, Channel 3 Live Metering, Safety Kill-Switch Modes, Persistent Append-Only Audit Log & 1-Click Undo, Bearer-Authenticated `/api/v1/*` & Streamable HTTP `/mcp` Diagnostics + Tiered Live Writes, plus PIN-Armed Patch Studio Push).

- **Protocol:** Behringer WING Native Binary Protocol (`TCP 2222` Channel 2 control + Channel 3 `0xdf 0xd3` live metering + `UDP 2222` `WING?` discovery) — coexists cleanly with Bitfocus Companion, WING Edit, Mixing Station, and WING Q without hitting WING's 1-client OSC subscription limit.
- **Opt-In Live Metering:** Channel 3 (`WING_CH_METERS`) meter requests are throttled (~10 Hz) and sent **only** when at least one browser subscribes via WebSocket (`subscribe_meters`) or an authenticated `/api/v1/meters` / `/api/v1/diagnose` / `/mcp` request samples a short window. Idle connections send zero meter traffic.
- **Bridge-Enforced Safety Modes (Kill Switch):**
  - `read-only` (**default on boot**): Blocks all agent & UI console writes (`403`). Tier 0 reads, meters, and diagnostics remain allowed.
  - `rehearsal` (**PIN-armed**): Enables Tier 1 bounded live mix controls, Tier 2 staged+confirmed writes, and Booth UI Patch Studio pushes.
  - `service-lock`: Live-event safety lock blocking all agent Tier 1 writes and all Tier 2 writes.
  - **Hard `--read-only` lock:** Starting with `--read-only` or `WING_BRIDGE_READ_ONLY=1` permanently locks mode to `read-only` across UI, WS, REST, and MCP.
  - **Agents can never escalate:** Agents may read mode and de-escalate to `read-only` or `service-lock`, but escalating into `rehearsal` or unlocking `service-lock` requires a PIN-authenticated booth UI session. Dropping down to `Service Lock` or `Read-Only` from the TopBar pill is instant 1-click without a PIN.
- **Persistent Append-Only Audit Log & 1-Click Undo:** Every console write (Agent Tier 1/2, Booth UI push, and Undo) appends an NDJSON `BridgeAuditEntry` record to `bridge/.local/audit.jsonl` (gitignored, zero native deps), streams live to the TopBar **Activity** drawer, and supports 1-click Undo across bridge restarts.
- **Multi-device booth access:** Serves the built `wing-rig/dist/` static bundle directly on LAN HTTP + WebSocket (`/ws`) so laptops, iPads, and phones on booth Wi-Fi share live Layer 1 console state, Layer 2 annotations, control mode state, and audit feed.
- **Privacy:** Local console bindings, static IP fallbacks, salted PIN hash, salted agent bearer hash, `audit.jsonl`, and runtime rig state are stored strictly under `wing-rig/bridge/.local/` (gitignored). Never commit venue IPs, PINs, bearer secrets, or serial numbers.

## Commands (run from `wing-rig/`)

```bash
# 1. Build the static web UI once so the bridge can serve it on LAN
npm run build

# 2. Try end-to-end live sync, Ch 3 metering, /api/v1/*, /mcp, Tier 1/2 writes & Undo offline
npm run bridge:sim
# -> Web UI: http://localhost:8765 (offline simulator arm PIN defaults to 1234)
# -> Offline simulator prints a deterministic dev Bearer value for /api/v1/* and /mcp
#    (strictly offline simulator only — NEVER active in live mode)

# 3. Safely verify real WING consoles on-site off-hours (100% read-only diagnostic)
npm run bridge:probe
# Or target a specific routed-VLAN console IP:
npm run bridge:probe -- --host 192.168.1.50

# 4. Run the real LAN bridge on a Raspberry Pi or FOH booth PC
export WING_BRIDGE_AGENT_TOKEN=$(openssl rand -hex 24)
npm run bridge:start
# Optional flags:
#   --port 8765 --host 0.0.0.0 --data-dir ./bridge/.local
#   --read-only                  (hard-lock mode to read-only; disables all console writes)
#   --auto-lock-min 15           (session arm inactivity timeout in minutes)
#   --pin <PIN>                  (or set WING_BRIDGE_PIN env var, or set via UI)
#   --agent-token <CREDENTIAL>   (or set WING_BRIDGE_AGENT_TOKEN env var; persisted as salted scrypt hash in .local/)
```

## Agent REST API (`/api/v1/*`) & Streamable HTTP MCP (`/mcp`)

All `/api/v1/*` and `/mcp` routes require `Authorization: Bearer <credential>` (HTTP `401 Unauthorized` when missing, invalid, or unconfigured in live mode). Public `GET /api/health` remains a lightweight non-sensitive liveness endpoint.

| Endpoint | Method | MCP Tool | Tier / Mode | Purpose |
|---|---|---|---|---|
| `/api/v1/health` | `GET` | — | Tier 0 (always) | Authenticated bridge status, `controlMode`, bound consoles, meter streaming |
| `/api/v1/rig` | `GET` | `get_rig` | Tier 0 (always) | Layer 1 + Layer 2 `RigDocument`, console statuses, and `controlMode` (`?compact=1`) |
| `/api/v1/meters` | `GET` | `get_meters` | Tier 0 (always) | On-demand short-window peak & RMS dBFS meters (`consoleId`, `channels`, `windowMs`) |
| `/api/v1/diagnose` | `GET` / `POST` | `diagnose_signal_flow` | Tier 0 (always) | Cross-console signal-flow tracer (defaults to `compact: true`, `maxMatches: 5`, max `20`) |
| `/api/v1/mode` | `GET` | `get_bridge_mode` | Tier 0 (always) | Read active control mode (`read-only`, `rehearsal`, `service-lock`) & hard lock state |
| `/api/v1/mode` | `POST` | `set_safety_lock` | De-escalate only | Drop to `read-only` or `service-lock` (escalating or unlocking `service-lock` returns `403`) |
| `/api/v1/audit` | `GET` | — | Tier 0 (always) | Recent persistent append-only `BridgeAuditEntry` records (`?limit=50`) |
| `/api/v1/undo` | `POST` | `undo_action` | Rehearsal (`rehearsal`) | Revert a logged write by `rollbackId` and append an undo entry to `audit.jsonl` |
| `/api/v1/tier1/mute` | `POST` | `set_channel_mute` | Tier 1 (`rehearsal`) | Mute/unmute `ch`, `aux`, or `bus` (`main`/`mtx`/`dca` escalate to Tier 2) |
| `/api/v1/tier1/fader` | `POST` | `set_fader_level` | Tier 1 (`rehearsal`) | Absolute or relative `±6 dB` bounded fader change (`-90..+10 dB`) |
| `/api/v1/tier1/send` | `POST` | `set_bus_send` | Tier 1 (`rehearsal`) | `ch`/`aux` → `bus` send toggle and/or bounded `±6 dB` send level adjustment |
| `/api/v1/tier1/processing` | `POST` | `set_channel_processing` | Tier 1 (`rehearsal`) | Toggle `ch.<N>.{gate,dyn,preins,postins}.on` bypasses |
| `/api/v1/tier2/stage` | `POST` | `stage_high_risk_change` | Tier 2 Preview (0 writes) | Preview `+48V`, preamp gain, `> ±6 dB` jumps, `main`/`mtx`/`dca` mutes, or dual-console `StagedPatchEntry[]` routing; issues single-use 5-min `confirmToken` |
| `/api/v1/tier2/confirm` | `POST` | `confirm_staged_change` | Tier 2 (`rehearsal`) | Execute staged plan with single-use `confirmToken`, `reason`, and explicit risk confirmations |

## Phase 3 Musicians' `/mix` IEM App & Endpoints

The Bridge Host also serves the dark OLED musicians' IEM app at `http://<bridge-host>:8765/mix/` (with `?bus=N` deep links and offline Demo Mode at `/mix/?demo=1`, also hosted statically on GitHub Pages under `wing-rig/mix/?demo=1`).

- **Safety & Sandbox:** Musician endpoints target **only** the Monitor Console (never FOH) and enforce the server-side **Hard Per-Bus Sandbox Validator** allowing `ch.<1..40>.send.<bus>.(lvl|on)` and `aux.<1..8>.send.<bus>.(lvl|on)` for sends, plus manual-only `bus.<bus>.fdr` (`-90..+3 dB` / `-∞`) for the active bus's master gain control.
- **Availability:** Active during rehearsal and `service-lock` without PIN or `rehearsal` mode, while still blocked by `--read-only` / `WING_BRIDGE_READ_ONLY=1` and console `$syscfg.tcplock`. Musician endpoints can never change bridge control mode.
- **Audit & Undo:** Chat, Quick Actions, inline per-bubble Undo, and chat Reset to Session Start write `actor: 'musician'` entries to the shared `audit.jsonl`. Manual fader drags, send ON toggles, and manual bus master moves apply live without creating undo/history entries.

| Endpoint / WS Message | Method / Direction | Purpose |
|---|---|---|
| `/api/mix/catalog` · `mix_get_catalog` | `GET` / WS | List 16 monitor buses and 48 sources (40 channels + 8 auxes) with names, icons, and WING `col` |
| `/api/mix/bus/:busIndex` · `mix_get_bus` | `GET` / WS | Read one bus's 48 sends (`lvl` + `on`), master dB, and per-bus session history |
| `/api/mix/bus/:busIndex/chat` · `mix_chat` | `POST` / WS | Resolve natural-language / Quick Action request via `MixIntentResolver` (`±6 dB` cap, `+3 dB` ear-safety ceiling) and apply |
| `/api/mix/bus/:busIndex/send` · `mix_set_send` | `POST` / WS | Direct manual fader / `ON` write (applies live without creating undo/history entries for `origin: 'fader'`) |
| `/api/mix/bus/:busIndex/master` · `mix_set_master` | `POST` / WS | Direct manual bus master fader write (`bus.<busIndex>.fdr`, clamped to `-90..+3 dB` / `-∞`, never logged to undo/history) |
| `/api/mix/bus/:busIndex/undo` · `mix_undo` | `POST` / WS | Undo one history entry belonging strictly to `:busIndex` |
| `/api/mix/bus/:busIndex/reset` · `mix_reset` | `POST` / WS | Reset `:busIndex` sends back to the captured session-start snapshot |

### Optional Signed Webhook LLM Fallback (Env-Only)
When `LocalRuleResolver` cannot parse a request, `MusicianMixService` can optionally call a private signed webhook (`WebhookLlmResolver`):

```bash
export WING_MIX_WEBHOOK_URL="https://your-private-resolver/mix"
export WING_MIX_WEBHOOK_SECRET="<hmac-sha256-shared-secret>"
```

Outbound payloads are signed with `X-Wing-Signature-256: sha256=<hmac>` and `X-Wing-Timestamp`. Never commit webhook URLs or signing secrets. Returned actions still pass through the `±6 dB` cap, `+3 dB` ear-safety ceiling, and Hard Per-Bus Sandbox Validator.

## Private Remote Access via Tailscale Serve (Optional)

To let an authorized AI assistant or sound engineer reach `/mcp` and `/api/v1/*` privately over your private network with automatic HTTPS (without opening router ports or exposing the Bridge Host to the public internet):

```bash
# 1. Start wing-bridge bound to loopback (or LAN) with a strong bearer secret
export WING_BRIDGE_AGENT_TOKEN=$(openssl rand -hex 24)
npm run bridge:start -- --host 127.0.0.1 --port 8765 --read-only

# 2. Publish HTTPS over your private tailnet only (never tailscale funnel)
tailscale serve --bg http://127.0.0.1:8765
```

> Use `tailscale serve` (private peers only) and **never** `tailscale funnel` (public internet). Always pair ACLs with `WING_BRIDGE_AGENT_TOKEN` bearer authentication.

