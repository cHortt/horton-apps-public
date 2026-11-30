import type {
  ChannelPatch,
  HardwareNode,
  MixBusKind,
  MixBusSummary,
  PortGroupCode,
  RigDocument,
  SearchHit,
  TraceResult,
  TraceStep,
  TraceTarget,
  TrunkConnection,
  TrunkProtocol,
} from './rig';

export interface ValidationIssue {
  level: 'error' | 'warning';
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

export const PROTOCOL_META: Record<
  TrunkProtocol,
  {
    label: string;
    shortLabel: string;
    color: string;
    bg: string;
    border: string;
    text: string;
    darkColor: string;
    darkBg: string;
    darkBorder: string;
    darkText: string;
  }
> = {
  aes50: {
    label: 'AES50 SuperMAC',
    shortLabel: 'AES50',
    color: '#0284c7',
    bg: '#e0f2fe',
    border: '#38bdf8',
    text: '#0369a1',
    darkColor: '#38bdf8',
    darkBg: '#0c4a6e',
    darkBorder: '#0284c7',
    darkText: '#bae6fd',
  },
  'analog-xlr': {
    label: 'Analog XLR',
    shortLabel: 'XLR',
    color: '#d97706',
    bg: '#fef3c7',
    border: '#fbbf24',
    text: '#b45309',
    darkColor: '#fbbf24',
    darkBg: '#78350f',
    darkBorder: '#d97706',
    darkText: '#fde68a',
  },
  'analog-trs': {
    label: 'Analog TRS / Aux',
    shortLabel: 'TRS',
    color: '#ca8a04',
    bg: '#fef9c3',
    border: '#facc15',
    text: '#a16207',
    darkColor: '#facc15',
    darkBg: '#713f12',
    darkBorder: '#ca8a04',
    darkText: '#fef08a',
  },
  dante: {
    label: 'Dante / AoIP',
    shortLabel: 'DANTE',
    color: '#0d9488',
    bg: '#ccfbf1',
    border: '#2dd4bf',
    text: '#0f766e',
    darkColor: '#2dd4bf',
    darkBg: '#134e4a',
    darkBorder: '#0d9488',
    darkText: '#99f6e4',
  },
  usb: {
    label: 'USB Audio',
    shortLabel: 'USB',
    color: '#4f46e5',
    bg: '#e0e7ff',
    border: '#818cf8',
    text: '#4338ca',
    darkColor: '#818cf8',
    darkBg: '#312e81',
    darkBorder: '#4f46e5',
    darkText: '#c7d2fe',
  },
  stageconnect: {
    label: 'StageCONNECT',
    shortLabel: 'SC',
    color: '#059669',
    bg: '#d1fae5',
    border: '#34d399',
    text: '#047857',
    darkColor: '#34d399',
    darkBg: '#064e3b',
    darkBorder: '#059669',
    darkText: '#a7f3d0',
  },
  network: {
    label: 'Control / Network',
    shortLabel: 'NET',
    color: '#475569',
    bg: '#f1f5f9',
    border: '#94a3b8',
    text: '#334155',
    darkColor: '#94a3b8',
    darkBg: '#1e293b',
    darkBorder: '#475569',
    darkText: '#cbd5e1',
  },
};

export function resolveNodeName(doc: RigDocument, node: HardwareNode): string {
  const friendly = doc.annotations.nodes[node.id]?.friendlyName?.trim();
  return friendly || node.rawName;
}

export function resolveNodeZone(doc: RigDocument, node: HardwareNode): HardwareNode['zone'] {
  return doc.annotations.nodes[node.id]?.zone ?? node.zone;
}

export function resolveNodePosition(doc: RigDocument, node: HardwareNode): { x: number; y: number } {
  return doc.annotations.nodes[node.id]?.position ?? node.position;
}

export function resolveTrunkName(doc: RigDocument, trunk: TrunkConnection): string {
  const friendly = doc.annotations.trunks[trunk.id]?.friendlyName?.trim();
  return friendly || trunk.label;
}

export function resolveTrunkCableTag(doc: RigDocument, trunk: TrunkConnection): string | undefined {
  return doc.annotations.trunks[trunk.id]?.cableTag?.trim() || undefined;
}

export function resolveChannelName(doc: RigDocument, channel: ChannelPatch): string {
  const friendly = doc.annotations.channels[channel.id]?.friendlyName?.trim();
  if (friendly) return friendly;
  if (channel.rawName && channel.rawName.trim()) return channel.rawName.trim();
  if (channel.routeLabel && channel.routeLabel.trim()) return channel.routeLabel.trim();
  return `Ch ${channel.slot}`;
}

export function resolveBusName(doc: RigDocument, bus: MixBusSummary): string {
  const friendly = doc.annotations.buses[bus.id]?.friendlyName?.trim();
  if (friendly) return friendly;
  if (bus.rawName && bus.rawName.trim() && bus.rawName.trim() !== '.') {
    return bus.rawName.trim();
  }
  return `${bus.kind.toUpperCase()} ${bus.index}`;
}

export function formatGain(gainDb?: number): string {
  if (gainDb === undefined || Number.isNaN(gainDb)) return '—';
  const sign = gainDb > 0 ? '+' : '';
  return `${sign}${gainDb % 1 === 0 ? gainDb.toFixed(0) : gainDb.toFixed(1)} dB`;
}

export function validateRigDocument(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!input || typeof input !== 'object') {
    return {
      valid: false,
      issues: [{ level: 'error', path: '$', message: 'Rig document must be a JSON object.' }],
    };
  }

  const doc = input as Partial<RigDocument>;
  if (doc.schemaVersion !== 1) {
    issues.push({
      level: 'error',
      path: 'schemaVersion',
      message: `Unsupported schemaVersion: ${String(doc.schemaVersion)} (expected 1).`,
    });
  }
  if (!doc.id || typeof doc.id !== 'string') {
    issues.push({ level: 'error', path: 'id', message: 'Missing string document id.' });
  }
  if (!doc.name || typeof doc.name !== 'string') {
    issues.push({ level: 'error', path: 'name', message: 'Missing string document name.' });
  }
  if (!Array.isArray(doc.nodes)) {
    issues.push({ level: 'error', path: 'nodes', message: 'nodes must be an array.' });
  }
  if (!Array.isArray(doc.trunks)) {
    issues.push({ level: 'error', path: 'trunks', message: 'trunks must be an array.' });
  }
  if (!doc.annotations || typeof doc.annotations !== 'object') {
    issues.push({ level: 'error', path: 'annotations', message: 'annotations object is required.' });
  }

