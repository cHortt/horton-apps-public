import dgram from 'node:dgram';
import type { WingDiscoveryInfo } from '../../src/schema/live';
import {
  WING_DEFAULT_PORT,
  WING_DISCOVERY_QUERY,
  parseWingDiscoveryReply,
} from './wingCodec';

export interface WingDiscoveryOptions {
  /** Broadcast address (default "255.255.255.255") */
  broadcastAddress?: string;
  /** Target UDP port (default 2222) */
  port?: number;
  /** Additional unicast host/port probes (e.g. routed VLAN static IPs or local simulator) */
  unicastTargets?: Array<{ host: string; port?: number; simulated?: boolean }>;
  /** How long to listen for replies in milliseconds (default 1200) */
  timeoutMs?: number;
  /** Skip UDP broadcast (useful in simulator-only or unit tests) */
  skipBroadcast?: boolean;
}

/**
 * Discovers Behringer WING consoles on the local subnet by sending the official
 * 5-byte UDP "WING?" datagram to port 2222 (plus optional unicast static IPs).
 * Deduplicates consoles by hardware serial number.
 */
export async function discoverWingConsoles(
  options: WingDiscoveryOptions = {},
): Promise<WingDiscoveryInfo[]> {
  const broadcastAddress = options.broadcastAddress ?? '255.255.255.255';
  const port = options.port ?? WING_DEFAULT_PORT;
  const timeoutMs = options.timeoutMs ?? 1200;
  const unicastTargets = options.unicastTargets ?? [];

  const simulatedPorts = new Set<string>(
    unicastTargets
      .filter((t) => t.simulated)
      .map((t) => `${t.host}:${t.port ?? port}`),
  );

  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const foundBySerial = new Map<string, WingDiscoveryInfo>();
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // Ignore close races
      }
      resolve(Array.from(foundBySerial.values()));
    };

    socket.on('error', () => {
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      const isSim = simulatedPorts.has(`${rinfo.address}:${rinfo.port}`);
      const parsed = parseWingDiscoveryReply(msg, rinfo.address, rinfo.port, isSim);
      if (!parsed) return;
      foundBySerial.set(parsed.serial, parsed);
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Broadcast may not be allowed in restricted sandboxes; unicast probes still run
      }

      if (!options.skipBroadcast) {
        socket.send(WING_DISCOVERY_QUERY, port, broadcastAddress, () => {
          // Ignore send errors on interfaces without broadcast routes
        });
      }

      for (const target of unicastTargets) {
        const targetPort = target.port ?? port;
        socket.send(WING_DISCOVERY_QUERY, targetPort, target.host, () => {
          // Ignore individual unreachable unicast hosts
        });
      }

      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
    });
  });
}
