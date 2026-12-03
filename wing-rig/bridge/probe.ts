import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWingSnap } from '../src/parser/wingSnapParser';
import { WING_DEFAULT_PORT } from './protocol/wingCodec';
import { discoverWingConsoles } from './protocol/wingDiscovery';
import { WingTcpReadOnlyClient } from './protocol/wingTcpClient';
import { MockWingServer } from './simulator/mockWingServer';

interface ProbeTarget {
  host: string;
  port: number;
  name: string;
  model: string;
  serial: string;
  firmware: string;
  simulated?: boolean;
}

async function probeConsoleReadOnly(target: ProbeTarget, timeoutMs = 5000): Promise<void> {
  console.log(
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

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.stop();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for initial TCP 2222 sync.`));
    }, timeoutMs);

    client.once('error', (err: Error) => {
      clearTimeout(timer);
      client.stop();
      reject(err);
    });

    client.once('snapshot', (rawSnapJson: string) => {
      clearTimeout(timer);
      try {
        const parsed = parseWingSnap(rawSnapJson, { fileName: `${target.name}-probe.snap` });
        console.log('  [OK] Native TCP 2222 handshake & read-only sync succeeded.');
        console.log(`  [INFO] Console tcplock:   ${client.isTcpLocked ? 'LOCKED (remote writes blocked)' : 'Unlocked'}`);
        console.log(`  [INFO] Active inputs:     ${parsed.stats.activeInputs}`);
        console.log(`  [INFO] Active outputs:    ${parsed.stats.activeOutputs}`);
        console.log(`  [INFO] Active channels:   ${parsed.stats.activeChannels}`);
        console.log(`  [INFO] Active auxes:      ${parsed.stats.activeAuxes}`);
        console.log(`  [INFO] Named mix buses:   ${parsed.stats.namedBuses}`);
        console.log(`  [INFO] Pass-throughs:     ${parsed.stats.passthroughOutputs}`);
        client.stop();
        resolve();
      } catch (err) {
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
    for (const target of targets) {
      try {
        await probeConsoleReadOnly(target);
      } catch (err) {
        console.error(
          `  [ERROR] Failed to probe ${target.name} @ ${target.host}:${target.port}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  } finally {
    if (sim) {
      await sim.stop();
    }
  }
}

void main();