  const nodeIds = new Set<string>();
  if (Array.isArray(doc.nodes)) {
    doc.nodes.forEach((n, idx) => {
      if (!n || typeof n.id !== 'string' || !n.id) {
        issues.push({ level: 'error', path: `nodes[${idx}].id`, message: 'Node missing valid id.' });
        return;
      }
      if (nodeIds.has(n.id)) {
        issues.push({ level: 'error', path: `nodes[${idx}].id`, message: `Duplicate node id "${n.id}".` });
      }
      nodeIds.add(n.id);
      if (!n.position || typeof n.position.x !== 'number' || typeof n.position.y !== 'number') {
        issues.push({
          level: 'error',
          path: `nodes[${idx}].position`,
          message: `Node "${n.id}" has invalid position.`,
        });
      }
      if (!Array.isArray(n.portGroups)) {
        issues.push({
          level: 'error',
          path: `nodes[${idx}].portGroups`,
          message: `Node "${n.id}" missing portGroups array.`,
        });
      }
    });
  }

  const trunkIds = new Set<string>();
  if (Array.isArray(doc.trunks)) {
    doc.trunks.forEach((t, idx) => {
      if (!t || typeof t.id !== 'string' || !t.id) {
        issues.push({ level: 'error', path: `trunks[${idx}].id`, message: 'Trunk missing valid id.' });
        return;
      }
      if (trunkIds.has(t.id)) {
        issues.push({ level: 'error', path: `trunks[${idx}].id`, message: `Duplicate trunk id "${t.id}".` });
      }
      trunkIds.add(t.id);
      if (!nodeIds.has(t.sourceNodeId)) {
        issues.push({
          level: 'error',
          path: `trunks[${idx}].sourceNodeId`,
          message: `Trunk "${t.id}" references missing sourceNodeId "${t.sourceNodeId}".`,
        });
      }
      if (!nodeIds.has(t.targetNodeId)) {
        issues.push({
          level: 'error',
          path: `trunks[${idx}].targetNodeId`,
          message: `Trunk "${t.id}" references missing targetNodeId "${t.targetNodeId}".`,
        });
      }
      if (!Array.isArray(t.channels) || !Array.isArray(t.returnChannels)) {
        issues.push({
          level: 'error',
          path: `trunks[${idx}]`,
          message: `Trunk "${t.id}" must include channels and returnChannels arrays.`,
        });
      }
    });
  }

  return {
    valid: !issues.some((i) => i.level === 'error'),
    issues,
  };
}

function getNodeById(doc: RigDocument, id: string): HardwareNode | undefined {
  return doc.nodes.find((n) => n.id === id);
}

function getTrunkChannelMatch(
  trunk: TrunkConnection,
  nodeId: string,
  group: PortGroupCode,
  slot: number,
  direction: 'in' | 'out',
): { channel: ChannelPatch; isReturn: boolean; peerNodeId: string; peerGroup: PortGroupCode } | null {
  // Forward channels flow sourceNode(sourcePortGroup) -> targetNode(targetPortGroup)
  // Return channels flow targetNode(targetPortGroup) -> sourceNode(sourcePortGroup)
  if (direction === 'in') {
    if (trunk.targetNodeId === nodeId && trunk.targetPortGroup === group) {
      const ch = trunk.channels.find((c) => c.slot === slot);
      if (ch) {
        return {
          channel: ch,
          isReturn: false,
          peerNodeId: trunk.sourceNodeId,
          peerGroup: trunk.sourcePortGroup,
        };
      }
    }
    if (trunk.sourceNodeId === nodeId && trunk.sourcePortGroup === group) {
      const ch = trunk.returnChannels.find((c) => c.slot === slot);
      if (ch) {
        return {
          channel: ch,
          isReturn: true,
          peerNodeId: trunk.targetNodeId,
          peerGroup: trunk.targetPortGroup,
        };
      }
    }
  } else {
    if (trunk.sourceNodeId === nodeId && trunk.sourcePortGroup === group) {
      const ch = trunk.channels.find((c) => c.slot === slot);
      if (ch) {
        return {
          channel: ch,
          isReturn: false,
          peerNodeId: trunk.targetNodeId,
          peerGroup: trunk.targetPortGroup,
        };
      }
    }
    if (trunk.targetNodeId === nodeId && trunk.targetPortGroup === group) {
      const ch = trunk.returnChannels.find((c) => c.slot === slot);
      if (ch) {
        return {
          channel: ch,
          isReturn: true,
          peerNodeId: trunk.sourceNodeId,
          peerGroup: trunk.sourcePortGroup,
        };
      }
    }
  }
  return null;
}

function busKindToGroup(kind: MixBusKind): 'BUS' | 'MAIN' | 'MTX' | 'MON' {
  switch (kind) {
    case 'bus':
      return 'BUS';
    case 'main':
      return 'MAIN';
    case 'mtx':
      return 'MTX';
    case 'mon':
      return 'MON';
  }
}

