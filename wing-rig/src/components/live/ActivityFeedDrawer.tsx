import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Headphones,
  KeyRound,
  Lock,
  Monitor,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  X,
} from 'lucide-react';
import type { BridgeAuditEntry } from '../../schema/live';
import type { RigDocument } from '../../schema/rig';
import { resolveNodeName } from '../../schema/helpers';
import {
  formatRelativeAuditTime,
  type LiveBridgeController,
} from '../../store/useLiveBridge';

interface ActivityFeedDrawerProps {
  rig: RigDocument;
  live: LiveBridgeController;
  onClose: () => void;
}

function formatAuditValue(val: unknown): string {
  if (val === undefined) return '—';
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'ON' : 'OFF';
  return String(val);
}

function formatLocalTime(iso: string): string {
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

function formatActionLabel(entry: BridgeAuditEntry): string {
  if (entry.changes.length === 1 && entry.changes[0]?.summary) {
    return entry.changes[0].summary;
  }
  switch (entry.action) {
    case 'tier1.mute':
      return 'Channel / Bus Mute';
    case 'tier1.fader':
      return 'Bounded Fader Move';
    case 'tier1.send':
      return 'Bus Send Update';
    case 'tier1.processing':
      return 'Processing / Insert Bypass';
    case 'tier2.phantom48v':
      return '+48V Phantom Power Change';
    case 'tier2.preamp_gain':
      return 'Preamp Gain Change';
    case 'tier2.fader_jump':
      return 'Large Fader Jump';
    case 'tier2.send_jump':
      return 'Large Bus Send Jump';
    case 'tier2.master_mute':
      return 'Main / Matrix / DCA Mute';
    case 'tier2.linked_route':
      return 'Linked Dual-Console Route';
    case 'booth.patch_push':
      return 'Booth Patch Studio Push';
    case 'musician.chat':
      return `Musician IEM Chat${entry.busIndex ? ` (Bus ${entry.busIndex})` : ''}`;
    case 'musician.quick_action':
      return `Musician Quick Action${entry.busIndex ? ` (Bus ${entry.busIndex})` : ''}`;
    case 'musician.fader':
      return `Musician Fader${entry.busIndex ? ` (Bus ${entry.busIndex})` : ''}`;
    case 'musician.undo':
      return `Musician Undo${entry.busIndex ? ` (Bus ${entry.busIndex})` : ''}`;
    case 'musician.reset':
      return `Musician Reset${entry.busIndex ? ` (Bus ${entry.busIndex})` : ''}`;
    case 'undo':
      return `Undo (${entry.revertsRollbackId ?? 'previous action'})`;
    default:
      return entry.action;
  }
}

export function ActivityFeedDrawer({ rig, live, onClose }: ActivityFeedDrawerProps) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error';
    message: string;
  } | null>(null);
  const [pinDraft, setPinDraft] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const consoleNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of rig.nodes) {
      if (node.kind === 'console') {
        map.set(node.id, resolveNodeName(rig, node));
      }
    }
    return map;
  }, [rig]);

  const resolveConsoleLabel = (consoleNodeId: string): string => {
    if (consoleNodeId === 'multi') return 'Multi-Console';
    return consoleNameById.get(consoleNodeId) ?? consoleNodeId;
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinDraft.trim()) return;
    if (!live.session.pinConfigured) {
      live.setupPin(pinDraft.trim());
    } else {
      live.armSession(pinDraft.trim());
    }
    setPinDraft('');
  };

  const handleUndo = async (entry: BridgeAuditEntry) => {
    setFeedback(null);
    setUndoingId(entry.rollbackId);
    try {
      const res = await live.undoAuditAction(
        entry.rollbackId,
        `Booth UI 1-click undo of ${entry.action}`,
      );
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          message: `Reverted ${res.restoredWrites ?? 0} parameter(s) from ${entry.rollbackId}.`,
        });
      } else {
        setFeedback({
          kind: 'error',
          message: res.error ?? 'Undo failed.',
        });
      }
    } finally {
      setUndoingId(null);
    }
  };

  const entries = live.auditEntries;
  const readOnlyEnforced = live.session.readOnlyEnforced;

  return (
    <div
      className="no-print fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        aria-label="Live Activity Feed and Undo Drawer"
        className="flex h-full w-full max-w-md flex-col border-l border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0d1422] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <Activity className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                  Activity Feed &amp; Undo
                </h2>
                <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0 font-mono text-[10px] font-bold text-slate-700 dark:text-slate-300">
                  {entries.length}
                </span>
              </div>
              <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                Persistent append-only audit log · Mode:{' '}
                <span className="font-bold uppercase">{live.controlMode}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              title="Refresh audit history from bridge"
              onClick={() => live.refreshAuditHistory(60)}
              className="rounded-[2px] border border-slate-300 dark:border-slate-700 p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              aria-label="Close activity feed drawer"
              onClick={onClose}
              className="rounded-[2px] p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* PIN Arm Strip (when not armed and not CLI --read-only) */}
        {readOnlyEnforced ? (
          <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900/90 px-4 py-2 text-[11px] text-slate-700 dark:text-slate-300">
            <Lock className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            <span>
              Bridge started with <code className="font-mono">--read-only</code>. Undo writes are
              locked out server-side.
            </span>
          </div>
        ) : !live.session.armed ? (
          <form
            onSubmit={handlePinSubmit}
            className="flex flex-wrap items-center gap-2 border-b border-amber-300/60 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 px-4 py-2 text-xs"
          >
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-900 dark:text-amber-200 w-full">
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span>Arm session with PIN to enable 1-click Undo</span>
            </div>
            <input
              type="password"
              value={pinDraft}
              onChange={(e) => setPinDraft(e.target.value)}
              placeholder={
                live.health?.mode === 'simulator'
                  ? 'Simulator PIN (1234)'
                  : live.session.pinConfigured
                    ? 'Enter bridge PIN'
                    : 'Set new PIN (4+ chars)'
              }
              className="flex-1 min-w-[140px] rounded-[2px] border border-amber-400/70 dark:border-amber-700 bg-white dark:bg-[#090d14] px-2 py-1 font-mono text-xs text-slate-900 dark:text-slate-100 focus:border-sky-500 focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-[2px] bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 px-2.5 py-1 font-mono text-[11px] font-bold text-white dark:text-slate-950 cursor-pointer"
            >
              <Unlock className="w-3 h-3" />
              {live.session.pinConfigured ? 'Arm' : 'Set PIN'}
            </button>
            {live.armMessage && (
              <div className="w-full text-[10.5px] text-amber-900 dark:text-amber-300">
                {live.armMessage}
              </div>
            )}
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2 border-b border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/25 px-4 py-1.5 text-[11px] text-emerald-900 dark:text-emerald-200">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              PIN-armed · 1-click Undo ready
            </span>
            {live.controlMode === 'service-lock' && (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300">
                <ShieldAlert className="w-3 h-3" />
                Service Lock active
              </span>
            )}
          </div>
        )}

        {/* Action Feedback Banner */}
        {feedback && (
          <div
            className={`flex items-start justify-between gap-2 border-b px-4 py-2 text-xs ${
              feedback.kind === 'ok'
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200'
                : 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200'
            }`}
          >
            <div className="flex items-start gap-2 min-w-0">
              {feedback.kind === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              )}
              <span className="break-words">{feedback.message}</span>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Audit Entries List */}
        <div className="flex-1 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
          {entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              <Activity className="w-6 h-6 opacity-40" />
              <p className="font-semibold text-slate-700 dark:text-slate-300">
                No console writes recorded yet
              </p>
              <p className="max-w-xs text-[11px] leading-relaxed">
                Every Agent Tier 1/Tier 2 write, Booth UI Patch Studio push, and Undo action will
                stream here live with instant 1-click rollback.
              </p>
            </div>
          ) : (
            entries.map((entry) => {
              const isExpanded = Boolean(expandedIds[entry.id]);
              const isUndone = Boolean(entry.undoneBy);
              const hasRestorable = entry.changes.some(
                (c) =>
                  typeof c.before === 'string' ||
                  typeof c.before === 'number' ||
                  typeof c.before === 'boolean',
              );
              const canUndo =
                !readOnlyEnforced &&
                live.session.armed &&
                !isUndone &&
                hasRestorable &&
                undoingId !== entry.rollbackId;

              const actorBadge =
                entry.actor === 'agent'
                  ? {
                      label: 'Agent',
                      Icon: Bot,
                      cls: 'border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/70 text-sky-800 dark:text-sky-300',
                    }
                  : entry.actor === 'booth-ui'
                    ? {
                        label: 'Booth UI',
                        Icon: Monitor,
                        cls: 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300',
                      }
                    : entry.actor === 'musician'
                      ? {
                          label: entry.busIndex ? `Musician · B${entry.busIndex}` : 'Musician',
                          Icon: Headphones,
                          cls: 'border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-950/70 text-purple-800 dark:text-purple-300',
                        }
                      : {
                          label: 'Undo',
                          Icon: RotateCcw,
                          cls: 'border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300',
                        };

              const ActorIcon = actorBadge.Icon;

              return (
                <div
                  key={entry.id}
                  className={`px-4 py-3 space-y-2 transition-colors ${
                    isUndone ? 'opacity-65 bg-slate-50/50 dark:bg-slate-900/30' : ''
                  }`}
                >
                  {/* Top metadata row */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center gap-1 rounded-[1px] border px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase ${actorBadge.cls}`}
                      >
                        <ActorIcon className="w-2.5 h-2.5" />
                        {actorBadge.label}
                      </span>
                      <span
                        className={`rounded-[1px] border px-1.5 py-0.5 font-mono text-[9.5px] font-bold ${
                          entry.tier === 2
                            ? 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                            : 'border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300'
                        }`}
                      >
                        T{entry.tier}
                      </span>
                      <span className="rounded-[1px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-slate-700 dark:text-slate-300">
                        {resolveConsoleLabel(entry.consoleNodeId)}
                      </span>
                    </div>

                    <span
                      title={formatLocalTime(entry.timestamp)}
                      className="font-mono text-[10px] text-slate-500 dark:text-slate-400"
                    >
                      {formatRelativeAuditTime(entry.timestamp)} · {formatLocalTime(entry.timestamp)}
                    </span>
                  </div>

                  {/* Summary & Reason */}
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {formatActionLabel(entry)}
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">
                      {entry.reason}
                    </div>
                  </div>

                  {/* Diff toggle & 1-click Undo button */}
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => toggleExpand(entry.id)}
                      className="inline-flex items-center gap-1 font-mono text-[10.5px] font-semibold text-sky-700 dark:text-sky-400 hover:underline cursor-pointer"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3 h-3" />
                      ) : (
                        <ChevronRight className="w-3 h-3" />
                      )}
                      <span>
                        {entry.changes.length} param{entry.changes.length === 1 ? '' : 's'}
                      </span>
                    </button>

                    <div className="flex items-center gap-1.5">
                      {isUndone ? (
                        <span className="inline-flex items-center gap-1 rounded-[1px] border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                          Undone
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={!canUndo}
                          onClick={() => void handleUndo(entry)}
                          title={
                            readOnlyEnforced
                              ? 'Disabled while bridge is started with --read-only'
                              : !live.session.armed
                                ? 'Arm session with PIN above to undo'
                                : !hasRestorable
                                  ? 'No recorded prior value to restore'
                                  : `Restore exact prior value(s) (${entry.rollbackId})`
                          }
                          className="inline-flex items-center gap-1 rounded-[2px] border border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/50 px-2 py-1 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 disabled:opacity-40 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {undoingId === entry.rollbackId ? 'Undoing...' : 'Undo'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Expandable parameter diffs */}
                  {isExpanded && (
                    <div className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#090d14] divide-y divide-slate-200/70 dark:divide-slate-800/80 font-mono text-[10px]">
                      {entry.changes.map((ch, idx) => (
                        <div
                          key={`${entry.id}-${ch.consoleNodeId}-${ch.path}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                        >
                          <span className="text-slate-700 dark:text-slate-300 break-all">
                            {entry.consoleNodeId === 'multi' ? `${ch.consoleNodeId}:` : ''}
                            {ch.path}
                          </span>
                          <span className="shrink-0">
                            <span className="text-slate-400 dark:text-slate-500">
                              {formatAuditValue(ch.before)} →{' '}
                            </span>
                            <strong className="text-sky-700 dark:text-sky-400">
                              {formatAuditValue(ch.after)}
                            </strong>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
