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

// ============================================================================
// Behringer WING Channel 4 / ChID 3 (WING_CH_METERS = 3, NRP 0xdf 0xd3) Codec
// ============================================================================

export const WING_METER_FLOOR_DB = -90;
export const WING_METER_CEILING_DB = 6;
export const WING_METER_SIGNAL_THRESHOLD_DB = -60;
export const WING_METER_CLIP_THRESHOLD_DB = -0.5;

export const WING_METER_TOKEN_START = 0xd4;
export const WING_METER_TOKEN_END = 0xde;

export const WING_METER_BANK_CODES = {
  ch: 0xa0,
  aux: 0xa1,
  bus: 0xa2,
  main: 0xa3,
  mtx: 0xa4,
} as const;

export type WingMeterBankKind = keyof typeof WING_METER_BANK_CODES;

const CODE_TO_METER_BANK = new Map<number, WingMeterBankKind>([
  [WING_METER_BANK_CODES.ch, 'ch'],
  [WING_METER_BANK_CODES.aux, 'aux'],
  [WING_METER_BANK_CODES.bus, 'bus'],
  [WING_METER_BANK_CODES.main, 'main'],
  [WING_METER_BANK_CODES.mtx, 'mtx'],
]);

export interface WingMeterDescriptor {
  kind: WingMeterBankKind;
  /** 1-based channel/aux/bus/main/mtx index */
  index: number;
}

export interface WingMeterSample {
  kind: WingMeterBankKind;
  /** 1-based channel/aux/bus/main/mtx index */
  index: number;
  /** Input/headamp stage dBFS (channels/auxes; equals preFaderDb for buses/mains/mtx) */
  inputDb: number;
  /** Pre-fader stage dBFS */
  preFaderDb: number;
  /** Post-fader stage dBFS */
  postFaderDb: number;
}

export interface WingMeterRequestFrame {
  requestId: number;
  descriptors: WingMeterDescriptor[];
}

export interface WingMeterResponseFrame {
  requestId: number;
  samples: WingMeterSample[];
}

/**
 * Converts a floating-point dBFS value to Behringer WING's signed 8.8 fixed-point
 * int16 representation (1/256 dB resolution). -Infinity or values <= -128 encode as -32768.
 */
export function dbToWingMeterInt16(db: number): number {
  if (!Number.isFinite(db) || db <= -128) {
    return -32768;
  }
  const clamped = Math.max(-127.5, Math.min(127.5, db));
  return Math.round(clamped * 256);
}

/**
 * Converts a Behringer WING signed 8.8 fixed-point int16 meter reading back to dBFS,
 * clamped to [WING_METER_FLOOR_DB, WING_METER_CEILING_DB].
 */
export function wingMeterInt16ToDb(rawInt16: number): number {
  if (rawInt16 <= -32768) return WING_METER_FLOOR_DB;
  const db = rawInt16 / 256;
  if (db <= WING_METER_FLOOR_DB) return WING_METER_FLOOR_DB;
  if (db >= WING_METER_CEILING_DB) return WING_METER_CEILING_DB;
  return Math.round(db * 100) / 100;
}

/**
 * Builds the default full-console descriptor set (CH 1..40, AUX 1..8, BUS 1..16, MAIN 1..4, MTX 1..8).
 */
export function buildDefaultMeterDescriptors(): WingMeterDescriptor[] {
  const list: WingMeterDescriptor[] = [];
  for (let i = 1; i <= 40; i += 1) list.push({ kind: 'ch', index: i });
  for (let i = 1; i <= 8; i += 1) list.push({ kind: 'aux', index: i });
  for (let i = 1; i <= 16; i += 1) list.push({ kind: 'bus', index: i });
  for (let i = 1; i <= 4; i += 1) list.push({ kind: 'main', index: i });
  for (let i = 1; i <= 8; i += 1) list.push({ kind: 'mtx', index: i });
  return list;
}

/**
 * Encodes a WING Channel 3 (0xdf 0xd3) meter request payload:
 * [0xd4, requestId:u32be, count:u16be, (bankCode:u8, index0:u8) * count, 0xde]
 * Caller wraps this payload with WingTransportEncoder.encode(WING_CH_METERS, payload).
 */
export function encodeMeterRequest(
  requestId: number,
  descriptors: WingMeterDescriptor[],
): Buffer {
  const count = Math.min(descriptors.length, 0xffff);
  const out = Buffer.allocUnsafe(1 + 4 + 2 + count * 2 + 1);
  let o = 0;
  out[o++] = WING_METER_TOKEN_START;
  out.writeUInt32BE(requestId >>> 0, o);
  o += 4;
  out.writeUInt16BE(count, o);
  o += 2;
  for (let i = 0; i < count; i += 1) {
    const desc = descriptors[i];
    out[o++] = WING_METER_BANK_CODES[desc.kind];
    out[o++] = Math.max(0, Math.min(255, desc.index - 1));
  }
  out[o] = WING_METER_TOKEN_END;
  return out;
}

/**
 * Encodes a WING Channel 3 (0xdf 0xd3) meter response payload:
 * [0xd4, requestId:u32be, count:u16be,
 *   for each sample: (bankCode:u8, index0:u8, stageCount:u8, stage0..stageN:int16be),
 *  0xde]
 * Channels/Auxes carry 3 stages [input, preFader, postFader].
 * Buses/Mains/Matrices carry 2 stages [preFader, postFader].
 */
