import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { AgentReadOnlyService } from './agentService';

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Builds a strictly read-only MCP Server instance backed by the shared AgentReadOnlyService.
 * Zero console writes or mutating tools are registered in Phase 1.
 */
export function createReadOnlyMcpServer(
  service: AgentReadOnlyService,
  bridgeVersion: string,
): McpServer {
  const server = new McpServer({
    name: 'wing-rig-bridge',
    version: bridgeVersion,
  });

  server.registerTool(
    'get_rig',
    {
      title: 'Get Live WING Rig Topology',
      description:
        'Returns the current Layer 1 (live console routing/labels/gains/+48V/strips/buses) + Layer 2 (engineer annotations, cable tags, manual gear) RigDocument and live bound console statuses. Strictly read-only.',
      inputSchema: {
        compact: z
          .boolean()
          .optional()
          .describe(
            'When true, returns a concise console and channel-strip summary instead of the full RigDocument JSON.',
          ),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ compact }) => {
      const payload = service.getRig({ compact: Boolean(compact) });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'get_meters',
    {
      title: 'Get Live WING Audio Meters',
      description:
        'Samples short-window peak and RMS dBFS meter readings (input, pre-fader, post-fader, signal-present, and clip flags) from bound Behringer WING consoles via Native Channel 3 metering. Strictly read-only.',
      inputSchema: {
        consoleId: z
          .string()
          .optional()
          .describe('Optional console node ID filter (e.g. "stage-wing" or "foh-wing").'),
        channels: z
          .string()
          .optional()
          .describe(
            'Optional comma-separated channel/bus filter (e.g. "1,2,11" or "ch11,ch12,bus1,main1").',
          ),
        windowMs: z
          .number()
          .min(50)
          .max(2000)
          .optional()
          .describe('Short sampling window in milliseconds (default 350, range 50..2000).'),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ consoleId, channels, windowMs }) => {
      const payload = await service.getMeters({ consoleId, channels, windowMs });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'diagnose_signal_flow',
    {
      title: 'Diagnose Cross-Console Signal Flow',
      description:
        'Traces an audio channel or natural-language source query (e.g. "keys", "ch 12", "lead vox", "stage-wing ch 11") end-to-end across Stage WING and FOH WING — inspecting headamp/preamp, AES50 transport split, strip settings, mute/DCA/mute-group/fader state, sends, and live input/pre/post/bus meters — and returns ranked candidate root causes. Strictly read-only.',
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe(
            'Channel or natural-language query to diagnose (e.g. "keys", "ch 5", "vocal 1", "stage-wing ch 12").',
          ),
        consoleId: z
          .string()
          .optional()
          .describe('Optional console node ID to restrict tracing (e.g. "stage-wing" or "foh-wing").'),
        windowMs: z
          .number()
          .min(50)
          .max(2000)
          .optional()
          .describe('Meter sampling window in milliseconds (default 350, range 50..2000).'),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ query, consoleId, windowMs }) => {
      const report = await service.diagnose({ query, consoleId, windowMs });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(report, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

/**
 * Handles an authenticated HTTP request to `/mcp` using stateless Streamable HTTP transport.
 */
export async function handleMcpStreamableHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parsedBody: unknown,
  service: AgentReadOnlyService,
  bridgeVersion: string,
): Promise<void> {
  const mcpServer = createReadOnlyMcpServer(service, bridgeVersion);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close();
    void mcpServer.close();
  });

  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
