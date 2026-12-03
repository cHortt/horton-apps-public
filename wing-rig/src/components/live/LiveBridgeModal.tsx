import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  KeyRound,
  Link2,
  Lock,
  Plug,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sliders,
  Unlink,
  Unlock,
  X,
} from 'lucide-react';
import type { RigDocument } from '../../schema/rig';
import type { ConsoleBinding, LiveConsoleStatus, WingDiscoveryInfo } from '../../schema/live';
import type { LiveBridgeController } from '../../store/useLiveBridge';
import { resolveNodeName } from '../../schema/helpers';

interface LiveBridgeModalProps {
  rig: RigDocument;
  live: LiveBridgeController;
  onClose: () => void;
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function stateBadgeClasses(state: LiveConsoleStatus['state']): string {
  switch (state) {
    case 'live':
      return 'border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300';
    case 'syncing':
    case 'connecting':
      return 'border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300';
    case 'error':
      return 'border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300';
    default:
      return 'border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300';
  }
}

export function LiveBridgeModal({ rig, live, onClose }: LiveBridgeModalProps) {
  const [urlDraft, setUrlDraft] = useState(live.bridgeUrl);
  const [bindTargetBySerial, setBindTargetBySerial] = useState<Record<string, string>>({});
  const [simGain, setSimGain] = useState(25);
  const [simPhantom, setSimPhantom] = useState(false);
  const [pinDraft, setPinDraft] = useState('');
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);

  const consoleNodes = useMemo(
    () => rig.nodes.filter((n) => n.kind === 'console'),
    [rig.nodes],
  );

  const isConnected = live.connectionState === 'connected';
  const isSimMode = live.health?.mode === 'simulator';
  const boundConsoles = live.health?.consoles ?? [];
  const discovered = live.health?.discoveredConsoles ?? [];
  const rollbacks = live.health?.rollbacks ?? [];
  const session = live.session;

