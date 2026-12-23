import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWingSnap, type ParsedWingSnapshot } from '../src/parser/wingSnapParser';
import { WING_DEFAULT_PORT } from './protocol/wingCodec';
import { discoverWingConsoles } from './protocol/wingDiscovery';
import { WingTcpReadOnlyClient, type WingSyncStats } from './protocol/wingTcpClient';
import { MockWingServer } from './simulator/mockWingServer';

export interface ProbeTarget {
  host: string;
  port: number;
  name: string;
  model: string;
  serial: string;
  firmware: string;
  simulated?: boolean;
}

export interface ProbeResult {
  parsed: ParsedWingSnapshot;
  tcpLocked: boolean;
  syncStats: WingSyncStats;
}

/**
 * Default timeout for read-only initial sync.
 * Shallow 0xdd walks on Behringer WING firmware 3.1 / 3.1.2 issue ~2,400 pipelined
 * definition requests; 15s gives ample headroom on slower LAN/Wi-Fi links while
 * still completing in <1s against local simulators and failing promptly if stalled.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

function formatSyncDiagnostics(stats: WingSyncStats): string[] {
  const totalValues = stats.matchedDataValues + stats.unmatchedDataValues;
  const durationSec = (stats.durationMs / 1000).toFixed(2);
  const prunedSuffix =
    stats.prunedContainers > 0 ? ` (${stats.prunedContainers} pruned)` : '';
  const truncatedSuffix = stats.defWalkTruncated ? ' [TRUNCATED]' : '';
  const unmatchedSuffix =
    stats.unmatchedDataValues > 0 && stats.prunedContainers > 0
      ? ' (includes pruned subtrees)'
      : '';
  return [
    `  [INFO] Def walk (${stats.defModeObserved}): ${stats.defRequestsSent} reqs (${stats.defResponsesReceived} done), ${stats.containerDefsResolved} containers${prunedSuffix}, ${stats.leafDefsResolved} leaves${truncatedSuffix}`,
    `  [INFO] Data sync values:  ${stats.matchedDataValues} matched, ${stats.unmatchedDataValues} unmatched of ${totalValues}${unmatchedSuffix} (${durationSec}s)`,
  ];
}

export async function probeConsoleReadOnly(
  target: ProbeTarget,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  options?: { quiet?: boolean },
): Promise<ProbeResult> {
  const log = options?.quiet ? () => {} : console.log;
  log(
    `\nProbing ${target.name} (${target.model}) @ ${target.host}:${target.port} [serial=${target.serial}, fw=${target.firmware}]`,
  );

  const client = new WingTcpReadOnlyClient({
    host: target.host,
    port: target.port,
    consoleName: target.name,
    consoleModel: target.model,
    firmware: target.firmware,
    snapshotDebounceMs: 25,
  });

  return await new Promise<ProbeResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      const stats = client.getSyncStats();
      client.stop();
      for (const line of formatSyncDiagnostics(stats)) {
        log(line);
      }
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for initial TCP 2222 sync (defReqs=${stats.defRequestsSent}, defDone=${stats.defResponsesReceived}, leaves=${stats.leafDefsResolved}, matched=${stats.matchedDataValues}, unmatched=${stats.unmatchedDataValues}).`,
        ),
      );
    }, timeoutMs);

    client.once('error', (err: Error) => {
      clearTimeout(timer);
      const stats = client.getSyncStats();
      client.stop();
      for (const line of formatSyncDiagnostics(stats)) {
        log(line);
      }
      reject(err);
    });

    client.once('snapshot', (rawSnapJson: string) => {
      clearTimeout(timer);
      const syncStats = client.getSyncStats();
      const tcpLocked = client.isTcpLocked;
      try {
        const parsed = parseWingSnap(rawSnapJson, { fileName: `${target.name}-probe.snap` });
        log('  [OK] Native TCP 2222 handshake & read-only sync succeeded.');
        for (const line of formatSyncDiagnostics(syncStats)) {
          log(line);
        }
        log(`  [INFO] Console tcplock:   ${tcpLocked ? 'LOCKED (remote writes blocked)' : 'Unlocked'}`);
        log(`  [INFO] Active inputs:     ${parsed.stats.activeInputs}`);
        log(`  [INFO] Active outputs:    ${parsed.stats.activeOutputs}`);
        log(`  [INFO] Active channels:   ${parsed.stats.activeChannels}`);
        log(`  [INFO] Active auxes:      ${parsed.stats.activeAuxes}`);
        log(`  [INFO] Named mix buses:   ${parsed.stats.namedBuses}`);
        log(`  [INFO] Pass-throughs:     ${parsed.stats.passthroughOutputs}`);
        client.stop();
        resolve({ parsed, tcpLocked, syncStats });
      } catch (err) {
        for (const line of formatSyncDiagnostics(syncStats)) {
          log(line);
        }
        client.stop();
        reject(err);
      }
    });

    client.start();
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const simMode = args.includes('--sim');
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const explicitHost = getArg('--host');
  const explicitPort = Number.parseInt(getArg('--port') ?? String(WING_DEFAULT_PORT), 10);
  const timeoutArg = Number.parseInt(getArg('--timeout') ?? String(DEFAULT_PROBE_TIMEOUT_MS), 10);
  const timeoutMs = Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : DEFAULT_PROBE_TIMEOUT_MS;

  console.log('WING Rig Hardware Probe (Phase 1 — 100% Read-Only)');
  console.log('Zero write commands are ever sent by this utility.\n');

  let sim: MockWingServer | null = null;
  try {
    const targets: ProbeTarget[] = [];

    if (simMode) {
      const __filename = fileURLToPath(import.meta.url);
      const __dirname = path.dirname(__filename);
      const wingRigRoot =
        path.basename(__dirname) === 'dist'
          ? path.resolve(__dirname, '..', '..')
          : path.resolve(__dirname, '..');
      const snapPath = path.resolve(wingRigRoot, 'fixtures', 'snapshots', 'SHC-Monitor.snap');
      sim = new MockWingServer({
        name: 'SHC-MONITOR',
        model: 'wing-rack',
        serial: 'SIM-PROBE-0001',
        firmware: '3.1.2-sim',
        initialSnapJson: fs.readFileSync(snapPath, 'utf8'),
      });
      await sim.start();
      const found = await discoverWingConsoles({
        skipBroadcast: true,
        unicastTargets: [{ host: sim.address, port: sim.udpPort, simulated: true }],
        timeoutMs: 400,
      });
      for (const f of found) {
        targets.push({
          host: f.ip,
          port: sim.tcpPort,
          name: f.name,
          model: f.model,
          serial: f.serial,
          firmware: f.firmware,
          simulated: true,
        });
      }
    } else {
      console.log('Running UDP 2222 discovery ("WING?")...');
      const found = await discoverWingConsoles({
        unicastTargets: explicitHost ? [{ host: explicitHost, port: explicitPort }] : [],
        skipBroadcast: Boolean(explicitHost),
        timeoutMs: 1500,
      });

      if (found.length === 0 && explicitHost) {
        console.log(
          `No UDP 2222 discovery reply from ${explicitHost}; attempting direct read-only TCP ${explicitPort} probe...`,
        );
        targets.push({
          host: explicitHost,
          port: explicitPort,
          name: explicitHost,
          model: 'wing',
          serial: 'unknown',
          firmware: 'unknown',
        });
      } else {
        for (const f of found) {
          targets.push({
            host: f.ip,
            port: f.port,
            name: f.name,
            model: f.model,
            serial: f.serial,
            firmware: f.firmware,
          });
        }
      }
    }

    if (targets.length === 0) {
      console.log('No Behringer WING consoles discovered on this subnet.');
      console.log('Tip: ensure WING SETUP -> REMOTE -> WING REMOTE is enabled, or pass --host <ip>.');
      return;
    }

    console.log(`Discovered ${targets.length} WING console(s).`);
    let failedCount = 0;
    for (const target of targets) {
      try {
        await probeConsoleReadOnly(target, timeoutMs);
      } catch (err) {
        failedCount += 1;
        console.error(
          `  [ERROR] Failed to probe ${target.name} @ ${target.host}:${target.port}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (failedCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (sim) {
      await sim.stop();
    }
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void main();
}