export function traceSignal(doc: RigDocument, target: TraceTarget): TraceResult {
  const activeNodeIds = new Set<string>();
  const activeTrunkIds = new Set<string>();
  const activeChannelIds = new Set<string>();
  const activeBusIds = new Set<string>();
  const steps: TraceStep[] = [];
  const stepSeen = new Set<string>();

  const pushStep = (step: Omit<TraceStep, 'order'>) => {
    const dedupeKey = `${step.kind}|${step.nodeId}|${step.trunkId ?? ''}|${step.detail}`;
    if (stepSeen.has(dedupeKey)) return;
    stepSeen.add(dedupeKey);
    steps.push({ ...step, order: steps.length + 1 });
  };

  const nodeLabel = (id: string) => {
    const n = getNodeById(doc, id);
    return n ? resolveNodeName(doc, n) : id;
  };

  // Case 1: Node-level quick trace (highlights node + connected trunks)
  if (target.type === 'node') {
    const node = getNodeById(doc, target.nodeId);
    if (!node) {
      return {
        target,
        title: 'Unknown Node',
        subtitle: '',
        activeNodeIds: [],
        activeTrunkIds: [],
        activeChannelIds: [],
        activeBusIds: [],
        steps: [],
      };
    }
    activeNodeIds.add(node.id);
    pushStep({
      nodeId: node.id,
      nodeLabel: resolveNodeName(doc, node),
      detail: `${node.model} (${resolveNodeZone(doc, node)})`,
      kind: node.kind === 'console' ? 'console' : 'source',
    });
    for (const trunk of doc.trunks) {
      if (trunk.sourceNodeId === node.id || trunk.targetNodeId === node.id) {
        activeTrunkIds.add(trunk.id);
        activeNodeIds.add(trunk.sourceNodeId);
        activeNodeIds.add(trunk.targetNodeId);
        const peerId = trunk.sourceNodeId === node.id ? trunk.targetNodeId : trunk.sourceNodeId;
        pushStep({
          nodeId: peerId,
          nodeLabel: nodeLabel(peerId),
          trunkId: trunk.id,
          trunkLabel: resolveTrunkName(doc, trunk),
          protocol: trunk.protocol,
          detail: `${resolveTrunkName(doc, trunk)} (${trunk.channels.length} fwd${trunk.returnChannels.length ? ` / ${trunk.returnChannels.length} ret` : ''})`,
          kind: 'trunk',
        });
      }
    }
    return {
      target,
      title: resolveNodeName(doc, node),
      subtitle: `Connected to ${activeTrunkIds.size} trunk${activeTrunkIds.size === 1 ? '' : 's'}`,
      activeNodeIds: [...activeNodeIds],
      activeTrunkIds: [...activeTrunkIds],
      activeChannelIds: [...activeChannelIds],
      activeBusIds: [...activeBusIds],
      steps,
    };
  }

  // Case 2: Mix Bus / Main / Matrix / Monitor Trace
  if (target.type === 'bus' && target.busKind && target.busIndex !== undefined) {
    const consoleNode = getNodeById(doc, target.nodeId);
    if (!consoleNode) {
      return {
        target,
        title: 'Unknown Bus',
        subtitle: '',
        activeNodeIds: [],
        activeTrunkIds: [],
        activeChannelIds: [],
        activeBusIds: [],
        steps: [],
      };
    }

    const bus = consoleNode.mixBuses.find(
      (b) => b.kind === target.busKind && b.index === target.busIndex,
    );
    const busDisplay = bus
      ? `${bus.kind.toUpperCase()} ${bus.index} · ${resolveBusName(doc, bus)}`
      : `${target.busKind.toUpperCase()} ${target.busIndex}`;

    activeNodeIds.add(consoleNode.id);
    if (bus) activeBusIds.add(bus.id);

    // 2a. Find upstream inputs feeding this bus on this console
    const feedingStrips = (consoleNode.channelStrips ?? []).filter((strip) => {
      if (target.busKind === 'bus') {
        return strip.busSends.some((s) => s.busKind === 'bus' && s.busIndex === target.busIndex);
      }
      if (target.busKind === 'main') {
        return strip.mainSends.includes(target.busIndex!);
      }
      return false;
    });

    const upstreamSources = new Set<string>();
    for (const strip of feedingStrips) {
      const grp = strip.sourceGroup as PortGroupCode;
      for (const pg of consoleNode.portGroups) {
        if (pg.code === grp && pg.direction !== 'output') {
          const ch = pg.channels.find((c) => c.slot === strip.sourceSlot);
          if (ch) activeChannelIds.add(ch.id);
        }
      }
      for (const trunk of doc.trunks) {
        const match = getTrunkChannelMatch(trunk, consoleNode.id, grp, strip.sourceSlot, 'in');
        if (match) {
          activeTrunkIds.add(trunk.id);
          activeNodeIds.add(match.peerNodeId);
          activeChannelIds.add(match.channel.id);
          upstreamSources.add(nodeLabel(match.peerNodeId));
        }
      }
    }

    if (feedingStrips.length > 0) {
      const sourceSummary =
        upstreamSources.size > 0
          ? `${feedingStrips.length} channels via ${[...upstreamSources].join(', ')}`
          : `${feedingStrips.length} console channels`;
      pushStep({
        nodeId: consoleNode.id,
        nodeLabel: [...upstreamSources][0] ?? resolveNodeName(doc, consoleNode),
        detail: `Fed by ${sourceSummary}`,
        kind: 'source',
      });
    }

    pushStep({
      nodeId: consoleNode.id,
      nodeLabel: resolveNodeName(doc, consoleNode),
      detail: `${busDisplay}${bus?.mono ? ' (Mono)' : ' (Stereo)'}`,
      kind: 'bus',
    });

    // 2b. Check Monitor indirection (e.g. MON.1 sourced from BUS.7)
    const indirectMons = consoleNode.mixBuses.filter(
      (b) =>
        b.kind === 'mon' &&
        b.monitorSource &&
        b.monitorSource.kind === target.busKind &&
        b.monitorSource.index === target.busIndex,
    );
    const busesToFollow: MixBusSummary[] = [];
    if (bus) busesToFollow.push(bus);
    for (const mon of indirectMons) {
      activeBusIds.add(mon.id);
      busesToFollow.push(mon);
      pushStep({
        nodeId: consoleNode.id,
        nodeLabel: resolveNodeName(doc, consoleNode),
        detail: `Monitor ${mon.index} taps ${busDisplay}`,
        kind: 'bus',
      });
    }

    // 2c. Walk downstream outputs from bus (and indirect monitor) across trunks and pass-through peers
    const downstreamQueue: Array<{ nodeId: string; group: PortGroupCode; slot: number; stereoSide?: 'L' | 'R' }> = [];
    const downstreamVisited = new Set<string>();

    for (const b of busesToFollow) {
      for (const out of b.outputs) {
        for (const pg of consoleNode.portGroups) {
          if (pg.code === out.group && pg.direction !== 'input') {
            const ch = pg.channels.find((c) => c.slot === out.slot);
            if (ch) activeChannelIds.add(ch.id);
          }
        }
        for (const trunk of doc.trunks) {
          const match = getTrunkChannelMatch(trunk, consoleNode.id, out.group, out.slot, 'out');
          if (match) {
            activeTrunkIds.add(trunk.id);
            activeNodeIds.add(match.peerNodeId);
            activeChannelIds.add(match.channel.id);

            const peerNode = getNodeById(doc, match.peerNodeId);
            if (peerNode) {
              for (const pg of peerNode.portGroups) {
                if (pg.code === match.peerGroup && pg.direction !== 'output') {
                  const peerCh = pg.channels.find((c) => c.slot === out.slot);
                  if (peerCh) activeChannelIds.add(peerCh.id);
                }
              }
            }

            pushStep({
              nodeId: match.peerNodeId,
              nodeLabel: nodeLabel(match.peerNodeId),
              trunkId: trunk.id,
              trunkLabel: resolveTrunkName(doc, trunk),
              protocol: trunk.protocol,
              detail: `${resolveTrunkName(doc, trunk)} Ch ${out.slot}${out.stereoSide ? ` (${out.stereoSide})` : ''} → ${nodeLabel(match.peerNodeId)} Out ${out.slot}`,
              kind: 'destination',
            });

            const visitKey = `${match.peerNodeId}:${match.peerGroup}:${out.slot}`;
            if (!downstreamVisited.has(visitKey)) {
              downstreamVisited.add(visitKey);
              downstreamQueue.push({
                nodeId: match.peerNodeId,
                group: match.peerGroup,
                slot: out.slot,
                stereoSide: out.stereoSide,
              });
            }
          }
        }
      }
    }

    // Continue walking downstream through intermediate pass-through hardware (e.g. DL32-B AES50-B -> Analog XLR -> IEM Rack)
    while (downstreamQueue.length > 0) {
      const hop = downstreamQueue.shift()!;
      const hopNode = getNodeById(doc, hop.nodeId);
      if (!hopNode) continue;

      for (const pg of hopNode.portGroups) {
        if (pg.direction === 'input') continue;
        for (const outCh of pg.channels) {
          if (
            outCh.passthroughFrom &&
            outCh.passthroughFrom.nodeId === hopNode.id &&
            outCh.passthroughFrom.group === hop.group &&
            outCh.passthroughFrom.slot === hop.slot
          ) {
            activeChannelIds.add(outCh.id);
            for (const trunk of doc.trunks) {
              const nextMatch = getTrunkChannelMatch(trunk, hopNode.id, pg.code, outCh.slot, 'out');
              if (!nextMatch) continue;
              activeTrunkIds.add(trunk.id);
              activeNodeIds.add(nextMatch.peerNodeId);
              activeChannelIds.add(nextMatch.channel.id);

              const destNode = getNodeById(doc, nextMatch.peerNodeId);
              if (destNode) {
                for (const dpg of destNode.portGroups) {
                  if (dpg.code === nextMatch.peerGroup && dpg.direction !== 'output') {
                    const destCh = dpg.channels.find((c) => c.slot === outCh.slot);
                    if (destCh) activeChannelIds.add(destCh.id);
                  }
                }
              }

              pushStep({
                nodeId: nextMatch.peerNodeId,
                nodeLabel: nodeLabel(nextMatch.peerNodeId),
                trunkId: trunk.id,
                trunkLabel: resolveTrunkName(doc, trunk),
                protocol: trunk.protocol,
                detail: `${resolveTrunkName(doc, trunk)} Ch ${outCh.slot}${hop.stereoSide ? ` (${hop.stereoSide})` : ''} → ${nodeLabel(nextMatch.peerNodeId)} In ${outCh.slot}`,
                kind: 'destination',
              });

              const nextKey = `${nextMatch.peerNodeId}:${nextMatch.peerGroup}:${outCh.slot}`;
              if (!downstreamVisited.has(nextKey)) {
                downstreamVisited.add(nextKey);
                downstreamQueue.push({
                  nodeId: nextMatch.peerNodeId,
                  group: nextMatch.peerGroup,
                  slot: outCh.slot,
                  stereoSide: hop.stereoSide,
                });
              }
            }
          }
        }
      }
    }

    return {
      target,
      title: busDisplay,
      subtitle: `${feedingStrips.length} sending ch · ${activeNodeIds.size} devices in path`,
      activeNodeIds: [...activeNodeIds],
      activeTrunkIds: [...activeTrunkIds],
      activeChannelIds: [...activeChannelIds],
      activeBusIds: [...activeBusIds],
      steps,
    };
  }

  // Case 3: Channel or Trunk-Channel end-to-end trace (direction-aware so in.A.1 never conflates with out.A.1)
  let seedNodeId = target.nodeId;
  let seedGroup = target.group;
  let seedSlot = target.slot;
  let seedDir: 'in' | 'out' | undefined = target.portDirection;
  let seedLabel = '';

  if (target.type === 'trunk-channel' && target.trunkId) {
    const trunk = doc.trunks.find((t) => t.id === target.trunkId);
    if (trunk) {
      activeTrunkIds.add(trunk.id);
      activeNodeIds.add(trunk.sourceNodeId);
      activeNodeIds.add(trunk.targetNodeId);
      const list = target.direction === 'return' ? trunk.returnChannels : trunk.channels;
      const ch = list.find((c) => c.id === target.channelId || c.slot === target.slot);
      if (ch) {
        activeChannelIds.add(ch.id);
        seedLabel = resolveChannelName(doc, ch);
        if (target.direction === 'return') {
          seedNodeId = trunk.sourceNodeId;
          seedGroup = trunk.sourcePortGroup;
          seedSlot = ch.slot;
          seedDir = 'in';
        } else {
          seedNodeId = trunk.targetNodeId;
          seedGroup = trunk.targetPortGroup;
          seedSlot = ch.slot;
          seedDir = 'in';
        }
      }
    }
  }

  // Infer direction from clicked channelId or matching portGroup if not explicitly provided
  const seedNode = getNodeById(doc, seedNodeId);
  if (seedNode && seedGroup && seedSlot !== undefined) {
    const matchingGroups = seedNode.portGroups.filter((pg) => {
      if (pg.code !== seedGroup) return false;
      if (seedDir === 'in') return pg.direction !== 'output';
      if (seedDir === 'out') return pg.direction !== 'input';
      return true;
    });

    // Prefer exact channelId match first
    let matchedPg = target.channelId
      ? matchingGroups.find((pg) => pg.channels.some((c) => c.id === target.channelId))
      : undefined;
    if (!matchedPg) {
      matchedPg = matchingGroups.find((pg) => pg.channels.some((c) => c.slot === seedSlot));
    }

    if (matchedPg) {
      if (!seedDir) {
        seedDir = matchedPg.direction === 'output' ? 'out' : 'in';
      }
      const ch = matchedPg.channels.find(
        (c) => (target.channelId && c.id === target.channelId) || c.slot === seedSlot,
      );
      if (ch) {
        activeChannelIds.add(ch.id);
        if (!seedLabel) seedLabel = resolveChannelName(doc, ch);
        if (
          seedDir === 'out' &&
          ch.sourceRef &&
          (ch.sourceRef.group === 'BUS' ||
            ch.sourceRef.group === 'MAIN' ||
            ch.sourceRef.group === 'MTX' ||
            ch.sourceRef.group === 'MON')
        ) {
          const busKindMap: Record<string, MixBusKind> = {
            BUS: 'bus',
            MAIN: 'main',
            MTX: 'mtx',
            MON: 'mon',
          };
          return traceSignal(doc, {
            type: 'bus',
            nodeId: ch.sourceRef.nodeId,
            busKind: busKindMap[ch.sourceRef.group],
            busIndex: ch.sourceRef.slot,
          });
        }
      }
    }
  }

  interface VisitKey {
    nodeId: string;
    group: PortGroupCode;
    slot: number;
    dir: 'in' | 'out';
  }

  const visited = new Set<string>();
  const queue: VisitKey[] = [];

  const enqueue = (nodeId: string, group: PortGroupCode, slot: number, dir: 'in' | 'out') => {
    const key = `${nodeId}:${dir}:${group}:${slot}`;
    if (visited.has(key)) return;
    visited.add(key);
    queue.push({ nodeId, group, slot, dir });
  };

  if (seedNodeId && seedGroup && seedSlot !== undefined) {
    enqueue(seedNodeId, seedGroup, seedSlot, seedDir ?? 'in');
  }
  if (target.channelId) {
    activeChannelIds.add(target.channelId);
  }

  const orderedUpstream: Array<Omit<TraceStep, 'order'>> = [];
  const orderedMiddle: Array<Omit<TraceStep, 'order'>> = [];
  const orderedDownstream: Array<Omit<TraceStep, 'order'>> = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const node = getNodeById(doc, cur.nodeId);
    if (!node) continue;
    activeNodeIds.add(node.id);

    // Highlight matching portGroup channel matching direction on this node
    for (const pg of node.portGroups) {
      if (pg.code !== cur.group) continue;
      const matchesDir =
        (cur.dir === 'in' && pg.direction !== 'output') ||
        (cur.dir === 'out' && pg.direction !== 'input');
      if (!matchesDir) continue;
      const ch = pg.channels.find((c) => c.slot === cur.slot);
      if (ch) {
        activeChannelIds.add(ch.id);
        if (!seedLabel) seedLabel = resolveChannelName(doc, ch);

        // If this is an output patched as a direct pass-through from an input on this node, walk upstream!
        if (
          cur.dir === 'out' &&
          ch.passthroughFrom &&
          ch.passthroughFrom.group !== 'BUS' &&
          ch.passthroughFrom.group !== 'MAIN' &&
          ch.passthroughFrom.group !== 'MTX' &&
          ch.passthroughFrom.group !== 'MON'
        ) {
          enqueue(
            ch.passthroughFrom.nodeId,
            ch.passthroughFrom.group as PortGroupCode,
            ch.passthroughFrom.slot,
            'in',
          );
        }

        // If this output is driven by a console mix bus, highlight the originating bus too
        if (
          cur.dir === 'out' &&
          ch.sourceRef &&
          (ch.sourceRef.group === 'BUS' ||
            ch.sourceRef.group === 'MAIN' ||
            ch.sourceRef.group === 'MTX' ||
            ch.sourceRef.group === 'MON')
        ) {
          const busKindMap: Record<string, MixBusKind> = {
            BUS: 'bus',
            MAIN: 'main',
            MTX: 'mtx',
            MON: 'mon',
          };
          const srcNode = getNodeById(doc, ch.sourceRef.nodeId);
          const bKind = busKindMap[ch.sourceRef.group];
          const srcBus = srcNode?.mixBuses.find(
            (mb) => mb.kind === bKind && mb.index === ch.sourceRef!.slot,
          );
          if (srcBus) {
            activeBusIds.add(srcBus.id);
            orderedUpstream.unshift({
              nodeId: srcNode!.id,
              nodeLabel: resolveNodeName(doc, srcNode!),
              detail: `${srcBus.kind.toUpperCase()} ${srcBus.index} · ${resolveBusName(doc, srcBus)}`,
              kind: 'bus',
            });
          }
        }
      }
    }

    if (cur.dir === 'in') {
      // Upstream: check trunks delivering INTO (node, cur.group, cur.slot)
      for (const trunk of doc.trunks) {
        const incoming = getTrunkChannelMatch(trunk, node.id, cur.group, cur.slot, 'in');
        if (incoming) {
          activeTrunkIds.add(trunk.id);
          activeChannelIds.add(incoming.channel.id);
          activeNodeIds.add(incoming.peerNodeId);
          if (!seedLabel) seedLabel = resolveChannelName(doc, incoming.channel);

          const peerNode = getNodeById(doc, incoming.peerNodeId);
          if (peerNode) {
            orderedUpstream.push({
              nodeId: peerNode.id,
              nodeLabel: resolveNodeName(doc, peerNode),
              detail: `${incoming.peerGroup} ${cur.slot} (${resolveChannelName(doc, incoming.channel)})`,
              kind: peerNode.kind === 'console' ? 'console' : 'source',
            });
          }
          orderedUpstream.push({
            nodeId: node.id,
            nodeLabel: resolveNodeName(doc, node),
            trunkId: trunk.id,
            trunkLabel: resolveTrunkName(doc, trunk),
            protocol: trunk.protocol,
            detail: `${resolveTrunkName(doc, trunk)} ${incoming.isReturn ? 'Return ' : ''}Ch ${cur.slot} → ${cur.group}.${cur.slot}`,
            kind: 'trunk',
          });

          enqueue(incoming.peerNodeId, incoming.peerGroup, cur.slot, 'out');
        }
      }

      // Console channel strips consuming this input
      if (node.kind === 'console' && node.channelStrips) {
        const strips = node.channelStrips.filter(
          (s) => s.sourceGroup === cur.group && s.sourceSlot === cur.slot,
        );
        for (const strip of strips) {
          const stripLabel = `${strip.kind.toUpperCase()} ${strip.index} (${strip.resolvedName})`;
          const busNames = strip.busSends.slice(0, 4).map((s) => {
            const b = node.mixBuses.find((mb) => mb.kind === s.busKind && mb.index === s.busIndex);
            return b ? resolveBusName(doc, b) : `${s.busKind.toUpperCase()} ${s.busIndex}`;
          });
          const extra = strip.busSends.length > 4 ? ` +${strip.busSends.length - 4} buses` : '';
          orderedMiddle.push({
            nodeId: node.id,
            nodeLabel: resolveNodeName(doc, node),
            detail: `${stripLabel}${busNames.length ? ` → sends to ${busNames.join(', ')}${extra}` : ''}`,
            kind: 'console',
          });
        }
      }

      // Downstream direct cross-trunk pass-through outputs on this same node (e.g., out.C.1 <- in.A.1 or out.A.16 <- in.C.48)
      for (const pg of node.portGroups) {
        if (pg.direction === 'input') continue;
        for (const outCh of pg.channels) {
          if (
            outCh.passthroughFrom &&
            outCh.passthroughFrom.nodeId === node.id &&
            outCh.passthroughFrom.group === cur.group &&
            outCh.passthroughFrom.slot === cur.slot
          ) {
            activeChannelIds.add(outCh.id);
            orderedDownstream.push({
              nodeId: node.id,
              nodeLabel: resolveNodeName(doc, node),
              detail: `Direct pass-through ${cur.group}.${cur.slot} → Out ${pg.code}.${outCh.slot}`,
              kind: 'passthrough',
            });
            enqueue(node.id, pg.code, outCh.slot, 'out');
          }
        }
      }
    } else {
      // cur.dir === 'out': Downstream trunks leaving FROM (node, cur.group, cur.slot)
      for (const trunk of doc.trunks) {
        const outgoing = getTrunkChannelMatch(trunk, node.id, cur.group, cur.slot, 'out');
        if (outgoing) {
          activeTrunkIds.add(trunk.id);
          activeChannelIds.add(outgoing.channel.id);
          activeNodeIds.add(outgoing.peerNodeId);
          const peerNode = getNodeById(doc, outgoing.peerNodeId);
          orderedDownstream.push({
            nodeId: outgoing.peerNodeId,
            nodeLabel: nodeLabel(outgoing.peerNodeId),
            trunkId: trunk.id,
            trunkLabel: resolveTrunkName(doc, trunk),
            protocol: trunk.protocol,
            detail: `${resolveTrunkName(doc, trunk)} ${outgoing.isReturn ? 'Return ' : ''}Ch ${cur.slot} → ${peerNode ? resolveNodeName(doc, peerNode) : outgoing.peerNodeId} ${outgoing.peerGroup}.${cur.slot}`,
            kind: peerNode?.kind === 'console' ? 'console' : 'destination',
          });
          enqueue(outgoing.peerNodeId, outgoing.peerGroup, cur.slot, 'in');
        }
      }
    }
  }

  for (const s of [...orderedUpstream, ...orderedMiddle, ...orderedDownstream]) {
    pushStep(s);
  }

  if (steps.length === 0 && seedNode) {
    pushStep({
      nodeId: seedNode.id,
      nodeLabel: resolveNodeName(doc, seedNode),
      detail: `${seedGroup ?? 'Port'} ${seedSlot ?? ''} · ${seedLabel || 'Signal'}`,
      kind: 'source',
    });
  }

  return {
    target,
    title: seedLabel || `${seedGroup ?? 'Ch'} ${seedSlot ?? ''}`,
    subtitle: `${activeNodeIds.size} device${activeNodeIds.size === 1 ? '' : 's'} · ${activeTrunkIds.size} trunk${activeTrunkIds.size === 1 ? '' : 's'}`,
    activeNodeIds: [...activeNodeIds],
    activeTrunkIds: [...activeTrunkIds],
    activeChannelIds: [...activeChannelIds],
    activeBusIds: [...activeBusIds],
    steps,
  };
}

