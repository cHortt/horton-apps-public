import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { StagedPatchEntry } from '../../src/schema/patch';
import type { WingPrimitiveValue } from '../../src/schema/live';
import type { AgentReadOnlyService } from './agentService';
import type { BridgeWriteService, Tier2Operation } from './writeService';

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const STAGE_PREVIEW_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const IDEMPOTENT_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const BOUNDED_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const HIGH_RISK_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const PORT_GROUP_ENUM = z.enum([
  'LCL',
  'AUX',
  'A',
  'B',
  'C',
  'SC',
  'USB',
  'CRD',
  'MOD',
  'PLAY',
  'AES',
  'USR',
  'OSC',
]);

const TIER2_OPERATION_SCHEMA = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('phantom48v'),
    consoleNodeId: z.string().min(1),
    group: PORT_GROUP_ENUM,
    slot: z.number().int().min(1).max(64),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('preamp_gain'),
    consoleNodeId: z.string().min(1),
    group: PORT_GROUP_ENUM,
    slot: z.number().int().min(1).max(64),
    gainDb: z.number().min(-18).max(60),
  }),
  z.object({
    type: z.literal('fader_jump'),
    consoleNodeId: z.string().min(1),
    kind: z.enum(['ch', 'aux', 'bus', 'main', 'mtx', 'dca']),
    index: z.number().int().min(1).max(40),
    levelDb: z.number().min(-144).max(10),
  }),
  z.object({
    type: z.literal('send_jump'),
    consoleNodeId: z.string().min(1),
    kind: z.enum(['ch', 'aux']),
    index: z.number().int().min(1).max(40),
    busIndex: z.number().int().min(1).max(16),
    on: z.boolean().optional(),
    levelDb: z.number().min(-144).max(10).optional(),
  }),
  z.object({
    type: z.literal('master_mute'),
    consoleNodeId: z.string().min(1),
    kind: z.enum(['main', 'mtx', 'dca']),
    index: z.number().int().min(1).max(16),
    muted: z.boolean(),
  }),
  z.object({
    type: z.literal('linked_route'),
    entries: z.array(z.record(z.string(), z.unknown())).min(1),
    headampOwnerConsoleId: z.string().optional(),
    expectedValues: z
      .record(z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
      .optional(),
  }),
]);

