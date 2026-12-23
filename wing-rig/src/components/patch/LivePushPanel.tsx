import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  Zap,
} from 'lucide-react';
import type { RigDocument } from '../../schema/rig';
import type { ConsoleLinkConfig, StagedPatchEntry } from '../../schema/patch';
import type {
  LivePushConfirmations,
  LivePushPreview,
  LiveRollbackRecord,
} from '../../schema/live';
import type { LiveBridgeController } from '../../store/useLiveBridge';
import { extractExpectedValuesFromRig } from '../../parser/wingPatchCompiler';

interface LivePushPanelProps {
  committedRig: RigDocument;
  stagedPatches: StagedPatchEntry[];
  linkConfig: ConsoleLinkConfig;
  live: LiveBridgeController;
  onDiscardStagedPatches: (consoleNodeId?: string) => void;
  onOpenLiveBridge: () => void;
}

function formatVal(val: unknown): string {
  if (val === undefined) return '—';
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'ON' : 'OFF';
  return String(val);
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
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

export function LivePushPanel({
  committedRig,
  stagedPatches,
  linkConfig,
  live,
  onDiscardStagedPatches,
  onOpenLiveBridge,
}: LivePushPanelProps) {
  const [pinInput, setPinInput] = useState('');
  const [preview, setPreview] = useState<LivePushPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [confirmations, setConfirmations] = useState<LivePushConfirmations>({});
  const [panelError, setPanelError] = useState<string | null>(null);
  const [lastSuccess, setLastSuccess] = useState<{
    message: string;
    rollback?: LiveRollbackRecord;
  } | null>(null);

  const isConnected = live.connectionState === 'connected';
  const session = live.session;

  const expectedValues = useMemo(
    () => extractExpectedValuesFromRig(committedRig, stagedPatches),
    [committedRig, stagedPatches],
  );

  const allRequiredConfirmed = useMemo(() => {
    if (!preview) return false;
    if (preview.risks.touchesPhantom48v && !confirmations.phantom48v) return false;
    if (preview.risks.touchesOutputRouting && !confirmations.outputRouting) return false;
    if (preview.risks.touchesNonHeadampOwner && !confirmations.headampOwnership) return false;
    if (preview.risks.hasDriftConflicts && !confirmations.acknowledgeDrift) return false;
    return true;
  }, [preview, confirmations]);

  const handlePreview = async () => {
    setPanelError(null);
    setLastSuccess(null);
    setPreviewLoading(true);
    setConfirmations({});
    try {
      const next = await live.previewPush(
        stagedPatches,
        linkConfig.headampOwnerConsoleId,
        expectedValues,
      );
      setPreview(next);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to preview live push.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleExecutePush = async () => {
    if (!preview || !preview.canPush || !session.armed || !allRequiredConfirmed) return;
    setPanelError(null);
    setPushing(true);
    try {
      const res = await live.executePush(
        stagedPatches,
        confirmations,
        linkConfig.headampOwnerConsoleId,
        expectedValues,
      );
      if (!res.ok) {
        setPanelError(res.error ?? 'Live push failed.');
        return;
      }
      // Clear staged patches for every console that was pushed successfully
      for (const cid of res.pushedConsoleIds ?? []) {
        onDiscardStagedPatches(cid);
      }
      setPreview(null);
      setConfirmations({});
      setLastSuccess({
        message: `Pushed ${res.totalWrites ?? 0} live parameter write(s) to ${(res.pushedConsoleIds ?? []).join(', ')} over Native TCP 2222.`,
        rollback: res.rollback,
      });
    } finally {
      setPushing(false);
    }
  };

  const handleRollback = async (rollbackId: string) => {
    setPanelError(null);
    setRollingBackId(rollbackId);
    try {
      const res = await live.rollbackPush(rollbackId);
      if (!res.ok) {
        setPanelError(res.error ?? 'Rollback failed.');
        return;
      }
      setLastSuccess({
        message: `Undid live push and restored ${res.restoredWrites ?? 0} pre-push parameter value(s) on console.`,
      });
    } finally {
      setRollingBackId(null);
    }
  };

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinInput.trim()) return;
    if (!session.pinConfigured) {
      live.setupPin(pinInput.trim());
    } else {
      live.armSession(pinInput.trim());
    }
    setPinInput('');
  };

  if (!isConnected) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[2px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] px-4 py-3 text-xs">
        <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
          <Radio className="w-4 h-4 text-slate-400 shrink-0" />
          <span>
            <strong className="text-slate-900 dark:text-slate-100">Push Live to Consoles:</strong>{' '}
            Connect to your local <code className="font-mono">wing-bridge</code> LAN service to
            preview drift and push staged edits directly over Native TCP 2222 (no USB `.snap` export
            needed).
          </span>
        </div>
        <button
          type="button"
          onClick={onOpenLiveBridge}
          className="shrink-0 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:border-sky-500 cursor-pointer"
        >
          Open Live Bridge
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-[2px] border border-sky-300 dark:border-sky-800/80 bg-white dark:bg-[#111827] p-4 space-y-3 shadow-2xs">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200 dark:border-slate-800 pb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Radio
            className={`w-4 h-4 shrink-0 ${
              session.armed
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                Push Live to WING Consoles
              </h3>
              {session.readOnlyEnforced ? (
                <span className="inline-flex items-center gap-1 rounded-[1px] border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700 dark:text-slate-300">
                  <Lock className="w-3 h-3" />
                  Bridge Read-Only
                </span>
              ) : session.armed ? (
                <span className="inline-flex items-center gap-1 rounded-[1px] border border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/70 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-900 dark:text-amber-200">
                  <Unlock className="w-3 h-3" />
                  ARMED{session.expiresAt ? ` · locks ${formatTimeShort(session.expiresAt)}` : ''}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-[1px] border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/60 px-1.5 py-0.5 font-mono text-[10px] font-bold text-emerald-800 dark:text-emerald-300">
                  <ShieldCheck className="w-3 h-3" />
                  Read-Only Session
                </span>
              )}
              {live.health?.mode === 'simulator' && (
                <span className="rounded-[1px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                  Simulator
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Compiles staged ops into Native TCP 2222 writes with live drift checks, high-risk
              gates, and automatic pre-push rollback.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {session.armed && (
            <button
              type="button"
              onClick={live.disarmSession}
              className="inline-flex items-center gap-1 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:border-slate-400 cursor-pointer"
            >
              <Lock className="w-3 h-3" />
              Disarm
            </button>
          )}
          <button
            type="button"
            disabled={stagedPatches.length === 0 || previewLoading}
            onClick={() => void handlePreview()}
            className="inline-flex items-center gap-1.5 rounded-[2px] bg-sky-600 dark:bg-sky-500 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-950 hover:bg-sky-700 dark:hover:bg-sky-400 disabled:opacity-40 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${previewLoading ? 'animate-spin' : ''}`} />
            <span>
              {preview ? 'Refresh Live Preview' : `Preview Live Push (${stagedPatches.length})`}
            </span>
          </button>
        </div>
      </div>

      {/* Inline PIN Arming Bar when disarmed */}
      {!session.readOnlyEnforced && !session.armed && (
        <form
          onSubmit={handlePinSubmit}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0b111d] px-3 py-2 text-xs"
        >
          <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
            <KeyRound className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              {session.pinConfigured
                ? 'Enter bridge PIN to arm live writes for this browser session (auto-locks after inactivity):'
                : 'No bridge PIN set yet — create a 4+ character PIN to enable armed live pushes:'}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="password"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder={
                live.health?.mode === 'simulator'
                  ? 'Sim PIN (1234)'
                  : session.pinConfigured
                    ? 'Enter PIN'
                    : 'New PIN (4+ chars)'
              }
              className="w-36 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#090d14] px-2 py-1 font-mono text-xs text-slate-900 dark:text-slate-100 focus:border-sky-600 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-[2px] bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 px-2.5 py-1 font-mono text-[11px] font-bold text-white dark:text-slate-950 cursor-pointer"
            >
              {session.pinConfigured ? 'Arm Live' : 'Set PIN & Arm'}
            </button>
          </div>
        </form>
      )}

      {!session.readOnlyEnforced && session.armed && live.controlMode !== 'rehearsal' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-amber-300 dark:border-amber-700/80 bg-amber-50/70 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-950 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              Bridge control mode is currently{' '}
              <strong className="font-mono uppercase">{live.controlMode}</strong>. Switch to{' '}
              <strong>Rehearsal</strong> mode to execute live pushes.
            </span>
          </div>
          <button
            type="button"
            onClick={() => void live.setControlMode('rehearsal', { reason: 'Patch Studio live push' })}
            className="rounded-[2px] bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 px-2.5 py-1 font-mono text-[11px] font-bold text-white dark:text-slate-950 cursor-pointer"
          >
            Enable Rehearsal Mode
          </button>
        </div>
      )}

      {live.armMessage && (
        <div className="rounded-[2px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-1.5 text-[11px] text-slate-700 dark:text-slate-300">
          {live.armMessage}
        </div>
      )}

      {panelError && (
        <div className="flex items-start gap-2 rounded-[2px] border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{panelError}</span>
        </div>
      )}

      {lastSuccess && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2.5 text-xs text-emerald-900 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{lastSuccess.message}</span>
          </div>
          {lastSuccess.rollback && session.armed && (
            <button
              type="button"
              disabled={rollingBackId === lastSuccess.rollback.id}
              onClick={() => void handleRollback(lastSuccess.rollback!.id)}
              className="inline-flex items-center gap-1 rounded-[2px] border border-rose-400 dark:border-rose-700 bg-white dark:bg-[#0b111d] px-2.5 py-1 font-mono text-[11px] font-bold text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {rollingBackId === lastSuccess.rollback.id
                ? 'Rolling Back...'
                : 'Undo Live Push'}
            </button>
          )}
        </div>
      )}

      {/* Compiled Live Push Preview */}
      {preview && (
        <div className="space-y-3 border-t border-slate-200 dark:border-slate-800 pt-3">
          {preview.blockers.length > 0 && (
            <div className="rounded-[2px] border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-3 space-y-1 text-xs text-rose-900 dark:text-rose-200">
              <div className="font-bold flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4" />
                Push Blocked — Resolve Before Continuing
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {preview.blockers.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            </div>
          )}

          {/* External Desk Drift Conflicts */}
          {preview.conflicts.length > 0 && (
            <div className="rounded-[2px] border border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 p-3 space-y-1.5 text-xs text-amber-950 dark:text-amber-100">
              <div className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                External Console Drift Detected ({preview.conflicts.length} parameter(s))
              </div>
              <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90">
                Someone changed these parameters directly on the desk (or in WING Edit) since your
                rig was staged:
              </p>
              <div className="space-y-1 font-mono text-[10.5px]">
                {preview.conflicts.map((c, idx) => (
                  <div
                    key={`${c.consoleNodeId}-${c.path}-${idx}`}
                    className="rounded-[1px] bg-white/80 dark:bg-[#0b111d] px-2 py-1 border border-amber-300/80 dark:border-amber-800"
                  >
                    <strong>{c.consoleName}</strong> · {c.path}: expected{' '}
                    <span className="line-through opacity-75">{formatVal(c.expectedValue)}</span>,
                    desk is now <strong className="text-amber-700 dark:text-amber-300">{formatVal(c.liveValue)}</strong>{' '}
                    → staged will write{' '}
                    <strong className="text-sky-700 dark:text-sky-300">{formatVal(c.stagedValue)}</strong>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Per-Console Compiled Parameter Writes */}
          <div className="space-y-2">
            {preview.consoles.map((plan) => (
              <div
                key={plan.consoleNodeId}
                className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0b111d] p-2.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-bold text-slate-900 dark:text-slate-100">
                    {plan.consoleName}{' '}
                    <span className="font-mono font-normal text-[10.5px] text-slate-500">
                      ({plan.writes.length} write{plan.writes.length === 1 ? '' : 's'})
                    </span>
                  </span>
                  <span
                    className={`rounded-[1px] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                      plan.ready
                        ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300'
                        : 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-300'
                    }`}
                  >
                    {plan.ready ? 'Ready' : 'Blocked'}
                  </span>
                </div>
                <div className="max-h-44 overflow-y-auto divide-y divide-slate-200/80 dark:divide-slate-800 rounded-[1px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#090d14] font-mono text-[10.5px]">
                  {plan.writes.map((w) => (
                    <div
                      key={w.path}
                      className="flex flex-wrap items-center justify-between gap-2 px-2 py-1"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-slate-800 dark:text-slate-200 truncate">{w.path}</span>
                        {w.risk === 'phantom48v' && (
                          <span className="inline-flex items-center gap-0.5 rounded-[1px] bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 px-1 text-[9.5px] font-bold">
                            <Zap className="w-2.5 h-2.5" />
                            +48V
                          </span>
                        )}
                        {w.risk === 'output-routing' && (
                          <span className="rounded-[1px] bg-sky-100 dark:bg-sky-950 text-sky-800 dark:text-sky-300 px-1 text-[9.5px] font-bold">
                            OUT
                          </span>
                        )}
                        {w.drifted && (
                          <span className="rounded-[1px] bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300 px-1 text-[9.5px] font-bold">
                            DRIFT
                          </span>
                        )}
                      </div>
                      <div className="shrink-0">
                        <span className="text-slate-400">{formatVal(w.liveValue)} → </span>
                        <strong className="text-sky-700 dark:text-sky-400">
                          {formatVal(w.value)}
                        </strong>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Explicit Safety Confirmation Gates */}
          {(preview.risks.touchesPhantom48v ||
            preview.risks.touchesOutputRouting ||
            preview.risks.touchesNonHeadampOwner ||
            preview.risks.hasDriftConflicts) && (
            <div className="rounded-[2px] border border-amber-300 dark:border-amber-700/80 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-1.5 text-xs">
              <div className="font-bold text-amber-950 dark:text-amber-100">
                Required Pre-Push Safety Confirmations
              </div>
              {preview.risks.touchesPhantom48v && (
                <label className="flex items-center gap-2 cursor-pointer text-amber-950 dark:text-amber-100">
                  <input
                    type="checkbox"
                    checked={Boolean(confirmations.phantom48v)}
                    onChange={(e) =>
                      setConfirmations((prev) => ({ ...prev, phantom48v: e.target.checked }))
                    }
                    className="h-4 w-4 accent-amber-600"
                  />
                  <span>
                    Confirm <strong>+48V phantom power</strong> changes on connected inputs.
                  </span>
                </label>
              )}
              {preview.risks.touchesOutputRouting && (
                <label className="flex items-center gap-2 cursor-pointer text-amber-950 dark:text-amber-100">
                  <input
                    type="checkbox"
                    checked={Boolean(confirmations.outputRouting)}
                    onChange={(e) =>
                      setConfirmations((prev) => ({ ...prev, outputRouting: e.target.checked }))
                    }
                    className="h-4 w-4 accent-amber-600"
                  />
                  <span>
                    Confirm <strong>output / split routing</strong> changes on live outputs.
                  </span>
                </label>
              )}
              {preview.risks.touchesNonHeadampOwner && (
                <label className="flex items-center gap-2 cursor-pointer text-amber-950 dark:text-amber-100">
                  <input
                    type="checkbox"
                    checked={Boolean(confirmations.headampOwnership)}
                    onChange={(e) =>
                      setConfirmations((prev) => ({ ...prev, headampOwnership: e.target.checked }))
                    }
                    className="h-4 w-4 accent-amber-600"
                  />
                  <span>
                    Confirm preamp gain/+48V write on a console that is{' '}
                    <strong>not the configured headamp owner</strong> (
                    <code className="font-mono">{linkConfig.headampOwnerConsoleId}</code>).
                  </span>
                </label>
              )}
              {preview.risks.hasDriftConflicts && (
                <label className="flex items-center gap-2 cursor-pointer text-amber-950 dark:text-amber-100">
                  <input
                    type="checkbox"
                    checked={Boolean(confirmations.acknowledgeDrift)}
                    onChange={(e) =>
                      setConfirmations((prev) => ({
                        ...prev,
                        acknowledgeDrift: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-amber-600"
                  />
                  <span>
                    Overwrite <strong>{preview.conflicts.length} drifted live desk value(s)</strong>{' '}
                    shown above.
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Execute Push Button */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              A pre-push rollback snapshot of every touched parameter is automatically saved before
              writing.
            </span>
            <button
              type="button"
              disabled={!preview.canPush || !session.armed || !allRequiredConfirmed || pushing}
              onClick={() => void handleExecutePush()}
              className="inline-flex items-center gap-1.5 rounded-[2px] bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 px-4 py-2 text-xs font-bold text-white dark:text-slate-950 disabled:opacity-40 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                {pushing
                  ? 'Pushing Live...'
                  : !session.armed
                    ? 'Arm with PIN Above to Push'
                    : `Push ${preview.totalWrites} Change(s) Live to Console`}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