export function searchRig(doc: RigDocument, rawQuery: string): SearchHit[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];

  const hits: SearchHit[] = [];
  const isPhantomSearch = q === '+48v' || q === '48v' || q === 'phantom';

  for (const node of doc.nodes) {
    const nName = resolveNodeName(doc, node);
    const nNotes = doc.annotations.nodes[node.id]?.notes ?? '';
    if (
      nName.toLowerCase().includes(q) ||
      node.rawName.toLowerCase().includes(q) ||
      node.model.toLowerCase().includes(q) ||
      resolveNodeZone(doc, node).toLowerCase().includes(q) ||
      nNotes.toLowerCase().includes(q)
    ) {
      hits.push({
        id: `node:${node.id}`,
        kind: 'node',
        label: nName,
        sublabel: `${node.model} · ${resolveNodeZone(doc, node)}`,
        badge: node.kind.toUpperCase(),
        nodeId: node.id,
        traceTarget: { type: 'node', nodeId: node.id },
      });
    }

    for (const bus of node.mixBuses) {
      const bName = resolveBusName(doc, bus);
      const bNotes = doc.annotations.buses[bus.id]?.notes ?? '';
      if (
        bName.toLowerCase().includes(q) ||
        `${bus.kind} ${bus.index}`.includes(q) ||
        bNotes.toLowerCase().includes(q)
      ) {
        hits.push({
          id: `bus:${bus.id}`,
          kind: 'bus',
          label: bName,
          sublabel: `${nName} · ${bus.kind.toUpperCase()} ${bus.index}${bus.mono ? ' (Mono)' : ' (Stereo)'}`,
          badge: bus.kind.toUpperCase(),
          nodeId: node.id,
          traceTarget: {
            type: 'bus',
            nodeId: node.id,
            busKind: bus.kind,
            busIndex: bus.index,
            busId: bus.id,
          },
        });
      }
    }

    for (const pg of node.portGroups) {
      for (const ch of pg.channels) {
        const chName = resolveChannelName(doc, ch);
        const chAnn = doc.annotations.channels[ch.id];
        const matches =
          (isPhantomSearch && ch.phantom48v) ||
          chName.toLowerCase().includes(q) ||
          ch.rawName.toLowerCase().includes(q) ||
          (ch.consoleChannel?.toLowerCase().includes(q) ?? false) ||
          (ch.routeLabel?.toLowerCase().includes(q) ?? false) ||
          (chAnn?.cableTag?.toLowerCase().includes(q) ?? false) ||
          (chAnn?.notes?.toLowerCase().includes(q) ?? false) ||
          `${pg.code.toLowerCase()}.${ch.slot}` === q;

        if (matches) {
          hits.push({
            id: `ch:${ch.id}`,
            kind: 'channel',
            label: chName,
            sublabel: `${nName} · ${pg.label} ${ch.slot}${ch.consoleChannel ? ` (${ch.consoleChannel})` : ''}`,
            badge: ch.phantom48v ? '+48V' : ch.mode === 'ST' ? 'ST' : pg.code,
            nodeId: node.id,
            traceTarget: {
              type: 'channel',
              nodeId: node.id,
              portDirection: pg.direction === 'output' ? 'out' : 'in',
              group: pg.code,
              slot: ch.slot,
              channelId: ch.id,
            },
          });
        }
      }
    }
  }

  for (const trunk of doc.trunks) {
    const tName = resolveTrunkName(doc, trunk);
    const cableTag = resolveTrunkCableTag(doc, trunk) ?? '';
    const tNotes = doc.annotations.trunks[trunk.id]?.notes ?? '';
    if (
      tName.toLowerCase().includes(q) ||
      trunk.protocol.toLowerCase().includes(q) ||
      cableTag.toLowerCase().includes(q) ||
      tNotes.toLowerCase().includes(q)
    ) {
      hits.push({
        id: `trunk:${trunk.id}`,
        kind: 'trunk',
        label: tName,
        sublabel: `${PROTOCOL_META[trunk.protocol].shortLabel}${cableTag ? ` · ${cableTag}` : ''} · ${trunk.channels.length} fwd / ${trunk.returnChannels.length} ret`,
        badge: PROTOCOL_META[trunk.protocol].shortLabel,
        nodeId: trunk.sourceNodeId,
        trunkId: trunk.id,
        traceTarget: {
          type: 'trunk-channel',
          nodeId: trunk.sourceNodeId,
          trunkId: trunk.id,
          direction: 'forward',
          slot: trunk.channels[0]?.slot ?? 1,
          channelId: trunk.channels[0]?.id,
        },
      });
    }
  }

  return hits.slice(0, 30);
}

