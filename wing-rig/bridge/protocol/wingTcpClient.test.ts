import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWingSnap } from '../../src/parser/wingSnapParser';
import { probeConsoleReadOnly } from '../probe';
import { MockWingServer } from '../simulator/mockWingServer';
import {
  WING_CH_AUDIO_ENGINE,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  computeDeterministicNodeHash,
  encodeNodeDefResponse,
  encodeNodeHashToken,
  encodeValueToken,
} from './wingCodec';
import {
  WingTcpReadOnlyClient,
  shouldWalkContainerPath,
} from './wingTcpClient';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STAGE_SNAP_PATH = path.resolve(__dirname, '..', '..', 'fixtures', 'snapshots', 'SHC-Monitor.snap');
const STAGE_SNAP_RAW = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');

async function syncClientOnce(
  client: WingTcpReadOnlyClient,
  timeoutMs = 10_000,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.stop();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for client sync`));
    }, timeoutMs);

    client.once('error', (err: Error) => {
      clearTimeout(timer);
      client.stop();
      reject(err);
    });

    client.once('snapshot', (snapJson: string) => {
      clearTimeout(timer);
      resolve(snapJson);
    });

    client.start();
  });
}

describe('WingTcpClient hierarchical 0xdd definition resolution (Behringer WING firmware 3.1 / 3.1.2)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('prunes unused DSP-heavy containers while keeping all parser, diagnostics, and patch paths', () => {
    // Allowed tracked containers
    expect(shouldWalkContainerPath('$syscfg')).toBe(true);
    expect(shouldWalkContainerPath('io.in')).toBe(true);
    expect(shouldWalkContainerPath('io.in.A')).toBe(true);
    expect(shouldWalkContainerPath('io.in.A.1')).toBe(true);
    expect(shouldWalkContainerPath('io.out.C.24')).toBe(true);
    expect(shouldWalkContainerPath('ch')).toBe(true);
    expect(shouldWalkContainerPath('ch.1')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.in')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.in.conn')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.in.set')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.flt')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.gate')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.dyn')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.preins')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.postins')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.send')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.send.16')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.main')).toBe(true);
    expect(shouldWalkContainerPath('ch.1.main.1')).toBe(true);
    expect(shouldWalkContainerPath('aux.4.send.1')).toBe(true);
    expect(shouldWalkContainerPath('bus.12')).toBe(true);
    expect(shouldWalkContainerPath('main.1')).toBe(true);
    expect(shouldWalkContainerPath('mtx.1')).toBe(true);
    expect(shouldWalkContainerPath('dca.1')).toBe(true);
    expect(shouldWalkContainerPath('mgrp.1')).toBe(true);
    expect(shouldWalkContainerPath('cfg.mon.1')).toBe(true);

    // Pruned DSP / matrix-send / nested sub-containers
    expect(shouldWalkContainerPath('$syscfg.net')).toBe(false);
    expect(shouldWalkContainerPath('io.in.USR.1.user')).toBe(false);
    expect(shouldWalkContainerPath('io.in.OSC.1.osc')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.eq')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.peq')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.gatesc')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.dynsc')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.dynxo')).toBe(false);
    expect(shouldWalkContainerPath('ch.1.send.MX1')).toBe(false);
    expect(shouldWalkContainerPath('aux.1.eq')).toBe(false);
    expect(shouldWalkContainerPath('aux.1.send.MX8')).toBe(false);
    expect(shouldWalkContainerPath('bus.1.eq')).toBe(false);
    expect(shouldWalkContainerPath('bus.1.send')).toBe(false);
    expect(shouldWalkContainerPath('main.1.dly')).toBe(false);
    expect(shouldWalkContainerPath('mtx.1.eq')).toBe(false);
    expect(shouldWalkContainerPath('cfg.mon.1.eq')).toBe(false);
    expect(shouldWalkContainerPath('cfg.mon.1.dly')).toBe(false);
  });

  it('fully populates ae_data subtrees and $syscfg.tcplock against default shallow-def hash-addressed MockWingServer', async () => {
    const sim = new MockWingServer({
      name: 'SIM-WING',
      model: 'wing-rack',
      serial: 'SIM-SHALLOW-001',
      firmware: '3.1.2-sim',
      initialSnapJson: STAGE_SNAP_RAW,
      tcpLocked: true,
    });
    await sim.start();
    cleanups.push(() => sim.stop());

    expect(sim.defMode).toBe('shallow');
    expect(sim.dataAddressMode).toBe('hash');

    const client = new WingTcpReadOnlyClient({
      host: sim.address,
      port: sim.tcpPort,
      consoleName: sim.name,
      consoleModel: sim.model,
      firmware: sim.firmware,
    });
    cleanups.push(async () => client.stop());

    const snapJson = await syncClientOnce(client);
    const stats = client.getSyncStats();
    const ae = client.getAeData() as Record<string, Record<string, unknown>>;

    // Verify all core subtrees and $syscfg.tcplock populated
    expect(ae.io?.in).toBeDefined();
    expect(ae.io?.out).toBeDefined();
    expect(ae.ch).toBeDefined();
    expect(ae.aux).toBeDefined();
    expect(ae.bus).toBeDefined();
    expect(ae.main).toBeDefined();
    expect(ae.mtx).toBeDefined();
    expect(ae.dca).toBeDefined();
    expect(ae.mgrp).toBeDefined();
    expect(ae.cfg?.mon).toBeDefined();
    expect(client.isTcpLocked).toBe(true);
    expect(client.getParameterValue('$syscfg.tcplock')).toBe(true);

    // Verify hash <-> path bidirectional resolution for leaf parameters including indexed segments
    for (const leafPath of [
      'io.in.A.1.name',
      'io.in.A.11.g',
      'io.in.A.11.vph',
      'io.out.C.1.grp',
      'io.out.C.1.in',
      'ch.1.in.conn.grp',
      'ch.1.send.1.on',
      'ch.1.main.1.on',
      'bus.12.busmono',
      'main.1.name',
      'mtx.1.name',
      'cfg.mon.1.src',
      '$syscfg.tcplock',
    ]) {
      const expectedHash = computeDeterministicNodeHash(leafPath);
      expect(client.getResolvedHash(leafPath)).toBe(expectedHash);
      expect(client.getResolvedPath(expectedHash)).toBe(leafPath);
    }

    // Verify diagnostics stats
    expect(stats.defModeObserved).toBe('shallow');
    expect(stats.defRequestsSent).toBe(sim.defRequestsReceived);
    expect(stats.defResponsesReceived).toBe(stats.defRequestsSent);
    expect(stats.defWalkTruncated).toBe(false);
    expect(stats.prunedContainers).toBeGreaterThan(0);
    expect(stats.containerDefsResolved).toBeGreaterThan(1000);
    expect(stats.leafDefsResolved).toBeGreaterThan(10_000);
    expect(stats.matchedDataValues).toBeGreaterThan(10_000);
    expect(stats.dataRequestsSent).toBe(sim.dataRequestsReceived);
    expect(stats.dataResponsesReceived).toBe(stats.dataRequestsSent);

    // Verify parsed RigDocument stats match parsing the raw fixture directly
    const parsedLive = parseWingSnap(snapJson, {
      fileName: 'live.snap',
      consoleNodeId: 'stage-wing',
      importedAt: '2026-01-01T00:00:00.000Z',
    });
    const parsedFixture = parseWingSnap(STAGE_SNAP_RAW, {
      fileName: 'live.snap',
      consoleNodeId: 'stage-wing',
      importedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsedLive.stats).toEqual(parsedFixture.stats);
    expect(parsedLive.stats.activeInputs).toBeGreaterThan(0);
    expect(parsedLive.stats.activeOutputs).toBeGreaterThan(0);
    expect(parsedLive.stats.activeChannels).toBeGreaterThan(0);
    expect(parsedLive.stats.namedBuses).toBeGreaterThan(0);
  });

  it('produces identical parsed output in shallow-def and recursive-def simulator modes without redundant requests', async () => {
    const shallowSim = new MockWingServer({
      name: 'SIM-SHALLOW',
      model: 'wing-rack',
      serial: 'SIM-PARITY-S',
      firmware: '3.1.2-sim',
      initialSnapJson: STAGE_SNAP_RAW,
      defMode: 'shallow',
      dataAddressMode: 'hash',
    });
    const recursiveSim = new MockWingServer({
      name: 'SIM-RECURSIVE',
      model: 'wing-rack',
      serial: 'SIM-PARITY-R',
      firmware: '3.1.2-sim',
      initialSnapJson: STAGE_SNAP_RAW,
      defMode: 'recursive',
      dataAddressMode: 'hash',
    });
    await shallowSim.start();
    await recursiveSim.start();
    cleanups.push(() => shallowSim.stop(), () => recursiveSim.stop());

    const shallowClient = new WingTcpReadOnlyClient({
      host: shallowSim.address,
      port: shallowSim.tcpPort,
      consoleName: 'PARITY-WING',
      consoleModel: 'wing-rack',
      firmware: '3.1.2-sim',
    });
    const recursiveClient = new WingTcpReadOnlyClient({
      host: recursiveSim.address,
      port: recursiveSim.tcpPort,
      consoleName: 'PARITY-WING',
      consoleModel: 'wing-rack',
      firmware: '3.1.2-sim',
    });
    cleanups.push(async () => shallowClient.stop(), async () => recursiveClient.stop());

    const [shallowSnap, recursiveSnap] = await Promise.all([
      syncClientOnce(shallowClient),
      syncClientOnce(recursiveClient),
    ]);

    const shallowStats = shallowClient.getSyncStats();
    const recursiveStats = recursiveClient.getSyncStats();

    expect(shallowStats.defModeObserved).toBe('shallow');
    expect(recursiveStats.defModeObserved).toBe('recursive');
    // Recursive firmware delivers entire subtrees on root requests -> only 11 root 0xdd requests!
    expect(recursiveSim.defRequestsReceived).toBe(11);
    expect(recursiveStats.defRequestsSent).toBe(11);
    expect(recursiveStats.unmatchedDataValues).toBe(0);
    expect(shallowSim.defRequestsReceived).toBeGreaterThan(1000);

    const parsedShallow = parseWingSnap(shallowSnap, {
      fileName: 'parity.snap',
      consoleNodeId: 'stage-wing',
      importedAt: '2026-01-01T00:00:00.000Z',
    });
    const parsedRecursive = parseWingSnap(recursiveSnap, {
      fileName: 'parity.snap',
      consoleNodeId: 'stage-wing',
      importedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(parsedShallow.stats).toEqual(parsedRecursive.stats);
    expect(parsedShallow.inputsByGroup).toEqual(parsedRecursive.inputsByGroup);
    expect(parsedShallow.outputsByGroup).toEqual(parsedRecursive.outputsByGroup);
    expect(parsedShallow.consoleNode.channelStrips).toEqual(
      parsedRecursive.consoleNode.channelStrips,
    );
    expect(parsedShallow.consoleNode.mixBuses).toEqual(parsedRecursive.consoleNode.mixBuses);
  });

  it('keeps sync correlation intact when keepalive heartbeats interleave during a shallow def walk', async () => {
    const sim = new MockWingServer({
      name: 'SIM-KEEPALIVE',
      model: 'wing-rack',
      serial: 'SIM-KA-001',
      firmware: '3.1.2-sim',
      initialSnapJson: STAGE_SNAP_RAW,
      defMode: 'shallow',
      dataAddressMode: 'hash',
      tcpLocked: false,
    });
    await sim.start();
    cleanups.push(() => sim.stop());

    const client = new WingTcpReadOnlyClient({
      host: sim.address,
      port: sim.tcpPort,
      consoleName: sim.name,
      consoleModel: sim.model,
      firmware: sim.firmware,
      keepaliveIntervalMs: 15,
      defWalkConcurrency: 8,
    });
    cleanups.push(async () => client.stop());

    const snapJson = await syncClientOnce(client);
    const parsed = parseWingSnap(snapJson, { fileName: 'ka.snap', consoleNodeId: 'stage-wing' });
    const fixture = parseWingSnap(STAGE_SNAP_RAW, { fileName: 'ka.snap', consoleNodeId: 'stage-wing' });

    expect(parsed.stats).toEqual(fixture.stats);
    expect(client.isSynced).toBe(true);
    expect(client.isTcpLocked).toBe(false);
    // Keepalive fired at least once in addition to the 11 subtree data requests
    expect(sim.dataRequestsReceived).toBeGreaterThanOrEqual(11);
  });

  it('succeeds via probeConsoleReadOnly against shallow-def MockWingServer with non-zero stats', async () => {
    const sim = new MockWingServer({
      name: 'SIM-PROBE',
      model: 'wing-rack',
      serial: 'SIM-PROBE-TEST',
      firmware: '3.1.2-sim',
      initialSnapJson: STAGE_SNAP_RAW,
    });
    await sim.start();
    cleanups.push(() => sim.stop());

    const result = await probeConsoleReadOnly(
      {
        host: sim.address,
        port: sim.tcpPort,
        name: sim.name,
        model: sim.model,
        serial: sim.serial,
        firmware: sim.firmware,
        simulated: true,
      },
      10_000,
      { quiet: true },
    );

    expect(result.tcpLocked).toBe(false);
    expect(result.parsed.stats.activeInputs).toBeGreaterThan(0);
    expect(result.parsed.stats.activeOutputs).toBeGreaterThan(0);
    expect(result.parsed.stats.activeChannels).toBeGreaterThan(0);
    expect(result.parsed.stats.namedBuses).toBeGreaterThan(0);
    expect(result.syncStats.defModeObserved).toBe('shallow');
    expect(result.syncStats.leafDefsResolved).toBeGreaterThan(10_000);
    expect(result.syncStats.matchedDataValues).toBeGreaterThan(10_000);
  });

  it('terminates with a bounded number of 0xdd requests on cyclic or deeply nested container graphs', async () => {
    let defRequestsSeen = 0;

    const server = net.createServer((socket) => {
      const tx = new WingTransportEncoder();
      const rx = new WingTransportDecoder();
      const stream = new WingStreamDecoder();
      let currentPath: string[] = [];

      socket.on('data', (chunk: Buffer) => {
        const ch2: number[] = [];
        rx.decode(chunk, (chId, b) => {
          if (chId === WING_CH_AUDIO_ENGINE) ch2.push(b);
        });
        for (const tok of stream.push(Uint8Array.from(ch2))) {
          if (tok.kind === 'root') currentPath = [];
          else if (tok.kind === 'up') currentPath.pop();
          else if (tok.kind === 'nodeName') currentPath.push(tok.name);
          else if (tok.kind === 'nodeIndex') currentPath.push(String(tok.index));
          else if (tok.kind === 'defReq') {
            defRequestsSeen += 1;
            const reqDotted = currentPath.join('.');
            const reqHash = computeDeterministicNodeHash(reqDotted);
            const chunks: Buffer[] = [];

            if (reqDotted === '$syscfg') {
              chunks.push(
                encodeNodeDefResponse({
                  parentHash: reqHash,
                  hash: computeDeterministicNodeHash('$syscfg.tcplock'),
                  index: 0,
                  name: 'tcplock',
                  longName: 'tcplock',
                  flags: 4 << 4,
                  unit: 0,
                  type: 'int',
                  readOnly: false,
                }),
              );
            } else if (reqDotted === 'io.in' || reqDotted.startsWith('io.in.')) {
              // Pathological server: emits BOTH a cyclic container pointing back to io.in's hash
              // AND a freshly hashed deeper child container on every request.
              chunks.push(
                encodeNodeDefResponse({
                  parentHash: reqHash,
                  hash: computeDeterministicNodeHash('io.in'),
                  index: 0,
                  name: 'loop',
                  longName: 'loop',
                  flags: 0,
                  unit: 0,
                  type: 'node',
                  readOnly: false,
                }),
              );
              const nextChild = `${reqDotted}.n${defRequestsSeen}`;
              chunks.push(
                encodeNodeDefResponse({
                  parentHash: reqHash,
                  hash: computeDeterministicNodeHash(nextChild),
                  index: 0,
                  name: `n${defRequestsSeen}`,
                  longName: `n${defRequestsSeen}`,
                  flags: 0,
                  unit: 0,
                  type: 'node',
                  readOnly: false,
                }),
              );
            }

            chunks.push(Buffer.from([0xde]));
            socket.write(tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks)));
          } else if (tok.kind === 'dataReq') {
            const reqDotted = currentPath.join('.');
            const chunks: Buffer[] = [];
            if (reqDotted === '$syscfg.tcplock') {
              chunks.push(encodeNodeHashToken(computeDeterministicNodeHash('$syscfg.tcplock')));
              chunks.push(encodeValueToken(false));
            }
            chunks.push(Buffer.from([0xde]));
            socket.write(tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks)));
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    const maxDefRequests = 25;
    const client = new WingTcpReadOnlyClient({
      host: '127.0.0.1',
      port: addr.port,
      pruneUnusedContainers: false,
      maxDefRequests,
      maxDefDepth: 20,
      defWalkConcurrency: 4,
    });
    cleanups.push(async () => client.stop());

    await syncClientOnce(client, 5_000);
    const stats = client.getSyncStats();

    expect(defRequestsSeen).toBeLessThanOrEqual(maxDefRequests);
    expect(stats.defRequestsSent).toBeLessThanOrEqual(maxDefRequests);
    expect(stats.defResponsesReceived).toBe(stats.defRequestsSent);
    expect(stats.defWalkTruncated).toBe(true);
    expect(client.isSynced).toBe(true);
  });

  it('surfaces a clear error instead of an empty snapshot when incoming data hashes are mostly unmatched', async () => {
    const server = net.createServer((socket) => {
      const tx = new WingTransportEncoder();
      const rx = new WingTransportDecoder();
      const stream = new WingStreamDecoder();
      let currentPath: string[] = [];

      socket.on('data', (chunk: Buffer) => {
        const ch2: number[] = [];
        rx.decode(chunk, (chId, b) => {
          if (chId === WING_CH_AUDIO_ENGINE) ch2.push(b);
        });
        for (const tok of stream.push(Uint8Array.from(ch2))) {
          if (tok.kind === 'root') currentPath = [];
          else if (tok.kind === 'up') currentPath.pop();
          else if (tok.kind === 'nodeName') currentPath.push(tok.name);
          else if (tok.kind === 'nodeIndex') currentPath.push(String(tok.index));
          else if (tok.kind === 'defReq') {
            // Broken server: returns zero leaf defs so hashes remain unresolved
            socket.write(tx.encode(WING_CH_AUDIO_ENGINE, Buffer.from([0xde])));
          } else if (tok.kind === 'dataReq') {
            const reqDotted = currentPath.join('.');
            const chunks: Buffer[] = [];
            if (reqDotted === 'io.in' || reqDotted === 'io.out' || reqDotted === 'ch') {
              for (let i = 1; i <= 5; i += 1) {
                chunks.push(encodeNodeHashToken(computeDeterministicNodeHash(`${reqDotted}.unknown.${i}`)));
                chunks.push(encodeValueToken(`val-${i}`));
              }
            }
            chunks.push(Buffer.from([0xde]));
            socket.write(tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks)));
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    const client = new WingTcpReadOnlyClient({
      host: '127.0.0.1',
      port: addr.port,
    });
    cleanups.push(async () => client.stop());

    let emittedSnapshot = false;
    client.on('snapshot', () => {
      emittedSnapshot = true;
    });

    await expect(syncClientOnce(client, 5_000)).rejects.toThrow(/unknown node hashes/i);
    expect(emittedSnapshot).toBe(false);
    expect(client.isSynced).toBe(false);

    const stats = client.getSyncStats();
    expect(stats.matchedDataValues).toBe(0);
    expect(stats.unmatchedDataValues).toBe(15);
  });
});
