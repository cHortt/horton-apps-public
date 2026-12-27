import crypto from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling for full RigDocument payloads

export interface WsClient {
  id: string;
  remoteAddress: string;
  requestUrl: string;
  searchParams: URLSearchParams;
  sendText: (text: string) => void;
  sendJson: (payload: unknown) => void;
  close: (code?: number, reason?: string) => void;
  isOpen: () => boolean;
}

export interface MinimalWsServerOptions {
  path: string;
  onConnection: (client: WsClient) => void;
  onMessage: (client: WsClient, text: string) => void;
  onClose: (client: WsClient) => void;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Zero-dependency RFC 6455 WebSocket server attached to a Node http.Server.
 * Handles masked client frames, multi-byte payload lengths, fragmented text frames,
 * ping/pong keepalive, and clean disconnects.
 */
export class MinimalWsServer {
  private readonly clients = new Set<WsClient>();
  private readonly path: string;
  private readonly onConnection: (client: WsClient) => void;
  private readonly onMessage: (client: WsClient, text: string) => void;
  private readonly onClose: (client: WsClient) => void;
  private nextId = 1;

  constructor(options: MinimalWsServerOptions) {
    this.path = options.path;
    this.onConnection = options.onConnection;
    this.onMessage = options.onMessage;
    this.onClose = options.onClose;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  broadcastJson(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const client of this.clients) {
      if (client.isOpen()) {
        client.sendText(text);
      }
    }
  }

  closeAll(): void {
    for (const client of Array.from(this.clients)) {
      client.close(1001, 'Server shutting down');
    }
    this.clients.clear();
  }

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      const rawUrl = req.url ?? '';
      const queryIdx = rawUrl.indexOf('?');
      const urlPath = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl;
      if (urlPath !== this.path) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const key = req.headers['sec-websocket-key'];
      const upgrade = (req.headers.upgrade ?? '').toLowerCase();
      if (typeof key !== 'string' || !key || upgrade !== 'websocket') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto
        .createHash('sha1')
        .update(`${key}${WS_MAGIC_GUID}`)
        .digest('base64');

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n'),
      );

      const searchParams = new URLSearchParams(queryIdx >= 0 ? rawUrl.slice(queryIdx + 1) : '');
      this.registerSocket(
        socket,
        req.socket.remoteAddress ?? 'unknown',
        rawUrl,
        searchParams,
        head,
      );
    });
  }

  private registerSocket(
    socket: Duplex,
    remoteAddress: string,
    requestUrl: string,
    searchParams: URLSearchParams,
    initialHead: Buffer,
  ): void {
    let open = true;
    let buffer: Buffer = initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0);
    let fragmentedChunks: Buffer[] = [];
    let fragmentedOpcode = 0;

    const client: WsClient = {
      id: `ws-${this.nextId++}`,
      remoteAddress,
      requestUrl,
      searchParams,
      isOpen: () => open && !socket.destroyed,
      sendText: (text: string) => {
        if (!open || socket.destroyed) return;
        socket.write(encodeWsFrame(0x01, Buffer.from(text, 'utf8')));
      },
      sendJson: (payload: unknown) => {
        if (!open || socket.destroyed) return;
        socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(payload), 'utf8')));
      },
      close: (code = 1000, reason = '') => {
        if (!open) return;
        open = false;
        if (!socket.destroyed) {
          const reasonBuf = Buffer.from(reason, 'utf8');
          const body = Buffer.allocUnsafe(2 + reasonBuf.length);
          body.writeUInt16BE(code, 0);
          reasonBuf.copy(body, 2);
          try {
            socket.write(encodeWsFrame(0x08, body));
            socket.end();
          } catch {
            socket.destroy();
          }
        }
      },
    };

    const cleanup = () => {
      if (!this.clients.has(client)) return;
      open = false;
      this.clients.delete(client);
      this.onClose(client);
    };

    const processBuffer = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            client.close(1009, 'Frame too large');
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_FRAME_BYTES) {
          client.close(1009, 'Frame too large');
          return;
        }

        const maskBytes = masked ? 4 : 0;
        if (buffer.length < offset + maskBytes + payloadLen) {
          return;
        }

        let payload = buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i] ^ mask[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        buffer = buffer.subarray(offset + maskBytes + payloadLen);

        if (opcode === 0x08) {
          client.close(1000, 'Client closed');
          cleanup();
          return;
        }
        if (opcode === 0x09) {
          // Ping -> Pong
          if (open && !socket.destroyed) {
            socket.write(encodeWsFrame(0x0a, payload));
          }
          continue;
        }
        if (opcode === 0x0a) {
          // Pong
          continue;
        }

        if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            if (opcode === 0x01) {
              this.onMessage(client, payload.toString('utf8'));
            }
          } else {
            fragmentedOpcode = opcode;
            fragmentedChunks = [payload];
          }
        } else if (opcode === 0x00 && fragmentedOpcode !== 0) {
          fragmentedChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragmentedChunks);
            const finishedOpcode = fragmentedOpcode;
            fragmentedOpcode = 0;
            fragmentedChunks = [];
            if (finishedOpcode === 0x01) {
              this.onMessage(client, full.toString('utf8'));
            }
          }
        }
      }
    };

    this.clients.add(client);
    this.onConnection(client);

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    socket.on('error', cleanup);
    socket.on('close', cleanup);
    socket.on('end', cleanup);

    if (buffer.length > 0) {
      processBuffer();
    }
  }
}