export type NodeTopologyRole = 'hub' | 'source' | 'dest';

export interface NodeTopologyRow {
  left: string;
  right: string;
  protocol: TrunkProtocol;
}

export interface NodeTopologySummary {
  role: NodeTopologyRole;
  statusText: string;
  statusTone: 'sky' | 'indigo' | 'rose' | 'amber' | 'slate';
  subtitle: string;
  rows: NodeTopologyRow[];
  phantomCount: number;
  noteLine?: string;
  sheetRef: string;
}

export function portCodeToProtocol(code: PortGroupCode): TrunkProtocol {
  switch (code) {
    case 'A':
    case 'B':
    case 'C':
    case 'AES':
      return 'aes50';
    case 'LCL':
    case 'ANALOG':
      return 'analog-xlr';
    case 'AUX':
      return 'analog-trs';
    case 'USB':
    case 'CRD':
    case 'PLAY':
    case 'REC':
      return 'usb';
    case 'SC':
      return 'stageconnect';
    case 'MOD':
    case 'DANTE':
      return 'dante';
    default:
      return 'network';
  }
}

function formatPortLabel(code: PortGroupCode): string {
  switch (code) {
    case 'A':
      return 'AES50-A';
    case 'B':
      return 'AES50-B';
    case 'C':
      return 'AES50-C';
    case 'LCL':
      return 'LOCAL';
    case 'AUX':
      return 'AUX TRS';
    case 'SC':
      return 'STAGECON';
    case 'MOD':
      return 'DANTE/MOD';
    default:
      return code;
  }
}

