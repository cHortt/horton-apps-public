import dgram from 'node:dgram';
import net from 'node:net';
import {
  WING_CH_AUDIO_ENGINE,
  WING_CH_METERS,
  WING_METER_CEILING_DB,
  WING_METER_FLOOR_DB,
  WingMeterRequestDecoder,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  type WingMeterDescriptor,
  type WingMeterSample,
  type WingNodeDefinition,
  computeDeterministicNodeHash,
  encodeMeterResponse,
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
  /**
   * 0xdd node definition response mode (default: `'shallow'`).
   * - `'shallow'`: returns only immediate child definitions of the requested node,
   *   mirroring real Behringer WING firmware 3.1 / 3.1.2.
   * - `'recursive'`: returns the requested node, its ancestors, and all descendants recursively.
   */
  defMode?: 'shallow' | 'recursive';
  /**
   * Leaf addressing mode in 0xdc subtree data responses (default: `'hash'`).
   * - `'hash'`: addresses each leaf with `0xd7 <leafHash>`, mirroring real WING firmware.
   * - `'path'`: addresses each leaf with spelled-out path tokens (`encodePathTokens`).
   */
  dataAddressMode?: 'hash' | 'path';
}

interface SimClientSession {
  socket: net.Socket;
  tx: WingTransportEncoder;
  rx: WingTransportDecoder;
  stream: WingStreamDecoder;
  meterReq: WingMeterRequestDecoder;
  currentPath: string[];
}

