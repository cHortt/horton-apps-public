import { useEffect, useMemo, useState } from 'react';
import { Check, RefreshCw, Search, Trash2, X } from 'lucide-react';
import type {
  MixBusInfo,
  MixConnectionStatus,
  MixPreferences,
  MixQuickStepDb,
  MixSourceInfo,
} from '../types';
import { getConnectionDotColor, getWingStageColor } from '../wingColors';

interface OptionsModalProps {
  open: boolean;
  bus: MixBusInfo;
  sources: MixSourceInfo[];
  prefs: MixPreferences;
  inferredMeSourceIds: string[];
  effectiveMeSourceIds: string[];
  isDemoMode: boolean;
  connectionStatus: MixConnectionStatus;
  latencyMs: number | null;
  onSetMeMappingOverride: (busIndex: number, sourceIds: string[] | null) => void;
  onSetQuickStepDb: (step: MixQuickStepDb) => void;
  onSetAutoSendDictation: (enabled: boolean) => void;
  onSetHideUnusedChannels: (hidden: boolean) => void;
  onSetDemoMode: (enabled: boolean) => void;
  onClearChatScreen: () => void;
  onRefreshLabels: () => void;
  onReconnect: () => void;
  onClose: () => void;
}

const STEP_OPTIONS: MixQuickStepDb[] = [1, 2, 3];

