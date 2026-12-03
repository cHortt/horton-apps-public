import dgram from 'node:dgram';
import net from 'node:net';
import {
  WING_CH_AUDIO_ENGINE,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  type WingNodeDefinition,
  computeDeterministicNodeHash,
  encodeNodeDefResponse,
  encodeNodeHashToken,
  encodePathTokens,
  encodeValueToken,
  formatWingDiscoveryReply,
} from '../protocol/wingCodec';

export interface MockWingServerOptions {
  name: string;
  model: string;
  serial: string;
  firmware: string;
  /** Raw Behringer WING .snap JSON string to seed the simulated console's ae_data */
  initialSnapJson: string;
  /** Host to bind (default 127.0.0.1) */
  host?: string;
  /** TCP port (0 = ephemeral port for tests) */
  tcpPort?: number;
  /** UDP discovery port (0 = ephemeral port for tests) */
  udpPort?: number;
  /** Initial $syscfg.tcplock state */
  tcpLocked?: boolean;
}

interface SimClientSession {
  socket: net.Socket;
  tx: WingTransportEncoder;
  rx: WingTransportDecoder;
  stream: WingStreamDecoder;
  currentPath: string[];
}

function getNestedNode(root: Record<string, unknown>, pathSegments: string[]): unknown {
  let cur: unknown = root;
  for (const seg of pathSegments) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setNestedNode(
  root: Record<string, unknown>,
  dottedPath: string,
  value: string | number | boolean,
): void {
  const parts = dottedPath.split('.').filter(Boolean);
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const k = parts[i];
    const next = cur[k];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      const fresh: Record<string, unknown> = {};
      cur[k] = fresh;
      cur = fresh;
    } else {
      cur = next as Record<string, unknown>;
    }
  }
  cur[parts[parts.length - 1]] = value;
}

function flagsForValue(val: unknown): number {
  if (val && typeof val === 'object' && !Array.isArray(val)) return 0 << 4; // node
  if (typeof val === 'string') return 7 << 4; // string
  if (typeof val === 'boolean') return 4 << 4; // int/bool
  if (typeof val === 'number') return Number.isInteger(val) ? 4 << 4 : 1 << 4; // int / linf
  return 0;
}

/**
 * Fixture-backed Mock Behringer WING Console Server.
 *
 * Speaks the exact official Behringer WING protocols:
 * - UDP discovery ("WING?" -> "WING,<ip>,<name>,<model>,<serial>,<firmware>")
 * - Native TCP 2222 Channel 2 (0xdf 0xd1) binary protocol (0xdd node definitions,
 *   0xdc subtree reads, 0xde terminators, and real-time 0xd7 <hash> <value> broadcasts)
 */
export class MockWingServer {
  readonly name: string;
  readonly model: string;
  readonly serial: string;
  readonly firmware: string;
  private readonly host: string;
  private readonly requestedTcpPort: number;
  private readonly requestedUdpPort: number;

  private rootTree: Record<string, unknown>;
  private tcpServer: net.Server | null = null;
  private udpServer: dgram.Socket | null = null;
  private readonly sessions = new Set<SimClientSession>();

  private actualTcpPort = 0;
  private actualUdpPort = 0;

  constructor(options: MockWingServerOptions) {
    this.name = options.name;
    this.model = options.model;
    this.serial = options.serial;
    this.firmware = options.firmware;
    this.host = options.host ?? '127.0.0.1';
    this.requestedTcpPort = options.tcpPort ?? 0;
    this.requestedUdpPort = options.udpPort ?? 0;

    const parsed = JSON.parse(options.initialSnapJson) as {
      ae_data?: Record<string, unknown>;
    };
    const ae = structuredClone(parsed.ae_data ?? {});
    this.rootTree = {
      ...ae,
      $syscfg: {
        tcplock: options.tcpLocked ?? false,
      },
    };
  }

  get tcpPort(): number {
    return this.actualTcpPort;
  }

  get udpPort(): number {
    return this.actualUdpPort;
  }

  get address(): string {
    return this.host;
  }

  get connectedClients(): number {
    return this.sessions.size;
  }

  async start(): Promise<{ host: string; tcpPort: number; udpPort: number }> {
    await this.startTcp();
    await this.startUdp();
    return {
      host: this.host,
      tcpPort: this.actualTcpPort,
      udpPort: this.actualUdpPort,
    };
  }

  async stop(): Promise<void> {
    for (const session of Array.from(this.sessions)) {
      session.socket.destroy();
    }
    this.sessions.clear();

    await new Promise<void>((resolve) => {
      if (!this.tcpServer) return resolve();
      this.tcpServer.close(() => resolve());
      this.tcpServer = null;
    });

    await new Promise<void>((resolve) => {
      if (!this.udpServer) return resolve();
      try {
        this.udpServer.close(() => resolve());
      } catch {
        resolve();
      }
      this.udpServer = null;
    });
  }

  /**
   * Simulates a physical knob turn, label rename, +48V toggle, or routing change on
   * the console and broadcasts the live update to every connected TCP client.
   */
  mutatePath(dottedPath: string, value: string | number | boolean): void {
    setNestedNode(this.rootTree, dottedPath, value);
    const hash = computeDeterministicNodeHash(dottedPath);
    const payload = Buffer.concat([encodeNodeHashToken(hash), encodeValueToken(value)]);

    for (const session of this.sessions) {
      if (!session.socket.destroyed) {
        const wire = session.tx.encode(WING_CH_AUDIO_ENGINE, payload);
        session.socket.write(wire);
      }
    }
  }

  /**
   * Toggles simulated $syscfg.tcplock and broadcasts the new lock state to connected clients.
   */
  setTcpLocked(locked: boolean): void {
    this.mutatePath('$syscfg.tcplock', locked);
  }

