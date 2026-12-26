import { useRef } from 'react';
import { computeGroupMetrics } from '../customGroups';
import { MIX_INFINITY_DB } from '../sandbox';
import type { MixCustomGroup, MixSendState, MixSourceInfo } from '../types';
import { getWingStageColor } from '../wingColors';
import { sendDbToFaderPosition } from './faderMath';

export interface MixMinimapDockProps {
  mode: 'all' | 'groups';
  sources: MixSourceInfo[];
  sends: Record<string, MixSendState>;
  groups: MixCustomGroup[];
  masterDb: number;
  meSet: ReadonlySet<string>;
  /** 0..1 normalized horizontal scroll progress */
  scrollRatio: number;
  /** 0..1 fraction of total rail width visible in viewport */
  visibleFraction: number;
  /** 1-based visible range for caption in All view */
  visibleRange: { start: number; end: number; totalSources: number };
  onScrub: (nextScrollRatio: number) => void;
}

/**
 * Converts a pointer X coordinate inside the minimap into a normalized scroll ratio (0..1)
 * such that the viewport lens centers cleanly on the pointer and clamps to [0, 1].
 */
export function computeMinimapScrollRatio(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  visibleFraction: number,
): number {
  if (rectWidth <= 0) return 0;
  const clampedLens = Math.max(0.08, Math.min(1, visibleFraction));
  const maxLensLeft = 1 - clampedLens;
  if (maxLensLeft <= 0.0001) return 0;

  const relX = (clientX - rectLeft) / rectWidth;
  const desiredLensLeft = relX - clampedLens / 2;
  return Math.max(0, Math.min(1, desiredLensLeft / maxLensLeft));
}

function levelDbToBarHeightPct(levelDb: number): number {
  const pos = sendDbToFaderPosition(levelDb);
  return Math.round(12 + pos * 76);
}

/**
 * VS Code–style pinned bottom minimap scrollbar dock.
 * Consistent height across All and Groups views so fader height never jumps.
 * Dragging or tapping anywhere immediately scrubs the locked horizontal fader rail.
 */