function stripStereoSuffix(name: string): string {
  return name.replace(/\s+(L|R|Left|Right)$/i, '').trim();
}

interface CollapsedFeed {
  slotLabel: string;
  name: string;
  isStereo: boolean;
  protocol: TrunkProtocol;
}

function collapseChannelFeeds(
  doc: RigDocument,
  code: PortGroupCode,
  channels: ChannelPatch[],
): CollapsedFeed[] {
  const sorted = [...channels].sort((a, b) => a.slot - b.slot);
  const protocol = portCodeToProtocol(code);
  const feeds: CollapsedFeed[] = [];
  let i = 0;

  while (i < sorted.length) {
    const ch = sorted[i];
    const next = sorted[i + 1];
    const name = resolveChannelName(doc, ch);
    const nextName = next ? resolveChannelName(doc, next) : '';

    const isAdjacentPair =
      next &&
      next.slot === ch.slot + 1 &&
      ((ch.mode === 'ST' && ch.stereoSide === 'L' && next.mode === 'ST' && next.stereoSide === 'R') ||
        (/\s+L$/i.test(name) && /\s+R$/i.test(nextName) && stripStereoSuffix(name) === stripStereoSuffix(nextName)));

    if (isAdjacentPair && next) {
      const base = stripStereoSuffix(name) || name;
      feeds.push({
        slotLabel: `${code} ${ch.slot}–${next.slot}`,
        name: `${base} (ST)`,
        isStereo: true,
        protocol,
      });
      i += 2;
    } else {
      feeds.push({
        slotLabel: `${code}.${ch.slot}`,
        name,
        isStereo: false,
        protocol,
      });
      i += 1;
    }
  }

  return feeds;
}

