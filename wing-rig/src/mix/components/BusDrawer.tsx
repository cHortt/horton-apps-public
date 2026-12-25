import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { MixBusInfo, MixConnectionStatus } from '../types';
import { getConnectionDotColor, getWingStageColor } from '../wingColors';
import { WingStageIcon } from './WingStageIcon';

interface BusDrawerProps {
  open: boolean;
  buses: MixBusInfo[];
  activeBusIndex: number;
  connectionStatus: MixConnectionStatus;
  onSelectBus: (busIndex: number) => void;
  onClose: () => void;
}

const SWIPE_DISMISS_THRESHOLD_PX = 56;

function getConnectionFooterLabel(status: MixConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Monitor Console · Connected';
    case 'demo':
      return 'Demo Mode';
    case 'reconnecting':
      return 'Monitor Console · Reconnecting';
    case 'offline':
      return 'Monitor Console · Offline';
  }
}

/**
 * Bottom-sheet Bus 1–16 picker titled "Select Your Mix" (opened from the top-center bus pill).
 * Contains strictly:
 *   - Grab handle (supports swipe-down to dismiss) + header with close button
 *   - Vertically scrollable list of all 16 buses (Bus 1–16) with WING `col` colors
 *   - Pinned bottom footer with connection status indicator and bottom safe-area padding
 */
export function BusDrawer({
  open,
  buses,
  activeBusIndex,
  connectionStatus,
  onSelectBus,
  onClose,
}: BusDrawerProps) {
  const dragStartRef = useRef<{ pointerId: number; startY: number } | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  // Once the slide-up has played (or a drag interrupted it), never re-apply it: removing
  // `animation: none` from the dragging class would otherwise restart the entrance animation.
  const [entranceDone, setEntranceDone] = useState(false);

  useEffect(() => {
    if (!open) {
      dragStartRef.current = null;
      setDragOffsetY(0);
      setIsDragging(false);
      setEntranceDone(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const statusDotColor = getConnectionDotColor(connectionStatus);

  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = { pointerId: e.pointerId, startY: e.clientY };
    // Stop the entrance animation and any snap-back transition so the sheet tracks the finger 1:1.
    setIsDragging(true);
    setEntranceDone(true);
  };

  const handleDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const delta = Math.max(0, e.clientY - drag.startY);
    setDragOffsetY(delta);
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const delta = Math.max(0, e.clientY - drag.startY);
    dragStartRef.current = null;
    setIsDragging(false);
    if (delta >= SWIPE_DISMISS_THRESHOLD_PX) {
      // Leave the sheet where the finger released it; it unmounts on close.
      onClose();
      return;
    }
    // Below the threshold: snap back to rest with the CSS transition (only active while not dragging).
    setDragOffsetY(0);
  };

  return (
    <div
      className="mix-sheet-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/75 pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Select Your Mix"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid="bus-sheet-panel"
        data-dragging={isDragging ? 'true' : 'false'}
        style={{ transform: `translateY(${dragOffsetY}px)` }}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget) setEntranceDone(true);
        }}
        className={`${['mix-sheet-panel', entranceDone ? 'mix-sheet-entered' : '', isDragging ? 'mix-sheet-dragging' : ''].filter(Boolean).join(' ')} flex w-full max-w-2xl max-h-[calc(78dvh-env(safe-area-inset-top))] flex-col rounded-t-3xl border-t border-white/10 bg-[#070709]/95 shadow-2xl overflow-hidden`}
      >
        {/* Subtle centered grab handle (supports swipe-down to dismiss) */}
        <div
          aria-hidden="true"
          data-testid="bus-sheet-handle"
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          style={{ touchAction: 'none' }}
          className="flex shrink-0 cursor-grab justify-center pt-3 pb-1.5 active:cursor-grabbing"
        >
          <span className="h-1 w-10 rounded-full bg-white/25" />
        </div>

        {/* Sheet header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 pt-1 pb-3.5">
          <h2 className="font-display text-lg font-semibold tracking-tight text-white">
            Select Your Mix
          </h2>
          <button
            type="button"
            aria-label="Close bus picker"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Smooth vertically scrollable list of all 16 buses */}
        <div className="flex-1 overflow-y-auto px-3 py-2.5 space-y-1.5">
          {buses.map((bus) => {
            const color = getWingStageColor(bus.col);
            const isActive = bus.busIndex === activeBusIndex;
            return (
              <button
                key={bus.busIndex}
                type="button"
                aria-current={isActive ? 'true' : undefined}
                onClick={() => {
                  onSelectBus(bus.busIndex);
                  onClose();
                }}
                style={{
                  backgroundColor: isActive ? color.bgTint : 'rgba(255, 255, 255, 0.025)',
                  borderColor: isActive ? color.rim : 'rgba(255, 255, 255, 0.06)',
                }}
                className="relative flex w-full min-h-[52px] items-center gap-3 overflow-hidden rounded-xl border px-3.5 py-2.5 text-left transition active:scale-[0.99] cursor-pointer hover:bg-white/[0.06]"
              >
                {/* Left WING scribble-strip color bar */}
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 left-0 w-1.5"
                  style={{ backgroundColor: color.hex }}
                />

                {/* Bus console icon tinted in bus color */}
                <span className="ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/50">
                  <WingStageIcon
                    icon={bus.icon}
                    label={bus.name}
                    color={color.hex}
                    className="h-4.5 w-4.5"
                  />
                </span>

                {/* Name · Bus N */}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-medium text-zinc-100">
                    <span>{bus.name}</span>
                    <span className="text-zinc-500"> · Bus {bus.busIndex}</span>
                  </div>
                </div>

                {/* Active checkmark */}
                {isActive && (
                  <span
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                    style={{ backgroundColor: color.bgTint, color: color.hex }}
                  >
                    <Check className="h-4 w-4 stroke-[2.5]" />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Pinned bottom footer: connection status indicator */}
        <div className="flex shrink-0 items-center gap-3 border-t border-white/10 bg-black/80 px-4 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))]">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{
                backgroundColor: statusDotColor,
                boxShadow: `0 0 8px ${statusDotColor}`,
              }}
            />
            <span className="truncate text-xs font-medium text-zinc-300">
              {getConnectionFooterLabel(connectionStatus)}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
