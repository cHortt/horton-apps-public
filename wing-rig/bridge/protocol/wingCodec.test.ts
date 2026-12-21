import { describe, expect, it } from 'vitest';
import {
  WING_CH_AUDIO_ENGINE,
  WING_CH_METERS,
  WING_METER_FLOOR_DB,
  WingMeterRequestDecoder,
  WingMeterResponseDecoder,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  buildDefaultMeterDescriptors,
  computeDeterministicNodeHash,
  dbToWingMeterInt16,
  encodeDataRequest,
  encodeMeterRequest,
  encodeMeterResponse,
  encodeNodeDefResponse,
  encodeNodeHashToken,
  encodePathTokens,
  encodeValueToken,
  formatWingDiscoveryReply,
  parseWingDiscoveryReply,
  wingMeterInt16ToDb,
} from './wingCodec';

describe('Behringer WING UDP 2222 discovery codec', () => {
  it('round-trips a WING discovery reply datagram', () => {
    const packet = formatWingDiscoveryReply({
      ip: '10.0.10.21',
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'S2401001234',
      firmware: '3.1.2',
    });

    const parsed = parseWingDiscoveryReply(packet, '10.0.10.99');
    expect(parsed).not.toBeNull();
    expect(parsed?.ip).toBe('10.0.10.21');
    expect(parsed?.name).toBe('SHC-MONITOR');
    expect(parsed?.model).toBe('wing-rack');
    expect(parsed?.serial).toBe('S2401001234');
    expect(parsed?.firmware).toBe('3.1.2');
    expect(parsed?.port).toBe(2222);
  });

  it('rejects non-WING UDP datagrams', () => {
    expect(parseWingDiscoveryReply(Buffer.from('HELLO'), '127.0.0.1')).toBeNull();
    expect(parseWingDiscoveryReply(Buffer.from('WING,only,three'), '127.0.0.1')).toBeNull();
  });
});

describe('Behringer WING native TCP 2222 transport framing (escape & channel mux)', () => {
  it('matches official Behringer spec transmit escape examples', () => {
    const tx = new WingTransportEncoder();

    // Spec example 1: sending d702dfaf0e02 to chId 0 -> dfd0 d702dfaf0e02
    expect(tx.encode(0, Buffer.from('d702dfaf0e02', 'hex')).toString('hex')).toBe(
      'dfd0d702dfaf0e02',
    );

    // Spec example 2: switching to chId 1 and sending d702dfdf0e02 -> dfd1 d702dfdf0e02
    expect(tx.encode(1, Buffer.from('d702dfdf0e02', 'hex')).toString('hex')).toBe(
      'dfd1d702dfdf0e02',
    );

    // Spec example 3: switching back to chId 0 and sending d702dfd10e02 -> dfd0 d702dfded10e02
    expect(tx.encode(0, Buffer.from('d702dfd10e02', 'hex')).toString('hex')).toBe(
      'dfd0d702dfded10e02',
    );
  });

  it('matches official Behringer spec receive unescape examples', () => {
    const rx = new WingTransportDecoder();
    const byChannel = new Map<number, number[]>();
    const pushByte = (ch: number, b: number) => {
      const list = byChannel.get(ch) ?? [];
      list.push(b);
      byChannel.set(ch, list);
    };

    // Spec rx example 1: D7 DF DE D4 AB CF 08 on chId 1 -> D7 DF D4 AB CF 08
    rx.decode(Buffer.from('dfd1d7dfded4abcf08', 'hex'), pushByte);
    expect(Buffer.from(byChannel.get(1) ?? []).toString('hex')).toBe('d7dfd4abcf08');

    // Spec rx example 2: D7 DF E0 66 C1 D3 00 7F remains unchanged
    byChannel.clear();
    rx.decode(Buffer.from('d7dfe066c1d3007f', 'hex'), pushByte);
    expect(Buffer.from(byChannel.get(1) ?? []).toString('hex')).toBe('d7dfe066c1d3007f');
  });

  it('round-trips arbitrary binary payloads containing 0xdf and 0xd0..0xdf sequences', () => {
    const tx = new WingTransportEncoder();
    const rx = new WingTransportDecoder();
    const payload = Buffer.from([
      0xd7, 0xdf, 0xd0, 0xdf, 0xd1, 0xdf, 0xde, 0xdf, 0xdf, 0x00, 0xff, 0xdf,
    ]);
    const wire = tx.encode(WING_CH_AUDIO_ENGINE, payload);

    const out: number[] = [];
    // Feed byte-by-byte to verify streaming safety
    for (let i = 0; i < wire.length; i += 1) {
      rx.decode(wire.subarray(i, i + 1), (ch, b) => {
        expect(ch).toBe(WING_CH_AUDIO_ENGINE);
        out.push(b);
      });
    }
    expect(Buffer.from(out)).toEqual(payload);
  });
});

