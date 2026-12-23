import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeAuditEntry, BridgeServerMessage, LiveBridgeHealth } from '../src/schema/live';
import type { RigDocument } from '../src/schema/rig';
import { createStagedEntry } from '../src/parser/snapPatcher';
import { MockWingServer } from './simulator/mockWingServer';
import { SIMULATOR_DEV_BEARER } from './security/agentAuth';
import type { SignalFlowDiagnosticReport } from './api/diagnostics';
import { WingBridgeServer, buildSimulatedFohSnapJson } from './server';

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
  let fohSim: MockWingServer | null = null;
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
    if (fohSim) {
      await fohSim.stop();
      fohSim = null;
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

    expect(sim.defMode).toBe('shallow');
    expect(sim.dataAddressMode).toBe('hash');

    await clientA.waitFor((m) => m.type === 'hello');
    const liveHealthMsg = await clientA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live' && Boolean(c.stats)),
    );
    if (liveHealthMsg.type === 'health') {
      const stageStatus = liveHealthMsg.health.consoles.find((c) => c.consoleNodeId === 'stage-wing');
      expect(stageStatus?.stats?.activeInputs).toBeGreaterThan(0);
      expect(stageStatus?.stats?.activeOutputs).toBeGreaterThan(0);
      expect(stageStatus?.stats?.activeChannels).toBeGreaterThan(0);
      expect(stageStatus?.stats?.namedBuses).toBeGreaterThan(0);
    }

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

    // 2. Arm session with PIN and escalate bridge control mode from read-only -> rehearsal
    clientA.ws.send(JSON.stringify({ type: 'arm_session', pin: '4321' }));
    const armedMsg = await clientA.waitFor((m) => m.type === 'arm_status' && m.session.armed);
    expect(armedMsg.type).toBe('arm_status');

    // While still in default read-only mode, push must be rejected
    clientA.ws.send(
      JSON.stringify({
        type: 'execute_push',
        requestId: 'req-readonly-mode',
        entries,
        confirmations: { phantom48v: true, outputRouting: true, acknowledgeDrift: true },
      }),
    );
    const blockedReadOnly = await clientA.waitFor(
      (m) => m.type === 'push_result' && m.requestId === 'req-readonly-mode',
    );
    expect(blockedReadOnly.type === 'push_result' && blockedReadOnly.ok).toBe(false);

    // Escalate to rehearsal mode via PIN-armed booth UI session
    clientA.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 'req-mode-rehearsal',
        mode: 'rehearsal',
        reason: 'Integration test patch push',
      }),
    );
    const modeOk = await clientA.waitFor(
      (m) => m.type === 'mode_result' && m.requestId === 'req-mode-rehearsal',
    );
    expect(modeOk.type === 'mode_result' && modeOk.ok && modeOk.controlMode.mode === 'rehearsal').toBe(
      true,
    );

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

  it('streams Channel 3 live meters only to subscribed WS clients and reflects pre-fader vs post-fader mute state', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-METER-9003',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    await sim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: true,
      meterBroadcastIntervalMs: 80,
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [{ consoleNodeId: 'stage-wing', server: sim }],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-METER-9003',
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

    await clientA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
    );

    // Zero Channel 3 meter traffic before any client subscribes!
    expect(sim.meterRequestsReceived).toBe(0);

    // Mute CH 11 (Piano) on Stage WING while keeping CH 1 (Kick) active
    sim.mutatePath('ch.11.mute', true);

    // Only clientA opts in to live meters
    clientA.ws.send(JSON.stringify({ type: 'subscribe_meters', intervalMs: 75 }));
    const meterMsg = await clientA.waitFor(
      (m) =>
        m.type === 'meters' &&
        m.consoles.some(
          (c) =>
            c.consoleNodeId === 'stage-wing' &&
            c.readings.some((r) => r.kind === 'ch' && r.index === 11 && r.postFaderDb <= -89),
        ),
    );
    expect(meterMsg.type).toBe('meters');
    expect(sim.meterRequestsReceived).toBeGreaterThan(0);

    if (meterMsg.type === 'meters') {
      const stageMeters = meterMsg.consoles.find((c) => c.consoleNodeId === 'stage-wing')!;
      const kick = stageMeters.readings.find((r) => r.kind === 'ch' && r.index === 1)!;
      const piano = stageMeters.readings.find((r) => r.kind === 'ch' && r.index === 11)!;

      // Active unmuted Kick has live post-fader audio
      expect(kick.signalPresent).toBe(true);
      expect(kick.postFaderDb).toBeGreaterThan(-55);

      // Muted Piano is silent post-fader, yet STILL shows live pre-fader / input signal!
      expect(piano.signalPresent).toBe(false);
      expect(piano.postFaderDb).toBe(-90);
      expect(piano.preFaderDb).toBeGreaterThan(-50);
      expect(piano.inputDb).toBeGreaterThan(-50);
    }

    // Non-subscribed clientB must NEVER receive unsolicited meters frames
    expect(clientB.messages.some((m) => m.type === 'meters')).toBe(false);

    // Unsubscribing stops polling cleanly
    clientA.ws.send(JSON.stringify({ type: 'unsubscribe_meters' }));
    await clientA.waitFor(
      (m) => m.type === 'health' && m.health.meterStreamingActive === false,
    );

    await clientA.close();
    await clientB.close();
  });

  it('enforces Bearer 401/200 on /api/v1/* and runs cross-console signal-flow diagnostics (muted vs healthy vs no-signal)', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-DIAG-STAGE',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    fohSim = new MockWingServer({
      name: 'SHC-FOH-SIM',
      model: 'wing-compact',
      serial: 'SIM-DIAG-FOH',
      firmware: '3.1.2-test',
      initialSnapJson: buildSimulatedFohSnapJson(),
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    await sim.start();
    await fohSim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: true,
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [
        { consoleNodeId: 'stage-wing', server: sim },
        { consoleNodeId: 'foh-wing', server: fohSim },
      ],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-DIAG-STAGE',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
        {
          consoleNodeId: 'foh-wing',
          serial: 'SIM-DIAG-FOH',
          expectedName: 'SHC-FOH-SIM',
          model: 'wing-compact',
          staticIp: fohSim.address,
          port: fohSim.tcpPort,
          role: 'foh',
        },
      ],
    });

    const { port } = await bridge.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${SIMULATOR_DEV_BEARER}` };

    // Wait for both consoles to finish initial TCP sync
    const ws = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await ws.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.filter((c) => c.state === 'live').length === 2,
    );

    // 1. Missing or wrong Bearer must return 401 on all /api/v1/* and /mcp routes
    for (const ep of ['/api/v1/health', '/api/v1/rig', '/api/v1/meters', '/api/v1/diagnose?query=keys']) {
      const noAuth = await fetch(`${baseUrl}${ep}`);
      expect(noAuth.status).toBe(401);
      const wrongAuth = await fetch(`${baseUrl}${ep}`, {
        headers: { Authorization: 'Bearer wrong-credential-value' },
      });
      expect(wrongAuth.status).toBe(401);
    }

    // 2. Authenticated GET /api/v1/health, /api/v1/rig, /api/v1/meters
    const v1HealthRes = await fetch(`${baseUrl}/api/v1/health`, { headers: authHeaders });
    expect(v1HealthRes.status).toBe(200);
    const v1Health = (await v1HealthRes.json()) as { readOnlyApi: boolean; consoles: unknown[] };
    expect(v1Health.readOnlyApi).toBe(true);
    expect(v1Health.consoles).toHaveLength(2);

    const v1RigRes = await fetch(`${baseUrl}/api/v1/rig`, { headers: authHeaders });
    expect(v1RigRes.status).toBe(200);
    const v1Rig = (await v1RigRes.json()) as { rig: RigDocument; consoles: unknown[] };
    expect(v1Rig.rig.nodes.some((n) => n.id === 'stage-wing')).toBe(true);
    expect(v1Rig.rig.nodes.some((n) => n.id === 'foh-wing')).toBe(true);

    const v1MetersRes = await fetch(
      `${baseUrl}/api/v1/meters?consoleId=stage-wing&channels=1,11,bus1&windowMs=180`,
      { headers: authHeaders },
    );
    expect(v1MetersRes.status).toBe(200);
    const v1Meters = (await v1MetersRes.json()) as {
      consoles: Array<{ consoleNodeId: string; sampleCount: number; readings: Array<{ kind: string; index: number }> }>;
    };
    expect(v1Meters.consoles).toHaveLength(1);
    expect(v1Meters.consoles[0].sampleCount).toBeGreaterThanOrEqual(1);
    expect(v1Meters.consoles[0].readings.some((r) => r.kind === 'ch' && r.index === 1)).toBe(true);
    expect(v1Meters.consoles[0].readings.some((r) => r.kind === 'bus' && r.index === 1)).toBe(true);

    // 3. Compound cross-console diagnosis: mute FOH Piano (ch 11) while Stage Piano is live
    fohSim.mutatePath('ch.11.mute', true);
    await ws.waitFor(
      (m) =>
        m.type === 'live_change' &&
        m.event.consoleNodeId === 'foh-wing' &&
        m.event.path === 'ch.11.mute' &&
        m.event.value === true,
    );

    const diagMutedRes = await fetch(`${baseUrl}/api/v1/diagnose`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: "why isn't piano working?", windowMs: 180 }),
    });
    expect(diagMutedRes.status).toBe(200);
    const diagMuted = (await diagMutedRes.json()) as SignalFlowDiagnosticReport;
    expect(diagMuted.readOnly).toBe(true);
    // Traces BOTH stage-wing and foh-wing
    expect(diagMuted.matches.some((m) => m.consoleNodeId === 'stage-wing')).toBe(true);
    expect(diagMuted.matches.some((m) => m.consoleNodeId === 'foh-wing')).toBe(true);
    // Top candidate root cause identifies FOH Piano muted with live pre-fader audio!
    const fohMuteCause = diagMuted.candidateRootCauses.find(
      (c) => c.code === 'channel_muted' && c.consoleId === 'foh-wing',
    );
    expect(fohMuteCause).toBeDefined();
    expect(fohMuteCause?.explanation).toContain('pre-fader');

    // 4. Unmute FOH Piano -> diagnosis reports signal_healthy
    fohSim.mutatePath('ch.11.mute', false);
    await ws.waitFor(
      (m) =>
        m.type === 'live_change' &&
        m.event.consoleNodeId === 'foh-wing' &&
        m.event.path === 'ch.11.mute' &&
        m.event.value === false,
    );

    const diagHealthyRes = await fetch(
      `${baseUrl}/api/v1/diagnose?query=foh%20piano&windowMs=180`,
      { headers: authHeaders },
    );
    expect(diagHealthyRes.status).toBe(200);
    const diagHealthy = (await diagHealthyRes.json()) as SignalFlowDiagnosticReport;
    expect(diagHealthy.candidateRootCauses[0]?.code).toBe('signal_healthy');

    // 5. Simulate dead cable on Stage A.15 (Piano) -> detects no_input_signal
    sim.setSimulatedInputSignal('A', 15, -90);
    const diagDeadRes = await fetch(
      `${baseUrl}/api/v1/diagnose?query=stage-wing%20ch%2011&windowMs=180`,
      { headers: authHeaders },
    );
    expect(diagDeadRes.status).toBe(200);
    const diagDead = (await diagDeadRes.json()) as SignalFlowDiagnosticReport;
    expect(diagDead.candidateRootCauses.some((c) => c.code === 'no_input_signal')).toBe(true);

    // 6. Write HTTP methods are rejected cleanly
    const putRes = await fetch(`${baseUrl}/api/v1/rig`, { method: 'PUT', headers: authHeaders });
    expect(putRes.status).toBe(405);

    await ws.close();
  });

  it('serves authenticated read-only Streamable HTTP /mcp (initialize, tools/list, tools/call)', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-MCP-STAGE',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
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
          serial: 'SIM-MCP-STAGE',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
      ],
    });

    const { port } = await bridge.start();
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    const ws = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await ws.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
    );

    // Unauthenticated /mcp must return 401
    const unauth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);

    const mcpPost = async (body: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        jsonrpc: string;
        id: number;
        result?: Record<string, unknown>;
        error?: unknown;
      };
    };

    // 1. initialize
    const init = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest-mcp-client', version: '1.0.0' },
      },
    });
    expect(init.error).toBeUndefined();
    expect((init.result?.serverInfo as { name?: string })?.name).toBe('wing-rig-bridge');

    // 2. tools/list -> all Phase 2 read-only, mode, Tier 1, Tier 2, and Undo tools with accurate annotations
    const list = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const tools = (list.result?.tools ?? []) as Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
      };
    }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      'confirm_staged_change',
      'diagnose_signal_flow',
      'get_bridge_mode',
      'get_meters',
      'get_rig',
      'set_bus_send',
      'set_channel_mute',
      'set_channel_processing',
      'set_fader_level',
      'set_safety_lock',
      'stage_high_risk_change',
      'undo_action',
    ]);
    const toolByName = new Map(tools.map((t) => [t.name, t]));
    for (const roName of ['get_rig', 'get_meters', 'diagnose_signal_flow', 'get_bridge_mode', 'stage_high_risk_change']) {
      expect(toolByName.get(roName)?.annotations?.readOnlyHint).toBe(true);
      expect(toolByName.get(roName)?.annotations?.destructiveHint).toBe(false);
    }
    expect(toolByName.get('confirm_staged_change')?.annotations?.destructiveHint).toBe(true);
    expect(toolByName.get('confirm_staged_change')?.annotations?.readOnlyHint).toBe(false);
    expect(toolByName.get('set_channel_mute')?.annotations?.readOnlyHint).toBe(false);
    expect(toolByName.get('set_channel_mute')?.annotations?.idempotentHint).toBe(true);
    expect(toolByName.get('undo_action')?.annotations?.readOnlyHint).toBe(false);

    // 3. tools/call -> get_rig (compact) includes controlMode
    const rigCall = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_rig', arguments: { compact: true } },
    });
    const rigText = ((rigCall.result?.content as Array<{ text: string }>)?.[0]?.text ?? '');
    const rigJson = JSON.parse(rigText) as {
      readOnly: boolean;
      controlMode: string;
      readOnlyEnforced: boolean;
      summary?: { consoles: unknown[] };
    };
    expect(rigJson.readOnly).toBe(true);
    expect(rigJson.controlMode).toBe('read-only');
    expect(rigJson.readOnlyEnforced).toBe(true);
    expect(rigJson.summary?.consoles.length).toBeGreaterThanOrEqual(1);

    // 4. tools/call -> get_meters
    const metersCall = await mcpPost({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'get_meters',
        arguments: { consoleId: 'stage-wing', channels: '1,11', windowMs: 180 },
      },
    });
    const metersText = ((metersCall.result?.content as Array<{ text: string }>)?.[0]?.text ?? '');
    const metersJson = JSON.parse(metersText) as {
      readOnly: boolean;
      consoles: Array<{ consoleNodeId: string; readings: Array<{ kind: string; index: number }> }>;
    };
    expect(metersJson.readOnly).toBe(true);
    expect(metersJson.consoles[0]?.readings.length).toBe(2);

    // 5. tools/call -> diagnose_signal_flow defaults to compact: true
    sim.mutatePath('ch.12.mute', true);
    await ws.waitFor(
      (m) => m.type === 'live_change' && m.event.path === 'ch.12.mute' && m.event.value === true,
    );
    const diagCall = await mcpPost({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'diagnose_signal_flow',
        arguments: { query: 'synth', windowMs: 180 },
      },
    });
    const diagText = ((diagCall.result?.content as Array<{ text: string }>)?.[0]?.text ?? '');
    const diagJson = JSON.parse(diagText) as SignalFlowDiagnosticReport;
    expect(diagJson.readOnly).toBe(true);
    expect(diagJson.compact).toBe(true);
    expect(diagJson.maxMatches).toBe(5);
    expect(diagJson.candidateRootCauses.some((c) => c.code === 'channel_muted')).toBe(true);

    // 6. --read-only hard lock blocks agent mode changes and writes via MCP
    const modeLockCall = await mcpPost({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'set_safety_lock',
        arguments: { mode: 'rehearsal', reason: 'Attempt escalation' },
      },
    });
    expect(modeLockCall.result?.isError).toBe(true);

    await ws.close();
  });

  it('enforces Phase 2 safety modes: read-only default, --read-only hard lock, agent de-escalate-only, PIN-gated UI escalation, and 1-click kill switch', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-MODE-STAGE',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    await sim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: false,
      initialPin: '2468',
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [{ consoleNodeId: 'stage-wing', server: sim }],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-MODE-STAGE',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
      ],
    });

    const { port } = await bridge.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
      'Content-Type': 'application/json',
    };

    const uiA = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    const uiB = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await uiA.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
    );

    // 1. Default boot mode is read-only; agent reads mode and CANNOT escalate
    const getModeRes = await fetch(`${baseUrl}/api/v1/mode`, { headers: authHeaders });
    expect(getModeRes.status).toBe(200);
    const mode0 = (await getModeRes.json()) as { mode: string; readOnlyEnforced: boolean };
    expect(mode0.mode).toBe('read-only');
    expect(mode0.readOnlyEnforced).toBe(false);

    const agentEscalate = await fetch(`${baseUrl}/api/v1/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'rehearsal', reason: 'Agent trying to escalate' }),
    });
    expect(agentEscalate.status).toBe(403);

    // Tier 1 write is blocked in read-only mode (403)
    const blockedMute = await fetch(`${baseUrl}/api/v1/tier1/mute`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        consoleNodeId: 'stage-wing',
        kind: 'ch',
        index: 1,
        muted: true,
        reason: 'Should be blocked in read-only',
      }),
    });
    expect(blockedMute.status).toBe(403);

    // 2. Unarmed booth UI CANNOT escalate to rehearsal
    uiA.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 'unarmed-esc',
        mode: 'rehearsal',
      }),
    );
    const unarmedEscRes = await uiA.waitFor(
      (m) => m.type === 'mode_result' && m.requestId === 'unarmed-esc',
    );
    expect(unarmedEscRes.type === 'mode_result' && unarmedEscRes.ok).toBe(false);

    // 3. Booth UI escalates to rehearsal with inline PIN -> broadcasts control_mode to uiB
    uiA.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 'pin-esc',
        mode: 'rehearsal',
        pin: '2468',
        reason: 'Soundcheck starting',
      }),
    );
    const pinEscRes = await uiA.waitFor(
      (m) => m.type === 'mode_result' && m.requestId === 'pin-esc',
    );
    expect(pinEscRes.type === 'mode_result' && pinEscRes.ok && pinEscRes.controlMode.mode === 'rehearsal').toBe(
      true,
    );
    const broadcastToB = await uiB.waitFor(
      (m) => m.type === 'control_mode' && m.controlMode.mode === 'rehearsal',
    );
    expect(broadcastToB.type).toBe('control_mode');

    // 4. Unarmed booth UI B CAN drop immediately to service-lock in 1 click WITHOUT PIN!
    uiB.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 'kill-switch',
        mode: 'service-lock',
        reason: 'Emergency kill switch',
      }),
    );
    const killRes = await uiB.waitFor(
      (m) => m.type === 'mode_result' && m.requestId === 'kill-switch',
    );
    expect(killRes.type === 'mode_result' && killRes.ok && killRes.controlMode.mode === 'service-lock').toBe(
      true,
    );

    // 5. Agent CANNOT unlock service-lock (even to read-only) and writes stay blocked (403)
    const agentUnlock = await fetch(`${baseUrl}/api/v1/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'read-only', reason: 'Attempt unlock' }),
    });
    expect(agentUnlock.status).toBe(403);

    const blockedInLock = await fetch(`${baseUrl}/api/v1/tier1/mute`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        consoleNodeId: 'stage-wing',
        kind: 'ch',
        index: 1,
        muted: true,
        reason: 'Blocked in service-lock',
      }),
    });
    expect(blockedInLock.status).toBe(403);

    // 6. PIN-armed UI A unlocks service-lock back to rehearsal, then Agent CAN de-escalate to read-only
    uiA.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 're-arm-reh',
        mode: 'rehearsal',
      }),
    );
    await uiA.waitFor((m) => m.type === 'mode_result' && m.requestId === 're-arm-reh' && m.ok);

    const agentDrop = await fetch(`${baseUrl}/api/v1/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'read-only', reason: 'Agent finished rehearsal tweaks' }),
    });
    expect(agentDrop.status).toBe(200);
    const dropJson = (await agentDrop.json()) as { ok: boolean; controlMode: { mode: string } };
    expect(dropJson.ok).toBe(true);
    expect(dropJson.controlMode.mode).toBe('read-only');

    await uiA.close();
    await uiB.close();
  });

  it('executes Tier 1 writes (mute, ±6 dB fader, bus send, processing), enforces caps & tcplock, persists audit.jsonl across restart, and reverts via Undo', async () => {
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wing-rig-p2-t1-'));
    try {
      const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
      sim = new MockWingServer({
        name: 'SHC-MONITOR',
        model: 'wing-rack',
        serial: 'SIM-T1-STAGE',
        firmware: '3.1.2-test',
        initialSnapJson: stageSnapJson,
        host: '127.0.0.1',
        tcpPort: 0,
        udpPort: 0,
      });
      await sim.start();

      const startBridgeWithDataDir = async () => {
        const b = new WingBridgeServer({
          host: '127.0.0.1',
          port: 0,
          mode: 'simulator',
          dataDir: tmpDataDir,
          readOnly: false,
          initialPin: '5555',
          skipBroadcastDiscovery: true,
          discoveryIntervalMs: 0,
          simulators: [{ consoleNodeId: 'stage-wing', server: sim! }],
          initialBindings: [
            {
              consoleNodeId: 'stage-wing',
              serial: 'SIM-T1-STAGE',
              expectedName: 'SHC-MONITOR',
              model: 'wing-rack',
              staticIp: sim!.address,
              port: sim!.tcpPort,
              role: 'stage',
            },
          ],
        });
        const started = await b.start();
        return { b, port: started.port };
      };

      const firstRun = await startBridgeWithDataDir();
      bridge = firstRun.b;
      const baseUrl = `http://127.0.0.1:${firstRun.port}`;
      const authHeaders = {
        Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
        'Content-Type': 'application/json',
      };

      const ws = await openTestWs(`ws://127.0.0.1:${firstRun.port}/ws`);
      await ws.waitFor(
        (m) =>
          m.type === 'health' &&
          m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
      );

      // Escalate to rehearsal mode via booth UI PIN
      ws.ws.send(
        JSON.stringify({
          type: 'set_control_mode',
          requestId: 't1-reh',
          mode: 'rehearsal',
          pin: '5555',
        }),
      );
      await ws.waitFor((m) => m.type === 'mode_result' && m.requestId === 't1-reh' && m.ok);

      // 1. Tier 1 Mute on ch.1 -> succeeds & broadcasts audit_entry
      const muteRes = await fetch(`${baseUrl}/api/v1/tier1/mute`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          muted: true,
          reason: 'Mute kick during drum swap',
        }),
      });
      expect(muteRes.status).toBe(200);
      const muteBody = (await muteRes.json()) as {
        ok: boolean;
        rollbackId: string;
        changes: Array<{ path: string; before: unknown; after: unknown }>;
      };
      expect(muteBody.ok).toBe(true);
      expect(muteBody.changes[0]).toMatchObject({ path: 'ch.1.mute', before: false, after: true });
      await ws.waitFor((m) => m.type === 'audit_entry' && m.entry.rollbackId === muteBody.rollbackId);

      // Main/MTX/DCA mute MUST be rejected on Tier 1 with Tier 2 escalation hint
      const dcaMuteReject = await fetch(`${baseUrl}/api/v1/tier1/mute`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'dca',
          index: 1,
          muted: true,
          reason: 'Attempt DCA mute on Tier 1',
        }),
      });
      expect(dcaMuteReject.status).toBe(403);
      const dcaErr = (await dcaMuteReject.json()) as { escalateToTier2?: boolean; code: string };
      expect(dcaErr.escalateToTier2).toBe(true);
      expect(dcaErr.code).toBe('TIER2_REQUIRED');

      // 2. Tier 1 Bounded Fader (±6 dB cap)
      const faderTooBig = await fetch(`${baseUrl}/api/v1/tier1/fader`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          deltaDb: 9,
          reason: 'Too large jump',
        }),
      });
      expect(faderTooBig.status).toBe(403);
      expect(((await faderTooBig.json()) as { escalateToTier2?: boolean }).escalateToTier2).toBe(true);

      const faderOk = await fetch(`${baseUrl}/api/v1/tier1/fader`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          deltaDb: 3.5,
          reason: 'Nudge kick +3.5 dB',
        }),
      });
      expect(faderOk.status).toBe(200);
      const faderBody = (await faderOk.json()) as {
        ok: boolean;
        rollbackId: string;
        changes: Array<{ before: number; after: number }>;
      };
      expect(faderBody.ok).toBe(true);
      expect(Math.abs(faderBody.changes[0].after - faderBody.changes[0].before - 3.5)).toBeLessThan(0.2);

      // 3. Tier 1 Bus Send (on + bounded delta) + cap rejection
      const sendTooBig = await fetch(`${baseUrl}/api/v1/tier1/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          busIndex: 1,
          deltaDb: 8,
          reason: 'Too large send move',
        }),
      });
      expect(sendTooBig.status).toBe(403);

      const sendOk = await fetch(`${baseUrl}/api/v1/tier1/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          busIndex: 1,
          on: false,
          deltaDb: -2,
          reason: 'Lower kick in Bus 1 monitor',
        }),
      });
      expect(sendOk.status).toBe(200);
      const sendBody = (await sendOk.json()) as { ok: boolean; changes: Array<{ path: string }> };
      expect(sendBody.changes.map((c) => c.path)).toEqual(['ch.1.send.1.on', 'ch.1.send.1.lvl']);

      // 4. Tier 1 Processing bypass (gate, dyn, preins, postins)
      const procOk = await fetch(`${baseUrl}/api/v1/tier1/processing`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          index: 1,
          gateOn: false,
          dynOn: false,
          preInsertOn: true,
          postInsertOn: true,
          reason: 'Bypass gate/dyn and engage inserts during soundcheck',
        }),
      });
      expect(procOk.status).toBe(200);
      const procBody = (await procOk.json()) as {
        ok: boolean;
        changes: Array<{ path: string; after: boolean }>;
      };
      expect(procBody.changes.map((c) => c.path)).toEqual([
        'ch.1.gate.on',
        'ch.1.dyn.on',
        'ch.1.preins.on',
        'ch.1.postins.on',
      ]);

      // 5. Console $syscfg.tcplock ON blocks Tier 1 writes cleanly (409)
      sim.setTcpLocked(true);
      await ws.waitFor(
        (m) =>
          m.type === 'health' &&
          m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.tcpLocked === true),
      );
      const lockedWrite = await fetch(`${baseUrl}/api/v1/tier1/mute`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          consoleNodeId: 'stage-wing',
          kind: 'ch',
          index: 1,
          muted: false,
          reason: 'Blocked by tcplock',
        }),
      });
      expect(lockedWrite.status).toBe(409);
      sim.setTcpLocked(false);
      await ws.waitFor(
        (m) =>
          m.type === 'health' &&
          m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.tcpLocked === false),
      );

      // Verify audit.jsonl was written on disk
      const auditRes = await fetch(`${baseUrl}/api/v1/audit?limit=20`, { headers: authHeaders });
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as { ok: boolean; entries: BridgeAuditEntry[] };
      expect(auditJson.entries.length).toBe(4);
      expect(fs.existsSync(path.join(tmpDataDir, 'audit.jsonl'))).toBe(true);

      // 6. Restart bridge using same dataDir -> audit history survives & Undo restores exact prior value!
      await ws.close();
      await bridge.stop();
      bridge = null;

      const secondRun = await startBridgeWithDataDir();
      bridge = secondRun.b;
      const baseUrl2 = `http://127.0.0.1:${secondRun.port}`;
      const ws2 = await openTestWs(`ws://127.0.0.1:${secondRun.port}/ws`);
      const hello2 = await ws2.waitFor((m) => m.type === 'hello');
      expect(hello2.type === 'hello' && (hello2.auditEntries?.length ?? 0)).toBe(4);

      await ws2.waitFor(
        (m) =>
          m.type === 'health' &&
          m.health.consoles.some((c) => c.consoleNodeId === 'stage-wing' && c.state === 'live'),
      );

      // Re-enable rehearsal mode after restart (always boots read-only!)
      ws2.ws.send(
        JSON.stringify({
          type: 'set_control_mode',
          requestId: 't1-reh-2',
          mode: 'rehearsal',
          pin: '5555',
        }),
      );
      await ws2.waitFor((m) => m.type === 'mode_result' && m.requestId === 't1-reh-2' && m.ok);

      // Undo the original ch.1 mute from before restart via REST /api/v1/undo
      const undoRes = await fetch(`${baseUrl2}/api/v1/undo`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ rollbackId: muteBody.rollbackId, reason: 'Unmute kick after restart' }),
      });
      expect(undoRes.status).toBe(200);
      const undoJson = (await undoRes.json()) as {
        ok: boolean;
        revertedRollbackId: string;
        changes: Array<{ path: string; before: unknown; after: unknown }>;
      };
      expect(undoJson.ok).toBe(true);
      expect(undoJson.revertedRollbackId).toBe(muteBody.rollbackId);
      expect(undoJson.changes[0]).toMatchObject({ path: 'ch.1.mute', before: true, after: false });

      // Double-undo must be rejected cleanly (409)
      const doubleUndo = await fetch(`${baseUrl2}/api/v1/undo`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ rollbackId: muteBody.rollbackId }),
      });
      expect(doubleUndo.status).toBe(409);

      // Booth UI 1-click Undo via WS `undo_audit` restores the fader move
      ws2.ws.send(
        JSON.stringify({
          type: 'undo_audit',
          requestId: 'ws-undo-fdr',
          rollbackId: faderBody.rollbackId,
          reason: 'Booth UI revert kick fader',
        }),
      );
      const wsUndoRes = await ws2.waitFor(
        (m) => m.type === 'undo_result' && m.requestId === 'ws-undo-fdr',
      );
      expect(wsUndoRes.type === 'undo_result' && wsUndoRes.ok).toBe(true);

      await ws2.close();
    } finally {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  it('enforces Tier 2 staging -> single-use TTL confirmToken -> risk flags (+48V, gain, DCA/Main mute, non-headamp-owner) & dual-console linked route + Undo', async () => {
    const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
    sim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-T2-STAGE',
      firmware: '3.1.2-test',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    fohSim = new MockWingServer({
      name: 'SHC-FOH-SIM',
      model: 'wing-compact',
      serial: 'SIM-T2-FOH',
      firmware: '3.1.2-test',
      initialSnapJson: buildSimulatedFohSnapJson(),
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    await sim.start();
    await fohSim.start();

    bridge = new WingBridgeServer({
      host: '127.0.0.1',
      port: 0,
      mode: 'simulator',
      readOnly: false,
      initialPin: '9876',
      confirmTokenTtlMs: 250,
      skipBroadcastDiscovery: true,
      discoveryIntervalMs: 0,
      simulators: [
        { consoleNodeId: 'stage-wing', server: sim },
        { consoleNodeId: 'foh-wing', server: fohSim },
      ],
      initialBindings: [
        {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-T2-STAGE',
          expectedName: 'SHC-MONITOR',
          model: 'wing-rack',
          staticIp: sim.address,
          port: sim.tcpPort,
          role: 'stage',
        },
        {
          consoleNodeId: 'foh-wing',
          serial: 'SIM-T2-FOH',
          expectedName: 'SHC-FOH-SIM',
          model: 'wing-compact',
          staticIp: fohSim.address,
          port: fohSim.tcpPort,
          role: 'foh',
        },
      ],
    });

    const { port } = await bridge.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${SIMULATOR_DEV_BEARER}`,
      'Content-Type': 'application/json',
    };

    const ws = await openTestWs(`ws://127.0.0.1:${port}/ws`);
    await ws.waitFor(
      (m) =>
        m.type === 'health' &&
        m.health.consoles.filter((c) => c.state === 'live').length === 2,
    );

    // Arm rehearsal mode via PIN
    ws.ws.send(
      JSON.stringify({
        type: 'set_control_mode',
        requestId: 't2-reh',
        mode: 'rehearsal',
        pin: '9876',
      }),
    );
    await ws.waitFor((m) => m.type === 'mode_result' && m.requestId === 't2-reh' && m.ok);

    // 1. Stage high-risk batch: +48V on non-headamp-owner FOH + large preamp gain + DCA mute + Main mute
    const stageRes = await fetch(`${baseUrl}/api/v1/tier2/stage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        operations: [
          { type: 'phantom48v', consoleNodeId: 'foh-wing', group: 'C', slot: 1, enabled: true },
          { type: 'preamp_gain', consoleNodeId: 'stage-wing', group: 'A', slot: 1, gainDb: 32 },
          { type: 'master_mute', consoleNodeId: 'foh-wing', kind: 'dca', index: 1, muted: true },
          { type: 'master_mute', consoleNodeId: 'foh-wing', kind: 'main', index: 1, muted: true },
        ],
      }),
    });
    expect(stageRes.status).toBe(200);
    const staged = (await stageRes.json()) as {
      ok: boolean;
      confirmToken: string;
      expiresAt: string;
      preview: {
        risks: {
          touchesPhantom48v: boolean;
          touchesLargeGainJump: boolean;
          touchesMasterOrDcaMute: boolean;
          touchesNonHeadampOwner: boolean;
        };
        totalWrites: number;
      };
    };
    expect(staged.ok).toBe(true);
    expect(staged.confirmToken).toBeTruthy();
    expect(staged.preview.risks.touchesPhantom48v).toBe(true);
    expect(staged.preview.risks.touchesLargeGainJump).toBe(true);
    expect(staged.preview.risks.touchesMasterOrDcaMute).toBe(true);
    expect(staged.preview.risks.touchesNonHeadampOwner).toBe(true);
    expect(staged.preview.totalWrites).toBe(4);

    // Staging MUST perform zero console writes!
    expect(bridge.auditLog.getRecent(10)).toHaveLength(0);

    // 2. Confirm missing required risk booleans -> rejected (400)
    const missingFlags = await fetch(`${baseUrl}/api/v1/tier2/confirm`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirmToken: staged.confirmToken,
        reason: 'Missing confirmations',
        confirmPhantom48v: true,
      }),
    });
    expect(missingFlags.status).toBe(400);

    // 3. Confirm with all required risk flags -> executes across both consoles
    const confirmOk = await fetch(`${baseUrl}/api/v1/tier2/confirm`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirmToken: staged.confirmToken,
        reason: 'Approved Tier 2 rehearsal check',
        confirmPhantom48v: true,
        confirmLargeGainJump: true,
        confirmMasterOrDcaMute: true,
        confirmNonHeadampOwner: true,
      }),
    });
    expect(confirmOk.status).toBe(200);
    const confirmed = (await confirmOk.json()) as {
      ok: boolean;
      rollbackId: string;
      consoleNodeId: string;
      changes: Array<{ consoleNodeId: string; path: string; after: unknown }>;
    };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.consoleNodeId).toBe('multi');
    expect(confirmed.changes).toHaveLength(4);

    // 4. Reusing consumed confirmToken -> rejected (409)
    const replay = await fetch(`${baseUrl}/api/v1/tier2/confirm`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirmToken: staged.confirmToken,
        reason: 'Replay attempt',
        confirmPhantom48v: true,
        confirmLargeGainJump: true,
        confirmMasterOrDcaMute: true,
        confirmNonHeadampOwner: true,
      }),
    });
    expect(replay.status).toBe(409);

    // 5. Expired confirmToken -> rejected (400)
    const shortStageRes = await fetch(`${baseUrl}/api/v1/tier2/stage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        operations: [
          { type: 'fader_jump', consoleNodeId: 'foh-wing', kind: 'ch', index: 11, levelDb: -30 },
        ],
      }),
    });
    const shortStaged = (await shortStageRes.json()) as { confirmToken: string };
    await new Promise((r) => setTimeout(r, 310));
    const expiredRes = await fetch(`${baseUrl}/api/v1/tier2/confirm`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirmToken: shortStaged.confirmToken,
        reason: 'Too late',
        confirmLargeGainJump: true,
      }),
    });
    expect(expiredRes.status).toBe(400);

    // 6. Coordinated linked dual-console routing via StagedPatchEntry[] + single atomic cross-console Undo
    const linkedEntries = [
      createStagedEntry('stage-wing', 'Stage split Out C.24 <- A.2', {
        type: 'set-output',
        group: 'C',
        slot: 24,
        sourceGroup: 'A',
        sourceSlot: 2,
      }),
      createStagedEntry('foh-wing', 'FOH CH 2 name & route <- C.24', {
        type: 'set-channel-strip',
        kind: 'ch',
        index: 2,
        name: 'Snare Top',
        sourceGroup: 'C',
        sourceSlot: 24,
      }),
    ];

    const linkedStageRes = await fetch(`${baseUrl}/api/v1/tier2/stage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ entries: linkedEntries }),
    });
    expect(linkedStageRes.status).toBe(200);
    const linkedStaged = (await linkedStageRes.json()) as {
      ok: boolean;
      confirmToken: string;
      preview: { risks: { touchesOutputRouting: boolean }; consoleNodeIds: string[] };
    };
    expect(linkedStaged.preview.risks.touchesOutputRouting).toBe(true);
    expect(linkedStaged.preview.consoleNodeIds.sort()).toEqual(['foh-wing', 'stage-wing']);

    const linkedConfirmRes = await fetch(`${baseUrl}/api/v1/tier2/confirm`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirmToken: linkedStaged.confirmToken,
        reason: 'Route snare split Stage -> FOH',
        confirmOutputRouting: true,
      }),
    });
    expect(linkedConfirmRes.status).toBe(200);
    const linkedConfirmed = (await linkedConfirmRes.json()) as {
      ok: boolean;
      rollbackId: string;
      consoleNodeId: string;
    };
    expect(linkedConfirmed.ok).toBe(true);
    expect(linkedConfirmed.consoleNodeId).toBe('multi');

    // Undo the linked dual-console route via MCP undo_action -> reverts BOTH consoles atomically!
    const mcpUndoRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'undo_action',
          arguments: {
            rollbackId: linkedConfirmed.rollbackId,
            reason: 'Revert linked route across both consoles',
          },
        },
      }),
    });
    expect(mcpUndoRes.status).toBe(200);
    const mcpUndoJson = (await mcpUndoRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(mcpUndoJson.result?.isError).toBeFalsy();
    const undoPayload = JSON.parse(mcpUndoJson.result?.content?.[0]?.text ?? '{}') as {
      ok: boolean;
      revertedRollbackId: string;
      changes: Array<{ consoleNodeId: string; path: string; after: unknown }>;
    };
    expect(undoPayload.ok).toBe(true);
    expect(undoPayload.revertedRollbackId).toBe(linkedConfirmed.rollbackId);
    expect(undoPayload.changes.some((c) => c.consoleNodeId === 'stage-wing')).toBe(true);
    expect(
      undoPayload.changes.some(
        (c) => c.consoleNodeId === 'foh-wing' && c.path === 'ch.2.name' && c.after === 'Snare',
      ),
    ).toBe(true);

    await ws.close();
  });
});