  private get isTcpLocked(): boolean {
    const syscfg = this.rootTree.$syscfg as Record<string, unknown> | undefined;
    return Boolean(syscfg?.tcplock);
  }

  private startTcp(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleClient(socket));
      server.once('error', reject);
      server.listen(this.requestedTcpPort, this.host, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.actualTcpPort = addr.port;
        }
        this.tcpServer = server;
        resolve();
      });
    });
  }

  private startUdp(): Promise<void> {
    return new Promise((resolve, reject) => {
      const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      udp.once('error', reject);
      udp.on('message', (msg, rinfo) => {
        const text = msg.toString('ascii').replace(/\0+$/g, '').trim();
        if (text === 'WING?') {
          const reply = formatWingDiscoveryReply({
            ip: this.host,
            name: this.name,
            model: this.model,
            serial: this.serial,
            firmware: this.firmware,
          });
          udp.send(reply, rinfo.port, rinfo.address);
        }
      });
      udp.bind(this.requestedUdpPort, this.host, () => {
        const addr = udp.address();
        this.actualUdpPort = addr.port;
        this.udpServer = udp;
        resolve();
      });
    });
  }

  private handleClient(socket: net.Socket): void {
    const session: SimClientSession = {
      socket,
      tx: new WingTransportEncoder(),
      rx: new WingTransportDecoder(),
      stream: new WingStreamDecoder(),
      currentPath: [],
    };
    this.sessions.add(session);

    socket.on('data', (chunk: Buffer) => {
      const ch2Bytes: number[] = [];
      session.rx.decode(chunk, (chId, byte) => {
        if (chId === WING_CH_AUDIO_ENGINE) {
          ch2Bytes.push(byte);
        }
      });
      if (ch2Bytes.length === 0) return;

      const tokens = session.stream.push(Uint8Array.from(ch2Bytes));
      for (const tok of tokens) {
        switch (tok.kind) {
          case 'root':
            session.currentPath = [];
            break;
          case 'up':
            session.currentPath.pop();
            break;
          case 'nodeName':
            session.currentPath.push(tok.name);
            break;
          case 'nodeIndex':
            session.currentPath.push(String(tok.index));
            break;
          case 'defReq':
            this.sendNodeDefs(session, session.currentPath);
            break;
          case 'dataReq':
            this.sendSubtreeData(session, session.currentPath);
            break;
          case 'int':
          case 'float':
          case 'rawFloat':
          case 'string': {
            // Behringer WING native Channel 2 write: path tokens followed by a value token.
            // When $syscfg.tcplock is ON, the console refuses remote writes.
            if (this.isTcpLocked || session.currentPath.length === 0) break;
            const dottedPath = session.currentPath.join('.');
            if (dottedPath.startsWith('$syscfg.')) break;
            this.mutatePath(dottedPath, tok.value);
            break;
          }
          default:
            break;
        }
      }
    });

    const cleanup = () => {
      this.sessions.delete(session);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private sendNodeDefs(session: SimClientSession, pathSegments: string[]): void {
    const chunks: Buffer[] = [];
    // First emit ancestor chain definitions so parent hashes always resolve
    const emittedHashes = new Set<number>();

    const emitDefForSegments = (segs: string[], val: unknown) => {
      const dotted = segs.join('.');
      const hash = computeDeterministicNodeHash(dotted);
      if (emittedHashes.has(hash)) return;
      emittedHashes.add(hash);

      const parentDotted = segs.slice(0, -1).join('.');
      const parentHash = parentDotted ? computeDeterministicNodeHash(parentDotted) : 0;
      const last = segs[segs.length - 1] ?? '';
      const isNum = /^\d+$/.test(last);

      const def: WingNodeDefinition = {
        parentHash,
        hash,
        index: isNum ? Number.parseInt(last, 10) : 0,
        name: isNum ? '' : last,
        longName: last,
        flags: flagsForValue(val),
        unit: 0,
        type: 'node',
        readOnly: false,
      };
      chunks.push(encodeNodeDefResponse(def));
    };

    for (let i = 1; i <= pathSegments.length; i += 1) {
      const prefix = pathSegments.slice(0, i);
      const val = getNestedNode(this.rootTree, prefix);
      if (val !== undefined) {
        emitDefForSegments(prefix, val);
      }
    }

    const target = getNestedNode(this.rootTree, pathSegments);
    const walk = (segs: string[], node: unknown) => {
      if (node === null || node === undefined) return;
      if (typeof node !== 'object' || Array.isArray(node)) {
        emitDefForSegments(segs, node);
        return;
      }
      emitDefForSegments(segs, node);
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        walk([...segs, k], v);
      }
    };

    if (target !== undefined) {
      walk(pathSegments, target);
    }

    chunks.push(Buffer.from([0xde]));
    const wire = session.tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks));
    session.socket.write(wire);
  }

  private sendSubtreeData(session: SimClientSession, pathSegments: string[]): void {
    const chunks: Buffer[] = [];
    const target = getNestedNode(this.rootTree, pathSegments);

    const walk = (segs: string[], node: unknown) => {
      if (node === null || node === undefined) return;
      if (
        typeof node === 'string' ||
        typeof node === 'number' ||
        typeof node === 'boolean'
      ) {
        chunks.push(encodePathTokens(segs.join('.')));
        chunks.push(encodeValueToken(node));
        return;
      }
      if (typeof node === 'object' && !Array.isArray(node)) {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          walk([...segs, k], v);
        }
      }
    };

    if (target !== undefined) {
      walk(pathSegments, target);
    }

    chunks.push(Buffer.from([0xde]));
    const wire = session.tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks));
    session.socket.write(wire);
  }
}
