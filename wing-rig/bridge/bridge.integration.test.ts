import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeServerMessage, LiveBridgeHealth } from '../src/schema/live';
import type { RigDocument } from '../src/schema/rig';
import { createStagedEntry } from '../src/parser/snapPatcher';
import { MockWingServer } from './simulator/mockWingServer';
import { WingBridgeServer } from './server';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STAGE_SNAP_PATH = path.resolve(__dirname, '..', 'fixtures', 'snapshots', 'SHC-Monitor.snap');

function openTestWs(url: string): Promise<{
  ws: WebSocket;
  messages: BridgeServerMessage[];
  waitFor: (predicate: (m: BridgeServerMessage) => boolean, timeoutMs?: number) => Promise<BridgeServerMessage>;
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

    ws.addEventListener('error', (err) => {
      reject(err);
    });
  });
}

describe('WING LAN Bridge end-to-end integration (Phase 1 & Phase 2)', () => {
  let sim: MockWingServer | null = null;
  let bridge: WingBridgeServer | null = null;

  afterEach(async () => {
    if (bridge) {
      await bridge.stop();
      bridge = null;
    }
    if (sim) {
      await sim.stop();
      sim = null;
    }
  });

  it('discovers simulated WING, syncs SHC-Monitor.snap, preserves Layer 2 annotations, and streams live changes to multiple clients', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-TEST-9001',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      tcpLocked: false,
    });
    await sim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: true,
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [{ consoleNodeId: 'stage-wing', server: sim }],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-TEST-9001',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
      ],
    });

    const seededRig = structuredClone(bridge.store.getRig());
    seededRig.annotations.channels['stage-wing:in:A:1'] = {
      friendlyName: 'Kick In (Beta 91A)',
      cableTag: 'STG-A01',
      notes: 'Keep pad disengaged',
    };
    bridge.store.updateRigFromClient(seededRig);

    const { port } = await bridge.start();

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as LiveBridgeHealth;
    expect(health.readOnlyEnforced).toBe(true);
    expect(health.discoveredConsoles.some((d) => d.serial === 'SIM-TEST-9001')).toBe(true);

    const clientA = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    const clientB = await openTestWs(`ws://127.0.0.1:${port}/ws`);

    await clientA.waitFor((m) => m.type === 'hello');
    await clientA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
    );

    sim.mutatePath('io.in.A.1.name', 'Kick LIVE');
    sim.mutatePath('io.in.A.1.g', 27.5);
    sim.mutatePath('io.in.A.1.vph', true);

    const changeOnB = await clientB.waitFor(
      (m) => m.type === 'live_change' && m.event.path === 'io.in.A.1.name',
    );
    expect(changeOnB.type).toBe('live_change');

    const rigUpdateOnA = await clientA.waitFor(
      (m) =>
        m.type === 'rig_state' &&
        m.source === 'live-console' &&
        m.rig.nodes
          .find((n) => n.id === 'stage-wing')
          ?.portGroups.find((pg) => pg.code === 'A' && pg.direction === 'input')
          ?.channels.find((ch) => ch.slot === 1)?.rawName === 'Kick LIVE',
    );
    expect(rigUpdateOnA.type).toBe('rig_state');
    if (rigUpdateOnA.type === 'rig_state') {
      const rig: RigDocument = rigUpdateOnA.rig;
      expect(rig.annotations.channels['stage-wing:in:A:1']).toEqual({
        friendlyName: 'Kick In (Beta 91A)',
        cableTag: 'STG-A01',
        notes: 'Keep pad disengaged',
      });
    }

    await clientA.close();
    await clientB.close();
  });

  it('enforces PIN arming, drift & +48V/output gates, executes live TCP 2222 push, and supports 1-click pre-push rollback', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-TEST-9002',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      tcpLocked: false,
    });
    await sim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: false,
      initialPin: '4321',
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [{ consoleNodeId: 'stage-wing', server: sim }],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-TEST-9002',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
      ],
    });

    const { port } = await bridge.start();
    const clientA = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    const clientB = await openTestWs(`ws://127.0.0.1:${port}/ws`);

    const hello = await clientA.waitFor((m) => m.type === 'hello');
    expect(hello.type === 'hello' && hello.session.armed).toBe(false);

    await clientA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
    );

    // Stage a patch touching name, gain, +48V, and output routing
    const entries = [
      createStagedEntry('stage-wing', 'Update A.1 preamp', {
        type: 'set-input',
        group: 'A',
        slot: 1,
        name: 'Kick Pushed',
        gainDb: 30,
        phantom48v: true,
      }),
      createStagedEntry('stage-wing', 'Patch Out C.24 <- A.1', {
        type: 'set-output',
        group: 'C',
        slot: 24,
        sourceGroup: 'A',
        sourceSlot: 1,
      }),
    ];

    // Simulate external desk drift on A.1 name BEFORE previewing
    sim.mutatePath('io.in.A.1.name', 'Desk Renamed');
    await clientA.waitFor(
      (m) => m.type === 'live_change' && m.event.path === 'io.in.A.1.name' && m.event.value === 'Desk Renamed',
    );

    // 1. Unarmed client must be blocked from pushing
    clientA.ws.send(
      JSON.stringify({
        type: 'execute_push',
        requestId: 'req-unarmed',
        entries,
        confirmations: { phantom48v: true, outputRouting: true, acknowledgeDrift: true },
      }),
    );
    const unarmedRes = await clientA.waitFor(
      (m) => m.type === 'push_result' && m.requestId === 'req-unarmed',
    );
    expect(unarmedRes.type === 'push_result' && unarmedRes.ok).toBe(false);

    // 2. Arm session with PIN
    clientA.ws.send(JSON.stringify({ type: 'arm_session', pin: '4321' }));
    const armedMsg = await clientA.waitFor((m) => m.type === 'arm_status' && m.session.armed);
    expect(armedMsg.type).toBe('arm_status');

    // 3. Preview push with stale expected value -> detects drift & all risk flags
    const expectedValues = {
      'stage-wing': {
        'io.in.A.1.name': 'Kick Stale Expected',
      },
    };
    clientA.ws.send(
      JSON.stringify({
        type: 'preview_push',
        requestId: 'req-preview',
        entries,
        headampOwnerConsoleId: 'stage-wing',
        expectedValues,
      }),
    );
    const previewMsg = await clientA.waitFor(
      (m) => m.type === 'push_preview' && m.requestId === 'req-preview',
    );
    expect(previewMsg.type).toBe('push_preview');
    if (previewMsg.type === 'push_preview') {
      expect(previewMsg.preview.canPush).toBe(true);
      expect(previewMsg.preview.risks.touchesPhantom48v).toBe(true);
      expect(previewMsg.preview.risks.touchesOutputRouting).toBe(true);
      expect(previewMsg.preview.risks.hasDriftConflicts).toBe(true);
      expect(previewMsg.preview.conflicts[0].liveValue).toBe('Desk Renamed');
    }

    // 4. Attempting push without +48V confirmation must be rejected server-side
    clientA.ws.send(
      JSON.stringify({
        type: 'execute_push',
        requestId: 'req-no-48v',
        entries,
        expectedValues,
        confirmations: { phantom48v: false, outputRouting: true, acknowledgeDrift: true },
      }),
    );
    const blocked48v = await clientA.waitFor(
      (m) => m.type === 'push_result' && m.requestId === 'req-no-48v',
    );
    expect(blocked48v.type === 'push_result' && blocked48v.ok).toBe(false);

    // 5. Execute push with all confirmations -> writes over TCP 2222 and broadcasts to Client B
    clientA.ws.send(
      JSON.stringify({
        type: 'execute_push',
        requestId: 'req-push-ok',
        entries,
        headampOwnerConsoleId: 'stage-wing',
        expectedValues,
        confirmations: { phantom48v: true, outputRouting: true, acknowledgeDrift: true },
      }),
    );
    const pushOk = await clientA.waitFor(
      (m) => m.type === 'push_result' && m.requestId === 'req-push-ok',
    );
    expect(pushOk.type).toBe('push_result');
    let rollbackId = '';
    if (pushOk.type === 'push_result') {
      expect(pushOk.ok).toBe(true);
      expect(pushOk.totalWrites).toBeGreaterThanOrEqual(5);
      expect(pushOk.rollback?.id).toBeTruthy();
      rollbackId = pushOk.rollback!.id;
    }

    // Verify Client B received the live pushed state from the console
    const pushedOnB = await clientB.waitFor(
      (m) =>
        m.type === 'rig_state' &&
        m.source === 'live-console' &&
        m.rig.nodes
          .find((n) => n.id === 'stage-wing')
          ?.portGroups.find((pg) => pg.code === 'A' && pg.direction === 'input')
          ?.channels.find((ch) => ch.slot === 1)?.rawName === 'Kick Pushed',
    );
    expect(pushedOnB.type).toBe('rig_state');

    // 6. Execute 1-click Undo Live Push -> restores pre-push "Desk Renamed" value on console
    clientA.ws.send(
      JSON.stringify({
        type: 'rollback_push',
        requestId: 'req-rb',
        rollbackId,
      }),
    );
    const rbRes = await clientA.waitFor(
      (m) => m.type === 'rollback_result' && m.requestId === 'req-rb',
    );
    expect(rbRes.type === 'rollback_result' && rbRes.ok).toBe(true);

    const restoredOnB = await clientB.waitFor(
      (m) =>
        m.type === 'rig_state' &&
        m.source === 'live-console' &&
        m.rig.nodes
          .find((n) => n.id === 'stage-wing')
          ?.portGroups.find((pg) => pg.code === 'A' && pg.direction === 'input')
          ?.channels.find((ch) => ch.slot === 1)?.rawName === 'Desk Renamed',
    );
    expect(restoredOnB.type).toBe('rig_state');

    // 7. When console enables $syscfg.tcplock, preview & push must be blocked cleanly
    sim.setTcpLocked(true);
    await clientA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.tcpLocked === true),
    );
    clientA.ws.send(
      JSON.stringify({
        type: 'preview_push',
        requestId: 'req-tcplock',
        entries,
      }),
    );
    const lockedPreview = await clientA.waitFor(
      (m) => m.type === 'push_preview' && m.requestId === 'req-tcplock',
    );
    expect(lockedPreview.type === 'push_preview' && lockedPreview.preview.canPush).toBe(false);

    await clientA.close();
    await clientB.close();
  });
});
