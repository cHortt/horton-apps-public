# WING Rig LAN Bridge (`wing-bridge`)

Always-on Node.js + TypeScript LAN bridge for **WING Rig Visualizer** (Live Read-Only Sync, Channel 3 Live Metering, Bearer-Authenticated `/api/v1/*` & Read-Only `/mcp` Diagnostics, plus PIN-Armed Staged Push & Rollback).

- **Protocol:** Behringer WING Native Binary Protocol (`TCP 2222` Channel 2 control + Channel 3 `0xdf 0xd3` live metering + `UDP 2222` `WING?` discovery) — coexists cleanly with Bitfocus Companion, WING Edit, Mixing Station, and WING Q without hitting WING's 1-client OSC subscription limit.
- **Opt-In Live Metering:** Channel 3 (`WING_CH_METERS`) meter requests are throttled (~10 Hz) and sent **only** when at least one browser subscribes via WebSocket (`subscribe_meters`) or an authenticated `/api/v1/meters` / `/api/v1/diagnose` / `/mcp` request samples a short window. Idle connections send zero meter traffic.
- **Authenticated Read-Only Agent API & MCP:** Exposes `/api/v1/{health,rig,meters,diagnose}` and Streamable HTTP `/mcp` (`get_rig`, `get_meters`, `diagnose_signal_flow`), protected by constant-time salted scrypt Bearer verification. Phase 1 agent endpoints are **100% read-only** (zero console writes).
- **Safety:** Every browser session opens **Read-Only** by default. Pushing staged Patch Studio edits requires bridge-enforced PIN arming (auto-locks after inactivity), live external-drift checks, explicit confirmation gates for `+48V` / output routing / non-headamp-owner edits, and saves an automatic pre-push rollback snapshot for 1-click Undo. Pass `--read-only` (or `WING_BRIDGE_READ_ONLY=1`) to hard-lock console writes off server-side.
- **Multi-device booth access:** Serves the built `wing-rig/dist/` static bundle directly on LAN HTTP + WebSocket (`/ws`) so laptops, iPads, and phones on booth Wi-Fi share the same live Layer 1 console state and Layer 2 annotations.
- **Privacy:** Local console bindings, static IP fallbacks, salted PIN hash, salted agent bearer hash, and runtime rig state are stored strictly under `wing-rig/bridge/.local/` (gitignored). Never commit venue IPs, PINs, bearer secrets, or serial numbers.

## Commands (run from `wing-rig/`)

```bash
# 1. Build the static web UI once so the bridge can serve it on LAN
npm run build

# 2. Try end-to-end live sync, Ch 3 metering, /api/v1/*, /mcp, and Push/Undo offline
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
#   --read-only                  (hard-disable all console writes)
#   --auto-lock-min 15           (session arm inactivity timeout in minutes)
#   --pin <PIN>                  (or set WING_BRIDGE_PIN env var, or set via UI)
#   --agent-token <CREDENTIAL>   (or set WING_BRIDGE_AGENT_TOKEN env var; persisted as salted scrypt hash in .local/)
```

## Read-Only Agent REST API & MCP Endpoints

All `/api/v1/*` and `/mcp` routes require `Authorization: Bearer <credential>` (HTTP `401 Unauthorized` when missing, invalid, or unconfigured in live mode). Public `GET /api/health` remains a lightweight non-sensitive liveness endpoint.

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/v1/health` | `GET` | Authenticated bridge status, mode, bound consoles, meter streaming state |
| `/api/v1/rig` | `GET` | Full Layer 1 + Layer 2 `RigDocument` + live console statuses (`?compact=1` for concise summary) |
| `/api/v1/meters` | `GET` | On-demand short-window peak & RMS dBFS meters (`?consoleId=...&channels=1,11,bus1&windowMs=350`) |
| `/api/v1/diagnose` | `GET` / `POST` | Cross-console signal-flow diagnostic tracer (`query`, optional `consoleId`, `windowMs`) |
| `/mcp` | `POST` | Streamable HTTP MCP server exposing read-only `get_rig`, `get_meters`, `diagnose_signal_flow` |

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