export function encodeMeterResponse(
  requestId: number,
  samples: WingMeterSample[],
): Buffer {
  const count = Math.min(samples.length, 0xffff);
  const chunks: Buffer[] = [];
  const header = Buffer.allocUnsafe(7);
  header[0] = WING_METER_TOKEN_START;
  header.writeUInt32BE(requestId >>> 0, 1);
  header.writeUInt16BE(count, 5);
  chunks.push(header);

  for (let i = 0; i < count; i += 1) {
    const s = samples[i];
    const isChannel = s.kind === 'ch' || s.kind === 'aux';
    const stageCount = isChannel ? 3 : 2;
    const entry = Buffer.allocUnsafe(3 + stageCount * 2);
    entry[0] = WING_METER_BANK_CODES[s.kind];
    entry[1] = Math.max(0, Math.min(255, s.index - 1));
    entry[2] = stageCount;
    if (isChannel) {
      entry.writeInt16BE(dbToWingMeterInt16(s.inputDb), 3);
      entry.writeInt16BE(dbToWingMeterInt16(s.preFaderDb), 5);
      entry.writeInt16BE(dbToWingMeterInt16(s.postFaderDb), 7);
    } else {
      entry.writeInt16BE(dbToWingMeterInt16(s.preFaderDb), 3);
      entry.writeInt16BE(dbToWingMeterInt16(s.postFaderDb), 5);
    }
    chunks.push(entry);
  }

  chunks.push(Buffer.from([WING_METER_TOKEN_END]));
  return Buffer.concat(chunks);
}

/**
 * Incremental streaming decoder for Channel 3 meter request payloads (used by MockWingServer).
 */
export class WingMeterRequestDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  push(bytes: Uint8Array): WingMeterRequestFrame[] {
    if (bytes.length === 0) return [];
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(bytes) : Buffer.concat([this.buffer, bytes]);

    const frames: WingMeterRequestFrame[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      if (this.buffer[offset] !== WING_METER_TOKEN_START) {
        offset += 1;
        continue;
      }
      if (offset + 7 > this.buffer.length) break;
      const requestId = this.buffer.readUInt32BE(offset + 1);
      const count = this.buffer.readUInt16BE(offset + 5);
      const totalLen = 7 + count * 2 + 1;
      if (offset + totalLen > this.buffer.length) break;

      if (this.buffer[offset + totalLen - 1] !== WING_METER_TOKEN_END) {
        offset += 1;
        continue;
      }

      const descriptors: WingMeterDescriptor[] = [];
      let p = offset + 7;
      for (let i = 0; i < count; i += 1) {
        const bank = CODE_TO_METER_BANK.get(this.buffer[p]);
        const index = this.buffer[p + 1] + 1;
        p += 2;
        if (bank) {
          descriptors.push({ kind: bank, index });
        }
      }
      frames.push({ requestId, descriptors });
      offset += totalLen;
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
    }
    return frames;
  }
}

/**
 * Incremental streaming decoder for Channel 3 meter response frames (used by WingTcpClient).
 * Handles arbitrary TCP chunk splits and unescaped binary payloads cleanly.
 */
export class WingMeterResponseDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  push(bytes: Uint8Array): WingMeterResponseFrame[] {
    if (bytes.length === 0) return [];
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(bytes) : Buffer.concat([this.buffer, bytes]);

    const frames: WingMeterResponseFrame[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      if (this.buffer[offset] !== WING_METER_TOKEN_START) {
        offset += 1;
        continue;
      }
      if (offset + 7 > this.buffer.length) break;

      const requestId = this.buffer.readUInt32BE(offset + 1);
      const count = this.buffer.readUInt16BE(offset + 5);

      let p = offset + 7;
      let incomplete = false;
      const samples: WingMeterSample[] = [];

      for (let i = 0; i < count; i += 1) {
        if (p + 3 > this.buffer.length) {
          incomplete = true;
          break;
        }
        const bankCode = this.buffer[p];
        const index = this.buffer[p + 1] + 1;
        const stageCount = this.buffer[p + 2];
        const entryEnd = p + 3 + stageCount * 2;
        if (entryEnd > this.buffer.length) {
          incomplete = true;
          break;
        }

        const bank = CODE_TO_METER_BANK.get(bankCode);
        if (bank) {
          if (stageCount >= 3) {
            const inputDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 3));
            const preFaderDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 5));
            const postFaderDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 7));
            samples.push({ kind: bank, index, inputDb, preFaderDb, postFaderDb });
          } else if (stageCount === 2) {
            const preFaderDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 3));
            const postFaderDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 5));
            samples.push({
              kind: bank,
              index,
              inputDb: preFaderDb,
              preFaderDb,
              postFaderDb,
            });
          } else if (stageCount === 1) {
            const levelDb = wingMeterInt16ToDb(this.buffer.readInt16BE(p + 3));
            samples.push({
              kind: bank,
              index,
              inputDb: levelDb,
              preFaderDb: levelDb,
              postFaderDb: levelDb,
            });
          }
        }
        p = entryEnd;
      }

      if (incomplete || p >= this.buffer.length) break;

      if (this.buffer[p] !== WING_METER_TOKEN_END) {
        offset += 1;
        continue;
      }

      frames.push({ requestId, samples });
      offset = p + 1;
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
    }

    return frames;
  }
}
