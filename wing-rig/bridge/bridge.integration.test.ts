import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeServerMessage, LiveBridgeHealth } from '../src/schema/live';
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

    // 2. tools/list -> strictly 3 read-only tools
    const list = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const tools = (list.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      'diagnose_signal_flow',
      'get_meters',
      'get_rig',
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    // 3. tools/call -> get_rig (compact)
    const rigCall = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_rig', arguments: { compact: true } },
    });
    const rigText = ((rigCall.result?.content as Array<{ text: string }>)?.[0]?.text ?? '');
    const rigJson = JSON.parse(rigText) as { readOnly: boolean; summary?: { consoles: unknown[] } };
    expect(rigJson.readOnly).toBe(true);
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

    // 5. tools/call -> diagnose_signal_flow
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
    expect(diagJson.candidateRootCauses.some((c) => c.code === 'channel_muted')).toBe(true);

    await ws.close();
  });
});
