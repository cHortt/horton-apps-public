import { useEffect } from 'react';
import { History, RotateCcw, Undo2, X } from 'lucide-react';
import type { MixBusInfo, MixHistoryEntry } from '../types';
import { formatMixDb, getWingStageColor } from '../wingColors';

interface HistoryDrawerProps {
  open: boolean;
  bus: MixBusInfo;
  history: MixHistoryEntry[];
  busy: boolean;
  onUndo: (rollbackId: string) => Promise<void>;
  onResetToSessionStart: () => Promise<void>;
  onClose: () => void;
}

function formatHistoryTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * Session History Drawer — the ONLY place for per-action Undo and Reset to Start of Session.
 * Shared across chat requests, Quick Actions, and manual fader drags for the active bus.
 */
export function HistoryDrawer({
  open,
  bus,
  history,
  busy,
  onUndo,
  onResetToSessionStart,
  onClose,
}: HistoryDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const busColor = getWingStageColor(bus.col);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Session History"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full w-[min(92vw,390px)] flex-col border-l border-white/10 bg-[#070709]/95 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
              style={{ backgroundColor: busColor.bgTint, color: busColor.hex }}
            >
              <History className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="font-display text-base font-semibold text-white truncate">
                Session History
              </h2>
              <p className="text-xs text-zinc-400 truncate">
                {bus.name} · Bus {bus.busIndex}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close session history"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Entries list */}
        <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-2.5">
          {history.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center px-4">
              <History className="h-7 w-7 text-zinc-700" />
              <p className="text-sm font-medium text-zinc-300">No changes yet this session</p>
              <p className="text-xs text-zinc-500 max-w-[240px]">
                Chat requests, Quick Actions, and manual fader moves on Bus {bus.busIndex} will
                appear here with 1-tap Undo.
              </p>
            </div>
          ) : (
            history.map((entry) => {
              const isUndone = Boolean(entry.undoneBy);
              const isUndoRecord = entry.origin === 'undo';
              const canUndo = !isUndone && !isUndoRecord && entry.changes.length > 0 && !busy;

              return (
                <div
                  key={entry.id}
                  className={`rounded-2xl border p-3.5 transition ${
                    isUndone
                      ? 'border-white/5 bg-white/[0.015] opacity-60'
                      : 'border-white/10 bg-white/[0.04]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] text-zinc-500">
                          {formatHistoryTime(entry.timestamp)}
                        </span>
                        {entry.origin === 'fader' && (
                          <span className="rounded-full bg-white/8 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
                            Fader
                          </span>
                        )}
                        {entry.origin === 'quick-action' && (
                          <span className="rounded-full bg-white/8 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
                            Quick Action
                          </span>
                        )}
                        {entry.simulated && (
                          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                            Simulated
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm font-medium text-zinc-100 break-words">
                        {entry.requestText}
                      </p>
                    </div>

                    {/* Per-entry Undo or Undone */}
                    <div className="shrink-0">
                      {isUndone ? (
                        <span className="inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-zinc-500">
                          Undone
                        </span>
                      ) : !isUndoRecord ? (
                        <button
                          type="button"
                          disabled={!canUndo}
                          onClick={() => void onUndo(entry.rollbackId)}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-xs font-medium text-white hover:bg-white/20 active:scale-95 disabled:opacity-40 transition cursor-pointer"
                        >
                          <Undo2 className="h-3.5 w-3.5" />
                          <span>Undo</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Channel-colored change lines */}
                  {entry.changes.length > 0 && (
                    <div className="mt-2.5 space-y-1 border-t border-white/8 pt-2">
                      {entry.changes.map((ch, idx) => {
                        const chColor = getWingStageColor(ch.col);
                        return (
                          <div
                            key={`${entry.id}-${ch.path}-${idx}`}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <span className="flex items-center gap-2 min-w-0 text-zinc-300">
                              <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: chColor.hex }}
                              />
                              <span className="truncate">{ch.sourceName}</span>
                            </span>
                            <span className="shrink-0 font-mono text-[11.5px] text-zinc-400">
                              {ch.param === 'lvl' ? (
                                <>
                                  {formatMixDb(ch.before as number)}{' '}
                                  <span className="text-zinc-600">→</span>{' '}
                                  <span className="text-zinc-100 font-semibold">
                                    {formatMixDb(ch.after as number)}
                                  </span>
                                </>
                              ) : (
                                <>
                                  {ch.before ? 'ON' : 'OFF'}{' '}
                                  <span className="text-zinc-600">→</span>{' '}
                                  <span className="text-zinc-100 font-semibold">
                                    {ch.after ? 'ON' : 'OFF'}
                                  </span>
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Pinned bottom action: Reset to Start of Session */}
        <div className="border-t border-white/10 bg-black/85 p-4">
          <button
            type="button"
            disabled={busy}
            onClick={() => void onResetToSessionStart()}
            className="flex w-full min-h-[48px] items-center justify-center gap-2 rounded-2xl border border-rose-500/35 bg-rose-500/15 px-4 py-3 text-sm font-semibold text-rose-200 hover:bg-rose-500/25 active:scale-[0.99] disabled:opacity-40 transition cursor-pointer"
          >
            <RotateCcw className="h-4 w-4" />
            <span>Reset to Start of Session</span>
          </button>
        </div>
      </aside>
    </div>
  );
}
