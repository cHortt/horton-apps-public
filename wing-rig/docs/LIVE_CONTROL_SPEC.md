# WING Rig Visualizer — Live Console Control & LAN Bridge Architecture

> **Status:** Design finalized · **Phase 1 & Phase 2 implemented** (Read-Only Live Sync + PIN-Armed Staged Push & Rollback)
> **Protocol:** Behringer WING Native Binary Protocol (`TCP 2222` + `UDP 2222` discovery)
> **Deployment:** Always-on LAN bridge (`wing-rig/bridge/`) serving `wing-rig` on local Wi-Fi/Ethernet, while GitHub Pages remains 100% static and offline-capable.

---

## 1. Goals & Phased Roadmap

WING Rig Visualizer extends from an offline `.snap` documentation and patching tool into a **live, volunteer-safe console companion** in three strict phases:

| Phase | Scope | Console Writes? | Key Capabilities |
|---|---|---|---|
| **Phase 1** *(Complete)* | **Live Read-Only Mirror & Shared Booth Rig** | **Disabled (Read-Only Default)** | LAN bridge (`wing-rig/bridge/`) discovers WING consoles via UDP `2222`, connects via Native TCP `2222`, syncs Layer 1 routing/labels/gains/`+48V`/mutes/strips/buses live into `RigDocument`, persists shared Layer 2 annotations on disk for all booth devices, ships a fixture-backed Mock WING Simulator and read-only `wing-probe` diagnostic CLI. |
| **Phase 2** *(Complete)* | **Staged "Push to Console" from Patch Studio** | **PIN-Armed & Diff-Gated** | Compile Patch Studio's existing `SnapPatchOp[]` queue directly into Native TCP `2222` writes per target console (`stage-wing`, `foh-wing`), with bridge-enforced PIN unlock + auto-lock timeout, pre-push drift/conflict checks, explicit confirmation gates for `+48V` / output routing / headamp ownership, and automatic pre-push rollback snapshots. |
| **Phase 3** *(Optional)* | **Selective Live Mixing & Real-Time Metering** | **PIN-Armed** | Opt-in live mutes, preamp gain, bus send toggles/levels, and real-time Channel 3 (`0xdf 0xd3`) UDP metering indicators on the schematic canvas and `ConsoleStripsView`. |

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
- **Future metering:** Native Channel 3 (`0xdf 0xd3`) supports compact binary metering streams without polling loops.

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
