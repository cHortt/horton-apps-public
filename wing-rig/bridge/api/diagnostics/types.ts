import type {
  LiveConsoleMeters,
  LiveConsoleStatus,
  LiveMeterStageReading,
} from '../../../src/schema/live';
import type { ChannelPatch, ConsoleChannelStrip, HardwareNode, RigDocument } from '../../../src/schema/rig';

export type DiagnosticCauseCode =
  | 'console_disconnected'
  | 'unrouted_source'
  | 'headamp_muted'
  | 'no_input_signal'
  | 'channel_muted'
  | 'dca_or_mute_group_muted'
  | 'fader_at_infinity'
  | 'bus_send_off'
  | 'bus_muted'
  | 'main_muted'
  | 'input_clipping'
  | 'signal_healthy';

export type DiagnosticSeverity = 'critical' | 'warning' | 'info' | 'ok';

export interface DiagnosticRootCause {
  code: DiagnosticCauseCode;
  severity: DiagnosticSeverity;
  consoleId: string;
  stripRef?: string;
  title: string;
  explanation: string;
}

export interface DiagnosticTransportHop {
  direction: 'upstream' | 'cross-console' | 'downstream';
  fromNodeId: string;
  fromNodeName: string;
  fromPort: string;
  toNodeId: string;
  toNodeName: string;
  toPort: string;
  trunkId: string;
  trunkName: string;
  protocol: string;
}

export interface DiagnosticHeadampInfo {
  sourceGroup: string;
  sourceSlot: number;
  rawName?: string;
  friendlyName?: string;
  cableTag?: string;
  notes?: string;
  gainDb?: number;
  phantom48v?: boolean;
  polarityInverted?: boolean;
  muted: boolean;
  clip: boolean;
  ownerConsoleId: string;
  ownerConsoleName: string;
}

export interface DiagnosticDcaInfo {
  index: number;
  name: string;
  muted: boolean;
  faderDb?: number;
}

export interface DiagnosticMuteGroupInfo {
  index: number;
  name: string;
  muted: boolean;
}

export interface DiagnosticSendInfo {
  kind: 'bus' | 'main';
  index: number;
  name: string;
  on: boolean;
  levelDb?: number;
  mode?: string;
  destinationMuted: boolean;
  destinationFaderDb?: number;
  destinationPeakDb?: number;
  destinationRmsDb?: number;
  destinationSignalPresent?: boolean;
}

export interface DiagnosticStripInfo {
  kind: 'ch' | 'aux';
  index: number;
  stripRef: string;
  resolvedName: string;
  rawName: string;
  sourceGroup: string;
  sourceSlot: number;
  altSourceGroup?: string;
  altSourceSlot?: number;
  trimDb?: number;
  hpfOn?: boolean;
  hpfFreqHz?: number;
  gateOn?: boolean;
  gateModel?: string;
  compOn?: boolean;
  compModel?: string;
  preInsert?: string;
  postInsert?: string;
  faderDb?: number;
  muted: boolean;
  dcaAssignments: DiagnosticDcaInfo[];
  muteGroupAssignments: DiagnosticMuteGroupInfo[];
  busSends: DiagnosticSendInfo[];
  mainSends: DiagnosticSendInfo[];
}

export interface SignalFlowTrace {
  consoleNodeId: string;
  consoleName: string;
  consoleState: string;
  matchReason: string;
  matchScore: number;
  displayLabel: string;
  headamp: DiagnosticHeadampInfo | null;
  transport: DiagnosticTransportHop[];
  strip: DiagnosticStripInfo | null;
  meters: {
    windowMs: number;
    sampleCount: number;
    input: LiveMeterStageReading | null;
    preFader: LiveMeterStageReading | null;
    postFader: LiveMeterStageReading | null;
    signalPresent: boolean;
    clip: boolean;
    destinations: Array<{
      kind: 'bus' | 'main';
      index: number;
      name: string;
      peakDb: number;
      rmsDb: number;
      signalPresent: boolean;
      muted: boolean;
    }>;
  };
  rootCauses: DiagnosticRootCause[];
}

export interface CompactSignalFlowMatch {
  consoleNodeId: string;
  consoleName: string;
  consoleState: string;
  displayLabel: string;
  matchReason: string;
  matchScore: number;
  stripRef: string | null;
  source: string;
  muted: boolean;
  faderDb?: number;
  gainDb?: number;
  phantom48v?: boolean;
  meters: {
    inputPeakDb: number | null;
    preFaderPeakDb: number | null;
    postFaderPeakDb: number | null;
    postFaderRmsDb: number | null;
    signalPresent: boolean;
    clip: boolean;
  };
  transportSummary: string[];
  rootCauses: DiagnosticRootCause[];
}

export interface SignalFlowDiagnosticReport {
  query: string;
  normalizedQuery: string;
  timestamp: string;
  windowMs: number;
  readOnly: true;
  compact: boolean;
  totalMatches: number;
  maxMatches: number;
  truncated: boolean;
  consolesChecked: Array<{
    consoleNodeId: string;
    name: string;
    state: string;
    tcpLocked?: boolean;
  }>;
  matches: Array<SignalFlowTrace | CompactSignalFlowMatch>;
  candidateRootCauses: DiagnosticRootCause[];
  summary: string;
}

export interface DiagnosticContext {
  rig: RigDocument;
  consoleStatuses: LiveConsoleStatus[];
  metersByConsole: Map<string, LiveConsoleMeters>;
  aeDataByConsole: Map<string, Readonly<Record<string, unknown>>>;
  windowMs: number;
}

export interface DiagnoseSignalFlowInput {
  query: string;
  consoleId?: string;
  /** When true (default), returns concise per-match summaries capped at maxMatches */
  compact?: boolean;
  /** Max matches returned when compact is true (default 5, range 1..20) */
  maxMatches?: number;
}

export interface ParsedQueryIntent {
  raw: string;
  normalized: string;
  consoleFilter?: string;
  explicitStrip?: { kind: 'ch' | 'aux'; index: number };
  explicitPort?: { group: string; slot: number };
  keywords: string[];
  expandedKeywords: string[];
}

export interface ScoredDiagnosticCandidate {
  consoleNode: HardwareNode;
  strip: ConsoleChannelStrip | null;
  inputPatch: ChannelPatch | null;
  reason: string;
  score: number;
  key: string;
}
