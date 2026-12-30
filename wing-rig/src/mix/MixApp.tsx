import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Mic,
  MicOff,
  SendHorizontal,
  Settings,
  SlidersVertical,
  Sparkles,
  Undo2,
  Zap,
} from 'lucide-react';
import { formatPanLabel } from './customGroups';
import { useMixSession, type MixSessionController } from './useMixSession';
import { formatMixDb, getConnectionDotColor, getWingStageColor } from './wingColors';
import { WingStageIcon } from './components/WingStageIcon';
import { BusDrawer } from './components/BusDrawer';
import { OptionsModal } from './components/OptionsModal';
import { QuickActionsPopup } from './components/QuickActionsPopup';
import { LiveFaderMixer } from './components/LiveFaderMixer';

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionCtor) : null;
}

export function MixApp() {
  const session = useMixSession();
  return <MixAppShell session={session} />;
}

export function MixAppShell({ session }: { session: MixSessionController }) {
  const [view, setView] = useState<'chat' | 'mixer'>('chat');
  const [busDrawerOpen, setBusDrawerOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [quickActionsOpen, setQuickActionsOpen] = useState(false);

  const [draft, setDraft] = useState('');
  const [listening, setListening] = useState(false);
  const [dictationHint, setDictationHint] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const quickActionsAnchorRef = useRef<HTMLDivElement>(null);
  const prevBusIndexRef = useRef(session.activeBusIndex);

  const undoneRollbackIds = useMemo(() => {
    const set = new Set<string>();
    for (const entry of session.history) {
      if (entry.undoneBy) {
        set.add(entry.rollbackId);
      }
      if (entry.revertsRollbackId) {
        set.add(entry.revertsRollbackId);
      }
    }
    return set;
  }, [session.history]);

  // Subscribe to meters only while Live Fader Mixer is visible
  useEffect(() => {
    session.setMetersActive(view === 'mixer');
  }, [view, session.setMetersActive]);

  // Close Quick Actions pop-up and clear dictation hints whenever the active bus changes
  useEffect(() => {
    if (prevBusIndexRef.current !== session.activeBusIndex) {
      prevBusIndexRef.current = session.activeBusIndex;
      setQuickActionsOpen(false);
      setDictationHint(null);
    }
  }, [session.activeBusIndex]);

  // Keep chat scrolled to latest bubble
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [session.messages.length]);

  // Close Quick Actions pop-up on outside pointer down or Escape
  useEffect(() => {
    if (!quickActionsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        quickActionsAnchorRef.current &&
        !quickActionsAnchorRef.current.contains(e.target as Node)
      ) {
        setQuickActionsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQuickActionsOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [quickActionsOpen]);

  // Cleanup Web Speech instance on unmount
  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
    };
  }, []);

  const handleSendSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || session.busy) return;
    setDraft('');
    setDictationHint(null);
    await session.submitChat(text, 'chat');
  };

  const handleMicTap = () => {
    setDictationHint(null);
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
      setListening(false);
      return;
    }

    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) {
      // Rely gracefully on the phone keyboard's native speech-to-text dictation
      inputRef.current?.focus();
      setDictationHint('Use your phone keyboard mic to dictate, or type your request.');
      return;
    }

    try {
      const rec = new SpeechCtor();
      rec.lang = 'en-US';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = (ev) => {
        const transcript = ev.results?.[0]?.[0]?.transcript?.trim() ?? '';
        if (transcript) {
          if (session.prefs.autoSendDictation) {
            setDraft('');
            void session.submitChat(transcript, 'chat');
          } else {
            setDraft((prev) => (prev ? `${prev} ${transcript}` : transcript));
            inputRef.current?.focus();
          }
        }
      };
      rec.onerror = () => {
        setListening(false);
        inputRef.current?.focus();
        setDictationHint('Voice capture unavailable — use your keyboard mic or type.');
      };
      rec.onend = () => {
        setListening(false);
      };
      recognitionRef.current = rec;
      setListening(true);
      rec.start();
    } catch {
      setListening(false);
      inputRef.current?.focus();
      setDictationHint('Use your phone keyboard mic to dictate, or type your request.');
    }
  };

  const busColor = getWingStageColor(session.activeBus.col);
  const statusDotColor = getConnectionDotColor(session.connectionStatus);

  return (
    <div className="min-h-[100dvh] bg-black text-white">
      {/* iOS 26+ installed-app top-edge blur suppressor (paints nothing; see mix.css) */}
      <div className="mix-ios-edge-strip" aria-hidden="true" data-testid="mix-ios-edge-strip" />
      {view === 'mixer' ? (
        <LiveFaderMixer
          bus={session.activeBus}
          sources={session.catalog.sources}
          snapshot={session.snapshot}
          metersBySourceId={session.metersBySourceId}
          postFaderMetersBySourceId={session.postFaderMetersBySourceId}
          connectionStatus={session.connectionStatus}
          effectiveMeSourceIds={session.effectiveMeSourceIds}
          hideUnusedChannels={session.prefs.hideUnusedChannels}
          customGroups={session.customGroups}
          onReturnToChat={() => setView('chat')}
          onOpenBusPicker={() => setBusDrawerOpen(true)}
          onDragFader={session.dragFader}
          onCommitFader={session.commitFader}
          onToggleSendOn={session.toggleSendOn}
          onDragSendPan={session.dragSendPan}
          onCommitSendPan={session.commitSendPan}
          onSetSendMode={session.setSendMode}
          onDragMultipleFaders={session.dragMultipleFaders}
          onCommitMultipleFaders={session.commitMultipleFaders}
          onSetMultipleSendOn={session.setMultipleSendOn}
          onSaveCustomGroup={session.saveCustomGroup}
          onDeleteCustomGroup={session.deleteCustomGroup}
          onDragMaster={session.dragMaster}
          onCommitMaster={session.commitMaster}
        />
      ) : (
        <div className="mx-auto flex h-[100dvh] w-full max-w-2xl flex-col bg-black">
          {/* Chat View Top Bar */}
          <header className="relative flex shrink-0 items-center justify-between pt-[calc(0.75rem+env(safe-area-inset-top))] pb-2.5 pl-[calc(0.875rem+env(safe-area-inset-left))] pr-[calc(0.875rem+env(safe-area-inset-right))]">
            {/* Top-left: plain gear icon -> Options modal directly */}
            <button
              type="button"
              aria-label="Open Options"
              title="Options"
              onClick={() => {
                setQuickActionsOpen(false);
                setOptionsOpen(true);
              }}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 backdrop-blur-md hover:bg-white/12 active:scale-95 transition cursor-pointer"
            >
              <Settings className="h-5 w-5" />
            </button>

            {/* Top-center: active bus icon tinted in bus col ABOVE tappable Bus 1–16 picker pill */}
            <div className="flex flex-col items-center gap-1.5 min-w-0 px-2">
              <div
                aria-hidden="true"
                className="flex h-8 w-8 items-center justify-center rounded-full"
                style={{ backgroundColor: busColor.bgTint }}
              >
                <WingStageIcon
                  icon={session.activeBus.icon}
                  label={session.activeBus.name}
                  color={busColor.hex}
                  className="h-4.5 w-4.5"
                />
              </div>
              <button
                type="button"
                aria-label="Select Your Mix"
                aria-haspopup="dialog"
                aria-expanded={busDrawerOpen}
                onClick={() => {
                  setQuickActionsOpen(false);
                  setBusDrawerOpen(true);
                }}
                style={{ borderColor: busColor.rim }}
                className="inline-flex max-w-[230px] sm:max-w-[300px] items-center gap-2 rounded-full border bg-white/[0.05] px-3.5 py-1.5 text-sm font-medium text-white backdrop-blur-md hover:bg-white/10 active:scale-[0.98] transition cursor-pointer"
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: statusDotColor,
                    boxShadow: `0 0 6px ${statusDotColor}`,
                  }}
                />
                <span className="truncate">
                  {session.activeBus.name}
                  <span className="text-zinc-400"> · Bus {session.activeBus.busIndex}</span>
                </span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              </button>
            </div>

            {/* Top-right: circular Faders / Mixer icon button (three vertical sliders) */}
            <button
              type="button"
              aria-label="Open Live Fader Mixer"
              title="Live Fader Mixer"
              onClick={() => {
                setQuickActionsOpen(false);
                setView('mixer');
              }}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 backdrop-blur-md hover:bg-white/12 active:scale-95 transition cursor-pointer"
            >
              <SlidersVertical className="h-5 w-5" />
            </button>
          </header>

          {/* Non-intrusive Demo Mode banner whenever running offline / auto-fallback */}
          {session.isDemoMode && (
            <div
              role="status"
              className="ml-[calc(0.875rem+env(safe-area-inset-left))] mr-[calc(0.875rem+env(safe-area-inset-right))] mb-2 flex items-center justify-between gap-2 rounded-2xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                />
                <span className="truncate">
                  {session.demoReason ?? 'Demo Mode — not connected to a console'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setOptionsOpen(true)}
                className="shrink-0 text-[11px] font-semibold text-amber-300 underline decoration-amber-400/50 underline-offset-2 hover:text-amber-100 cursor-pointer"
              >
                Options
              </button>
            </div>
          )}

          {/* Scrollable Chat Log */}
          <main className="flex-1 overflow-y-auto py-2 pl-[calc(0.875rem+env(safe-area-inset-left))] pr-[calc(0.875rem+env(safe-area-inset-right))] space-y-3">
            {session.messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center px-6 py-12">
                <WingStageIcon
                  icon={session.activeBus.icon}
                  label={session.activeBus.name}
                  color={busColor.hex}
                  className="h-8 w-8 opacity-80"
                />
                <p className="text-sm font-medium text-zinc-300">
                  {session.activeBus.name} · Bus {session.activeBus.busIndex}
                </p>
                <p className="text-xs text-zinc-500 max-w-xs">
                  Ask for a mix change below — e.g. &ldquo;a little more piano&rdquo;,
                  &ldquo;less bass&rdquo;, or &ldquo;more guitar&rdquo;.
                </p>
              </div>
            ) : (
              session.messages.map((msg) => {
                if (msg.role === 'system') {
                  return (
                    <div key={msg.id} className="flex justify-center py-1">
                      <span className="rounded-full border border-white/8 bg-white/[0.03] px-3.5 py-1.5 text-center text-xs text-zinc-400">
                        {msg.text}
                      </span>
                    </div>
                  );
                }

                if (msg.role === 'musician') {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div
                        style={{
                          backgroundColor: busColor.bgTint,
                          borderColor: busColor.rim,
                        }}
                        className="max-w-[82%] rounded-2xl rounded-br-md border px-4 py-2.5 text-[15px] text-white"
                      >
                        {msg.text}
                      </div>
                    </div>
                  );
                }

                const hasInlineUndo = Boolean(
                  msg.rollbackId && (msg.canUndo || (msg.changes && msg.changes.length > 0)),
                );
                const isUndone = Boolean(
                  msg.undone || (msg.rollbackId && undoneRollbackIds.has(msg.rollbackId)),
                );

                return (
                  <div key={msg.id} className="flex justify-start">
                    <div
                      className={`max-w-[88%] rounded-2xl rounded-bl-md border px-4 py-3 text-sm ${
                        msg.error
                          ? 'border-rose-500/30 bg-rose-950/35 text-rose-100'
                          : 'border-white/10 bg-[#0f0f14] text-zinc-100'
                      }`}
                    >
                      {msg.simulated && (
                        <div className="mb-1.5 inline-flex items-center gap-1 rounded-full border border-amber-400/25 bg-amber-500/12 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                          <Sparkles className="h-2.5 w-2.5" />
                          <span>Simulated AI Fallback</span>
                        </div>
                      )}

                      <p className="font-medium leading-snug">{msg.text}</p>

                      {/* Channel-colored confirmation lines */}
                      {msg.changes && msg.changes.length > 0 && (
                        <ul className="mt-2 space-y-1.5">
                          {msg.changes.map((ch, idx) => {
                            const chColor = getWingStageColor(ch.col);
                            return (
                              <li
                                key={`${msg.id}-${ch.path}-${idx}`}
                                className="flex items-center justify-between gap-3 text-[13px]"
                              >
                                <span className="flex items-center gap-2 min-w-0 text-zinc-200">
                                  <span
                                    aria-hidden="true"
                                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: chColor.hex }}
                                  />
                                  <span className="truncate font-medium">{ch.sourceName}</span>
                                </span>
                                <span className="shrink-0 font-mono text-xs text-zinc-400">
                                  {ch.param === 'lvl' ? (
                                    <>
                                      {formatMixDb(ch.before as number)}{' '}
                                      <span className="text-zinc-600">→</span>{' '}
                                      <span className="font-semibold text-white">
                                        {formatMixDb(ch.after as number)}
                                      </span>
                                    </>
                                  ) : ch.param === 'pan' ? (
                                    <>
                                      {formatPanLabel(ch.before as number)}{' '}
                                      <span className="text-zinc-600">→</span>{' '}
                                      <span className="font-semibold text-white">
                                        {formatPanLabel(ch.after as number)}
                                      </span>
                                    </>
                                  ) : ch.param === 'mode' ? (
                                    <>
                                      {ch.before === 'POST' ? 'POST' : 'TAP'}{' '}
                                      <span className="text-zinc-600">→</span>{' '}
                                      <span className="font-semibold text-white">
                                        {ch.after === 'POST' ? 'POST' : 'TAP'}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      {ch.before ? 'ON' : 'OFF'}{' '}
                                      <span className="text-zinc-600">→</span>{' '}
                                      <span className="font-semibold text-white">
                                        {ch.after ? 'ON' : 'OFF'}
                                      </span>
                                    </>
                                  )}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {/* Safety / fallback notes */}
                      {msg.notes && msg.notes.length > 0 && (
                        <div className="mt-2 space-y-0.5 text-[11px] text-zinc-400">
                          {msg.notes.map((n, i) => (
                            <p key={i}>{n}</p>
                          ))}
                        </div>
                      )}

                      {/* Inline per-bubble Undo for mix-changing console replies */}
                      {hasInlineUndo && (
                        <div className="mt-2.5 flex items-center justify-end border-t border-white/8 pt-2">
                          <button
                            type="button"
                            disabled={isUndone || session.busy}
                            data-rollback-id={msg.rollbackId}
                            onClick={() => {
                              if (!isUndone && msg.rollbackId) {
                                void session.undoEntry(msg.rollbackId);
                              }
                            }}
                            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition ${
                              isUndone
                                ? 'border-white/8 bg-white/[0.03] text-zinc-500 cursor-default'
                                : 'border-white/15 bg-white/10 text-white hover:bg-white/20 active:scale-95 disabled:opacity-40 cursor-pointer'
                            }`}
                          >
                            <Undo2 className="h-3.5 w-3.5" />
                            <span>{isUndone ? 'Undone' : 'Undo'}</span>
                          </button>
                        </div>
                      )}

                      {/* Inline ambiguity clarification chips */}
                      {msg.clarification && (
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          {msg.clarification.options.map((opt) => (
                            <button
                              key={opt.label}
                              type="button"
                              disabled={msg.clarification?.resolved || session.busy}
                              onClick={() =>
                                void session.selectClarificationOption(
                                  msg.id,
                                  opt.resolvedPrompt,
                                  opt.label,
                                )
                              }
                              className="min-h-[38px] rounded-full border border-white/15 bg-white/8 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-white/16 active:scale-95 disabled:opacity-40 transition cursor-pointer"
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={chatEndRef} />
          </main>

          {/* Bottom composer + Quick Actions button & floating 2×2 pop-up */}
          <footer className="relative shrink-0 pl-[calc(0.875rem+env(safe-area-inset-left))] pr-[calc(0.875rem+env(safe-area-inset-right))] pb-[max(env(safe-area-inset-bottom),14px)] pt-2">
            {dictationHint && (
              <div className="mb-2 px-2 text-center text-[11px] text-zinc-400">
                {dictationHint}
              </div>
            )}

            <div className="flex items-center gap-2">
              <form
                onSubmit={(e) => void handleSendSubmit(e)}
                className="flex flex-1 items-center gap-1.5 rounded-full border border-white/12 bg-[#111116]/95 pl-4 pr-1.5 py-1.5 backdrop-blur-md focus-within:border-white/25"
              >
                <input
                  ref={inputRef}
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Ask for a mix change..."
                  aria-label="Ask for a mix change"
                  autoComplete="off"
                  enterKeyHint="send"
                  className="min-w-0 flex-1 bg-transparent py-2 text-[15px] text-white placeholder:text-zinc-500 focus:outline-none"
                />

                <button
                  type="button"
                  aria-label={listening ? 'Stop voice dictation' : 'Voice dictation'}
                  title="Dictate mix request"
                  onClick={handleMicTap}
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition active:scale-95 cursor-pointer ${
                    listening
                      ? 'bg-rose-500/25 text-rose-300 ring-1 ring-rose-400/60 animate-pulse'
                      : 'text-zinc-400 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {listening ? <MicOff className="h-4.5 w-4.5" /> : <Mic className="h-4.5 w-4.5" />}
                </button>

                {draft.trim().length > 0 && (
                  <button
                    type="submit"
                    disabled={session.busy}
                    aria-label="Send mix request"
                    style={{ backgroundColor: busColor.hex }}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-black transition hover:brightness-110 active:scale-95 disabled:opacity-40 cursor-pointer"
                  >
                    <SendHorizontal className="h-4.5 w-4.5" />
                  </button>
                )}
              </form>

              {/* Bottom-right circular Quick Actions toggle button (ring tinted in active bus col) */}
              <div ref={quickActionsAnchorRef} className="relative shrink-0">
                {quickActionsOpen && (
                  <div className="absolute right-0 bottom-16 z-40">
                    <QuickActionsPopup
                      open={quickActionsOpen}
                      bus={session.activeBus}
                      stepDb={session.prefs.quickStepDb}
                      busy={session.busy}
                      onTrigger={session.triggerQuickAction}
                      onClose={() => setQuickActionsOpen(false)}
                    />
                  </div>
                )}

                <button
                  type="button"
                  aria-label="Toggle Quick Actions"
                  aria-expanded={quickActionsOpen}
                  title={`Quick Actions · Bus ${session.activeBus.busIndex}`}
                  onClick={() => setQuickActionsOpen((o) => !o)}
                  style={{
                    borderColor: busColor.hex,
                    boxShadow: quickActionsOpen
                      ? `0 0 18px ${busColor.glow}`
                      : `0 0 10px ${busColor.glow}`,
                  }}
                  className="flex h-[52px] w-[52px] items-center justify-center rounded-full border-2 bg-[#111116] text-white transition hover:bg-[#191922] active:scale-95 cursor-pointer"
                >
                  <Zap
                    className="h-5 w-5"
                    style={{ color: quickActionsOpen ? busColor.hex : '#ffffff' }}
                  />
                </button>
              </div>
            </div>
          </footer>
        </div>
      )}

      {/* Bus 1–16 picker bottom sheet (opened from top-center bus pill) */}
      <BusDrawer
        open={busDrawerOpen}
        buses={session.catalog.buses}
        activeBusIndex={session.activeBusIndex}
        connectionStatus={session.connectionStatus}
        onSelectBus={session.selectBus}
        onClose={() => setBusDrawerOpen(false)}
      />

      {/* Options modal (opened directly from top-left gear button or Demo Mode banner) */}
      <OptionsModal
        open={optionsOpen}
        bus={session.activeBus}
        sources={session.catalog.sources}
        prefs={session.prefs}
        inferredMeSourceIds={session.inferredMeSourceIds}
        effectiveMeSourceIds={session.effectiveMeSourceIds}
        isDemoMode={session.isDemoMode}
        connectionStatus={session.connectionStatus}
        latencyMs={session.latencyMs}
        onSetMeMappingOverride={session.setMeMappingOverride}
        onSetQuickStepDb={session.setQuickStepDb}
        onSetAutoSendDictation={session.setAutoSendDictation}
        onSetHideUnusedChannels={session.setHideUnusedChannels}
        onSetDemoMode={session.setDemoMode}
        onClearChatScreen={session.clearChatScreen}
        onRefreshLabels={session.refreshLabels}
        onReconnect={session.reconnect}
        onClose={() => setOptionsOpen(false)}
      />
    </div>
  );
}
