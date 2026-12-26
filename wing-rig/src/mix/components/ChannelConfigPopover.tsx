import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { applyMagneticPanDetent, formatPanLabel } from '../customGroups';
import { MIX_PAN_MAX, MIX_PAN_MIN, clampMusicianPan } from '../sandbox';
import type { MixSendMode, MixSendState, MixSourceInfo } from '../types';
import { getWingStageColor } from '../wingColors';

export interface ChannelConfigAnchor {
  left: number;
  top: number;
  width: number;
  bottom: number;
}

export interface ChannelConfigPopoverProps {
  source: MixSourceInfo;
  send: MixSendState;
  anchor?: ChannelConfigAnchor | null;
  onDragPan: (source: MixSourceInfo, pan: number) => void;
  onCommitPan: (source: MixSourceInfo, pan: number) => Promise<void>;
  onChangeMode: (source: MixSourceInfo, mode: MixSendMode) => Promise<void>;
  onClose: () => void;
}

/**
 * Computes clamped popover top/left coordinates so the dark-glass card stays cleanly
 * within viewport bounds across both portrait (393x852) and landscape (852x393).
 */
export function computePopoverPosition(
  anchor: ChannelConfigAnchor | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
  cardWidth = 280,
  cardHeight = 228,
): { left: number; top: number } {
  const pad = 12;
  const maxLeft = Math.max(pad, viewportWidth - cardWidth - pad);
  const maxTop = Math.max(pad, viewportHeight - cardHeight - pad);

  if (!anchor) {
    return {
      left: Math.round(Math.max(pad, (viewportWidth - cardWidth) / 2)),
      top: Math.round(Math.max(pad, Math.min(maxTop, viewportHeight * 0.24))),
    };
  }

  const centeredLeft = anchor.left + anchor.width / 2 - cardWidth / 2;
  const left = Math.round(Math.max(pad, Math.min(maxLeft, centeredLeft)));

  const belowTop = anchor.bottom + 8;
  const top =
    belowTop + cardHeight <= viewportHeight - pad
      ? Math.round(belowTop)
      : Math.round(Math.max(pad, Math.min(maxTop, anchor.top - cardHeight - 8)));

  return { left, top };
}

/**
 * WING-Q–style Channel Configuration Popover.
 * Opens on tapping a channel's Pan / TAP-POST control region.
 * Features:
 *   - Full-width Stereo Pan slider (L100 – C – R100) with magnetic ±5 center detent
 *     and plain "C" label (NO Center button, NO "Snaps to Center" copy)
 *   - Segmented Send Mode selector: Tap Point (PRE) vs Post-Fader (POST)
 */
