import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeServerMessage } from '../src/schema/live';
import { MixChatOrchestrator } from '../src/mix/chatCommands';
import type { CustomGroupsByBus } from '../src/mix/customGroups';
import { inferMeSourceIds } from '../src/mix/demoData';
import { MIX_EAR_SAFETY_MAX_DB, MIX_MAX_REQUEST_DELTA_DB } from '../src/mix/sandbox';
import type {
  MixActionResponse,
  MixBusSnapshot,
  MixCatalog,
  MixHistoryEntry,
  MixOrigin,
  MixPreferences,
} from '../src/mix/types';

function makeTestMixPrefs(selectedBusIndex: number): MixPreferences {
  return {
    selectedBusIndex,
    meMappingByBus: {},
    quickStepDb: 2,
    autoSendDictation: false,
    hideUnusedChannels: false,
    demoModeOverride: 'off',
  };
}
import {
  buildMixBridgeWsUrl,
  extractMixMeterStagesFromMessage,
  extractMixMetersFromMessage,
} from '../src/mix/wsProtocol';
import { MockWingServer } from './simulator/mockWingServer';
import { SIMULATOR_DEV_BEARER } from './security/agentAuth';
import { WingBridgeServer, buildSimulatedFohSnapJson } from './server';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STAGE_SNAP_PATH = path.resolve(__dirname, '..', 'fixtures', 'snapshots', 'SHC-Monitor.snap');