function jsonToolResponse(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Builds an MCP Server instance backed by the shared AgentReadOnlyService (Tier 0)
 * and BridgeWriteService (safety modes, Tier 1 bounded live writes, Tier 2 staged confirmToken, and Undo).
 */
export function createBridgeMcpServer(
  readService: AgentReadOnlyService,
  writeService: BridgeWriteService,
  bridgeVersion: string,
): McpServer {
  const server = new McpServer({
    name: 'wing-rig-bridge',
    version: bridgeVersion,
  });

  // =========================================================================
  // Tier 0: Read-Only Inspection, Metering & Diagnostics
  // =========================================================================

  server.registerTool(
    'get_rig',
    {
      title: 'Get Live WING Rig Topology',
      description:
        'Returns the current Layer 1 (live console routing/labels/gains/+48V/strips/buses) + Layer 2 (engineer annotations, cable tags, manual gear) RigDocument, live bound console statuses, and active bridge control mode. Strictly read-only.',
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
      const payload = readService.getRig({ compact: Boolean(compact) });
      return jsonToolResponse(payload);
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
      const payload = await readService.getMeters({ consoleId, channels, windowMs });
      return jsonToolResponse(payload);
    },
  );

  server.registerTool(
    'diagnose_signal_flow',
    {
      title: 'Diagnose Cross-Console Signal Flow',
      description:
        'Traces an audio channel or natural-language source query (e.g. "keys", "ch 12", "lead vox", "stage-wing ch 11") end-to-end across Stage WING and FOH WING — inspecting headamp/preamp, AES50 transport split, strip settings, mute/DCA/mute-group/fader state, sends, and live input/pre/post/bus meters — and returns ranked candidate root causes. Defaults to compact: true (maxMatches: 5). Strictly read-only.',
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
        compact: z
          .boolean()
          .optional()
          .describe(
            'When true (default), returns concise per-match summaries capped at maxMatches with totalMatches/truncated metadata. Pass false for full untruncated traces.',
          ),
        maxMatches: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Maximum compact matches returned (default 5, range 1..20).'),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ query, consoleId, windowMs, compact, maxMatches }) => {
      const report = await readService.diagnose({
        query,
        consoleId,
        windowMs,
        compact,
        maxMatches,
      });
      return jsonToolResponse(report);
    },
  );

  // =========================================================================
  // Safety Modes (Read or De-escalate Only — Agents Can Never Escalate)
  // =========================================================================

  server.registerTool(
    'get_bridge_mode',
    {
      title: 'Get Bridge Control Mode',
      description:
        'Returns the active bridge safety mode (read-only, rehearsal, or service-lock) and whether --read-only hard lock is active.',
      inputSchema: {},
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async () => {
      return jsonToolResponse({
        ok: true,
        ...writeService.getControlModeInfo(),
      });
    },
  );

  server.registerTool(
    'set_safety_lock',
    {
      title: 'De-Escalate Bridge Safety Mode',
      description:
        'De-escalates the bridge safety mode to "read-only" or "service-lock". Agents can NEVER escalate into "rehearsal" or unlock "service-lock" (rejected with 403).',
      inputSchema: {
        mode: z
          .enum(['read-only', 'service-lock', 'rehearsal'])
          .describe('Target safety mode ("read-only" or "service-lock"; "rehearsal" is always rejected for agents).'),
        reason: z
          .string()
          .optional()
          .describe('Short explanation for engaging the safety lock.'),
      },
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ mode, reason }) => {
      const res = writeService.setControlModeByAgent(mode, reason);
      return jsonToolResponse(res, !res.ok);
    },
  );

  // =========================================================================
  // Tier 1: Bounded Structured Live Mix Writes (Rehearsal Mode Only)
  // =========================================================================

  server.registerTool(
    'set_channel_mute',
    {
      title: 'Set Channel / Aux / Bus Mute (Tier 1)',
      description:
        'Mutes or unmutes a channel (ch 1..40), aux (aux 1..8), or mix bus (bus 1..16) in rehearsal mode. Main, Matrix, and DCA mutes are Tier 2 and must use stage_high_risk_change.',
      inputSchema: {
        consoleNodeId: z.string().min(1).describe('Target console node ID (e.g. "stage-wing" or "foh-wing").'),
        kind: z.string().min(1).describe('Strip kind: "ch", "aux", or "bus" (main/mtx/dca escalate to Tier 2).'),
        index: z.number().int().min(1).max(40).describe('1-based strip index.'),
        muted: z.boolean().describe('True to mute, false to unmute.'),
        reason: z.string().min(1).describe('Required audit log reason for this change.'),
      },
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ consoleNodeId, kind, index, muted, reason }) => {
      const res = await writeService.tier1SetMute({
        consoleNodeId,
        kind,
        index,
        muted,
        reason,
      });
      return jsonToolResponse(res, !res.ok);
    },
  );

  server.registerTool(
    'set_fader_level',
    {
      title: 'Set Bounded Fader Level (Tier 1, ±6 dB Cap)',
      description:
        'Adjusts a channel, aux, or bus fader in rehearsal mode using absolute levelDb or relative deltaDb. Server-enforced ±6 dB cap per call within -90..+10 dB; larger moves escalate to Tier 2.',
      inputSchema: {
        consoleNodeId: z.string().min(1).describe('Target console node ID.'),
        kind: z.string().min(1).describe('Strip kind: "ch", "aux", or "bus".'),
        index: z.number().int().min(1).max(40).describe('1-based strip index.'),
        levelDb: z.number().optional().describe('Absolute target fader level in dB (-90..+10, within ±6 dB of current).'),
        deltaDb: z.number().optional().describe('Relative fader delta in dB (within ±6 dB).'),
        reason: z.string().min(1).describe('Required audit log reason for this change.'),
      },
      annotations: BOUNDED_WRITE_ANNOTATIONS,
    },
    async ({ consoleNodeId, kind, index, levelDb, deltaDb, reason }) => {
      const res = await writeService.tier1SetFader({
        consoleNodeId,
        kind,
        index,
        levelDb,
        deltaDb,
        reason,
      });
      return jsonToolResponse(res, !res.ok);
    },
  );

  server.registerTool(
    'set_bus_send',
    {
      title: 'Set Channel / Aux -> Bus Send (Tier 1, ±6 dB Cap)',
      description:
        'Toggles a ch/aux -> bus send on/off and/or applies a bounded (±6 dB) send level adjustment in rehearsal mode.',
      inputSchema: {
        consoleNodeId: z.string().min(1).describe('Target console node ID.'),
        kind: z.enum(['ch', 'aux']).describe('Source strip kind ("ch" or "aux").'),
        index: z.number().int().min(1).max(40).describe('1-based channel or aux index.'),
        busIndex: z.number().int().min(1).max(16).describe('1-based destination bus index (1..16).'),
        on: z.boolean().optional().describe('Optional send on/off toggle.'),
        levelDb: z.number().optional().describe('Optional absolute send level in dB (-90..+10, within ±6 dB of current).'),
        deltaDb: z.number().optional().describe('Optional relative send delta in dB (within ±6 dB).'),
        reason: z.string().min(1).describe('Required audit log reason for this change.'),
      },
      annotations: BOUNDED_WRITE_ANNOTATIONS,
    },
    async ({ consoleNodeId, kind, index, busIndex, on, levelDb, deltaDb, reason }) => {
      const res = await writeService.tier1SetBusSend({
        consoleNodeId,
        kind,
        index,
        busIndex,
        on,
        levelDb,
        deltaDb,
        reason,
      });
      return jsonToolResponse(res, !res.ok);
    },
  );

  server.registerTool(
    'set_channel_processing',
    {
      title: 'Toggle Channel Gate / Dynamics / Inserts (Tier 1)',
      description:
        'Enables or bypasses Gate, Dynamics/Compressor, Pre-Insert, or Post-Insert on a channel strip (ch 1..40) in rehearsal mode.',
      inputSchema: {
        consoleNodeId: z.string().min(1).describe('Target console node ID.'),
        index: z.number().int().min(1).max(40).describe('1-based channel index (1..40).'),
        gateOn: z.boolean().optional().describe('Set ch.<N>.gate.on'),
        dynOn: z.boolean().optional().describe('Set ch.<N>.dyn.on'),
        preInsertOn: z.boolean().optional().describe('Set ch.<N>.preins.on'),
        postInsertOn: z.boolean().optional().describe('Set ch.<N>.postins.on'),
        reason: z.string().min(1).describe('Required audit log reason for this change.'),
      },
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ consoleNodeId, index, gateOn, dynOn, preInsertOn, postInsertOn, reason }) => {
      const res = await writeService.tier1SetProcessing({
        consoleNodeId,
        index,
        gateOn,
        dynOn,
        preInsertOn,
        postInsertOn,
        reason,
      });
      return jsonToolResponse(res, !res.ok);
    },
  );

  // =========================================================================
  // Tier 2: High-Risk & Linked Dual-Console Staging + confirmToken Execution
  // =========================================================================

  server.registerTool(
    'stage_high_risk_change',
    {
      title: 'Stage High-Risk / Dual-Console Change (Tier 2 Preview)',
      description:
        'Validates and previews Tier 2 high-risk operations (+48V phantom power, preamp gain, large fader/send jumps > ±6 dB, main/mtx/dca mutes, non-headamp-owner writes, or linked dual-console routing StagedPatchEntry[]). Performs ZERO console writes and returns a single-use 5-minute confirmToken plus risk flags.',
      inputSchema: {
        operations: z
          .array(TIER2_OPERATION_SCHEMA)
          .optional()
          .describe('Structured Tier 2 high-risk operations to preview.'),
        entries: z
          .array(z.record(z.string(), z.unknown()))
          .optional()
          .describe('Optional StagedPatchEntry[] array for coordinated dual-console routing.'),
        headampOwnerConsoleId: z
          .string()
          .optional()
          .describe('Optional override for headamp owner console ID (auto-inferred from rig if omitted).'),
        expectedValues: z
          .record(z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
          .optional()
          .describe('Optional map of consoleNodeId -> { path: expectedValue } for live drift checks.'),
        summary: z.string().optional().describe('Optional human-readable summary for the staged plan.'),
      },
      annotations: STAGE_PREVIEW_TOOL_ANNOTATIONS,
    },
    async ({ operations, entries, headampOwnerConsoleId, expectedValues, summary }) => {
      const res = writeService.stageTier2Change({
        operations: operations as Tier2Operation[] | undefined,
        entries: entries as unknown as StagedPatchEntry[] | undefined,
        headampOwnerConsoleId,
        expectedValues: expectedValues as
          | Record<string, Record<string, WingPrimitiveValue>>
          | undefined,
        summary,
      });
      return jsonToolResponse(res, !res.ok);
    },
  );

  server.registerTool(
    'confirm_staged_change',
    {
      title: 'Execute Confirmed Staged Change (Tier 2)',
      description:
        'Executes a previously staged Tier 2 plan using its single-use confirmToken, required reason, and explicit risk confirmation booleans matching every triggered risk flag. Records a single rollbackId across consoles in audit.jsonl.',
      inputSchema: {
        confirmToken: z.string().min(1).describe('Single-use confirmToken from stage_high_risk_change.'),
        reason: z.string().min(1).describe('Required audit log reason for executing this Tier 2 change.'),
        confirmPhantom48v: z.boolean().optional().describe('Explicit confirmation when touchesPhantom48v is true.'),
        confirmOutputRouting: z.boolean().optional().describe('Explicit confirmation when touchesOutputRouting is true.'),
        confirmLargeGainJump: z.boolean().optional().describe('Explicit confirmation when touchesLargeGainJump is true.'),
        confirmMasterOrDcaMute: z.boolean().optional().describe('Explicit confirmation when touchesMasterOrDcaMute is true.'),
        confirmNonHeadampOwner: z.boolean().optional().describe('Explicit confirmation when touchesNonHeadampOwner is true.'),
        acknowledgeDrift: z.boolean().optional().describe('Explicit confirmation when hasDriftConflicts is true.'),
      },
      annotations: HIGH_RISK_WRITE_ANNOTATIONS,
    },
    async (args) => {
      const res = await writeService.confirmTier2Change(args);
      return jsonToolResponse(res, !res.ok);
    },
  );

  // =========================================================================
  // Persistent Audit Undo
  // =========================================================================

  server.registerTool(
    'undo_action',
    {
      title: 'Undo Logged Console Write',
      description:
        'Reverts a previously logged Tier 1, Tier 2, or Booth UI console write by rollbackId, restoring exact snapshotted pre-write values and appending an undo record to audit.jsonl.',
      inputSchema: {
        rollbackId: z.string().min(1).describe('The rollbackId of the audit entry to revert.'),
        reason: z.string().optional().describe('Optional explanation for the undo.'),
      },
      annotations: BOUNDED_WRITE_ANNOTATIONS,
    },
    async ({ rollbackId, reason }) => {
      const res = await writeService.undoAction({
        rollbackId,
        reason,
        actorSource: 'agent',
      });
      return jsonToolResponse(res, !res.ok);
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
  readService: AgentReadOnlyService,
  writeService: BridgeWriteService,
  bridgeVersion: string,
): Promise<void> {
  const mcpServer = createBridgeMcpServer(readService, writeService, bridgeVersion);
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