export function MixMinimapDock({
  mode,
  sources,
  sends,
  groups,
  masterDb,
  meSet,
  scrollRatio,
  visibleFraction,
  visibleRange,
  onScrub,
}: MixMinimapDockProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<number | null>(null);

  const clampedLens = Math.max(0.08, Math.min(1, visibleFraction));
  const clampedScroll = Math.max(0, Math.min(1, scrollRatio));
  const lensLeftPct = clampedScroll * (1 - clampedLens) * 100;
  const lensWidthPct = clampedLens * 100;
  const rightScrimLeftPct = Math.min(100, lensLeftPct + lensWidthPct);

  const scrubFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nextRatio = computeMinimapScrollRatio(clientX, rect.left, rect.width, clampedLens);
    onScrub(nextRatio);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = e.pointerId;
    scrubFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== e.pointerId) return;
    e.preventDefault();
    scrubFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== e.pointerId) return;
    draggingRef.current = null;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowRight') delta = 0.08;
    else if (e.key === 'ArrowLeft') delta = -0.08;
    else if (e.key === 'Home') {
      e.preventDefault();
      onScrub(0);
      return;
    } else if (e.key === 'End') {
      e.preventDefault();
      onScrub(1);
      return;
    } else {
      return;
    }
    e.preventDefault();
    onScrub(Math.max(0, Math.min(1, clampedScroll + delta)));
  };

  const chSources = sources.filter((s) => s.kind === 'ch');
  const auxSources = sources.filter((s) => s.kind === 'aux');
  const masterBarHeight = levelDbToBarHeightPct(masterDb);

  const leftCaption =
    mode === 'all'
      ? `Ch ${visibleRange.start}–${visibleRange.end} of ${visibleRange.totalSources} + Master`
      : `${groups.length} ${groups.length === 1 ? 'Group' : 'Groups'} + Master`;

  const rightCaption =
    mode === 'all'
      ? '↔ Swipe or minimap · Grab cap to adjust'
      : '↔ Swipe or minimap · Tap header to edit';

  return (
    <div
      data-testid="mix-minimap-dock"
      className="mix-minimap-dock shrink-0 border-t border-white/8 bg-[#050507]/95 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] pl-[calc(10px+env(safe-area-inset-left))] pr-[calc(10px+env(safe-area-inset-right))]"
    >
      {/* Minimap interactive scrub bar (fixed 46px height) */}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        data-testid="mix-minimap-track"
        aria-label="Mixer horizontal minimap scrollbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampedScroll * 100)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={handleKeyDown}
        style={{
          height: '46px',
          borderRadius: '12px',
          background: 'linear-gradient(to bottom, #0d0d12, #08080b)',
          border: '1px solid rgba(255,255,255,0.09)',
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.04)',
          touchAction: 'none',
        }}
        className="relative flex w-full cursor-grab items-stretch overflow-hidden px-1.5 py-1.5 select-none active:cursor-grabbing focus:outline-none focus-visible:ring-1 focus-visible:ring-white/40"
      >
        {mode === 'all' ? (
          <div
            data-testid="minimap-bars-all"
            className="flex h-full w-full items-end gap-[2px]"
          >
            {/* 40 Channel bars */}
            {chSources.map((src) => {
              const send = sends[src.id];
              const color = getWingStageColor(src.col);
              const isMe = meSet.has(src.id);
              const isDimmed = src.isUnused || !send?.on;
              const barH = levelDbToBarHeightPct(send?.levelDb ?? MIX_INFINITY_DB);
              return (
                <div
                  key={src.id}
                  data-minimap-source={src.id}
                  className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
                >
                  {isMe && (
                    <span
                      data-testid="minimap-me-dot"
                      aria-hidden="true"
                      className="absolute top-0 h-[4.5px] w-[4.5px] rounded-full"
                      style={{
                        backgroundColor: '#ec4899',
                        boxShadow: '0 0 5px rgba(236,72,153,0.85)',
                      }}
                    />
                  )}
                  <span
                    className="w-full rounded-[2px] transition-[height] duration-75"
                    style={{
                      height: `${barH}%`,
                      maxHeight: isMe ? 'calc(100% - 7px)' : '100%',
                      backgroundColor: color.hex,
                      opacity: isDimmed ? 0.22 : 0.9,
                    }}
                  />
                </div>
              );
            })}

            {/* Thin 1px divider between Channels and Auxes */}
            {chSources.length > 0 && auxSources.length > 0 && (
              <span
                aria-hidden="true"
                data-testid="minimap-divider-aux"
                className="mx-[2px] h-full w-px shrink-0"
                style={{ backgroundColor: 'rgba(255,255,255,0.22)' }}
              />
            )}

            {/* 8 Aux bars */}
            {auxSources.map((src) => {
              const send = sends[src.id];
              const color = getWingStageColor(src.col);
              const isMe = meSet.has(src.id);
              const isDimmed = src.isUnused || !send?.on;
              const barH = levelDbToBarHeightPct(send?.levelDb ?? MIX_INFINITY_DB);
              return (
                <div
                  key={src.id}
                  data-minimap-source={src.id}
                  className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
                >
                  {isMe && (
                    <span
                      data-testid="minimap-me-dot"
                      aria-hidden="true"
                      className="absolute top-0 h-[4.5px] w-[4.5px] rounded-full"
                      style={{
                        backgroundColor: '#ec4899',
                        boxShadow: '0 0 5px rgba(236,72,153,0.85)',
                      }}
                    />
                  )}
                  <span
                    className="w-full rounded-[2px] transition-[height] duration-75"
                    style={{
                      height: `${barH}%`,
                      maxHeight: isMe ? 'calc(100% - 7px)' : '100%',
                      backgroundColor: color.hex,
                      opacity: isDimmed ? 0.22 : 0.9,
                    }}
                  />
                </div>
              );
            })}

            {/* Thin 1px divider before Master */}
            <span
              aria-hidden="true"
              data-testid="minimap-divider-master"
              className="mx-[2px] h-full w-px shrink-0"
              style={{ backgroundColor: 'rgba(255,255,255,0.22)' }}
            />

            {/* Normal-width silver-white Master bar at far right (same flex-1 proportions as channels) */}
            <div
              data-testid="minimap-master-bar"
              className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
            >
              <span
                className="w-full rounded-[2px] transition-[height] duration-75"
                style={{
                  height: `${masterBarHeight}%`,
                  backgroundColor: '#e4e4e7',
                  opacity: 0.95,
                }}
              />
            </div>
          </div>
        ) : (
          <div
            data-testid="minimap-bars-groups"
            className="flex h-full w-full items-end gap-1.5"
          >
            {/* Custom group color bars */}
            {groups.map((grp) => {
              const metrics = computeGroupMetrics(grp.sourceIds, sends);
              const color = getWingStageColor(grp.col);
              const barH = levelDbToBarHeightPct(metrics.avgDb);
              return (
                <div
                  key={grp.id}
                  data-minimap-group={grp.id}
                  className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
                >
                  <span
                    className="w-full max-w-[36px] rounded-[3px] transition-[height] duration-75"
                    style={{
                      height: `${barH}%`,
                      backgroundColor: color.hex,
                      opacity: metrics.anyOn ? 0.92 : 0.3,
                    }}
                  />
                </div>
              );
            })}

            {/* Dashed + slot */}
            <div
              data-testid="minimap-add-group-slot"
              className="flex h-full w-6 shrink-0 items-center justify-center rounded-[4px] border border-dashed border-white/25 text-[10px] font-bold text-zinc-500"
            >
              +
            </div>

            {/* Thin 1px divider before Master */}
            <span
              aria-hidden="true"
              data-testid="minimap-divider-master"
              className="mx-0.5 h-full w-px shrink-0"
              style={{ backgroundColor: 'rgba(255,255,255,0.22)' }}
            />

            {/* Normal-width silver-white Master bar at far right */}
            <div
              data-testid="minimap-master-bar"
              className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
            >
              <span
                className="w-full max-w-[36px] rounded-[3px] transition-[height] duration-75"
                style={{
                  height: `${masterBarHeight}%`,
                  backgroundColor: '#e4e4e7',
                  opacity: 0.95,
                }}
              />
            </div>
          </div>
        )}

        {/* Dimmed outside scrims */}
        {lensLeftPct > 0.2 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 bg-black/45"
            style={{ width: `${lensLeftPct}%` }}
          />
        )}
        {rightScrimLeftPct < 99.8 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 bg-black/45"
            style={{ width: `${100 - rightScrimLeftPct}%` }}
          />
        )}

        {/* Crisp white viewport lens with 3x16px left & right handle bars */}
        <div
          aria-hidden="true"
          data-testid="mix-minimap-lens"
          style={{
            left: `${lensLeftPct}%`,
            width: `${lensWidthPct}%`,
            border: '1.5px solid rgba(255,255,255,0.88)',
            borderRadius: '8px',
            background: 'rgba(255,255,255,0.07)',
          }}
          className="pointer-events-none absolute inset-y-[2px] flex items-center justify-between px-[3px]"
        >
          <span className="h-[16px] w-[3px] rounded-full bg-white/90" />
          <span className="h-[16px] w-[3px] rounded-full bg-white/90" />
        </div>
      </div>

      {/* Single-line legend/caption (height: 16px; font-mono 8.5px; color: #52525b) */}
      <div
        data-testid="mix-minimap-caption"
        style={{ height: '16px', fontSize: '8.5px', color: '#52525b' }}
        className="mt-1 flex items-center justify-between gap-2 font-mono leading-none tracking-tight"
      >
        <span className="truncate">{leftCaption}</span>
        <span className="shrink-0 truncate">{rightCaption}</span>
      </div>
    </div>
  );
}
