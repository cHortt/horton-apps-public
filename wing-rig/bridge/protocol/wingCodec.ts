import type { WingDiscoveryInfo } from '../../src/schema/live';

export const WING_DEFAULT_PORT = 2222;
export const WING_DISCOVERY_QUERY = Buffer.from('WING?', 'ascii');

export const NRP_ESCAPE_CODE = 0xdf;
export const NRP_CHANNEL_ID_BASE = 0xd0;
export const NRP_NUM_CHANNELS = 14;

/** Channel IDs in Behringer WING native framing (0xdf, 0xd0 + chId) */
export const WING_CH_AUDIO_ENGINE = 1; // Channel 2: Audio Engine & Control
export const WING_CH_METERS = 3; // Channel 4 (ChID 3): Meter Data Requests

export type WingNodeType =
  | 'node'
  | 'linf'
  | 'logf'
  | 'fdr'
  | 'int'
  | 'enum'
  | 'fenum'
  | 'string'
  | 'unknown';

export interface WingNodeDefinition {
  parentHash: number;
  hash: number;
  index: number;
  name: string;
  longName: string;
  flags: number;
  unit: number;
  type: WingNodeType;
  readOnly: boolean;
  min?: number;
  max?: number;
  steps?: number;
  enumValues?: string[];
  maxLen?: number;
}

export type WingStreamToken =
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'rawFloat'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'nodeIndex'; index: number }
  | { kind: 'nodeName'; name: string }
  | { kind: 'nodeHash'; hash: number }
  | { kind: 'click' }
  | { kind: 'step'; delta: number }
  | { kind: 'root' }
  | { kind: 'up' }
  | { kind: 'dataReq' }
  | { kind: 'defReq' }
  | { kind: 'endReq' }
  | { kind: 'nodeDef'; def: WingNodeDefinition };

/**
 * Formats a WING UDP port 2222 discovery reply datagram:
 * WING,<ip>,<name>,<model>,<serial>,<firmware>
 */
export function formatWingDiscoveryReply(info: {
  ip: string;
  name: string;
  model: string;
  serial: string;
  firmware: string;
}): Buffer {
  return Buffer.from(
    `WING,${info.ip},${info.name},${info.model},${info.serial},${info.firmware}`,
    'ascii',
  );
}

/**
 * Parses a WING UDP port 2222 discovery reply datagram.
 * Returns null if the packet is not a valid WING discovery response.
 */
export function parseWingDiscoveryReply(
  buf: Buffer,
  fallbackIp: string,
  port = WING_DEFAULT_PORT,
  simulated = false,
): WingDiscoveryInfo | null {
  const text = buf.toString('utf8').replace(/\0+$/g, '').trim();
  if (!text.startsWith('WING,')) return null;
  const parts = text.split(',');
  if (parts.length < 6) return null;

  const [, ipRaw, name, model, serial, firmware] = parts;
  const ip = ipRaw.trim() || fallbackIp;
  if (!name || !serial) return null;

  return {
    ip,
    port,
    name: name.trim(),
    model: model.trim() || 'wing',
    serial: serial.trim(),
    firmware: firmware.trim() || 'unknown',
    discoveredAt: new Date().toISOString(),
    simulated: simulated || undefined,
  };
}

/**
 * Stateful transmitter for Behringer WING's native TCP 2222 escape/channel framing.
 * Matches Behringer WING Remote Protocols Cnrpclientconnector::data_tx behavior.
 */
export class WingTransportEncoder {
  private currentChannel = -1;

  reset(): void {
    this.currentChannel = -1;
  }

  encode(chId: number, payload: Uint8Array): Buffer {
    if (chId < 0 || chId >= NRP_NUM_CHANNELS) {
      throw new RangeError(`Invalid WING channel id: ${chId}`);
    }

    const out: number[] = [];
    if (this.currentChannel !== chId) {
      this.currentChannel = chId;
      out.push(NRP_ESCAPE_CODE, NRP_CHANNEL_ID_BASE + chId);
    }

    let esc = false;
    let i = 0;
    while (i < payload.length) {
      let db = payload[i];
      if (db === NRP_ESCAPE_CODE) {
        esc = true;
        out.push(db);
        i += 1;
      } else {
        if (
          esc &&
          db >= NRP_CHANNEL_ID_BASE &&
          db <= NRP_CHANNEL_ID_BASE + NRP_NUM_CHANNELS
        ) {
          out.push(NRP_ESCAPE_CODE - 1);
          esc = false;
          // Re-process current db on next iteration without advancing i
        } else {
          esc = false;
          out.push(db);
          i += 1;
        }
      }
    }

    if (esc) {
      out.push(NRP_ESCAPE_CODE - 1);
    }

    return Buffer.from(out);
  }
}