function clampMeterDb(db: number): number {
  if (!Number.isFinite(db) || db <= WING_METER_FLOOR_DB) return WING_METER_FLOOR_DB;
  return Math.max(WING_METER_FLOOR_DB, Math.min(WING_METER_CEILING_DB, Math.round(db * 10) / 10));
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

function nodeTypeForValue(val: unknown): WingNodeDefinition['type'] {
  if (val && typeof val === 'object' && !Array.isArray(val)) return 'node';
  if (typeof val === 'string') return 'string';
  if (typeof val === 'boolean') return 'int';
  if (typeof val === 'number') return Number.isInteger(val) ? 'int' : 'linf';
  return 'unknown';
}

/**
 * Fixture-backed Mock Behringer WING Console Server.
 *
 * Speaks the exact official Behringer WING protocols:
 * - UDP discovery ("WING?" -> "WING,<ip>,<name>,<model>,<serial>,<firmware>")
 * - Native TCP 2222 Channel 2 (0xdf 0xd1) binary protocol (0xdd node definitions,
 *   0xdc subtree reads, 0xde terminators, and real-time 0xd7 <hash> <value> broadcasts)
 * - Native TCP 2222 Channel 3 (0xdf 0xd3) binary live metering
 */
export class MockWingServer {
  readonly name: string;
  readonly model: string;
  readonly serial: string;
  readonly firmware: string;
  readonly defMode: 'shallow' | 'recursive';
  readonly dataAddressMode: 'hash' | 'path';
  private readonly host: string;
  private readonly requestedTcpPort: number;
  private readonly requestedUdpPort: number;

  private rootTree: Record<string, unknown>;
  private tcpServer: net.Server | null = null;
  private udpServer: dgram.Socket | null = null;
  private readonly sessions = new Set<SimClientSession>();
  private readonly inputSignalOverrides = new Map<string, number>();
  private meterRequestCount = 0;
  private defRequestCount = 0;
  private dataRequestCount = 0;

  private actualTcpPort = 0;
  private actualUdpPort = 0;

  constructor(options: MockWingServerOptions) {
    this.name = options.name;
    this.model = options.model;
    this.serial = options.serial;
    this.firmware = options.firmware;
    this.defMode = options.defMode ?? 'shallow';
    this.dataAddressMode = options.dataAddressMode ?? 'hash';
    this.host = options.host ?? '127.0.0.1';
    this.requestedTcpPort = options.tcpPort ?? 0;
    this.requestedUdpPort = options.udpPort ?? 0;

    const parsed = JSON.parse(options.initialSnapJson) as {
      ae_data?: Record<string, unknown>;
    };
    const ae = structuredClone(parsed.ae_data ?? {});
    for (const kind of ['ch', 'aux'] as const) {
      const bank = ae[kind] as Record<string, Record<string, unknown>> | undefined;
      if (!bank || typeof bank !== 'object') continue;
      for (const strip of Object.values(bank)) {
        if (!strip || typeof strip !== 'object') continue;
        const sends = strip.send as Record<string, Record<string, unknown>> | undefined;
        if (!sends || typeof sends !== 'object') continue;
        for (const send of Object.values(sends)) {
          if (!send || typeof send !== 'object') continue;
          if (typeof send.pan !== 'number' || !Number.isFinite(send.pan)) {
            send.pan = 0;
          }
          if (send.mode !== 'PRE' && send.mode !== 'POST') {
            send.mode = 'PRE';
          }
        }
      }
    }
    this.rootTree = {
      ...ae,
      $syscfg: {
        tcplock: options.tcpLocked ?? false,
        consolename: this.name,
        $firmware: this.firmware,
        $serial: this.serial,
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

  get meterRequestsReceived(): number {
    return this.meterRequestCount;
  }

  get defRequestsReceived(): number {
    return this.defRequestCount;
  }

  get dataRequestsReceived(): number {
    return this.dataRequestCount;
  }

  /**
   * Overrides simulated input audio level for a specific source slot (e.g. 'A', 15, -90 for dead cable),
   * or pass null to restore default simulated audio activity.
   */
  setSimulatedInputSignal(group: string, slot: number, levelDb: number | null): void {
    const key = `${group.toUpperCase()}:${slot}`;
    if (levelDb === null) {
      this.inputSignalOverrides.delete(key);
    } else {
      this.inputSignalOverrides.set(key, levelDb);
    }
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
      meterReq: new WingMeterRequestDecoder(),
      currentPath: [],
    };
    this.sessions.add(session);

    socket.on('data', (chunk: Buffer) => {
      const ch2Bytes: number[] = [];
      const ch3Bytes: number[] = [];
      session.rx.decode(chunk, (chId, byte) => {
        if (chId === WING_CH_AUDIO_ENGINE) {
          ch2Bytes.push(byte);
        } else if (chId === WING_CH_METERS) {
          ch3Bytes.push(byte);
        }
      });

      if (ch2Bytes.length > 0) {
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
      }

      if (ch3Bytes.length > 0) {
        const meterFrames = session.meterReq.push(Uint8Array.from(ch3Bytes));
        for (const req of meterFrames) {
          this.meterRequestCount += 1;
          this.sendMeterResponse(session, req.requestId, req.descriptors);
        }
      }
    });

    const cleanup = () => {
      this.sessions.delete(session);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private isTagMutedByDcaOrMgrp(tagsRaw: unknown): boolean {
    if (typeof tagsRaw !== 'string' || !tagsRaw.trim()) return false;
    const dcaRoot = (this.rootTree.dca as Record<string, Record<string, unknown>> | undefined) ?? {};
    const mgrpRoot = (this.rootTree.mgrp as Record<string, Record<string, unknown>> | undefined) ?? {};

    for (const part of tagsRaw.split(',')) {
      const tag = part.trim().toUpperCase();
      const dcaMatch = /^#D(\d+)$/.exec(tag);
      if (dcaMatch) {
        const dca = dcaRoot[dcaMatch[1]];
        if (dca && (Boolean(dca.mute) || (typeof dca.fdr === 'number' && dca.fdr <= -140))) {
          return true;
        }
      }
      const mgrpMatch = /^#M(\d+)$/.exec(tag);
      if (mgrpMatch) {
        const mgrp = mgrpRoot[mgrpMatch[1]];
        if (mgrp && Boolean(mgrp.mute)) {
          return true;
        }
      }
    }
    return false;
  }

  private computeChannelMeterSample(
    kind: 'ch' | 'aux',
    index: number,
    nowMs: number,
  ): WingMeterSample {
    const bank = this.rootTree[kind] as Record<string, Record<string, unknown>> | undefined;
    const strip = bank?.[String(index)];
    if (!strip) {
      return {
        kind,
        index,
        inputDb: WING_METER_FLOOR_DB,
        preFaderDb: WING_METER_FLOOR_DB,
        postFaderDb: WING_METER_FLOOR_DB,
      };
    }

    const inObj = strip.in as Record<string, unknown> | undefined;
    const conn = inObj?.conn as Record<string, unknown> | undefined;
    const grp = typeof conn?.grp === 'string' ? conn.grp.trim() : 'OFF';
    const slot = typeof conn?.in === 'number' ? conn.in : 0;

    if (!grp || grp === 'OFF' || slot <= 0) {
      return {
        kind,
        index,
        inputDb: WING_METER_FLOOR_DB,
        preFaderDb: WING_METER_FLOOR_DB,
        postFaderDb: WING_METER_FLOOR_DB,
      };
    }

    const ioIn = (this.rootTree.io as Record<string, unknown> | undefined)?.in as
      | Record<string, Record<string, Record<string, unknown>>>
      | undefined;
    const preamp = ioIn?.[grp]?.[String(slot)];
    const headampMuted = Boolean(preamp?.mute);

    let inputDb: number;
    const overrideKey = `${grp.toUpperCase()}:${slot}`;
    if (headampMuted) {
      inputDb = WING_METER_FLOOR_DB;
    } else if (this.inputSignalOverrides.has(overrideKey)) {
      inputDb = clampMeterDb(this.inputSignalOverrides.get(overrideKey)!);
    } else {
      // Deterministic, musically varying level (-26 to -10 dBFS) for active routed channels
      const phase = nowMs / 420 + index * 0.93 + slot * 0.37;
      const wave = Math.sin(phase) * 4.5 + Math.cos(phase * 2.1) * 2.0;
      const gainOffset =
        typeof preamp?.g === 'number' ? Math.max(-4, Math.min(4, (preamp.g - 15) * 0.12)) : 0;
      const baseDb = -18 + ((index * 5) % 9) - 4; // -22..-14 dBFS base
      inputDb = clampMeterDb(baseDb + wave + gainOffset);
    }

    const setObj = inObj?.set as Record<string, unknown> | undefined;
    const trimDb = typeof setObj?.trim === 'number' ? setObj.trim : 0;
    const preFaderDb =
      inputDb <= WING_METER_FLOOR_DB
        ? WING_METER_FLOOR_DB
        : clampMeterDb(inputDb + Math.max(-18, Math.min(18, trimDb * 0.35)));

    const stripMuted = Boolean(strip.mute) || this.isTagMutedByDcaOrMgrp(strip.tags);
    const faderDb = typeof strip.fdr === 'number' ? strip.fdr : 0;
    const faderOff = faderDb <= -140;

    let postFaderDb: number;
    if (preFaderDb <= WING_METER_FLOOR_DB || stripMuted || faderOff) {
      postFaderDb = WING_METER_FLOOR_DB;
    } else {
      postFaderDb = clampMeterDb(preFaderDb + Math.max(-36, Math.min(10, faderDb * 0.5)));
    }

    return {
      kind,
      index,
      inputDb,
      preFaderDb,
      postFaderDb,
    };
  }

  private computeMixBusMeterSample(
    kind: 'bus' | 'main' | 'mtx',
    index: number,
    channelSamples: Map<string, WingMeterSample>,
  ): WingMeterSample {
    const bank = this.rootTree[kind] as Record<string, Record<string, unknown>> | undefined;
    const busObj = bank?.[String(index)];
    if (!busObj) {
      return {
        kind,
        index,
        inputDb: WING_METER_FLOOR_DB,
        preFaderDb: WING_METER_FLOOR_DB,
        postFaderDb: WING_METER_FLOOR_DB,
      };
    }

    let powerSum = 0;

    if (kind === 'bus' || kind === 'main') {
      for (const chKind of ['ch', 'aux'] as const) {
        const chBank = this.rootTree[chKind] as Record<string, Record<string, unknown>> | undefined;
        if (!chBank) continue;
        for (const [chKey, chObj] of Object.entries(chBank)) {
          if (!chObj || typeof chObj !== 'object') continue;
          const sample = channelSamples.get(`${chKind}:${chKey}`);
          if (!sample) continue;
          const chMuted = Boolean(chObj.mute) || this.isTagMutedByDcaOrMgrp(chObj.tags);

          if (kind === 'bus') {
            const sends = chObj.send as Record<string, Record<string, unknown>> | undefined;
            const send = sends?.[String(index)];
            if (send?.on && !chMuted) {
              const sendLvl = typeof send.lvl === 'number' ? send.lvl : 0;
              if (sendLvl > -140) {
                const mode = typeof send.mode === 'string' ? send.mode.toUpperCase() : 'POST';
                const tapDb = mode === 'PRE' ? sample.preFaderDb : sample.postFaderDb;
                if (tapDb > WING_METER_FLOOR_DB) {
                  const contribDb = clampMeterDb(tapDb + Math.max(-36, Math.min(10, sendLvl * 0.5)));
                  powerSum += Math.pow(10, contribDb / 10);
                }
              }
            }
          } else {
            if (sample.postFaderDb <= WING_METER_FLOOR_DB) continue;
            const mains = chObj.main as Record<string, Record<string, unknown>> | undefined;
            const mainSend = mains?.[String(index)];
            if (mainSend?.on) {
              const mainLvl = typeof mainSend.lvl === 'number' ? mainSend.lvl : 0;
              if (mainLvl > -140) {
                const contribDb = clampMeterDb(sample.postFaderDb + Math.max(-36, Math.min(10, mainLvl * 0.5)));
                powerSum += Math.pow(10, contribDb / 10);
              }
            }
          }
        }
      }
    } else if (kind === 'mtx') {
      // Matrix inherits summed activity from active mains when present
      const main1 = channelSamples.get('main:1');
      if (main1 && main1.postFaderDb > WING_METER_FLOOR_DB) {
        powerSum += Math.pow(10, (main1.postFaderDb - 3) / 10);
      }
    }

    const preFaderDb =
      powerSum > 1e-9 ? clampMeterDb(10 * Math.log10(powerSum)) : WING_METER_FLOOR_DB;
    const busMuted = Boolean(busObj.mute);
    const busFdr = typeof busObj.fdr === 'number' ? busObj.fdr : 0;
    const postFaderDb =
      preFaderDb <= WING_METER_FLOOR_DB || busMuted || busFdr <= -140
        ? WING_METER_FLOOR_DB
        : clampMeterDb(preFaderDb + Math.max(-36, Math.min(10, busFdr * 0.5)));

    return {
      kind,
      index,
      inputDb: preFaderDb,
      preFaderDb,
      postFaderDb,
    };
  }

  private sendMeterResponse(
    session: SimClientSession,
    requestId: number,
    descriptors: WingMeterDescriptor[],
  ): void {
    if (session.socket.destroyed) return;
    const nowMs = Date.now();
    const computed = new Map<string, WingMeterSample>();

    // Compute channel & aux meters first so bus/main/mtx sums reflect live strip levels
    for (let i = 1; i <= 40; i += 1) {
      computed.set(`ch:${i}`, this.computeChannelMeterSample('ch', i, nowMs));
    }
    for (let i = 1; i <= 8; i += 1) {
      computed.set(`aux:${i}`, this.computeChannelMeterSample('aux', i, nowMs));
    }
    for (let i = 1; i <= 4; i += 1) {
      computed.set(`main:${i}`, this.computeMixBusMeterSample('main', i, computed));
    }
    for (let i = 1; i <= 16; i += 1) {
      computed.set(`bus:${i}`, this.computeMixBusMeterSample('bus', i, computed));
    }
    for (let i = 1; i <= 8; i += 1) {
      computed.set(`mtx:${i}`, this.computeMixBusMeterSample('mtx', i, computed));
    }

    const samples: WingMeterSample[] = descriptors.map((d) => {
      const existing = computed.get(`${d.kind}:${d.index}`);
      if (existing) return existing;
      return {
        kind: d.kind,
        index: d.index,
        inputDb: WING_METER_FLOOR_DB,
        preFaderDb: WING_METER_FLOOR_DB,
        postFaderDb: WING_METER_FLOOR_DB,
      };
    });

    const payload = encodeMeterResponse(requestId, samples);
    const wire = session.tx.encode(WING_CH_METERS, payload);
    session.socket.write(wire);
  }

  private sendNodeDefs(session: SimClientSession, pathSegments: string[]): void {
    this.defRequestCount += 1;
    const chunks: Buffer[] = [];
    const emittedHashes = new Set<number>();

    const emitDefForSegments = (segs: string[], val: unknown) => {
      if (segs.length === 0 || val === null || val === undefined) return;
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
        type: nodeTypeForValue(val),
        readOnly: false,
      };
      chunks.push(encodeNodeDefResponse(def));
    };

    const target = getNestedNode(this.rootTree, pathSegments);

    if (this.defMode === 'shallow') {
      // Mirrors Behringer WING firmware 3.1 / 3.1.2: 0xdd on a container returns ONLY
      // its immediate child definitions (no ancestors, no self, no recursive descendants).
      if (target !== undefined && target !== null) {
        if (typeof target === 'object' && !Array.isArray(target)) {
          for (const [k, v] of Object.entries(target as Record<string, unknown>)) {
            if (v === null || v === undefined) continue;
            emitDefForSegments([...pathSegments, k], v);
          }
        } else if (pathSegments.length > 0) {
          emitDefForSegments(pathSegments, target);
        }
      }
    } else {
      // Recursive mode: emit ancestor chain, requested node, and every descendant recursively.
      for (let i = 1; i <= pathSegments.length; i += 1) {
        const prefix = pathSegments.slice(0, i);
        const val = getNestedNode(this.rootTree, prefix);
        if (val !== undefined) {
          emitDefForSegments(prefix, val);
        }
      }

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
    }

    chunks.push(Buffer.from([0xde]));
    const wire = session.tx.encode(WING_CH_AUDIO_ENGINE, Buffer.concat(chunks));
    session.socket.write(wire);
  }

  private sendSubtreeData(session: SimClientSession, pathSegments: string[]): void {
    this.dataRequestCount += 1;
    const chunks: Buffer[] = [];
    const target = getNestedNode(this.rootTree, pathSegments);

    const walk = (segs: string[], node: unknown) => {
      if (node === null || node === undefined) return;
      if (
        typeof node === 'string' ||
        typeof node === 'number' ||
        typeof node === 'boolean'
      ) {
        const dotted = segs.join('.');
        if (this.dataAddressMode === 'hash') {
          chunks.push(encodeNodeHashToken(computeDeterministicNodeHash(dotted)));
        } else {
          chunks.push(encodePathTokens(dotted));
        }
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
