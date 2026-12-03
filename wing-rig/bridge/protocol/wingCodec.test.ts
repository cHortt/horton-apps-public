import { describe, expect, it } from 'vitest';
import {
  WING_CH_AUDIO_ENGINE,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  computeDeterministicNodeHash,
  encodeDataRequest,
  encodeNodeDefResponse,
  encodeNodeHashToken,
  encodePathTokens,
  encodeValueToken,
  formatWingDiscoveryReply,
  parseWingDiscoveryReply,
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