function openTestWs(url: string): Promise<{
  ws: WebSocket;
  messages: BridgeServerMessage[];
  waitFor: (
    predicate: (m: BridgeServerMessage) => boolean,
    timeoutMs?: number,
  ) => Promise<BridgeServerMessage>;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: BridgeServerMessage[] = [];
    const waiters: Array<{
      predicate: (m: BridgeServerMessage) => boolean;
      resolve: (m: BridgeServerMessage) => void;
    }> = [];

    ws.addEventListener('message', (ev) => {
      const parsed = JSON.parse(String(ev.data)) as BridgeServerMessage;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(parsed)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(parsed);
        }
      }
    });

    ws.addEventListener('open', () => {
      resolve({
        ws,
        messages,
        waitFor: (predicate, timeoutMs = 4000) => {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out waiting for WebSocket message (${timeoutMs}ms)`));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
        close: () =>
          new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.addEventListener('close', () => res(), { once: true });
            ws.close();
          }),
      });
    });

    ws.addEventListener('error', (err) => reject(err));
  });
}

describe('Phase 3 Musician /mix Bridge Integration', () => {
  let stageSim: MockWingServer | null = null;
  let fohSim: MockWingServer | null = null;
  let bridge: WingBridgeServer | null = null;
  const tmpDirs: string[] = [];

  const makeTmpDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wing-rig-mix-'));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    if (bridge) {
      await bridge.stop();
      bridge = null;
    }
    if (stageSim) {
      await stageSim.stop();
      stageSim = null;
    }
    if (fohSim) {
      await fohSim.stop();
      fohSim = null;
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startDualConsoleBridge(options?: { readOnly?: boolean; dataDir?: string }) {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    stageSim = new MockWingServer({
      name: 'MONITOR-CONSOLE-SIM',
      model: 'wing-rack',
      serial: 'SIM-MON-3001',
      firmware: '3.1.2-sim',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      tcpLocked: false,
    });
    fohSim = new MockWingServer({
      name: 'FOH-CONSOLE-SIM',
      model: 'wing-compact',
      serial: 'SIM-FOH-3002',
      firmware: '3.1.2-sim',
      initialSnapJson: buildSimulatedFohSnapJson(),
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      tcpLocked: false,
    });
    await stageSim.start();
    await fohSim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: options?.readOnly ?? false,
      dataDir: options?.dataDir,
      initialPin: '1234',
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [
        { consoleNodeId: 'stage-wing', server: stageSim },
        { consoleNodeId: 'foh-wing', server: fohSim },
      ],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: stageSim.serial,
          expectedName: stageSim.name,
          model: stageSim.model,
          staticIp: stageSim.address,
          port: stageSim.tcpPort,
          role: 'stage',
        },
        {
          consoleNodeId: 'foh-wing',
          serial: fohSim.serial,
          expectedName: fohSim.name,
          model: fohSim.model,
          staticIp: fohSim.address,
          port: fohSim.tcpPort,
          role: 'foh',
        },
      ],
    });

    const { port } = await bridge.start();

    // Wait for both consoles to finish syncing
    const ws = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await ws.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
      6000,
    );
    return { port, ws };
  }

  it('writes strictly to selected monitor bus under service-lock, skips logging manual faders & bus master while supporting per-entry chat undo/reset, and isolates FOH & other buses', async () => {
    const dataDir = makeTmpDir();
    const { port, ws } = await startDualConsoleBridge({ readOnly: false, dataDir });
    const baseUrl = `http://127.0.0.1:${port}`;

    // Put bridge into service-lock (freezes agent writes, must NOT freeze musician /mix writes)
    const lockRes = await fetch(`${baseUrl}/api/v1/mode`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'service-lock', reason: 'Live event active' }),
    });
    expect(lockRes.status).toBe(200);

    // 1. Catalog lists 16 buses and 48 sources (40 ch + 8 aux)
    const catRes = await fetch(`${baseUrl}/api/mix/catalog`);
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as { ok: boolean; catalog: MixCatalog };
    expect(catBody.ok).toBe(true);
    expect(catBody.catalog.buses).toHaveLength(16);
    expect(catBody.catalog.sources).toHaveLength(48);

    // 2. Read Bus 3 initial snapshot (captures session-start baseline)
    const initBusRes = await fetch(`${baseUrl}/api/mix/bus/3`);
    expect(initBusRes.status).toBe(200);
    const initBus = (await initBusRes.json()) as {
      ok: boolean;
      snapshot: MixBusSnapshot;
      history: MixHistoryEntry[];
    };
    const ch1StartBus3 = initBus.snapshot.sends['ch:1'].levelDb;
    const ch1StartBus4 = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot.sends['ch:1'].levelDb;
    const fohRigBefore = (await (
      await fetch(`${baseUrl}/api/v1/rig`, {
        headers: { Authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
      })
    ).json()) as {
      rig: { nodes: Array<{ id: string; channelStrips?: Array<{ kind: string; index: number; busSends: unknown[] }> }> };
    };
    const fohCh1SendsBefore = JSON.stringify(
      fohRigBefore.rig.nodes
        .find((n) => n.id === 'foh-wing')
        ?.channelStrips?.find((s) => s.kind === 'ch' && s.index === 1)?.busSends ?? [],
    );

    // 3. Musician chat write on Bus 3 works under service-lock
    const chatRes = await fetch(`${baseUrl}/api/mix/bus/3/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'more ch 1' }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = (await chatRes.json()) as MixActionResponse;
    expect(chatBody.ok).toBe(true);
    expect(chatBody.historyEntry).toBeDefined();
    expect(chatBody.snapshot!.sends['ch:1'].levelDb).not.toBe(ch1StartBus3);

    // Verify Bus 4 and FOH console were completely untouched
    const afterBus4 = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot.sends['ch:1'].levelDb;
    expect(afterBus4).toBe(ch1StartBus4);

    const fohRigAfter = (await (
      await fetch(`${baseUrl}/api/v1/rig`, {
        headers: { Authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
      })
    ).json()) as {
      rig: { nodes: Array<{ id: string; channelStrips?: Array<{ kind: string; index: number; busSends: unknown[] }> }> };
    };
    const fohCh1SendsAfter = JSON.stringify(
      fohRigAfter.rig.nodes
        .find((n) => n.id === 'foh-wing')
        ?.channelStrips?.find((s) => s.kind === 'ch' && s.index === 1)?.busSends ?? [],
    );
    expect(fohCh1SendsAfter).toBe(fohCh1SendsBefore);

    // 4. Reject sandbox violations (cross-bus raw path, non-ch/aux kind)
    const crossBusRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, levelDb: -5, path: 'ch.1.send.4.lvl' }),
    });
    expect(crossBusRes.status).toBe(403);

    const faderRejectRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'main', index: 1, levelDb: -5 }),
    });
    expect(faderRejectRes.status).toBe(403);

    // 5. Manual fader drag & ON toggle via WS apply live WITHOUT creating rollback/history entries
    const startCh2On = chatBody.snapshot!.sends['ch:2'].on;
    const startAfterChat = chatBody.snapshot!.sends['ch:2'].levelDb;
    ws.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        busIndex: 3,
        kind: 'ch',
        index: 2,
        levelDb: -6,
        commit: false,
        origin: 'fader',
      }),
    );
    ws.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'req-fader-commit',
        busIndex: 3,
        kind: 'ch',
        index: 2,
        levelDb: -4.5,
        dragStartLevelDb: startAfterChat,
        commit: true,
        origin: 'fader',
        requestText: 'Manual fader',
      }),
    );

    const faderMsg = await ws.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'req-fader-commit',
    );
    expect(faderMsg.type).toBe('mix_action_result');
    if (faderMsg.type === 'mix_action_result') {
      expect(faderMsg.result.ok).toBe(true);
      expect(faderMsg.result.historyEntry).toBeUndefined();
      expect(faderMsg.result.snapshot!.sends['ch:2'].levelDb).toBe(-4.5);
    }

    // Manual send ON/OFF toggle also creates no history entry
    const toggleRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 2, on: !startCh2On, origin: 'fader', commit: true }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleBody = (await toggleRes.json()) as MixActionResponse;
    expect(toggleBody.ok).toBe(true);
    expect(toggleBody.historyEntry).toBeUndefined();
    expect(toggleBody.snapshot!.sends['ch:2'].on).toBe(!startCh2On);

    // 6. Manual bus master gain control via WS (mix_set_master) & HTTP (/master):
    // updates snapshot.masterDb, clamps at +3 dB and -90 dB/-∞, isolates Bus 4, rejects forbidden paths, and logs NO history
    const bus4MasterBefore = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot.masterDb;

    ws.ws.send(
      JSON.stringify({
        type: 'mix_set_master',
        requestId: 'req-master-1',
        busIndex: 3,
        levelDb: -2.5,
      }),
    );
    const masterMsg = await ws.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'req-master-1',
    );
    expect(masterMsg.type).toBe('mix_action_result');
    if (masterMsg.type === 'mix_action_result') {
      expect(masterMsg.result.ok).toBe(true);
      expect(masterMsg.result.historyEntry).toBeUndefined();
      expect(masterMsg.result.snapshot!.masterDb).toBe(-2.5);
    }

    // Clamps above +3 dB ear-safety ceiling and below -90 dB (-∞)
    const masterHighRes = await fetch(`${baseUrl}/api/mix/bus/3/master`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ levelDb: 9 }),
    });
    expect(masterHighRes.status).toBe(200);
    const masterHighBody = (await masterHighRes.json()) as MixActionResponse;
    expect(masterHighBody.snapshot!.masterDb).toBe(3);
    expect(masterHighBody.historyEntry).toBeUndefined();

    const masterLowRes = await fetch(`${baseUrl}/api/mix/bus/3/master`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ levelDb: -95 }),
    });
    expect(masterLowRes.status).toBe(200);
    const masterLowBody = (await masterLowRes.json()) as MixActionResponse;
    expect(masterLowBody.snapshot!.masterDb).toBe(-144);

    // Bus 4 master untouched
    const bus4MasterAfter = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot.masterDb;
    expect(bus4MasterAfter).toBe(bus4MasterBefore);

    // Reject cross-bus master path and forbidden paths
    const badCrossMaster = await fetch(`${baseUrl}/api/mix/bus/3/master`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ levelDb: -2, path: 'bus.4.fdr' }),
    });
    expect(badCrossMaster.status).toBe(403);

    const badMainMaster = await fetch(`${baseUrl}/api/mix/bus/3/master`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ levelDb: -2, path: 'main.1.fdr' }),
    });
    expect(badMainMaster.status).toBe(403);

    // 7. Per-entry Undo via WS/HTTP: cross-bus undo rejected, and typed chat "undo" skips manual fader/master moves
    // Cross-bus undo MUST be rejected (Bus 4 cannot undo Bus 3's chat entry)
    const badUndoRes = await fetch(`${baseUrl}/api/mix/bus/4/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollbackId: chatBody.historyEntry!.rollbackId }),
    });
    expect(badUndoRes.status).toBe(404);

    // Second chat change on ch:3 so we can test both typed chat "undo" and specific per-entry WS mix_undo
    const chat2Res = await fetch(`${baseUrl}/api/mix/bus/3/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'more ch 3' }),
    });
    expect(chat2Res.status).toBe(200);
    const chat2Body = (await chat2Res.json()) as MixActionResponse;
    expect(chat2Body.ok).toBe(true);
    expect(chat2Body.historyEntry?.rollbackId).toBeDefined();

    // Per-entry WS mix_undo targeting the EARLIER chatBody rollbackId restores ch:1 while leaving ch:2 (fader) and ch:3 (chat2) alone
    ws.ws.send(
      JSON.stringify({
        type: 'mix_undo',
        requestId: 'req-undo-chat1',
        busIndex: 3,
        rollbackId: chatBody.historyEntry!.rollbackId,
      }),
    );
    const undoWsMsg = await ws.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'req-undo-chat1',
    );
    expect(undoWsMsg.type).toBe('mix_action_result');
    if (undoWsMsg.type === 'mix_action_result') {
      expect(undoWsMsg.result.ok).toBe(true);
      expect(undoWsMsg.result.snapshot!.sends['ch:1'].levelDb).toBe(ch1StartBus3);
      expect(undoWsMsg.result.snapshot!.sends['ch:2'].levelDb).toBe(-4.5);
    }

    // Typed chat "undo" skips manual fader/master moves and reverts chat2 (ch:3)
    const chatUndoRes = await fetch(`${baseUrl}/api/mix/bus/3/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'undo' }),
    });
    expect(chatUndoRes.status).toBe(200);
    const chatUndoBody = (await chatUndoRes.json()) as MixActionResponse;
    expect(chatUndoBody.ok).toBe(true);
    expect(chatUndoBody.historyEntry?.origin).toBe('undo');
    expect(chatUndoBody.historyEntry?.revertsRollbackId).toBe(chat2Body.historyEntry!.rollbackId);
    expect(chatUndoBody.snapshot!.sends['ch:2'].levelDb).toBe(-4.5);

    // 8. Reset to Session Start restores Bus 3 sends back to initial session levels
    const resetRes = await fetch(`${baseUrl}/api/mix/bus/3/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as MixActionResponse;
    expect(resetBody.ok).toBe(true);
    expect(resetBody.snapshot!.sends['ch:1'].levelDb).toBe(ch1StartBus3);
    expect(resetBody.snapshot!.sends['ch:2'].levelDb).toBe(startAfterChat);

    // 9. Audit log distinguishes musician entries and contains NO musician.fader entries
    const auditRes = await fetch(`${baseUrl}/api/v1/audit?limit=30`, {
      headers: { Authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
    });
    expect(auditRes.status).toBe(200);
    const auditData = (await auditRes.json()) as {
      entries: Array<{ actor: string; action: string; busIndex?: number }>;
    };
    expect(auditData.entries.some((e) => e.actor === 'musician' && e.busIndex === 3)).toBe(true);
    expect(auditData.entries.some((e) => e.action === 'musician.fader')).toBe(false);

    await ws.close();
  });

  it('blocks musician writes (chat, send, and master) when bridge is started with hard --read-only lock', async () => {
    const { port, ws } = await startDualConsoleBridge({ readOnly: true });
    const baseUrl = `http://127.0.0.1:${port}`;

    // Reads still work
    const catRes = await fetch(`${baseUrl}/api/mix/catalog`);
    expect(catRes.status).toBe(200);

    // Chat write, direct fader write, and bus master write are all rejected with 403 READ_ONLY_ENFORCED
    const chatRes = await fetch(`${baseUrl}/api/mix/bus/3/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'more ch 1' }),
    });
    expect(chatRes.status).toBe(403);
    const chatBody = (await chatRes.json()) as MixActionResponse;
    expect(chatBody.code).toBe('READ_ONLY_ENFORCED');

    const sendRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, levelDb: -5 }),
    });
    expect(sendRes.status).toBe(403);

    const panModeRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, pan: -35, mode: 'PRE' }),
    });
    expect(panModeRes.status).toBe(403);
    const panModeBody = (await panModeRes.json()) as MixActionResponse;
    expect(panModeBody.code).toBe('READ_ONLY_ENFORCED');

    const masterRes = await fetch(`${baseUrl}/api/mix/bus/3/master`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ levelDb: -3 }),
    });
    expect(masterRes.status).toBe(403);
    const masterBody = (await masterRes.json()) as MixActionResponse;
    expect(masterBody.code).toBe('READ_ONLY_ENFORCED');

    await ws.close();
  });

  it('reads and writes per-channel stereo pan (-100..100) and send mode (PRE/POST) via HTTP & WS with strict bus-scoped sandbox, FOH isolation, and reset support', async () => {
    const dataDir = makeTmpDir();
    const { port, ws } = await startDualConsoleBridge({ readOnly: false, dataDir });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Initial Bus 3 and Bus 4 snapshots include pan and mode for all 48 sources
    const initBus3 = (
      (await (await fetch(`${baseUrl}/api/mix/bus/3`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot;
    const initBus4 = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot;

    expect(typeof initBus3.sends['ch:1'].pan).toBe('number');
    expect(['PRE', 'POST']).toContain(initBus3.sends['ch:1'].mode);
    expect(typeof initBus3.sends['aux:1'].pan).toBe('number');
    expect(['PRE', 'POST']).toContain(initBus3.sends['aux:1'].mode);

    const startCh1Pan = initBus3.sends['ch:1'].pan;
    const startCh1Mode = initBus3.sends['ch:1'].mode;
    const nextCh1Mode = startCh1Mode === 'PRE' ? 'POST' : 'PRE';
    const bus4Ch1PanBefore = initBus4.sends['ch:1'].pan;
    const bus4Ch1ModeBefore = initBus4.sends['ch:1'].mode;

    // 2. Write pan (-35) and mode via WS mix_set_send
    ws.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'req-pan-mode-ws',
        busIndex: 3,
        kind: 'ch',
        index: 1,
        pan: -35,
        mode: nextCh1Mode,
        commit: true,
        origin: 'fader',
      }),
    );
    const wsRes = await ws.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'req-pan-mode-ws',
    );
    expect(wsRes.type).toBe('mix_action_result');
    if (wsRes.type === 'mix_action_result') {
      expect(wsRes.result.ok).toBe(true);
      expect(wsRes.result.historyEntry).toBeUndefined(); // manual fader/popover config not logged to chat undo
      expect(wsRes.result.snapshot!.sends['ch:1'].pan).toBe(-35);
      expect(wsRes.result.snapshot!.sends['ch:1'].mode).toBe(nextCh1Mode);
    }

    // 3. Write aux pan (+40) and mode ('PRE') via HTTP POST /api/mix/bus/3/send
    const auxHttpRes = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'aux',
        index: 1,
        pan: 40,
        mode: 'PRE',
        origin: 'fader',
        commit: true,
      }),
    });
    expect(auxHttpRes.status).toBe(200);
    const auxHttpBody = (await auxHttpRes.json()) as MixActionResponse;
    expect(auxHttpBody.ok).toBe(true);
    expect(auxHttpBody.snapshot!.sends['aux:1'].pan).toBe(40);
    expect(auxHttpBody.snapshot!.sends['aux:1'].mode).toBe('PRE');

    // 4. Reject out-of-range pan, invalid mode, and cross-bus pan/mode paths
    const badPanHigh = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, pan: 120 }),
    });
    expect(badPanHigh.status).toBe(400);
    expect(((await badPanHigh.json()) as MixActionResponse).code).toBe('INVALID_VALUE');

    const badPanLow = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, pan: -105 }),
    });
    expect(badPanLow.status).toBe(400);

    const badMode = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, mode: 'TAP' }),
    });
    expect(badMode.status).toBe(400);
    expect(((await badMode.json()) as MixActionResponse).code).toBe('INVALID_VALUE');

    const crossBusPan = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, pan: 20, path: 'ch.1.send.4.pan' }),
    });
    expect(crossBusPan.status).toBe(403);
    expect(((await crossBusPan.json()) as MixActionResponse).code).toBe('CROSS_BUS_FORBIDDEN');

    const crossBusMode = await fetch(`${baseUrl}/api/mix/bus/3/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ch', index: 1, mode: 'PRE', path: 'ch.1.send.4.mode' }),
    });
    expect(crossBusMode.status).toBe(403);
    expect(((await crossBusMode.json()) as MixActionResponse).code).toBe('CROSS_BUS_FORBIDDEN');

    // 5. Bus 4 remains completely untouched
    const afterBus4 = (
      (await (await fetch(`${baseUrl}/api/mix/bus/4`)).json()) as { snapshot: MixBusSnapshot }
    ).snapshot;
    expect(afterBus4.sends['ch:1'].pan).toBe(bus4Ch1PanBefore);
    expect(afterBus4.sends['ch:1'].mode).toBe(bus4Ch1ModeBefore);

    // 6. Reset to Session Start restores pan & mode on Bus 3 back to baseline
    const resetRes = await fetch(`${baseUrl}/api/mix/bus/3/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as MixActionResponse;
    expect(resetBody.ok).toBe(true);
    expect(resetBody.snapshot!.sends['ch:1'].pan).toBe(startCh1Pan);
    expect(resetBody.snapshot!.sends['ch:1'].mode).toBe(startCh1Mode);

    await ws.close();
  });

  it('scopes /mix musician WebSocket connections to their selected monitor bus, trims monitor input meters, isolates FOH/operator broadcasts, handles bus switching & shared-bus sync, and keeps operators unchanged', async () => {
    const dataDir = makeTmpDir();
    const { port, ws: operatorWs } = await startDualConsoleBridge({ readOnly: false, dataDir });

    // Wait for FOH console to also reach live state on the operator connection
    await operatorWs.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'foh-wing' && c.state === 'live'),
      6000,
    );

    const allowedMusicianTypes = new Set<BridgeServerMessage['type']>([
      'pong',
      'mix_catalog',
      'mix_bus_state',
      'mix_bus_updated',
      'mix_action_result',
      'mix_meters',
      'error',
    ]);

    const assertNoFohOrOperatorLeak = (msgs: BridgeServerMessage[], label: string) => {
      for (const m of msgs) {
        expect(
          allowedMusicianTypes.has(m.type),
          `${label} received disallowed message type "${m.type}"`,
        ).toBe(true);
        const serialized = JSON.stringify(m);
        expect(serialized, `${label} leaked foh-wing`).not.toContain('foh-wing');
        expect(serialized, `${label} leaked FOH-CONSOLE-SIM`).not.toContain('FOH-CONSOLE-SIM');
        expect(serialized, `${label} leaked SIM-FOH`).not.toContain('SIM-FOH');
      }
    };

    // 1. Connect musician clients using the exact /mix client URL helper (?client=mix&bus=N)
    const baseWsUrl = `ws://127.0.0.1:${port}/ws`;
    const bus3Url = buildMixBridgeWsUrl(baseWsUrl, 3);
    expect(bus3Url).toBe(`ws://127.0.0.1:${port}/ws?client=mix&bus=3`);

    const mus3A = await openTestWs(bus3Url);
    const mus3B = await openTestWs(buildMixBridgeWsUrl(baseWsUrl, 3));
    const mus4 = await openTestWs(buildMixBridgeWsUrl(baseWsUrl, 4));

    // Initial messages must already be filtered (mix_catalog + mix_bus_state for selected bus, never hello/health/rig_state)
    const initCat3A = await mus3A.waitFor((m) => m.type === 'mix_catalog');
    const initBus3A = await mus3A.waitFor((m) => m.type === 'mix_bus_state' && m.busIndex === 3);
    await mus3B.waitFor((m) => m.type === 'mix_bus_state' && m.busIndex === 3);
    await mus4.waitFor((m) => m.type === 'mix_bus_state' && m.busIndex === 4);

    expect(mus3A.messages[0].type).toBe('mix_catalog');
    expect(mus3A.messages[1].type).toBe('mix_bus_state');
    expect(initCat3A.type).toBe('mix_catalog');
    if (initCat3A.type === 'mix_catalog') {
      expect(initCat3A.catalog.consoleNodeId).toBe('stage-wing');
      expect(initCat3A.catalog.buses).toHaveLength(16);
      expect(initCat3A.catalog.sources).toHaveLength(48);
    }
    expect(initBus3A.type).toBe('mix_bus_state');

    // Operator client still received full hello with both consoles
    const opHello = operatorWs.messages.find((m) => m.type === 'hello');
    expect(opHello).toBeDefined();
    if (opHello && opHello.type === 'hello') {
      const consoleIds = opHello.health.consoles.map((c) => c.consoleNodeId);
      expect(consoleIds).toContain('stage-wing');
      expect(consoleIds).toContain('foh-wing');
    }

    const readFohCh1Fader = () => {
      const fohNode = bridge!.store.getRig().nodes.find((n) => n.id === 'foh-wing');
      const ch1 =
        fohNode && fohNode.kind === 'console'
          ? fohNode.channelStrips?.find((s) => s.kind === 'ch' && s.index === 1)
          : undefined;
      return ch1?.faderDb;
    };

    // 2. Trigger FOH mutation, monitor desk mutation, Layer 2 rig edit, and control mode change:
    // Operator must receive all of them; musicians must receive NONE of them.
    const fohFdrBefore = readFohCh1Fader();
    operatorWs.ws.send(
      JSON.stringify({
        type: 'sim_mutate',
        consoleNodeId: 'foh-wing',
        path: 'ch.1.fdr',
        value: -2.5,
      }),
    );
    await operatorWs.waitFor(
      (m) =>
        m.type === 'live_change' &&
        m.event.consoleNodeId === 'foh-wing' &&
        m.event.path === 'ch.1.fdr',
    );
    await operatorWs.waitFor(
      (m) => m.type === 'rig_state' && m.consoleNodeId === 'foh-wing',
    );

    const modeRes = await fetch(`http://127.0.0.1:${port}/api/v1/mode`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'service-lock', reason: 'Event active' }),
    });
    expect(modeRes.status).toBe(200);
    await operatorWs.waitFor(
      (m) => m.type === 'control_mode' && m.controlMode.mode === 'service-lock',
    );

    // 3. Meters: operator gets full dual-console `meters`, musician gets trimmed monitor-only `mix_meters`
    operatorWs.ws.send(JSON.stringify({ type: 'subscribe_meters', intervalMs: 80 }));
    mus3A.ws.send(JSON.stringify({ type: 'subscribe_meters', intervalMs: 80 }));

    const opMeters = await operatorWs.waitFor(
      (m) =>
        m.type === 'meters' &&
        m.consoles.some((c) => c.consoleNodeId === 'stage-wing') &&
        m.consoles.some((c) => c.consoleNodeId === 'foh-wing'),
      5000,
    );
    const mixMeters = await mus3A.waitFor((m) => m.type === 'mix_meters', 5000);

    // Verify operator receives full dual-console meters unchanged, and legacy client helpers still parse it safely
    expect(opMeters.type).toBe('meters');
    if (opMeters.type === 'meters') {
      const stageOp = opMeters.consoles.find((c) => c.consoleNodeId === 'stage-wing')!;
      expect(stageOp.readings.some((r) => r.kind === 'bus')).toBe(true);
      expect(stageOp.readings[0]).toHaveProperty('stages');
      expect(stageOp.readings[0]).toHaveProperty('postFaderDb');
      const parsedFromLegacy = extractMixMetersFromMessage(opMeters);
      expect(parsedFromLegacy).not.toBeNull();
      expect(parsedFromLegacy!['ch:1']).toBeTypeOf('number');
      const parsedStagesFromLegacy = extractMixMeterStagesFromMessage(opMeters);
      expect(parsedStagesFromLegacy).not.toBeNull();
      expect(parsedStagesFromLegacy!.postFaderBySourceId['ch:1']).toBeTypeOf('number');
    }

    // Verify musician receives ONLY trimmed ch/aux preFaderDb + postFaderDb from monitor console
    expect(mixMeters.type).toBe('mix_meters');
    if (mixMeters.type === 'mix_meters') {
      expect(mixMeters.consoleNodeId).toBe('stage-wing');
      expect(mixMeters.readings.length).toBeGreaterThan(0);
      expect(mixMeters.readings.some((r) => r.kind === 'ch')).toBe(true);
      expect(mixMeters.readings.some((r) => r.kind === 'aux')).toBe(true);
      for (const r of mixMeters.readings) {
        expect(['ch', 'aux']).toContain(r.kind);
        expect(Object.keys(r).sort()).toEqual(['index', 'kind', 'postFaderDb', 'preFaderDb']);
        expect(r.postFaderDb).toBeTypeOf('number');
        expect(Math.round(r.preFaderDb * 10) / 10).toBe(r.preFaderDb);
        expect(Math.round(r.postFaderDb! * 10) / 10).toBe(r.postFaderDb);
      }
      const parsedFromTrimmed = extractMixMetersFromMessage(mixMeters);
      expect(parsedFromTrimmed).not.toBeNull();
      expect(parsedFromTrimmed!['ch:1']).toBeTypeOf('number');
      const parsedStages = extractMixMeterStagesFromMessage(mixMeters);
      expect(parsedStages).not.toBeNull();
      expect(parsedStages!.preFaderBySourceId['ch:1']).toBeTypeOf('number');
      expect(parsedStages!.postFaderBySourceId['ch:1']).toBeTypeOf('number');
    }

    // Unsubscribe operator first to also verify the musician-only getMixInputMeters path
    // and confirm postFaderDb drops to -90 when the channel is muted on the monitor desk
    operatorWs.ws.send(JSON.stringify({ type: 'unsubscribe_meters' }));
    operatorWs.ws.send(
      JSON.stringify({
        type: 'sim_mutate',
        consoleNodeId: 'stage-wing',
        path: 'ch.1.mute',
        value: true,
      }),
    );
    const mutedMixMeters = await mus3A.waitFor(
      (m) =>
        m.type === 'mix_meters' &&
        m.readings.some(
          (r) => r.kind === 'ch' && r.index === 1 && r.preFaderDb > -60 && r.postFaderDb === -90,
        ),
      5000,
    );
    expect(mutedMixMeters.type).toBe('mix_meters');
    if (mutedMixMeters.type === 'mix_meters') {
      expect(mutedMixMeters.consoleNodeId).toBe('stage-wing');
      for (const r of mutedMixMeters.readings) {
        expect(['ch', 'aux']).toContain(r.kind);
        expect(Object.keys(r).sort()).toEqual(['index', 'kind', 'postFaderDb', 'preFaderDb']);
      }
    }

    operatorWs.ws.send(
      JSON.stringify({
        type: 'sim_mutate',
        consoleNodeId: 'stage-wing',
        path: 'ch.1.mute',
        value: false,
      }),
    );
    mus3A.ws.send(JSON.stringify({ type: 'unsubscribe_meters' }));

    // 4. Shared bus sync + other-bus isolation + no global audit leak
    const mus4CountBeforeBus3 = mus4.messages.length;
    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_chat',
        requestId: 'chat-bus3-1',
        busIndex: 3,
        text: 'more ch 1',
      }),
    );
    const chat3Res = await mus3A.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'chat-bus3-1',
    );
    expect(chat3Res.type).toBe('mix_action_result');
    if (chat3Res.type === 'mix_action_result') {
      expect(chat3Res.result.ok).toBe(true);
    }

    // Both clients on Bus 3 receive the bus 3 update + history entry
    const bus3UpdateA = await mus3A.waitFor(
      (m) => m.type === 'mix_bus_updated' && m.busIndex === 3 && Boolean(m.historyEntry),
    );
    const bus3UpdateB = await mus3B.waitFor(
      (m) => m.type === 'mix_bus_updated' && m.busIndex === 3 && Boolean(m.historyEntry),
    );
    expect(bus3UpdateA.type).toBe('mix_bus_updated');
    expect(bus3UpdateB.type).toBe('mix_bus_updated');

    // Operator still receives audit_entry and audit_history alongside musicians
    await operatorWs.waitFor(
      (m) => m.type === 'audit_entry' && m.entry.actor === 'musician' && m.entry.busIndex === 3,
    );

    // Send pan, mode, and master updates on Bus 3 -> mus3B receives all of them, mus4 receives none
    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'send-bus3-pan',
        busIndex: 3,
        kind: 'ch',
        index: 2,
        levelDb: -7.5,
        on: true,
        pan: -25,
        mode: 'POST',
        commit: true,
        origin: 'fader',
      }),
    );
    await mus3A.waitFor((m) => m.type === 'mix_action_result' && m.requestId === 'send-bus3-pan');
    await mus3B.waitFor(
      (m) =>
        m.type === 'mix_bus_updated' &&
        m.busIndex === 3 &&
        m.snapshot.sends['ch:2'].levelDb === -7.5 &&
        m.snapshot.sends['ch:2'].pan === -25 &&
        m.snapshot.sends['ch:2'].mode === 'POST',
    );

    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_set_master',
        requestId: 'master-bus3-1',
        busIndex: 3,
        levelDb: -1.5,
      }),
    );
    await mus3A.waitFor((m) => m.type === 'mix_action_result' && m.requestId === 'master-bus3-1');
    await mus3B.waitFor(
      (m) => m.type === 'mix_bus_updated' && m.busIndex === 3 && m.snapshot.masterDb === -1.5,
    );

    // Ping mus4 as a round-trip barrier to confirm no Bus 3 messages were delivered to mus4
    mus4.ws.send(JSON.stringify({ type: 'ping', ts: 111 }));
    await mus4.waitFor((m) => m.type === 'pong' && m.ts === 111);
    const mus4NewDuringBus3 = mus4.messages
      .slice(mus4CountBeforeBus3)
      .filter((m) => m.type !== 'pong');
    expect(mus4NewDuringBus3).toEqual([]);

    // 5. Create Bus 4 history, then switch mus3B from Bus 3 -> Bus 4
    mus4.ws.send(
      JSON.stringify({
        type: 'mix_chat',
        requestId: 'chat-bus4-1',
        busIndex: 4,
        text: 'more ch 2',
      }),
    );
    await mus4.waitFor((m) => m.type === 'mix_action_result' && m.requestId === 'chat-bus4-1');

    mus3B.ws.send(JSON.stringify({ type: 'mix_get_bus', requestId: 'switch-to-4', busIndex: 4 }));
    const switchedState = await mus3B.waitFor(
      (m) => m.type === 'mix_bus_state' && m.requestId === 'switch-to-4',
    );
    expect(switchedState.type).toBe('mix_bus_state');
    if (switchedState.type === 'mix_bus_state') {
      expect(switchedState.busIndex).toBe(4);
      expect(switchedState.history.length).toBeGreaterThan(0);
      expect(switchedState.history.every((h) => h.busIndex === 4)).toBe(true);
    }

    // Subsequent Bus 3 edit must go to mus3A, NOT mus3B (now on Bus 4)
    const mus3BCountAfterSwitch = mus3B.messages.length;
    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'send-bus3-after-switch',
        busIndex: 3,
        kind: 'ch',
        index: 3,
        levelDb: -9,
        commit: false,
        origin: 'fader',
      }),
    );
    await mus3A.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'send-bus3-after-switch',
    );
    mus3B.ws.send(JSON.stringify({ type: 'ping', ts: 222 }));
    await mus3B.waitFor((m) => m.type === 'pong' && m.ts === 222);
    const mus3BUnexpectedBus3 = mus3B.messages
      .slice(mus3BCountAfterSwitch)
      .filter((m) => m.type !== 'pong');
    expect(mus3BUnexpectedBus3).toEqual([]);

    // Subsequent Bus 4 edit must go to BOTH mus4 and mus3B, NOT mus3A
    const mus3ACountBeforeBus4 = mus3A.messages.length;
    mus4.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'send-bus4-sync',
        busIndex: 4,
        kind: 'ch',
        index: 4,
        levelDb: -6.5,
        commit: false,
        origin: 'fader',
      }),
    );
    await mus4.waitFor((m) => m.type === 'mix_action_result' && m.requestId === 'send-bus4-sync');
    await mus3B.waitFor(
      (m) =>
        m.type === 'mix_bus_updated' &&
        m.busIndex === 4 &&
        m.snapshot.sends['ch:4'].levelDb === -6.5,
    );
    mus3A.ws.send(JSON.stringify({ type: 'ping', ts: 333 }));
    await mus3A.waitFor((m) => m.type === 'pong' && m.ts === 333);
    const mus3AUnexpectedBus4 = mus3A.messages
      .slice(mus3ACountBeforeBus4)
      .filter((m) => m.type !== 'pong');
    expect(mus3AUnexpectedBus4).toEqual([]);

    // 6. Disconnect and reconnect restores subscription for the currently selected bus (Bus 4)
    await mus3B.close();
    const mus3BReconnected = await openTestWs(buildMixBridgeWsUrl(baseWsUrl, 4));
    await mus3BReconnected.waitFor((m) => m.type === 'mix_bus_state' && m.busIndex === 4);
    mus4.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'send-bus4-reconnect-sync',
        busIndex: 4,
        kind: 'ch',
        index: 5,
        levelDb: -5.5,
        commit: false,
        origin: 'fader',
      }),
    );
    await mus3BReconnected.waitFor(
      (m) =>
        m.type === 'mix_bus_updated' &&
        m.busIndex === 4 &&
        m.snapshot.sends['ch:5'].levelDb === -5.5,
    );

    // 7. Musician connection cannot invoke operator/FOH commands or write to non-monitor targets
    const fohFdrAfterOpMutate = readFohCh1Fader();
    expect(fohFdrAfterOpMutate).toBe(-2.5);
    expect(fohFdrAfterOpMutate).not.toBe(fohFdrBefore);

    const errStart = mus3A.messages.length;
    mus3A.ws.send(JSON.stringify({ type: 'get_audit_history', limit: 20 }));
    mus3A.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 'bad-mode',
        mode: 'rehearsal',
        pin: '1234',
      }),
    );
    mus3A.ws.send(
      JSON.stringify({
        type: 'execute_push',
        requestId: 'bad-push',
        entries: [],
        confirmations: {},
      }),
    );
    mus3A.ws.send(
      JSON.stringify({
        type: 'sim_mutate',
        consoleNodeId: 'foh-wing',
        path: 'ch.1.fdr',
        value: 5,
      }),
    );
    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'bad-non-monitor-send',
        busIndex: 3,
        kind: 'main' as unknown as 'ch',
        index: 1,
        levelDb: -3,
      }),
    );
    mus3A.ws.send(
      JSON.stringify({
        type: 'mix_set_master',
        requestId: 'bad-main-master',
        busIndex: 3,
        levelDb: -3,
        path: 'main.1.fdr',
      }),
    );

    await mus3A.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'bad-main-master',
    );
    const forbiddenErrors = mus3A.messages
      .slice(errStart)
      .filter((m) => m.type === 'error' && m.code === 'MUSICIAN_OP_FORBIDDEN');
    expect(forbiddenErrors).toHaveLength(4);

    const badSendReply = mus3A.messages.find(
      (m) => m.type === 'mix_action_result' && m.requestId === 'bad-non-monitor-send',
    );
    expect(badSendReply?.type === 'mix_action_result' && badSendReply.result.ok).toBe(false);
    const badMasterReply = mus3A.messages.find(
      (m) => m.type === 'mix_action_result' && m.requestId === 'bad-main-master',
    );
    expect(badMasterReply?.type === 'mix_action_result' && badMasterReply.result.ok).toBe(false);

    // FOH simulator remained completely untouched by all musician attempts
    expect(readFohCh1Fader()).toBe(fohFdrAfterOpMutate);

    // Final global invariant: zero FOH data and zero disallowed message types on any musician client
    assertNoFohOrOperatorLeak(mus3A.messages, 'mus3A');
    assertNoFohOrOperatorLeak(mus3B.messages, 'mus3B');
    assertNoFohOrOperatorLeak(mus4.messages, 'mus4');
    assertNoFohOrOperatorLeak(mus3BReconnected.messages, 'mus3BReconnected');

    await mus3A.close();
    await mus4.close();
    await mus3BReconnected.close();
    await operatorWs.close();
  });

  it('never falls back to FOH or leaks FOH data/meters to musician clients when the monitor console is unavailable', async () => {
    fohSim = new MockWingServer({
      name: 'FOH-ONLY-SIM',
      model: 'wing-compact',
      serial: 'SIM-FOH-9001',
      firmware: '3.1.2-sim',
      initialSnapJson: buildSimulatedFohSnapJson(),
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      tcpLocked: false,
    });
    await fohSim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: false,
      initialPin: '1234',
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      meterBroadcastIntervalMs: 80,
      simulators: [{ consoleNodeId: 'foh-wing', server: fohSim }],
      initialBindings: [
        {
          consoleNodeId: 'foh-wing',
          serial: fohSim.serial,
          expectedName: fohSim.name,
          model: fohSim.model,
          staticIp: fohSim.address,
          port: fohSim.tcpPort,
          role: 'foh',
        },
      ],
    });

    const { port } = await bridge.start();
    const operatorWs = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await operatorWs.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'foh-wing' && c.state === 'live'),
      6000,
    );

    const musicianWs = await openTestWs(buildMixBridgeWsUrl(`ws://127.0.0.1:${port}/ws`, 3));
    const initErr = await musicianWs.waitFor(
      (m) => m.type === 'error' && m.code === 'MONITOR_CONSOLE_UNAVAILABLE',
    );
    expect(initErr.type).toBe('error');

    // Subscribe both operator and musician to meters; operator gets FOH meters, musician gets NONE
    operatorWs.ws.send(JSON.stringify({ type: 'subscribe_meters', intervalMs: 80 }));
    musicianWs.ws.send(JSON.stringify({ type: 'subscribe_meters', intervalMs: 80 }));
    await operatorWs.waitFor(
      (m) => m.type === 'meters' && m.consoles.some((c) => c.consoleNodeId === 'foh-wing'),
      5000,
    );

    const readFohCh1Bus1Send = () => {
      const fohNode = bridge!.store.getRig().nodes.find((n) => n.id === 'foh-wing');
      const ch1 =
        fohNode && fohNode.kind === 'console'
          ? fohNode.channelStrips?.find((s) => s.kind === 'ch' && s.index === 1)
          : undefined;
      return ch1?.busSends.find((b) => b.busIndex === 1)?.levelDb;
    };

    // Musician writes & reads must reject with MONITOR_CONSOLE_UNAVAILABLE and never touch FOH
    const fohSendBefore = readFohCh1Bus1Send();
    musicianWs.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        requestId: 'foh-only-write',
        busIndex: 1,
        kind: 'ch',
        index: 1,
        levelDb: -2,
        commit: true,
      }),
    );
    const writeReply = await musicianWs.waitFor(
      (m) => m.type === 'mix_action_result' && m.requestId === 'foh-only-write',
    );
    expect(writeReply.type).toBe('mix_action_result');
    if (writeReply.type === 'mix_action_result') {
      expect(writeReply.result.ok).toBe(false);
      expect(writeReply.result.code).toBe('MONITOR_CONSOLE_UNAVAILABLE');
    }
    expect(readFohCh1Bus1Send()).toBe(fohSendBefore);

    // Mutate FOH -> operator receives live_change, musician receives nothing
    operatorWs.ws.send(
      JSON.stringify({
        type: 'sim_mutate',
        consoleNodeId: 'foh-wing',
        path: 'ch.1.fdr',
        value: -4,
      }),
    );
    await operatorWs.waitFor(
      (m) => m.type === 'live_change' && m.event.consoleNodeId === 'foh-wing',
    );

    // Barrier ping to ensure all queued frames arrived
    musicianWs.ws.send(JSON.stringify({ type: 'ping', ts: 999 }));
    await musicianWs.waitFor((m) => m.type === 'pong' && m.ts === 999);

    for (const m of musicianWs.messages) {
      expect(['error', 'mix_action_result', 'pong']).toContain(m.type);
      const serialized = JSON.stringify(m);
      expect(serialized).not.toContain('foh-wing');
      expect(serialized).not.toContain('FOH-ONLY-SIM');
      expect(serialized).not.toContain('SIM-FOH');
    }

    await musicianWs.close();
    await operatorWs.close();
  });

  it('runs phone-local /mix chat commands with zero bridge writes and applies custom-group mix adjustments via legacy-compatible mix_chat under service-lock with per-bus/FOH isolation and Undo', async () => {
    const dataDir = makeTmpDir();
    const { port, ws: operatorWs } = await startDualConsoleBridge({ readOnly: false, dataDir });
    const baseUrl = `http://127.0.0.1:${port}`;

    // Put bridge into service-lock (must allow musician monitor bus adjustments)
    const lockRes = await fetch(`${baseUrl}/api/v1/mode`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'service-lock', reason: 'Live event active' }),
    });
    expect(lockRes.status).toBe(200);

    const bus3Ws = await openTestWs(buildMixBridgeWsUrl(`ws://127.0.0.1:${port}/ws`, 3));
    const bus5Ws = await openTestWs(buildMixBridgeWsUrl(`ws://127.0.0.1:${port}/ws`, 5));

    const catMsg = await bus3Ws.waitFor((m) => m.type === 'mix_catalog');
    expect(catMsg.type).toBe('mix_catalog');
    if (catMsg.type !== 'mix_catalog') throw new Error('expected mix_catalog');
    const catalog = catMsg.catalog;

    const bus3StateMsg = await bus3Ws.waitFor(
      (m) => m.type === 'mix_bus_state' && m.busIndex === 3,
    );
    expect(bus3StateMsg.type).toBe('mix_bus_state');
    await bus5Ws.waitFor((m) => m.type === 'mix_bus_state' && m.busIndex === 5);

    const readBusSnap = async (b: number): Promise<MixBusSnapshot> => {
      const r = await fetch(`${baseUrl}/api/mix/bus/${b}`);
      const body = (await r.json()) as { ok: boolean; snapshot: MixBusSnapshot };
      expect(body.ok).toBe(true);
      return body.snapshot;
    };

    const readFohCh1Bus3 = () => {
      const fohNode = bridge!.store.getRig().nodes.find((n) => n.id === 'foh-wing');
      const ch1 =
        fohNode && fohNode.kind === 'console'
          ? fohNode.channelStrips?.find((s) => s.kind === 'ch' && s.index === 1)
          : undefined;
      return ch1?.busSends.find((b) => b.busIndex === 3)?.levelDb;
    };

    const fohBefore = readFohCh1Bus3();
    const bus5Before = await readBusSnap(5);
    const bus3Initial = await readBusSnap(3);

    // Wire MixChatOrchestrator to Bus 3's live WebSocket and capture every outbound WS payload
    const orchestrator = new MixChatOrchestrator();
    let prefs: MixPreferences = makeTestMixPrefs(3);
    let groupsByBus: CustomGroupsByBus = {};
    const sentPayloads: Array<Record<string, unknown>> = [];
    let reqCounter = 1;

    const sendWsRpc = async (payload: Record<string, unknown>): Promise<MixActionResponse> => {
      const requestId = `sim-chat-${reqCounter++}`;
      const full = { ...payload, requestId };
      sentPayloads.push(full);
      bus3Ws.ws.send(JSON.stringify(full));
      const reply = await bus3Ws.waitFor(
        (m) => m.type === 'mix_action_result' && m.requestId === requestId,
        5000,
      );
      if (reply.type !== 'mix_action_result') throw new Error('expected mix_action_result');
      return reply.result;
    };

    const makeCtx = () => {
      const busInfo = catalog.buses.find((b) => b.busIndex === 3);
      return {
        busIndex: 3,
        sources: catalog.sources,
        prefs,
        groupsByBus,
        inferredMeSourceIds: inferMeSourceIds(busInfo?.name ?? '', catalog.sources),
        setPrefs: (next: MixPreferences) => {
          prefs = next;
        },
        setGroupsByBus: (next: CustomGroupsByBus) => {
          groupsByBus = next;
        },
        sendMixChat: async (params: {
          busIndex: number;
          text: string;
          meSourceIds: string[];
          stepSizeDb: number;
          origin: MixOrigin;
        }) => {
          // Enforce older-bridge compatibility: only standard legacy mix_chat fields sent
          return sendWsRpc({
            type: 'mix_chat',
            busIndex: params.busIndex,
            text: params.text,
            meSourceIds: params.meSourceIds,
            stepSizeDb: params.stepSizeDb,
            origin: params.origin,
          });
        },
        undoConsole: async (busIndex: number, rollbackId: string) =>
          sendWsRpc({
            type: 'mix_undo',
            busIndex,
            rollbackId,
          }),
      };
    };

    const auditCountBefore = bridge!.auditLog.getRecentForBus(3, 50).length;

    // 1. Phone-local app-setting commands + Undos must produce ZERO WS traffic and ZERO bridge audit entries
    const setMe = await orchestrator.executePrompt('set me to Piano and Bass', 'chat', makeCtx());
    expect(setMe.kind).toBe('local_message');
    expect(prefs.meMappingByBus[3]).toEqual(['ch:11', 'ch:6']);

    const createDrums = await orchestrator.executePrompt(
      'create a group for the drums',
      'chat',
      makeCtx(),
    );
    expect(createDrums.kind).toBe('local_message');
    // SHC-Monitor.snap drums matching existing SOURCE_ALIAS_RULES: ch:1 Kick, ch:2 Snare (excludes ch:37 Drums TB & unused channels)
    expect(groupsByBus[3]?.find((g) => g.name === 'Drums')?.sourceIds).toEqual([
      'ch:1',
      'ch:2',
    ]);

    const addPerc = await orchestrator.executePrompt('add Perc to Drums', 'chat', makeCtx());
    expect(addPerc.kind).toBe('local_message');
    expect(groupsByBus[3]?.[0].sourceIds).toEqual(['ch:1', 'ch:2', 'ch:5']);

    const remPerc = await orchestrator.executePrompt('remove Perc from Drums', 'chat', makeCtx());
    expect(remPerc.kind).toBe('local_message');
    expect(groupsByBus[3]?.[0].sourceIds).toEqual(['ch:1', 'ch:2']);

    const renameRes = await orchestrator.executePrompt('rename Drums to Rhythm', 'chat', makeCtx());
    expect(renameRes.kind).toBe('local_message');
    expect(groupsByBus[3]?.[0].name).toBe('Rhythm');
    if (renameRes.kind === 'local_message' && renameRes.message.rollbackId) {
      const undoRename = await orchestrator.executeUndo(renameRes.message.rollbackId, makeCtx());
      expect(undoRename.kind).toBe('local_undone');
      expect(groupsByBus[3]?.[0].name).toBe('Drums');
    }

    const delRes = await orchestrator.executePrompt('delete the Drums group', 'chat', makeCtx());
    expect(delRes.kind).toBe('local_message');
    expect(groupsByBus[3]).toBeUndefined();
    if (delRes.kind === 'local_message' && delRes.message.rollbackId) {
      const undoDel = await orchestrator.executeUndo(delRes.message.rollbackId, makeCtx());
      expect(undoDel.kind).toBe('local_undone');
      expect(groupsByBus[3]?.[0].name).toBe('Drums');
    }

    await orchestrator.executePrompt(
      'create a group called "Bass and Click" with Bass and Click',
      'chat',
      makeCtx(),
    );
    await orchestrator.executePrompt(
      'create a group named "Band 2" with Piano and Synth',
      'chat',
      makeCtx(),
    );

    // Zero WS frames sent, zero bridge audit entries written, zero console parameter writes
    expect(sentPayloads).toHaveLength(0);
    expect(bridge!.auditLog.getRecentForBus(3, 50)).toHaveLength(auditCountBefore);
    expect((await readBusSnap(3)).sends).toEqual(bus3Initial.sends);

    // 2. Subsequent "more me" immediately uses the phone-local Me mapping (Piano ch:11 & Bass ch:6)
    const piano0 = bus3Initial.sends['ch:11'].levelDb;
    const bass0 = bus3Initial.sends['ch:6'].levelDb;
    const moreMe = await orchestrator.executePrompt('more me', 'chat', makeCtx());
    expect(moreMe.kind).toBe('console_response');
    const afterMoreMe = await readBusSnap(3);
    expect(afterMoreMe.sends['ch:11'].levelDb).toBeGreaterThan(piano0);
    expect(afterMoreMe.sends['ch:6'].levelDb).toBeGreaterThan(bass0);

    // 3. Adjust custom group "Drums" by name ("less Drums") -> single legacy mix_chat, single Undo
    const kick0 = afterMoreMe.sends['ch:1'].levelDb;
    const snare0 = afterMoreMe.sends['ch:2'].levelDb;

    // Ensure non-infinity starting levels so deltas are observable
    await orchestrator.executePrompt('set Drums to -6 dB', 'chat', makeCtx());
    const afterSetDrums = await readBusSnap(3);
    expect(afterSetDrums.sends['ch:1'].levelDb).toBeLessThanOrEqual(MIX_EAR_SAFETY_MAX_DB);
    expect(afterSetDrums.sends['ch:2'].levelDb).toBeLessThanOrEqual(MIX_EAR_SAFETY_MAX_DB);

    // Confirm legacy older-bridge compatibility on the sent WS payload
    const lastSent = sentPayloads[sentPayloads.length - 1];
    expect(Object.keys(lastSent).sort()).toEqual([
      'busIndex',
      'meSourceIds',
      'origin',
      'requestId',
      'stepSizeDb',
      'text',
      'type',
    ]);
    expect(lastSent.text).toBe('set ch 1 to -6 dB, set ch 2 to -6 dB');

    const preLessDrums = await readBusSnap(3);
    const lessDrums = await orchestrator.executePrompt('less Drums', 'chat', makeCtx());
    expect(lessDrums.kind).toBe('console_response');
    if (lessDrums.kind !== 'console_response') throw new Error('expected console_response');
    expect(lessDrums.response.ok).toBe(true);
    expect(lessDrums.response.historyEntry?.rollbackId).toBeTruthy();

    const postLessDrums = await readBusSnap(3);
    expect(postLessDrums.sends['ch:1'].levelDb).toBeCloseTo(
      preLessDrums.sends['ch:1'].levelDb - 2,
      1,
    );
    expect(postLessDrums.sends['ch:2'].levelDb).toBeCloseTo(
      preLessDrums.sends['ch:2'].levelDb - 2,
      1,
    );

    // Inline Undo of group adjustment restores all members in one call
    const undoLessDrums = await orchestrator.executeUndo(
      lessDrums.response.historyEntry!.rollbackId,
      makeCtx(),
    );
    expect(undoLessDrums.kind).toBe('console_undo_response');
    const postUndoDrums = await readBusSnap(3);
    expect(postUndoDrums.sends['ch:1'].levelDb).toBeCloseTo(preLessDrums.sends['ch:1'].levelDb, 1);
    expect(postUndoDrums.sends['ch:2'].levelDb).toBeCloseTo(preLessDrums.sends['ch:2'].levelDb, 1);

    // 4. Mute/unmute, compound ("less Drums and more Piano"), names with "and"/numbers, and ±6 dB cap
    await orchestrator.executePrompt('mute Drums', 'chat', makeCtx());
    expect((await readBusSnap(3)).sends['ch:1'].on).toBe(false);
    expect((await readBusSnap(3)).sends['ch:2'].on).toBe(false);

    await orchestrator.executePrompt('unmute the Drums group', 'chat', makeCtx());
    expect((await readBusSnap(3)).sends['ch:1'].on).toBe(true);

    const preCap = await readBusSnap(3);
    const capRes = await orchestrator.executePrompt('Drums +12 dB', 'chat', makeCtx());
    expect(capRes.kind).toBe('console_response');
    const postCap = await readBusSnap(3);
    expect(postCap.sends['ch:1'].levelDb - preCap.sends['ch:1'].levelDb).toBeLessThanOrEqual(
      MIX_MAX_REQUEST_DELTA_DB + 0.1,
    );
    expect(postCap.sends['ch:1'].levelDb).toBeLessThanOrEqual(MIX_EAR_SAFETY_MAX_DB);

    const preCompound = await readBusSnap(3);
    const compoundRes = await orchestrator.executePrompt(
      'less Bass and Click and more Band 2',
      'chat',
      makeCtx(),
    );
    expect(compoundRes.kind).toBe('console_response');
    const postCompound = await readBusSnap(3);
    expect(postCompound.sends['ch:6'].levelDb).toBeCloseTo(
      preCompound.sends['ch:6'].levelDb - 2,
      1,
    );

    // 5. Typed "undo" right after a local setting change undoes the local setting (0 WS calls),
    //    then a second typed "undo" reverts the earlier console mix change!
    const wsCountBeforeLocal = sentPayloads.length;
    await orchestrator.executePrompt('rename "Band 2" to "Keys Group"', 'chat', makeCtx());
    expect(groupsByBus[3]?.some((g) => g.name === 'Keys Group')).toBe(true);

    const typedUndoLocal = await orchestrator.executePrompt('undo', 'chat', makeCtx());
    expect(typedUndoLocal.kind).toBe('local_undone');
    expect(groupsByBus[3]?.some((g) => g.name === 'Band 2')).toBe(true);
    expect(sentPayloads).toHaveLength(wsCountBeforeLocal);

    const typedUndoConsole = await orchestrator.executePrompt('undo', 'chat', makeCtx());
    expect(typedUndoConsole.kind).toBe('console_response');
    expect((await readBusSnap(3)).sends['ch:6'].levelDb).toBeCloseTo(
      preCompound.sends['ch:6'].levelDb,
      1,
    );

    // 6. Strict isolation: Bus 5 and FOH never modified; Bus 5 WS never received Bus 3 updates or group data
    expect((await readBusSnap(5)).sends).toEqual(bus5Before.sends);
    expect(readFohCh1Bus3()).toBe(fohBefore);
    bus5Ws.ws.send(JSON.stringify({ type: 'ping', ts: 777 }));
    await bus5Ws.waitFor((m) => m.type === 'pong' && m.ts === 777);
    expect(
      bus5Ws.messages.filter((m) => m.type === 'mix_bus_updated' && m.busIndex === 3),
    ).toHaveLength(0);
    expect(JSON.stringify(bus5Ws.messages)).not.toContain('Bass and Click');
    // Keep unused variables checked
    expect(typeof kick0).toBe('number');
    expect(typeof snare0).toBe('number');

    await bus3Ws.close();
    await bus5Ws.close();
    await operatorWs.close();
  });

  it('blocks custom-group console adjustments under hard --read-only and $syscfg.tcplock while phone-local settings still succeed without writing', async () => {
    // Part A: hard --read-only lock
    const dataDirRo = makeTmpDir();
    const { port: roPort, ws: roOpWs } = await startDualConsoleBridge({
      readOnly: true,
      dataDir: dataDirRo,
    });
    const roBusWs = await openTestWs(buildMixBridgeWsUrl(`ws://127.0.0.1:${roPort}/ws`, 3));
    const roCatMsg = await roBusWs.waitFor((m) => m.type === 'mix_catalog');
    if (roCatMsg.type !== 'mix_catalog') throw new Error('expected mix_catalog');
    const roCatalog = roCatMsg.catalog;

    const roOrch = new MixChatOrchestrator();
    let roPrefs: MixPreferences = makeTestMixPrefs(3);
    let roGroups: CustomGroupsByBus = {};
    let roWsCalls = 0;

    const makeRoCtx = () => ({
      busIndex: 3,
      sources: roCatalog.sources,
      prefs: roPrefs,
      groupsByBus: roGroups,
      inferredMeSourceIds: [],
      setPrefs: (n: MixPreferences) => {
        roPrefs = n;
      },
      setGroupsByBus: (n: CustomGroupsByBus) => {
        roGroups = n;
      },
      sendMixChat: async (params: {
        busIndex: number;
        text: string;
        meSourceIds: string[];
        stepSizeDb: number;
        origin: MixOrigin;
      }) => {
        roWsCalls += 1;
        const requestId = `ro-chat-${roWsCalls}`;
        roBusWs.ws.send(JSON.stringify({ type: 'mix_chat', requestId, ...params }));
        const reply = await roBusWs.waitFor(
          (m) => m.type === 'mix_action_result' && m.requestId === requestId,
        );
        if (reply.type !== 'mix_action_result') throw new Error('expected mix_action_result');
        return reply.result;
      },
      undoConsole: async () => ({ ok: false, busIndex: 3, code: 'UNEXPECTED' }),
    });

    // Local app settings succeed with zero WS traffic even under --read-only
    const localCreate = await roOrch.executePrompt('create a group for the drums', 'chat', makeRoCtx());
    expect(localCreate.kind).toBe('local_message');
    expect(roGroups[3]?.[0].name).toBe('Drums');
    expect(roWsCalls).toBe(0);

    // Group level adjustment goes to bridge and is rejected by --read-only
    const blockedRo = await roOrch.executePrompt('less Drums', 'chat', makeRoCtx());
    expect(blockedRo.kind).toBe('console_response');
    if (blockedRo.kind === 'console_response') {
      expect(blockedRo.response.ok).toBe(false);
      expect(blockedRo.response.code).toBe('READ_ONLY_ENFORCED');
    }
    expect(roWsCalls).toBe(1);

    await roBusWs.close();
    await roOpWs.close();
    await bridge!.stop();
    bridge = null;
    await stageSim!.stop();
    stageSim = null;
    await fohSim!.stop();
    fohSim = null;

    // Part B: $syscfg.tcplock ON blocks group console adjustments while local settings still work
    const dataDirLock = makeTmpDir();
    const { port: lockPort, ws: lockOpWs } = await startDualConsoleBridge({
      readOnly: false,
      dataDir: dataDirLock,
    });
    stageSim!.setTcpLocked(true);
    await lockOpWs.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.tcpLocked === true),
      4000,
    );

    const lockBusWs = await openTestWs(buildMixBridgeWsUrl(`ws://127.0.0.1:${lockPort}/ws`, 3));
    const lockCatMsg = await lockBusWs.waitFor((m) => m.type === 'mix_catalog');
    if (lockCatMsg.type !== 'mix_catalog') throw new Error('expected mix_catalog');

    const lockOrch = new MixChatOrchestrator();
    let lockPrefs: MixPreferences = makeTestMixPrefs(3);
    let lockGroups: CustomGroupsByBus = {};
    let lockWsCalls = 0;

    const makeLockCtx = () => ({
      busIndex: 3,
      sources: lockCatMsg.catalog.sources,
      prefs: lockPrefs,
      groupsByBus: lockGroups,
      inferredMeSourceIds: [],
      setPrefs: (n: MixPreferences) => {
        lockPrefs = n;
      },
      setGroupsByBus: (n: CustomGroupsByBus) => {
        lockGroups = n;
      },
      sendMixChat: async (params: {
        busIndex: number;
        text: string;
        meSourceIds: string[];
        stepSizeDb: number;
        origin: MixOrigin;
      }) => {
        lockWsCalls += 1;
        const requestId = `tcplock-chat-${lockWsCalls}`;
        lockBusWs.ws.send(JSON.stringify({ type: 'mix_chat', requestId, ...params }));
        const reply = await lockBusWs.waitFor(
          (m) => m.type === 'mix_action_result' && m.requestId === requestId,
        );
        if (reply.type !== 'mix_action_result') throw new Error('expected mix_action_result');
        return reply.result;
      },
      undoConsole: async () => ({ ok: false, busIndex: 3, code: 'UNEXPECTED' }),
    });

    await lockOrch.executePrompt('create a group for the drums', 'chat', makeLockCtx());
    expect(lockWsCalls).toBe(0);

    const blockedLock = await lockOrch.executePrompt('less Drums', 'chat', makeLockCtx());
    expect(blockedLock.kind).toBe('console_response');
    if (blockedLock.kind === 'console_response') {
      expect(blockedLock.response.ok).toBe(false);
      expect(blockedLock.response.code).toBe('CONSOLE_TCP_LOCKED');
    }

    await lockBusWs.close();
    await lockOpWs.close();
  });
});