describe('Behringer WING Channel 2 binary stream codec', () => {
  it('encodes and decodes paths, primitives, hashes, and node definitions across chunk splits', () => {
    const hash = computeDeterministicNodeHash('io.in.A.1.g');
    const stream = Buffer.concat([
      encodeDataRequest('io.in.A.1.g'),
      encodePathTokens('ch.12.in.conn.grp'),
      encodeValueToken('A'),
      encodeNodeHashToken(hash),
      encodeValueToken(22.5),
      encodeValueToken(true),
      encodeValueToken(false),
      encodeValueToken(42),
      encodeValueToken(-18),
      encodeValueToken(''),
      encodeValueToken('Lead Vox 1'),
      encodeNodeDefResponse({
        parentHash: 0,
        hash,
        index: 0,
        name: 'g',
        longName: 'Gain',
        flags: (1 << 4) | 1, // linf + dB
        unit: 1,
        type: 'linf',
        readOnly: false,
      }),
      Buffer.from([0xde]),
    ]);

    const decoder = new WingStreamDecoder();
    const tokens = [];
    // Feed 3 bytes at a time to stress chunk boundaries
    for (let i = 0; i < stream.length; i += 3) {
      tokens.push(...decoder.push(stream.subarray(i, i + 3)));
    }

    expect(tokens[0]).toEqual({ kind: 'root' });
    expect(tokens[1]).toEqual({ kind: 'nodeName', name: 'io' });
    expect(tokens[2]).toEqual({ kind: 'nodeName', name: 'in' });
    expect(tokens[3]).toEqual({ kind: 'nodeName', name: 'A' });
    expect(tokens[4]).toEqual({ kind: 'nodeIndex', index: 1 });
    expect(tokens[5]).toEqual({ kind: 'nodeName', name: 'g' });
    expect(tokens[6]).toEqual({ kind: 'dataReq' });

    expect(tokens).toContainEqual({ kind: 'nodeHash', hash });
    expect(tokens).toContainEqual({ kind: 'float', value: 22.5 });
    expect(tokens).toContainEqual({ kind: 'int', value: 1 });
    expect(tokens).toContainEqual({ kind: 'int', value: 0 });
    expect(tokens).toContainEqual({ kind: 'int', value: 42 });
    expect(tokens).toContainEqual({ kind: 'int', value: -18 });
    expect(tokens).toContainEqual({ kind: 'string', value: '' });
    expect(tokens).toContainEqual({ kind: 'string', value: 'Lead Vox 1' });
    expect(tokens).toContainEqual({ kind: 'endReq' });

    const defTok = tokens.find((t) => t.kind === 'nodeDef');
    expect(defTok).toBeDefined();
    if (defTok?.kind === 'nodeDef') {
      expect(defTok.def.hash).toBe(hash);
      expect(defTok.def.name).toBe('g');
      expect(defTok.def.type).toBe('linf');
      expect(defTok.def.unit).toBe(1);
    }
  });
});

