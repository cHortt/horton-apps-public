# WING Rig LAN Bridge (`wing-bridge`)

Always-on Node.js + TypeScript LAN bridge for **WING Rig Visualizer** (Phase 1 Read-Only Live Sync + Phase 2 PIN-Armed Staged Push & Rollback).

- **Protocol:** Behringer WING Native Binary Protocol (`TCP 2222` + `UDP 2222` `WING?` discovery) — coexists cleanly with Bitfocus Companion, WING Edit, Mixing Station, and WING Q without hitting WING's 1-client OSC subscription limit.
- **Safety:** Every browser session opens **Read-Only** by default. Pushing staged Patch Studio edits requires bridge-enforced PIN arming (auto-locks after inactivity), live external-drift checks, explicit confirmation gates for `+48V` / output routing / non-headamp-owner edits, and saves an automatic pre-push rollback snapshot for 1-click Undo. Pass `--read-only` (or `WING_BRIDGE_READ_ONLY=1`) to hard-lock console writes off server-side.
- **Multi-device booth access:** Serves the built `wing-rig/dist/` static bundle directly on LAN HTTP + WebSocket (`/ws`) so laptops, iPads, and phones on booth Wi-Fi share the same live Layer 1 console state and Layer 2 annotations.
- **Privacy:** Local console bindings, static IP fallbacks, salted PIN hash, and runtime rig state are stored strictly under `wing-rig/bridge/.local/` (gitignored). Never commit venue IPs, PINs, or serial numbers.

## Commands (run from `wing-rig/`)

```bash
# 1. Build the static web UI once so the bridge can serve it on LAN
npm run build

# 2. Try end-to-end live sync + PIN-armed Push & Undo offline using the Dual-WING Simulator
npm run bridge:sim
# -> Open http://localhost:8765 (offline simulator arm PIN defaults to 1234)

# 3. Safely verify real WING consoles on-site off-hours (100% read-only diagnostic)
npm run bridge:probe
# Or target a specific routed-VLAN console IP:
npm run bridge:probe -- --host 192.168.1.50

# 4. Run the real LAN bridge on a Raspberry Pi or FOH booth PC
npm run bridge:start
# Optional flags:
#   --port 8765 --host 0.0.0.0 --data-dir ./bridge/.local
#   --read-only             (hard-disable all console writes)
#   --auto-lock-min 15      (session arm inactivity timeout in minutes)
#   --pin <PIN>             (or set WING_BRIDGE_PIN env var, or set via UI on first connect)
```