/**
 * Stateful receiver for Behringer WING's native TCP 2222 escape/channel framing.
 * Matches Behringer WING Remote Protocols Cnrpclientconnector::nrpc_data_rx behavior.
 */
export class WingTransportDecoder {
  private escf = false;
  private chIdRx = -1;

  reset(): void {
    this.escf = false;
    this.chIdRx = -1;
  }

  decode(chunk: Uint8Array, onByte: (chId: number, byte: number) => void): void {
    for (let i = 0; i < chunk.length; i += 1) {
      let db = chunk[i];
      if (db === NRP_ESCAPE_CODE && !this.escf) {
        this.escf = true;
      } else {
        if (this.escf) {
          if (db !== NRP_ESCAPE_CODE) {
            this.escf = false;
            if (db === NRP_ESCAPE_CODE - 1) {
              db = NRP_ESCAPE_CODE;
            } else if (
              db >= NRP_CHANNEL_ID_BASE &&
              db < NRP_CHANNEL_ID_BASE + NRP_NUM_CHANNELS
            ) {
              this.chIdRx = db - NRP_CHANNEL_ID_BASE;
              continue;
            } else if (this.chIdRx >= 0) {
              onByte(this.chIdRx, NRP_ESCAPE_CODE);
            }
          }
        }
        if (this.chIdRx >= 0) {
          onByte(this.chIdRx, db);
        }
      }
    }
  }
}

/**
 * Deterministic 32-bit FNV-1a hash used by the mock WING simulator for node hashes.
 * On real hardware, the client discovers exact firmware hashes dynamically via 0xdd.
 */
export function computeDeterministicNodeHash(path: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i += 1) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Encodes a dotted WING parameter path (e.g. "io.in.A.1.g" or "ch.1.in.conn")
 * into Channel 2 navigation tokens starting from root (0xda).
 */
export function encodePathTokens(dottedPath: string): Buffer {
  const parts = dottedPath
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: Buffer[] = [Buffer.from([0xda])];

  for (const seg of parts) {
    if (/^\d+$/.test(seg)) {
      const num = Number.parseInt(seg, 10);
      if (num >= 1 && num <= 64) {
        chunks.push(Buffer.from([0x40 + (num - 1)]));
      } else if (num >= 1 && num <= 65536) {
        const b = Buffer.allocUnsafe(3);
        b[0] = 0xd2;
        b.writeUInt16BE(num - 1, 1);
        chunks.push(b);
      } else {
        chunks.push(encodeNodeNameToken(seg));
      }
    } else {
      chunks.push(encodeNodeNameToken(seg));
    }
  }

  return Buffer.concat(chunks);
}

export function encodeNodeNameToken(name: string): Buffer {
  const raw = Buffer.from(name, 'utf8');
  if (raw.length < 1 || raw.length > 16) {
    throw new RangeError(`WING node name must be 1..16 bytes, got "${name}" (${raw.length})`);
  }
  return Buffer.concat([Buffer.from([0xc0 + (raw.length - 1)]), raw]);
}

export function encodeNodeHashToken(hash: number): Buffer {
  const b = Buffer.allocUnsafe(5);
  b[0] = 0xd7;
  b.writeUInt32BE(hash >>> 0, 1);
  return b;
}

export function encodeDataRequest(dottedPath: string): Buffer {
  return Buffer.concat([encodePathTokens(dottedPath), Buffer.from([0xdc])]);
}

export function encodeDefRequest(dottedPath: string): Buffer {
  return Buffer.concat([encodePathTokens(dottedPath), Buffer.from([0xdd])]);
}

export function encodeValueToken(value: string | number | boolean): Buffer {
  if (typeof value === 'boolean') {
    return Buffer.from([value ? 0x01 : 0x00]);
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= 0 && value <= 63) {
        return Buffer.from([value]);
      }
      if (value >= -32768 && value <= 32767) {
        const b = Buffer.allocUnsafe(3);
        b[0] = 0xd3;
        b.writeInt16BE(value, 1);
        return b;
      }
      const b = Buffer.allocUnsafe(5);
      b[0] = 0xd4;
      b.writeInt32BE(value, 1);
      return b;
    }
    const b = Buffer.allocUnsafe(5);
    b[0] = 0xd5;
    b.writeFloatBE(value, 1);
    return b;
  }

  const raw = Buffer.from(value, 'utf8');
  if (raw.length === 0) {
    return Buffer.from([0xd0]);
  }
  if (raw.length <= 64) {
    return Buffer.concat([Buffer.from([0x80 + (raw.length - 1)]), raw]);
  }
  const clipped = raw.subarray(0, 256);
  return Buffer.concat([Buffer.from([0xd1, clipped.length - 1]), clipped]);
}