  const handleConnectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    live.connect(urlDraft);
  };

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinDraft.trim()) return;
    if (!session.pinConfigured) {
      live.setupPin(pinDraft.trim());
    } else {
      live.armSession(pinDraft.trim());
    }
    setPinDraft('');
  };

  const handleRollback = async (rollbackId: string) => {
    setRollbackNotice(null);
    setRollingBackId(rollbackId);
    try {
      const res = await live.rollbackPush(rollbackId);
      setRollbackNotice(
        res.ok
          ? `Restored ${res.restoredWrites ?? 0} pre-push parameter value(s) on console.`
          : `Rollback failed: ${res.error ?? 'Unknown error'}`,
      );
    } finally {
      setRollingBackId(null);
    }
  };

  const handleBindDiscovered = (info: WingDiscoveryInfo) => {
    const defaultNodeId =
      consoleNodes.find(
        (n) =>
          n.snapshotCreatorName?.toLowerCase() === info.name.toLowerCase() ||
          n.rawName.toLowerCase() === info.name.toLowerCase(),
      )?.id ?? consoleNodes[0]?.id;

    const targetNodeId = bindTargetBySerial[info.serial] || defaultNodeId;
    if (!targetNodeId) return;

    const binding: ConsoleBinding = {
      consoleNodeId: targetNodeId,
      serial: info.serial,
      expectedName: info.name,
      model: info.model,
      staticIp: info.ip,
      port: info.port,
      role: targetNodeId.includes('stage')
        ? 'stage'
        : targetNodeId.includes('foh')
          ? 'foh'
          : 'other',
    };
    live.bindConsole(binding);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 sm:p-5 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[2px] border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-[#0b111d]">
              <Radio
                className={`w-4 h-4 ${
                  session.armed
                    ? 'text-amber-600 dark:text-amber-400'
                    : isConnected
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                }`}
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                  Live Console Bridge
                </h2>
                {session.readOnlyEnforced ? (
                  <span className="inline-flex items-center gap-1 rounded-[1px] border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 dark:text-slate-300">
                    <Lock className="w-3 h-3" />
                    Strict Read-Only
                  </span>
                ) : session.armed ? (
                  <span className="inline-flex items-center gap-1 rounded-[1px] border border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/70 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-900 dark:text-amber-200">
                    <Unlock className="w-3 h-3" />
                    ARMED{session.expiresAt ? ` · locks ${formatTimeShort(session.expiresAt)}` : ''}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-[1px] border border-emerald-300 dark:border-emerald-700/80 bg-emerald-50 dark:bg-emerald-950/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-800 dark:text-emerald-300">
                    <ShieldCheck className="w-3 h-3" />
                    Read-Only Session
                  </span>
                )}
                {isSimMode && (
                  <span className="inline-flex items-center gap-1 rounded-[1px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                    Simulator Mode
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Native Behringer WING TCP 2222 mirror &amp; PIN-armed staged push via your local LAN bridge.
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close live bridge modal"
            onClick={onClose}
            className="rounded-[2px] p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Connection Form */}
          <form
            onSubmit={handleConnectSubmit}
            className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0b111d] p-3 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="wing-bridge-url"
                className="font-mono text-[10.5px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400"
              >
                LAN Bridge WebSocket URL
              </label>
              <span className="font-mono text-[10.5px] text-slate-500 dark:text-slate-400">
                Status:{' '}
                <strong
                  className={
                    isConnected
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : live.connectionState === 'reconnecting'
                        ? 'text-amber-700 dark:text-amber-400'
                        : 'text-slate-700 dark:text-slate-300'
                  }
                >
                  {live.connectionState.toUpperCase()}
                </strong>
                {live.health ? ` · ${live.health.connectedClients} device(s) connected` : ''}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="wing-bridge-url"
                type="text"
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                placeholder="ws://localhost:8765/ws"
                className="flex-1 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#090d14] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100 focus:border-sky-600 focus:outline-none"
              />
              {isConnected ? (
                <button
                  type="button"
                  onClick={live.disconnect}
                  className="inline-flex items-center justify-center gap-1.5 rounded-[2px] border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/60 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 cursor-pointer"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  Disconnect
                </button>
              ) : (
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 rounded-[2px] bg-sky-600 hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-400 px-3.5 py-1.5 text-xs font-semibold text-white dark:text-slate-950 cursor-pointer"
                >
                  <Plug className="w-3.5 h-3.5" />
                  Connect Live
                </button>
              )}
            </div>

            {live.lastError && (
              <div className="flex items-start gap-2 rounded-[2px] border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 px-2.5 py-2 text-[11px] text-rose-800 dark:text-rose-200">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{live.lastError}</span>
              </div>
            )}

            {!isConnected && (
              <div className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                Run <code className="rounded bg-slate-200/80 dark:bg-slate-800 px-1 py-0.5 font-mono text-[10.5px]">npm run bridge:sim</code>{' '}
                (offline Dual-WING simulator) or{' '}
                <code className="rounded bg-slate-200/80 dark:bg-slate-800 px-1 py-0.5 font-mono text-[10.5px]">npm run bridge:start</code>{' '}
                on your booth LAN PC / Raspberry Pi. GitHub Pages never polls your LAN automatically.
              </div>
            )}
          </form>

          {/* Bridge-Enforced PIN Arming (Phase 2) */}
          {isConnected && (
            <section className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0b111d] p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100">
                  <KeyRound className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>Live Write Access (Bridge-Enforced PIN)</span>
                </div>
                {session.armed && (
                  <button
                    type="button"
                    onClick={live.disarmSession}
                    className="inline-flex items-center gap-1 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 font-mono text-[10.5px] font-semibold text-slate-800 dark:text-slate-200 hover:border-rose-400 cursor-pointer"
                  >
                    <Lock className="w-3 h-3" />
                    Disarm / Lock Now
                  </button>
                )}
              </div>

              {session.readOnlyEnforced ? (
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  This bridge was launched with <code className="font-mono">--read-only</code>. All
                  console writes are locked out server-side.
                </p>
              ) : session.armed ? (
                <p className="text-[11px] text-amber-900 dark:text-amber-200">
                  This browser session is <strong>ARMED</strong> for Patch Studio live pushes and
                  rollbacks. Auto-locks at{' '}
                  <span className="font-mono font-semibold">
                    {formatTimeShort(session.expiresAt)}
                  </span>{' '}
                  of inactivity.
                </p>
              ) : (
                <form onSubmit={handlePinSubmit} className="flex flex-wrap items-center gap-2">
                  <input
                    type="password"
                    value={pinDraft}
                    onChange={(e) => setPinDraft(e.target.value)}
                    placeholder={
                      isSimMode
                        ? 'Simulator PIN (1234)'
                        : session.pinConfigured
                          ? 'Enter bridge PIN'
                          : 'Set new bridge PIN (4+ chars)'
                    }
                    className="flex-1 min-w-[180px] rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#090d14] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100 focus:border-sky-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 rounded-[2px] bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 px-3 py-1.5 font-mono text-[11px] font-bold text-white dark:text-slate-950 cursor-pointer"
                  >
                    <Unlock className="w-3.5 h-3.5" />
                    {session.pinConfigured ? 'Arm Live Control' : 'Set PIN & Arm'}
                  </button>
                </form>
              )}

              {live.armMessage && (
                <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
                  {live.armMessage}
                </div>
              )}

              {rollbacks.length > 0 && (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1.5">
                  <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Recent Live Pushes (Pre-Push Rollback Snapshots)
                  </div>
                  {rollbackNotice && (
                    <div className="rounded-[2px] border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/50 px-2.5 py-1.5 text-[11px] text-sky-900 dark:text-sky-200">
                      {rollbackNotice}
                    </div>
                  )}
                  <div className="space-y-1">
                    {rollbacks.slice(0, 5).map((rb) => (
                      <div
                        key={rb.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#090d14] px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-semibold text-slate-900 dark:text-slate-100">
                            {rb.summary}
                          </div>
                          <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            {formatTimeShort(rb.pushedAt)} · {rb.consoleNodeIds.join(', ')} ·{' '}
                            {rb.totalRestorableWrites} param(s)
                            {rb.rolledBackAt ? ` · Undone ${formatTimeShort(rb.rolledBackAt)}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={!session.armed || rollingBackId === rb.id}
                          onClick={() => void handleRollback(rb.id)}
                          title={
                            session.armed
                              ? 'Restore exact pre-push values on the console'
                              : 'Arm with PIN to undo a live push'
                          }
                          className="inline-flex items-center gap-1 rounded-[2px] border border-rose-300 dark:border-rose-800 px-2 py-1 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60 disabled:opacity-40 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {rollingBackId === rb.id ? 'Undoing...' : 'Undo Push'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Simulator Quick-Test Controls (visible ONLY in --sim mode) */}
          {isConnected && isSimMode && (
            <div className="rounded-[2px] border border-amber-300 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                <Sliders className="w-3.5 h-3.5" />
                <span>Simulate Physical Desk Changes (TCP 2222 Live Broadcast)</span>
              </div>
              <p className="text-[11px] text-amber-900/80 dark:text-amber-300/80">
                Mutate the simulated <span className="font-mono font-semibold">SHC-MONITOR</span> console directly to watch live Layer 1 sync update the diagram while preserving Layer 2 annotations.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const nextGain = simGain >= 40 ? 15 : simGain + 2.5;
                    setSimGain(nextGain);
                    live.simulateMutation('stage-wing', 'io.in.A.1.g', nextGain);
                  }}
                  className="rounded-[2px] border border-amber-400 dark:border-amber-700 bg-white dark:bg-[#0b111d] px-2.5 py-1 font-mono text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/70 cursor-pointer"
                >
                  Stage A.1 Gain → +{simGain >= 40 ? 15 : simGain + 2.5} dB
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const nextVph = !simPhantom;
                    setSimPhantom(nextVph);
                    live.simulateMutation('stage-wing', 'io.in.A.1.vph', nextVph);
                  }}
                  className="rounded-[2px] border border-amber-400 dark:border-amber-700 bg-white dark:bg-[#0b111d] px-2.5 py-1 font-mono text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/70 cursor-pointer"
                >
                  Toggle Stage A.1 +48V ({simPhantom ? 'OFF' : 'ON'})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const suffix = new Date().toLocaleTimeString([], { second: '2-digit' });
                    live.simulateMutation('stage-wing', 'io.in.A.1.name', `Kick ${suffix}`);
                  }}
                  className="rounded-[2px] border border-amber-400 dark:border-amber-700 bg-white dark:bg-[#0b111d] px-2.5 py-1 font-mono text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/70 cursor-pointer"
                >
                  Rename Stage A.1 Live
                </button>
              </div>
            </div>
          )}

          {/* Bound Consoles */}
          {isConnected && (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Bound Consoles ({boundConsoles.length})
                </h3>
                <button
                  type="button"
                  onClick={() => live.syncNow()}
                  className="inline-flex items-center gap-1 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0b111d] px-2 py-1 font-mono text-[10.5px] font-semibold text-slate-700 dark:text-slate-200 hover:border-sky-500 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  Sync All Now
                </button>
              </div>

              {boundConsoles.length === 0 ? (
                <div className="rounded-[2px] border border-dashed border-slate-300 dark:border-slate-700 px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
                  No consoles bound yet. Scan your audio VLAN below and bind each discovered WING by serial number.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {boundConsoles.map((c) => {
                    const targetNode = consoleNodes.find((n) => n.id === c.consoleNodeId);
                    const nodeLabel = targetNode ? resolveNodeName(rig, targetNode) : c.consoleNodeId;
                    return (
                      <div
                        key={c.consoleNodeId}
                        className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0b111d] p-3 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-bold text-slate-900 dark:text-slate-100">
                              {nodeLabel}
                            </div>
                            <div className="truncate font-mono text-[10.5px] text-slate-500 dark:text-slate-400">
                              {c.name ?? c.binding.expectedName} · {c.model ?? 'wing'}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded-[1px] border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${stateBadgeClasses(c.state)}`}
                          >
                            {c.state}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono text-[10px] text-slate-600 dark:text-slate-400">
                          <div>Serial: {c.serial ?? c.binding.serial}</div>
                          <div>FW: {c.firmware ?? '—'}</div>
                          <div>Endpoint: {c.ip ? `${c.ip}:${c.port ?? 2222}` : 'Pending'}</div>
                          <div>Synced: {formatTimeShort(c.lastSyncedAt)}</div>
                        </div>

                        {c.tcpLocked && (
                          <div className="inline-flex items-center gap-1 rounded-[1px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                            <Lock className="w-3 h-3" />
                            Console tcplock ON
                          </div>
                        )}

                        {c.stats && (
                          <div className="flex flex-wrap gap-1.5 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                            <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                              {c.stats.activeInputs} In
                            </span>
                            <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                              {c.stats.activeOutputs} Out
                            </span>
                            <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                              {c.stats.activeChannels} Ch
                            </span>
                            <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                              {c.stats.namedBuses} Buses
                            </span>
                          </div>
                        )}

                        {c.error && (
                          <div className="text-[10.5px] text-rose-700 dark:text-rose-400">
                            {c.error}
                          </div>
                        )}

                        <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                          <button
                            type="button"
                            onClick={() => live.syncNow(c.consoleNodeId)}
                            className="rounded-[2px] border border-slate-300 dark:border-slate-700 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-700 dark:text-slate-300 hover:border-sky-500 cursor-pointer"
                          >
                            Sync
                          </button>
                          <button
                            type="button"
                            onClick={() => live.unbindConsole(c.consoleNodeId)}
                            className="rounded-[2px] border border-rose-200 dark:border-rose-800 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 cursor-pointer"
                          >
                            Unbind
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Discovered Consoles (UDP 2222 "WING?") */}
          {isConnected && (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Discovered WING Consoles ({discovered.length})
                </h3>
                <button
                  type="button"
                  onClick={live.discover}
                  className="inline-flex items-center gap-1 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0b111d] px-2 py-1 font-mono text-[10.5px] font-semibold text-slate-700 dark:text-slate-200 hover:border-sky-500 cursor-pointer"
                >
                  <Search className="w-3 h-3" />
                  Scan UDP 2222
                </button>
              </div>

              {discovered.length === 0 ? (
                <div className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0b111d] px-3 py-3 text-xs text-slate-500 dark:text-slate-400">
                  No WING consoles answered <code className="font-mono">WING?</code> on UDP 2222 yet.
                </div>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800 rounded-[2px] border border-slate-200 dark:border-slate-800">
                  {discovered.map((d) => {
                    const existingBind = boundConsoles.find((c) => c.binding.serial === d.serial);
                    const selectedTarget =
                      bindTargetBySerial[d.serial] ??
                      existingBind?.consoleNodeId ??
                      consoleNodes[0]?.id ??
                      '';
                    return (
                      <div
                        key={d.serial}
                        className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-[#0b111d] px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs font-bold text-slate-900 dark:text-slate-100">
                              {d.name}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                              {d.model} · FW {d.firmware}
                            </span>
                          </div>
                          <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            {d.ip}:{d.port} · Serial {d.serial}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <select
                            aria-label={`Bind ${d.name} to rig console`}
                            value={selectedTarget}
                            onChange={(e) =>
                              setBindTargetBySerial((prev) => ({
                                ...prev,
                                [d.serial]: e.target.value,
                              }))
                            }
                            className="rounded-[2px] border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#090d14] px-2 py-1 font-mono text-[11px] text-slate-800 dark:text-slate-200"
                          >
                            {consoleNodes.map((cn) => (
                              <option key={cn.id} value={cn.id}>
                                {resolveNodeName(rig, cn)} ({cn.id})
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleBindDiscovered(d)}
                            className="inline-flex items-center gap-1 rounded-[2px] bg-slate-900 dark:bg-sky-500 px-2.5 py-1 font-mono text-[10.5px] font-semibold text-white dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-sky-400 cursor-pointer"
                          >
                            <Link2 className="w-3 h-3" />
                            {existingBind ? 'Rebind' : 'Bind'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Live Parameter Change Feed */}
          {isConnected && (
            <section className="space-y-2">
              <div className="flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Live Console Activity ({live.recentChanges.length})
                </h3>
              </div>

              {live.recentChanges.length === 0 ? (
                <div className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0b111d] px-3 py-3 text-xs text-slate-500 dark:text-slate-400">
                  Listening for real-time changes from bound WING consoles...
                </div>
              ) : (
                <div className="max-h-44 overflow-y-auto rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-200 font-mono text-[10.5px] divide-y divide-slate-800/80">
                  {live.recentChanges.map((evt) => (
                    <div
                      key={evt.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-slate-500 shrink-0">
                          {formatTimeShort(evt.timestamp)}
                        </span>
                        <span className="text-sky-400 font-semibold shrink-0">
                          {evt.consoleName}
                        </span>
                        <span className="truncate text-slate-200">{evt.path}</span>
                      </div>
                      <div className="shrink-0 text-emerald-400">
                        {evt.previousValue !== undefined ? `${String(evt.previousValue)} → ` : ''}
                        <strong>{String(evt.value)}</strong>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