function summarizeChannelRange(doc: RigDocument, channels: ChannelPatch[]): string {
  const uniqueNames: string[] = [];
  const seen = new Set<string>();
  for (const ch of channels) {
    const base = stripStereoSuffix(resolveChannelName(doc, ch));
    if (base && !seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase());
      uniqueNames.push(base);
    }
  }
  if (uniqueNames.length === 0) return `${channels.length} ch`;
  if (uniqueNames.length <= 2) return `${uniqueNames.join(', ')} (${channels.length})`;
  return `${uniqueNames.slice(0, 2).join(', ')}… (${channels.length})`;
}

function extractClockBadge(notes?: string): { text: string; tone: 'sky' | 'indigo' } | null {
  if (!notes) return null;
  if (/clock\s*master/i.test(notes)) {
    const rate = notes.match(/\b(44\.1|48|96)\s*kHz\b/i);
    return { text: rate ? `${rate[1]}kHz MASTER` : 'CLOCK MASTER', tone: 'sky' };
  }
  const syncMatch = notes.match(/synced\s+to\s+(AES50-[ABC]|Dante|StageCONNECT|Word\s*Clock)/i);
  if (syncMatch) {
    return { text: `SYNC: ${syncMatch[1].toUpperCase()}`, tone: 'indigo' };
  }
  if (/\bsync(ed)?\b|\bslave\b/i.test(notes)) {
    return { text: 'EXT SYNC', tone: 'indigo' };
  }
  return null;
}

function buildFirstNoteSentence(notes?: string): string | undefined {
  if (!notes) return undefined;
  const trimmed = notes.trim();
  if (!trimmed) return undefined;
  const firstPeriod = trimmed.indexOf('. ');
  if (firstPeriod > 0 && firstPeriod <= 56) {
    return trimmed.slice(0, firstPeriod);
  }
  return trimmed.length > 58 ? `${trimmed.slice(0, 56)}…` : trimmed;
}

/**
 * Derives a role-adaptive topology block summary from canonical RigDocument state.
 * Shared by interactive canvas cards and Page 1 vector Print/PDF exports so both stay 1:1.
 */