function nodeTypeFromFlags(flags: number): WingNodeType {
  const code = (flags >> 4) & 0x0f;
  switch (code) {
    case 0:
      return 'node';
    case 1:
      return 'linf';
    case 2:
      return 'logf';
    case 3:
      return 'fdr';
    case 4:
      return 'int';
    case 5:
      return 'enum';
    case 6:
      return 'fenum';
    case 7:
      return 'string';
    default:
      return 'unknown';
  }
}

export function encodeNodeDefResponse(def: WingNodeDefinition): Buffer {
  const nameBuf = Buffer.from(def.name, 'utf8').subarray(0, 255);
  const longNameBuf = Buffer.from(def.longName, 'utf8').subarray(0, 255);

  const header = Buffer.allocUnsafe(4 + 4 + 2 + 1 + nameBuf.length + 1 + longNameBuf.length + 2);
  let o = 0;
  header.writeUInt32BE(def.parentHash >>> 0, o);
  o += 4;
  header.writeUInt32BE(def.hash >>> 0, o);
  o += 4;
  header.writeUInt16BE(def.index & 0xffff, o);
  o += 2;
  header[o++] = nameBuf.length;
  nameBuf.copy(header, o);
  o += nameBuf.length;
  header[o++] = longNameBuf.length;
  longNameBuf.copy(header, o);
  o += longNameBuf.length;
  header.writeUInt16BE(def.flags & 0xffff, o);

  const body = header;
  if (body.length > 0 && body.length <= 65535) {
    const prefix = Buffer.allocUnsafe(3);
    prefix[0] = 0xdf;
    prefix.writeUInt16BE(body.length, 1);
    return Buffer.concat([prefix, body]);
  }
  const prefix = Buffer.allocUnsafe(7);
  prefix[0] = 0xdf;
  prefix.writeUInt16BE(0, 1);
  prefix.writeUInt32BE(body.length, 3);
  return Buffer.concat([prefix, body]);
}

function parseNodeDefBody(buf: Buffer): WingNodeDefinition | null {
  if (buf.length < 14) return null;
  let o = 0;
  const parentHash = buf.readUInt32BE(o);
  o += 4;
  const hash = buf.readUInt32BE(o);
  o += 4;
  const index = buf.readUInt16BE(o);
  o += 2;
  if (o >= buf.length) return null;
  const nameLen = buf[o++];
  if (o + nameLen > buf.length) return null;
  const name = buf.subarray(o, o + nameLen).toString('utf8');
  o += nameLen;
  if (o >= buf.length) return null;
  const longNameLen = buf[o++];
  if (o + longNameLen + 2 > buf.length) return null;
  const longName = buf.subarray(o, o + longNameLen).toString('utf8');
  o += longNameLen;
  const flags = buf.readUInt16BE(o);
  o += 2;

  const type = nodeTypeFromFlags(flags);
  const unit = flags & 0x0f;
  const readOnly = Boolean((flags >> 9) & 0x01);

  const def: WingNodeDefinition = {
    parentHash,
    hash,
    index,
    name,
    longName,
    flags,
    unit,
    type,
    readOnly,
  };

  if ((type === 'linf' || type === 'logf') && o + 12 <= buf.length) {
    def.min = buf.readFloatBE(o);
    def.max = buf.readFloatBE(o + 4);
    def.steps = buf.readUInt32BE(o + 8);
  } else if (type === 'int' && o + 8 <= buf.length) {
    def.min = buf.readInt32BE(o);
    def.max = buf.readInt32BE(o + 4);
  } else if (type === 'string' && o + 2 <= buf.length) {
    def.maxLen = buf.readUInt16BE(o);
  } else if (type === 'enum' && o + 2 <= buf.length) {
    const count = buf.readUInt16BE(o);
    o += 2;
    const values: string[] = [];
    for (let i = 0; i < count && o < buf.length; i += 1) {
      const itemLen = buf[o++];
      if (o + itemLen > buf.length) break;
      const item = buf.subarray(o, o + itemLen).toString('utf8');
      o += itemLen;
      if (o >= buf.length) break;
      const longItemLen = buf[o++];
      o += longItemLen;
      values.push(item);
    }
    def.enumValues = values;
  }

  return def;
}

/**
 * Incremental streaming decoder for WING Channel 2 (Audio Engine) binary tokens.
 * Handles arbitrary TCP chunk boundaries cleanly.
 */
