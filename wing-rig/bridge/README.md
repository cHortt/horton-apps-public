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

## Private Remote Access via Tailscale Serve (Optional)

To let an authorized AI assistant or sound engineer reach `/mcp` and `/api/v1/*` privately over your tailnet with automatic HTTPS (without opening router ports or exposing the bridge to the public internet):

```bash
# 1. Start wing-bridge bound to loopback (or LAN) with a strong bearer secret
export WING_BRIDGE_AGENT_TOKEN=$(openssl rand -hex 24)
npm run bridge:start -- --host 127.0.0.1 --port 8765 --read-only

# 2. Publish HTTPS over your private tailnet only (never tailscale funnel)
tailscale serve --bg http://127.0.0.1:8765
# -> Accessible only inside your tailnet at:
#    https://wing-bridge.tailnet-example.ts.net/mcp
#    https://wing-bridge.tailnet-example.ts.net/api/v1/health
```

> Use `tailscale serve` (tailnet-private) and **never** `tailscale funnel` (public internet). Always pair Tailscale ACLs with `WING_BRIDGE_AGENT_TOKEN` bearer authentication.