export function OptionsModal({
  open,
  bus,
  sources,
  prefs,
  inferredMeSourceIds,
  effectiveMeSourceIds,
  isDemoMode,
  connectionStatus,
  latencyMs,
  onSetMeMappingOverride,
  onSetQuickStepDb,
  onSetAutoSendDictation,
  onSetHideUnusedChannels,
  onSetDemoMode,
  onClearChatScreen,
  onRefreshLabels,
  onReconnect,
  onClose,
}: OptionsModalProps) {
  const [meSearch, setMeSearch] = useState('');
  const [clearedNotice, setClearedNotice] = useState(false);

  useEffect(() => {
    if (!open) return;
    setClearedNotice(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const selectableSources = useMemo(() => {
    const q = meSearch.trim().toLowerCase();
    return sources.filter((s) => {
      if (s.isUnused && !effectiveMeSourceIds.includes(s.id)) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        `${s.kind} ${s.index}`.toLowerCase().includes(q)
      );
    });
  }, [sources, meSearch, effectiveMeSourceIds]);

  if (!open) return null;

  const hasCustomMeOverride = Boolean(
    prefs.meMappingByBus[bus.busIndex] && prefs.meMappingByBus[bus.busIndex].length > 0,
  );
  const effectiveSet = new Set(effectiveMeSourceIds);
  const dotColor = getConnectionDotColor(connectionStatus);
  const busColor = getWingStageColor(bus.col);

  const toggleMeSource = (sourceId: string) => {
    const next = new Set(effectiveMeSourceIds);
    if (next.has(sourceId)) {
      next.delete(sourceId);
    } else {
      next.add(sourceId);
    }
    onSetMeMappingOverride(bus.busIndex, Array.from(next));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pb-0 sm:pt-[max(1rem,env(safe-area-inset-top))] sm:pb-[max(1rem,env(safe-area-inset-bottom))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Options"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[calc(90dvh-env(safe-area-inset-top))] w-full max-w-lg flex-col rounded-t-3xl sm:rounded-3xl border border-white/12 bg-[#0a0a0e] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-white">Options</h2>
            <p className="text-xs text-zinc-400">
              {bus.name} · Bus {bus.busIndex}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close options"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] space-y-5">
          {/* 1. "Me" Channel Mapping */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">&ldquo;Me&rdquo; Channel Mapping</h3>
                <p className="text-xs text-zinc-400">
                  {hasCustomMeOverride
                    ? 'Custom multi-select override active'
                    : inferredMeSourceIds.length > 0
                      ? 'Auto-inferred from bus name'
                      : 'Tap one or more channels you play or sing'}
                </p>
              </div>
              {hasCustomMeOverride && (
                <button
                  type="button"
                  onClick={() => onSetMeMappingOverride(bus.busIndex, null)}
                  className="rounded-full border border-white/12 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:bg-white/10 cursor-pointer"
                >
                  Auto
                </button>
              )}
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={meSearch}
                onChange={(e) => setMeSearch(e.target.value)}
                placeholder="Filter channels (e.g. Lead Vocal, Acoustic)..."
                className="w-full rounded-xl border border-white/10 bg-black/70 py-2 pl-8.5 pr-3 text-xs text-white placeholder:text-zinc-500 focus:border-white/25 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto rounded-2xl border border-white/8 bg-black/50 p-2.5">
              {selectableSources.map((src) => {
                const selected = effectiveSet.has(src.id);
                const srcColor = getWingStageColor(src.col);
                return (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => toggleMeSource(src.id)}
                    style={
                      selected
                        ? { borderColor: busColor.rim, backgroundColor: busColor.bgTint }
                        : undefined
                    }
                    className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                      selected
                        ? 'text-white'
                        : 'border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.08]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: srcColor.hex }}
                    />
                    <span>{src.name}</span>
                    {selected && <Check className="h-3 w-3 text-white" />}
                  </button>
                );
              })}
            </div>
          </section>

          {/* 2. Quick-Action Step Size */}
          <section className="space-y-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Quick-Action Step Size</h3>
              <p className="text-xs text-zinc-400">
                Step used by More/Less Me &amp; Click buttons
              </p>
            </div>
            <div
              role="radiogroup"
              aria-label="Quick-Action Step Size"
              className="grid grid-cols-3 gap-2 rounded-2xl border border-white/10 bg-black/70 p-1"
            >
              {STEP_OPTIONS.map((step) => {
                const active = prefs.quickStepDb === step;
                return (
                  <button
                    key={step}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onSetQuickStepDb(step)}
                    style={
                      active
                        ? { borderColor: busColor.rim, backgroundColor: busColor.bgTint }
                        : undefined
                    }
                    className={`min-h-[42px] rounded-xl border font-mono text-sm font-semibold transition cursor-pointer ${
                      active
                        ? 'text-white'
                        : 'border-transparent text-zinc-400 hover:bg-white/5 hover:text-zinc-200'
                    }`}
                  >
                    ±{step} dB
                  </button>
                );
              })}
            </div>
          </section>

          {/* 3. Voice Dictation */}
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-white/8 bg-white/[0.03] px-4 py-3.5">
            <div>
              <h3 className="text-sm font-semibold text-white">Auto-send after dictation</h3>
              <p className="text-xs text-zinc-400">
                Off by default so you can check dictated text before sending
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.autoSendDictation}
              aria-label="Auto-send after dictation"
              onClick={() => onSetAutoSendDictation(!prefs.autoSendDictation)}
              className={`relative h-7 w-12 shrink-0 rounded-full transition cursor-pointer ${
                prefs.autoSendDictation ? 'bg-emerald-500' : 'bg-zinc-700'
              }`}
            >
              <span
                className={`block h-5.5 w-5.5 translate-y-[3px] rounded-full bg-white shadow transition-transform ${
                  prefs.autoSendDictation ? 'translate-x-[23px]' : 'translate-x-[3px]'
                }`}
              />
            </button>
          </section>

          {/* 4. Connection & Sync */}
          <section className="space-y-3 rounded-2xl border border-white/8 bg-white/[0.03] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: dotColor, boxShadow: `0 0 8px ${dotColor}` }}
                />
                <div>
                  <h3 className="text-sm font-semibold text-white">Connection &amp; Sync</h3>
                  <p className="text-xs text-zinc-400">
                    {isDemoMode
                      ? 'Demo Mode · Local simulation'
                      : connectionStatus === 'connected'
                        ? `Monitor Console connected${latencyMs !== null ? ` · ${latencyMs} ms` : ''}`
                        : connectionStatus === 'reconnecting'
                          ? 'Reconnecting to Bridge Host...'
                          : 'Offline — Bridge Host unreachable'}
                  </p>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-white/8 pt-3">
              <div>
                <div className="text-sm font-medium text-zinc-100">Demo Mode</div>
                <div className="text-xs text-zinc-400">
                  Play offline with simulated 16 buses, 48 channels &amp; meters
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={isDemoMode}
                aria-label="Demo Mode"
                onClick={() => onSetDemoMode(!isDemoMode)}
                className={`relative h-7 w-12 shrink-0 rounded-full transition cursor-pointer ${
                  isDemoMode ? 'bg-amber-500' : 'bg-zinc-700'
                }`}
              >
                <span
                  className={`block h-5.5 w-5.5 translate-y-[3px] rounded-full bg-white shadow transition-transform ${
                    isDemoMode ? 'translate-x-[23px]' : 'translate-x-[3px]'
                  }`}
                />
              </button>
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={onRefreshLabels}
                className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-3 py-2 text-xs font-semibold text-white hover:bg-white/12 active:scale-[0.98] transition cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh Console Labels</span>
              </button>
              <button
                type="button"
                onClick={onReconnect}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-3.5 py-2 text-xs font-semibold text-zinc-200 hover:bg-white/12 active:scale-[0.98] transition cursor-pointer"
              >
                <span>Reconnect</span>
              </button>
            </div>
          </section>

          {/* 5. Hide unused/unlabeled channels */}
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-white/8 bg-white/[0.03] px-4 py-3.5">
            <div>
              <h3 className="text-sm font-semibold text-white">Hide unused/unlabeled channels</h3>
              <p className="text-xs text-zinc-400">
                Filter out empty strips from the 48-channel Live Fader Mixer
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.hideUnusedChannels}
              aria-label="Hide unused/unlabeled channels"
              onClick={() => onSetHideUnusedChannels(!prefs.hideUnusedChannels)}
              className={`relative h-7 w-12 shrink-0 rounded-full transition cursor-pointer ${
                prefs.hideUnusedChannels ? 'bg-emerald-500' : 'bg-zinc-700'
              }`}
            >
              <span
                className={`block h-5.5 w-5.5 translate-y-[3px] rounded-full bg-white shadow transition-transform ${
                  prefs.hideUnusedChannels ? 'translate-x-[23px]' : 'translate-x-[3px]'
                }`}
              />
            </button>
          </section>

          {/* 6. Clear Chat Screen */}
          <section className="flex items-center justify-between gap-4 rounded-2xl border border-white/8 bg-white/[0.03] px-4 py-3.5">
            <div>
              <h3 className="text-sm font-semibold text-white">Clear Chat Screen</h3>
              <p className="text-xs text-zinc-400">
                Clears local chat bubbles only — console mix levels stay intact
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClearChatScreen();
                setClearedNotice(true);
              }}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl border border-white/15 bg-white/8 px-3.5 py-2 text-xs font-semibold text-zinc-100 hover:bg-white/15 active:scale-95 transition cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{clearedNotice ? 'Cleared' : 'Clear'}</span>
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