describe('Behringer WING Channel 3 (WING_CH_METERS, 0xdf 0xd3) metering codec', () => {
  it('converts dBFS values to/from signed 8.8 fixed-point int16 accurately', () => {
    expect(dbToWingMeterInt16(0)).toBe(0);
    expect(wingMeterInt16ToDb(0)).toBe(0);

    expect(dbToWingMeterInt16(-12.5)).toBe(-3200);
    expect(wingMeterInt16ToDb(-3200)).toBe(-12.5);

    expect(dbToWingMeterInt16(-Infinity)).toBe(-32768);
    expect(wingMeterInt16ToDb(-32768)).toBe(WING_METER_FLOOR_DB);
    expect(wingMeterInt16ToDb(dbToWingMeterInt16(-120))).toBe(WING_METER_FLOOR_DB);
    expect(wingMeterInt16ToDb(dbToWingMeterInt16(12))).toBe(6);
  });

  it('round-trips meter requests and multi-stage responses over NRP Channel 3 (0xdf 0xd3) including 0xdf escape sequences', () => {
    const tx = new WingTransportEncoder();
    const rx = new WingTransportDecoder();

    // Craft requestId containing 0xdf 0xd3 to stress NRP channel-switch escaping!
    const trickyRequestId = 0xdf_d3_df_de;
    const descriptors = [
      { kind: 'ch' as const, index: 1 },
      { kind: 'ch' as const, index: 11 },
      { kind: 'aux' as const, index: 2 },
      { kind: 'bus' as const, index: 5 },
      { kind: 'main' as const, index: 1 },
      { kind: 'mtx' as const, index: 1 },
    ];

    const reqPayload = encodeMeterRequest(trickyRequestId, descriptors);
    const reqWire = tx.encode(WING_CH_METERS, reqPayload);
    // Must start with NRP channel switch 0xdf 0xd3
    expect(reqWire[0]).toBe(0xdf);
    expect(reqWire[1]).toBe(0xd3);

    const decodedReqBytes: number[] = [];
    for (let i = 0; i < reqWire.length; i += 1) {
      rx.decode(reqWire.subarray(i, i + 1), (chId, b) => {
        expect(chId).toBe(WING_CH_METERS);
        decodedReqBytes.push(b);
      });
    }

    const reqDecoder = new WingMeterRequestDecoder();
    const reqFrames = [];
    for (let i = 0; i < decodedReqBytes.length; i += 2) {
      reqFrames.push(...reqDecoder.push(Uint8Array.from(decodedReqBytes.slice(i, i + 2))));
    }
    expect(reqFrames).toHaveLength(1);
    expect(reqFrames[0].requestId).toBe(trickyRequestId);
    expect(reqFrames[0].descriptors).toEqual(descriptors);

    // Response values intentionally include -32.18 dBFS (~0xdfd3) and -33.0 dBFS (0xdf00)
    // to verify NRP 0xdf escaping inside binary int16be meter payloads
    const rawTrickyDb = wingMeterInt16ToDb(-8237); // 0xdfd3 signed int16
    const samples = [
      { kind: 'ch' as const, index: 1, inputDb: -12.5, preFaderDb: -14.0, postFaderDb: -18.25 },
      { kind: 'ch' as const, index: 11, inputDb: rawTrickyDb, preFaderDb: -33.0, postFaderDb: -90 },
      { kind: 'aux' as const, index: 2, inputDb: -20.0, preFaderDb: -20.0, postFaderDb: -22.5 },
      { kind: 'bus' as const, index: 5, inputDb: -15.5, preFaderDb: -15.5, postFaderDb: -16.0 },
      { kind: 'main' as const, index: 1, inputDb: -8.25, preFaderDb: -8.25, postFaderDb: -8.25 },
      { kind: 'mtx' as const, index: 1, inputDb: -11.0, preFaderDb: -11.0, postFaderDb: -90 },
    ];

    const txResp = new WingTransportEncoder();
    const rxResp = new WingTransportDecoder();
    const respWire = txResp.encode(
      WING_CH_METERS,
      encodeMeterResponse(trickyRequestId, samples),
    );
    expect(respWire[0]).toBe(0xdf);
    expect(respWire[1]).toBe(0xd3);

    const decodedRespBytes: number[] = [];
    for (let i = 0; i < respWire.length; i += 1) {
      rxResp.decode(respWire.subarray(i, i + 1), (chId, b) => {
        expect(chId).toBe(WING_CH_METERS);
        decodedRespBytes.push(b);
      });
    }

    const respDecoder = new WingMeterResponseDecoder();
    const respFrames = [];
    for (let i = 0; i < decodedRespBytes.length; i += 5) {
      respFrames.push(...respDecoder.push(Uint8Array.from(decodedRespBytes.slice(i, i + 5))));
    }
    expect(respFrames).toHaveLength(1);
    expect(respFrames[0].requestId).toBe(trickyRequestId);
    expect(respFrames[0].samples).toHaveLength(samples.length);
    expect(respFrames[0].samples[0]).toEqual(samples[0]);
    expect(respFrames[0].samples[1].inputDb).toBeCloseTo(rawTrickyDb, 1);
    expect(respFrames[0].samples[1].preFaderDb).toBe(-33);
    expect(respFrames[0].samples[1].postFaderDb).toBe(-90);
    expect(respFrames[0].samples[3].preFaderDb).toBe(-15.5);
    expect(respFrames[0].samples[3].postFaderDb).toBe(-16);

    expect(buildDefaultMeterDescriptors()).toHaveLength(40 + 8 + 16 + 4 + 8);
  });
});