export function ChannelConfigPopover({
  source,
  send,
  anchor,
  onDragPan,
  onCommitPan,
  onChangeMode,
  onClose,
}: ChannelConfigPopoverProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<{ pointerId: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const color = getWingStageColor(source.col);
  const pan = clampMusicianPan(send.pan);
  const panPct = ((pan - MIX_PAN_MIN) / (MIX_PAN_MAX - MIX_PAN_MIN)) * 100;
  const fillLeftPct = Math.min(50, panPct);
  const fillWidthPct = Math.abs(panPct - 50);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onOutsidePointer = (e: PointerEvent | MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      // Ignore clicks directly on the trigger button of the active strip (handled by toggle)
      if (
        target instanceof Element &&
        target.closest(`[data-channel-config-trigger="${source.id}"]`)
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onOutsidePointer);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onOutsidePointer);
    };
  }, [onClose, source.id]);

  const computePanFromClientX = (clientX: number): number => {
    const el = sliderRef.current;
    if (!el) return pan;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return pan;
    const rel = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const rawPan = MIX_PAN_MIN + rel * (MIX_PAN_MAX - MIX_PAN_MIN);
    return applyMagneticPanDetent(rawPan);
  };

  const handleSliderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = { pointerId: e.pointerId };
    setIsDragging(true);
    const nextPan = computePanFromClientX(e.clientX);
    onDragPan(source, nextPan);
  };

  const handleSliderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const nextPan = computePanFromClientX(e.clientX);
    onDragPan(source, nextPan);
  };

  const finishSliderDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    draggingRef.current = null;
    setIsDragging(false);
    const nextPan = computePanFromClientX(e.clientX);
    void onCommitPan(source, nextPan);
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let nextPan: number | null = null;
    if (e.key === 'ArrowLeft') nextPan = clampMusicianPan(pan - 5);
    else if (e.key === 'ArrowRight') nextPan = clampMusicianPan(pan + 5);
    else if (e.key === 'Home') nextPan = MIX_PAN_MIN;
    else if (e.key === 'End') nextPan = MIX_PAN_MAX;
    else if (e.key === '0') nextPan = 0;
    else return;

    e.preventDefault();
    const snapped = Math.abs(nextPan) <= 2 ? 0 : nextPan;
    onDragPan(source, snapped);
    void onCommitPan(source, snapped);
  };

  const vw = typeof window !== 'undefined' ? window.innerWidth : 393;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 852;
  const cardWidth = Math.min(286, vw - 24);
  const pos = computePopoverPosition(anchor, vw, vh, cardWidth, 232);

  const channelCode = source.kind === 'aux' ? `AUX ${source.index}` : `CH ${source.index}`;

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`${source.name} channel configuration`}
      data-testid="channel-config-popover"
      data-source-id={source.id}
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        width: `${cardWidth}px`,
        borderColor: color.rim,
        boxShadow: `0 18px 48px rgba(0,0,0,0.85), 0 0 0 1px rgba(255,255,255,0.06)`,
      }}
      className="fixed z-50 rounded-2xl border bg-[#0c0c11]/95 p-3.5 text-white backdrop-blur-xl select-none"
    >
      {/* Header: color dot + name + channel number + close X */}
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/10">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: color.hex, boxShadow: `0 0 8px ${color.glow}` }}
          />
          <span className="truncate text-sm font-semibold text-white">{source.name}</span>
          <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-400">
            {channelCode}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close channel configuration"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* STEREO PAN section */}
      <div className="mt-3">
        <div className="flex items-center justify-between">
          <span className="font-mono text-[10px] font-bold tracking-widest text-zinc-400 uppercase">
            STEREO PAN
          </span>
          <span
            data-testid="popover-pan-value"
            className="font-mono text-xs font-bold text-white"
          >
            {formatPanLabel(pan)}
          </span>
        </div>

        {/* Full-width slider with crisp center detent notch */}
        <div
          ref={sliderRef}
          role="slider"
          tabIndex={0}
          data-testid="popover-pan-slider"
          aria-label={`${source.name} stereo pan`}
          aria-valuemin={MIX_PAN_MIN}
          aria-valuemax={MIX_PAN_MAX}
          aria-valuenow={pan}
          aria-valuetext={formatPanLabel(pan)}
          onPointerDown={handleSliderPointerDown}
          onPointerMove={handleSliderPointerMove}
          onPointerUp={finishSliderDrag}
          onPointerCancel={finishSliderDrag}
          onKeyDown={handleSliderKeyDown}
          style={{ touchAction: 'none' }}
          className="relative mt-2.5 flex h-8 w-full cursor-ew-resize items-center focus:outline-none focus-visible:ring-1 focus-visible:ring-white/40 rounded-lg"
        >
          {/* Track */}
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-[#1c1c22] ring-1 ring-white/10">
            {/* Colored fill from center */}
            {fillWidthPct > 0 && (
              <div
                aria-hidden="true"
                className="absolute inset-y-0 rounded-full"
                style={{
                  left: `${fillLeftPct}%`,
                  width: `${fillWidthPct}%`,
                  backgroundColor: color.hex,
                  opacity: 0.9,
                }}
              />
            )}
          </div>

          {/* Crisp center detent tick/notch */}
          <span
            aria-hidden="true"
            data-testid="popover-pan-detent"
            className="pointer-events-none absolute left-1/2 top-1/2 h-4 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/55"
          />

          {/* Thumb */}
          <span
            aria-hidden="true"
            style={{
              left: `${panPct}%`,
              borderColor: isDragging || pan === 0 ? '#ffffff' : color.hex,
              boxShadow: isDragging
                ? `0 0 12px ${color.glow}, 0 2px 8px rgba(0,0,0,0.8)`
                : '0 2px 8px rgba(0,0,0,0.75)',
            }}
            className="pointer-events-none absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-zinc-100"
          />
        </div>

        {/* Scale labels: L100 — C — R100 (NO Center button, plain "C" only) */}
        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-zinc-500">
          <span>L100</span>
          <span className={pan === 0 ? 'font-bold text-zinc-200' : ''}>C</span>
          <span>R100</span>
        </div>
      </div>

      {/* SEND MODE section */}
      <div className="mt-3.5 pt-3 border-t border-white/8">
        <span className="font-mono text-[10px] font-bold tracking-widest text-zinc-400 uppercase">
          SEND MODE
        </span>
        <div
          role="radiogroup"
          aria-label="Send Mode"
          className="mt-2 grid grid-cols-2 gap-1.5 rounded-xl border border-white/10 bg-[#07070a] p-1"
        >
          <button
            type="button"
            role="radio"
            aria-checked={send.mode === 'PRE'}
            data-testid="popover-mode-pre"
            onClick={() => void onChangeMode(source, 'PRE')}
            style={
              send.mode === 'PRE'
                ? {
                    borderColor: 'rgba(34,211,238,0.45)',
                    backgroundColor: 'rgba(8,51,68,0.65)',
                  }
                : undefined
            }
            className={`flex flex-col items-start rounded-lg border px-2.5 py-2 text-left transition cursor-pointer ${
              send.mode === 'PRE'
                ? 'text-[#67e8f9]'
                : 'border-transparent text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
            }`}
          >
            <span className="text-xs font-bold leading-tight">Tap Point</span>
            <span className="mt-0.5 text-[10px] leading-tight text-zinc-400">
              Independent of Main Mix
            </span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={send.mode === 'POST'}
            data-testid="popover-mode-post"
            onClick={() => void onChangeMode(source, 'POST')}
            style={
              send.mode === 'POST'
                ? {
                    borderColor: 'rgba(245,158,11,0.50)',
                    backgroundColor: 'rgba(69,42,6,0.65)',
                  }
                : undefined
            }
            className={`flex flex-col items-start rounded-lg border px-2.5 py-2 text-left transition cursor-pointer ${
              send.mode === 'POST'
                ? 'text-[#fcd34d]'
                : 'border-transparent text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
            }`}
          >
            <span className="text-xs font-bold leading-tight">Post-Fader</span>
            <span className="mt-0.5 text-[10px] leading-tight text-zinc-400">
              Follows Main Mix
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