export function buildNodeTopologySummary(
  doc: RigDocument,
  node: HardwareNode,
): NodeTopologySummary {
  const notes = doc.annotations.nodes[node.id]?.notes;
  const phantomCount = node.portGroups
    .filter((pg) => pg.direction !== 'output')
    .reduce((sum, pg) => sum + pg.channels.filter((c) => Boolean(c.phantom48v)).length, 0);

  const hasInputs = node.portGroups.some((pg) => pg.direction !== 'output' && pg.channels.length > 0);
  const hasOutputs = node.portGroups.some((pg) => pg.direction !== 'input' && pg.channels.length > 0);

  const role: NodeTopologyRole =
    node.kind === 'console'
      ? 'hub'
      : node.kind === 'iem' || node.kind === 'amp' || (node.kind === 'external' && hasInputs && !hasOutputs)
        ? 'dest'
        : 'source';

  const sheetRef =
    node.kind === 'console'
      ? '§2–3'
      : node.kind === 'stagebox'
        ? '§1'
        : node.kind === 'iem' || node.kind === 'amp'
          ? '§4'
          : '§3';

  const noteLine = buildFirstNoteSentence(notes);

  if (role === 'hub') {
    const busCount = node.mixBuses.filter((b) => b.kind === 'bus').length;
    const mainCount = node.mixBuses.filter((b) => b.kind === 'main').length;
    const monCount = node.mixBuses.filter((b) => b.kind === 'mon').length;
    const mixParts: string[] = [];
    if (busCount > 0) mixParts.push(`${busCount} Bus`);
    if (mainCount > 0) mixParts.push(`${mainCount} Main`);
    else if (monCount > 0) mixParts.push(`${monCount} Mon`);
    const subtitle = mixParts.length > 0 ? `${node.model} · ${mixParts.join(' · ')}` : node.model;

    const clock = extractClockBadge(notes);
    const statusText = clock
      ? clock.text
      : busCount > 0
        ? `${busCount} BUS`
        : 'CONSOLE';
    const statusTone = clock ? clock.tone : 'sky';

    // Aggregate per physical port code (combining input & output groups on same jack)
    const portAgg = new Map<
      PortGroupCode,
      { inCount: number; inCap: number; outCount: number; outCap: number }
    >();
    for (const pg of node.portGroups) {
      if (pg.channels.length === 0) continue;
      const entry = portAgg.get(pg.code) ?? { inCount: 0, inCap: 0, outCount: 0, outCap: 0 };
      if (pg.direction === 'input') {
        entry.inCount += pg.channels.length;
        entry.inCap = Math.max(entry.inCap, pg.capacity);
      } else if (pg.direction === 'output') {
        entry.outCount += pg.channels.length;
        entry.outCap = Math.max(entry.outCap, pg.capacity);
      } else {
        entry.inCount += pg.channels.length;
        entry.outCount += pg.channels.length;
        entry.inCap = Math.max(entry.inCap, pg.capacity);
        entry.outCap = Math.max(entry.outCap, pg.capacity);
      }
      portAgg.set(pg.code, entry);
    }

    const allRows: NodeTopologyRow[] = [];
    for (const [code, agg] of portAgg.entries()) {
      const parts: string[] = [];
      if (agg.inCount > 0 && agg.outCount > 0) {
        parts.push(`${agg.inCount} in`, `${agg.outCount} out`);
      } else if (agg.inCount > 0) {
        parts.push(agg.inCap > 0 && agg.inCap <= 32 ? `${agg.inCount}/${agg.inCap} in` : `${agg.inCount} in`);
      } else if (agg.outCount > 0) {
        parts.push(agg.outCap > 0 && agg.outCap <= 32 ? `${agg.outCount}/${agg.outCap} out` : `${agg.outCount} out`);
      }
      allRows.push({
        left: formatPortLabel(code),
        right: parts.join(' · '),
        protocol: portCodeToProtocol(code),
      });
    }

    const rows: NodeTopologyRow[] =
      allRows.length <= 4
        ? allRows
        : [
            ...allRows.slice(0, 3),
            {
              left: `+${allRows.length - 3} PORTS`,
              right: allRows
                .slice(3)
                .map((r) => r.left)
                .join(', '),
              protocol: 'network',
            },
          ];

    return {
      role,
      statusText,
      statusTone,
      subtitle,
      rows,
      phantomCount,
      noteLine,
      sheetRef,
    };
  }

  if (role === 'dest') {
    const allFeeds: CollapsedFeed[] = [];
    let rawCount = 0;
    for (const pg of node.portGroups) {
      if (pg.channels.length === 0) continue;
      rawCount += pg.channels.length;
      allFeeds.push(...collapseChannelFeeds(doc, pg.code, pg.channels));
    }

    const allStereo = allFeeds.length > 0 && allFeeds.every((f) => f.isStereo);
    const statusText = allStereo
      ? `${allFeeds.length}× STEREO`
      : `${rawCount} ${rawCount === 1 ? 'FEED' : 'FEEDS'}`;

    const rows: NodeTopologyRow[] =
      allFeeds.length <= 4
        ? allFeeds.map((f) => ({ left: f.slotLabel, right: f.name, protocol: f.protocol }))
        : [
            ...allFeeds.slice(0, 3).map((f) => ({ left: f.slotLabel, right: f.name, protocol: f.protocol })),
            {
              left: `+${allFeeds.length - 3} MORE`,
              right: allFeeds
                .slice(3)
                .map((f) => stripStereoSuffix(f.name.replace(/\s*\(ST\)$/, '')))
                .slice(0, 2)
                .join(', '),
              protocol: allFeeds[3]?.protocol ?? 'analog-xlr',
            },
          ];

    return {
      role,
      statusText,
      statusTone: node.kind === 'amp' ? 'amber' : 'slate',
      subtitle: node.model,
      rows,
      phantomCount,
      noteLine,
      sheetRef,
    };
  }

  // role === 'source' (stagebox, wireless, media, or source-only external)
  const rows: NodeTopologyRow[] = [];
  let totalCh = 0;

  for (const pg of node.portGroups) {
    if (pg.channels.length === 0) continue;
    totalCh += pg.channels.length;
    const proto = portCodeToProtocol(pg.code);

    // Small groups (e.g. Media PC 4 ch): show individual collapsed named feeds
    const collapsed = collapseChannelFeeds(doc, pg.code, pg.channels);
    if (collapsed.length <= 3 && pg.channels.length <= 6) {
      for (const feed of collapsed) {
        rows.push({ left: feed.slotLabel, right: feed.name, protocol: proto });
      }
      continue;
    }

    const sorted = [...pg.channels].sort((a, b) => a.slot - b.slot);
    // Detect trailing Talkback block (3+ TB channels) on stageboxes/sources for crisp range grouping
    const tbRegex = /\bTB\b|talkback/i;
    const tbChannels = sorted.filter((c) => tbRegex.test(resolveChannelName(doc, c)));
    const nonTbChannels = sorted.filter((c) => !tbRegex.test(resolveChannelName(doc, c)));

    if (
      pg.direction !== 'input' &&
      tbChannels.length >= 3 &&
      nonTbChannels.length >= 4 &&
      tbChannels[0].slot > nonTbChannels[nonTbChannels.length - 1].slot
    ) {
      rows.push({
        left: `CH ${nonTbChannels[0].slot}–${nonTbChannels[nonTbChannels.length - 1].slot}`,
        right: summarizeChannelRange(doc, nonTbChannels),
        protocol: proto,
      });
      rows.push({
        left: `CH ${tbChannels[0].slot}–${tbChannels[tbChannels.length - 1].slot}`,
        right: `Talkbacks (${tbChannels.length})`,
        protocol: proto,
      });
    } else {
      const prefix = pg.direction === 'input' ? 'RET' : pg.code === 'A' ? 'CH' : pg.code;
      rows.push({
        left: `${prefix} ${sorted[0].slot}–${sorted[sorted.length - 1].slot}`,
        right: summarizeChannelRange(doc, sorted),
        protocol: proto,
      });
    }
  }

  const trimmedRows: NodeTopologyRow[] =
    rows.length <= 4
      ? rows
      : [
          ...rows.slice(0, 3),
          {
            left: `+${rows.length - 3} MORE`,
            right: `${totalCh} total ch`,
            protocol: 'network',
          },
        ];

  return {
    role,
    statusText: phantomCount > 0 ? `⚡ ${phantomCount}× 48V` : `${totalCh} CH`,
    statusTone: phantomCount > 0 ? 'rose' : 'slate',
    subtitle: node.model,
    rows: trimmedRows,
    phantomCount,
    noteLine,
    sheetRef,
  };
}

export { busKindToGroup };