export class WingStreamDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  push(bytes: Uint8Array): WingStreamToken[] {
    if (bytes.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(bytes) : Buffer.concat([this.buffer, bytes]);

    const tokens: WingStreamToken[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      const tok = this.buffer[offset];

      if (tok <= 0x3f) {
        tokens.push({ kind: 'int', value: tok });
        offset += 1;
        continue;
      }

      if (tok >= 0x40 && tok <= 0x7f) {
        tokens.push({ kind: 'nodeIndex', index: tok - 0x40 + 1 });
        offset += 1;
        continue;
      }

      if (tok >= 0x80 && tok <= 0xbf) {
        const len = tok - 0x80 + 1;
        if (offset + 1 + len > this.buffer.length) break;
        const value = this.buffer.subarray(offset + 1, offset + 1 + len).toString('utf8');
        tokens.push({ kind: 'string', value });
        offset += 1 + len;
        continue;
      }

      if (tok >= 0xc0 && tok <= 0xcf) {
        const len = tok - 0xc0 + 1;
        if (offset + 1 + len > this.buffer.length) break;
        const name = this.buffer.subarray(offset + 1, offset + 1 + len).toString('utf8');
        tokens.push({ kind: 'nodeName', name });
        offset += 1 + len;
        continue;
      }

      if (tok === 0xd0) {
        tokens.push({ kind: 'string', value: '' });
        offset += 1;
        continue;
      }

      if (tok === 0xd1) {
        if (offset + 2 > this.buffer.length) break;
        const len = this.buffer[offset + 1] + 1;
        if (offset + 2 + len > this.buffer.length) break;
        const value = this.buffer.subarray(offset + 2, offset + 2 + len).toString('utf8');
        tokens.push({ kind: 'string', value });
        offset += 2 + len;
        continue;
      }

      if (tok === 0xd2) {
        if (offset + 3 > this.buffer.length) break;
        const index = this.buffer.readUInt16BE(offset + 1) + 1;
        tokens.push({ kind: 'nodeIndex', index });
        offset += 3;
        continue;
      }

      if (tok === 0xd3) {
        if (offset + 3 > this.buffer.length) break;
        const value = this.buffer.readInt16BE(offset + 1);
        tokens.push({ kind: 'int', value });
        offset += 3;
        continue;
      }

      if (tok === 0xd4) {
        if (offset + 5 > this.buffer.length) break;
        const value = this.buffer.readInt32BE(offset + 1);
        tokens.push({ kind: 'int', value });
        offset += 5;
        continue;
      }

      if (tok === 0xd5) {
        if (offset + 5 > this.buffer.length) break;
        const value = this.buffer.readFloatBE(offset + 1);
        tokens.push({ kind: 'float', value });
        offset += 5;
        continue;
      }

      if (tok === 0xd6) {
        if (offset + 5 > this.buffer.length) break;
        const value = this.buffer.readFloatBE(offset + 1);
        tokens.push({ kind: 'rawFloat', value });
        offset += 5;
        continue;
      }

      if (tok === 0xd7) {
        if (offset + 5 > this.buffer.length) break;
        const hash = this.buffer.readUInt32BE(offset + 1);
        tokens.push({ kind: 'nodeHash', hash });
        offset += 5;
        continue;
      }

      if (tok === 0xd8) {
        tokens.push({ kind: 'click' });
        offset += 1;
        continue;
      }

      if (tok === 0xd9) {
        if (offset + 2 > this.buffer.length) break;
        const delta = this.buffer.readInt8(offset + 1);
        tokens.push({ kind: 'step', delta });
        offset += 2;
        continue;
      }

      if (tok === 0xda) {
        tokens.push({ kind: 'root' });
        offset += 1;
        continue;
      }

      if (tok === 0xdb) {
        tokens.push({ kind: 'up' });
        offset += 1;
        continue;
      }

      if (tok === 0xdc) {
        tokens.push({ kind: 'dataReq' });
        offset += 1;
        continue;
      }

      if (tok === 0xdd) {
        tokens.push({ kind: 'defReq' });
        offset += 1;
        continue;
      }

      if (tok === 0xde) {
        tokens.push({ kind: 'endReq' });
        offset += 1;
        continue;
      }

      if (tok === 0xdf) {
        if (offset + 3 > this.buffer.length) break;
        const len16 = this.buffer.readUInt16BE(offset + 1);
        let bodyStart = offset + 3;
        let bodyLen = len16;
        if (len16 === 0) {
          if (offset + 7 > this.buffer.length) break;
          bodyLen = this.buffer.readUInt32BE(offset + 3);
          bodyStart = offset + 7;
        }
        if (bodyStart + bodyLen > this.buffer.length) break;
        const body = this.buffer.subarray(bodyStart, bodyStart + bodyLen);
        const def = parseNodeDefBody(body);
        if (def) {
          tokens.push({ kind: 'nodeDef', def });
        }
        offset = bodyStart + bodyLen;
        continue;
      }

      // Skip unused 0xe0..0xff tokens defensively
      offset += 1;
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
    }

    return tokens;
  }
}
