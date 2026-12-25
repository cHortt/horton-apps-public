import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeServerMessage } from '../src/schema/live';
import type { MixActionResponse, MixBusSnapshot, MixCatalog, MixHistoryEntry } from '../src/mix/types';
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

  it('writes strictly to selected monitor bus under service-lock, shares undo/reset across chat and faders, and isolates FOH & other buses', async () => {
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

    // 5. Manual fader drag via WS: throttled commit=false + single commit=true entry
    const startAfterChat = chatBody.snapshot!.sends['ch:2'].levelDb;
    ws.ws.send(
      JSON.stringify({
        type: 'mix_set_send',
        busIndex: 3,
        kind: 'ch',
        index: 2,
        levelDb: -6,
        commit: false,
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
      expect(faderMsg.result.historyEntry?.origin).toBe('fader');
      expect(faderMsg.result.historyEntry?.changes[0].before).toBe(startAfterChat);
      expect(faderMsg.result.historyEntry?.changes[0].after).toBe(-4.5);

      // Cross-bus undo MUST be rejected (Bus 4 cannot undo Bus 3's entry)
      const badUndoRes = await fetch(`${baseUrl}/api/mix/bus/4/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rollbackId: faderMsg.result.historyEntry!.rollbackId }),
      });
      expect(badUndoRes.status).toBe(404);

      // Same-bus Undo restores ch:2 send level
      const undoRes = await fetch(`${baseUrl}/api/mix/bus/3/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rollbackId: faderMsg.result.historyEntry!.rollbackId }),
      });
      expect(undoRes.status).toBe(200);
      const undoBody = (await undoRes.json()) as MixActionResponse;
      expect(undoBody.snapshot!.sends['ch:2'].levelDb).toBe(startAfterChat);
    }

    // 6. Reset to Session Start restores Bus 3 back to ch1StartBus3
    const resetRes = await fetch(`${baseUrl}/api/mix/bus/3/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as MixActionResponse;
    expect(resetBody.ok).toBe(true);
    expect(resetBody.snapshot!.sends['ch:1'].levelDb).toBe(ch1StartBus3);

    // 7. Audit log distinguishes musician entries without breaking /api/v1/audit
    const auditRes = await fetch(`${baseUrl}/api/v1/audit?limit=20`, {
      headers: { Authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
    });
    expect(auditRes.status).toBe(200);
    const auditData = (await auditRes.json()) as { entries: Array<{ actor: string; busIndex?: number }> };
    expect(auditData.entries.some((e) => e.actor === 'musician' && e.busIndex === 3)).toBe(true);

    await ws.close();
  });

  it('blocks musician writes when bridge is started with hard --read-only lock', async () => {
    const { port, ws } = await startDualConsoleBridge({ readOnly: true });
    const baseUrl = `http://127.0.0.1:${port}`;

    // Reads still work
    const catRes = await fetch(`${baseUrl}/api/mix/catalog`);
    expect(catRes.status).toBe(200);

    // Chat write & direct fader write are both rejected with 403 READ_ONLY_ENFORCED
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

    await ws.close();
  });
});
