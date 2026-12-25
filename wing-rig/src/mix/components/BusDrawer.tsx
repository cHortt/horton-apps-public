import { useEffect } from 'react';
import { Check, Settings, X } from 'lucide-react';
import type { MixBusInfo, MixConnectionStatus } from '../types';
import { getConnectionDotColor, getWingStageColor } from '../wingColors';
import { WingStageIcon } from './WingStageIcon';

interface BusDrawerProps {
  open: boolean;
  buses: MixBusInfo[];
  activeBusIndex: number;
  connectionStatus: MixConnectionStatus;
  onSelectBus: (busIndex: number) => void;
  onOpenOptions: () => void;
  onClose: () => void;
}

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
 * Slide-over left drawer titled "Select Your Mix".
 * Contains strictly:
 *   - Full-height vertically scrollable list of all 16 buses (Bus 1-16)
 *   - Pinned bottom footer with connection status (left) and minimal Options gear icon button (right)
 * Explicitly excludes View Current Mix, Save as My Baseline, Reset, and Undo.
 */
export function BusDrawer({
  open,
  buses,
  activeBusIndex,
  connectionStatus,
  onSelectBus,
  onOpenOptions,
  onClose,
}: BusDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const statusDotColor = getConnectionDotColor(connectionStatus);

  return (
    <div
      className="fixed inset-0 z-50 flex bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Select Your Mix"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full w-[min(86vw,340px)] flex-col border-r border-white/10 bg-[#070709]/95 shadow-2xl">
        {/* Drawer header */}
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-4">
          <h2 className="font-display text-lg font-semibold tracking-tight text-white">
            Select Your Mix
          </h2>
          <button
            type="button"
            aria-label="Close bus drawer"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Full-height vertically scrollable list of all 16 buses */}
        <div className="flex-1 overflow-y-auto px-2.5 py-2 space-y-1.5">
          {buses.map((bus) => {
            const color = getWingStageColor(bus.col);
            const isActive = bus.busIndex === activeBusIndex;
            return (
              <button
                key={bus.busIndex}
                type="button"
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

        {/* Pinned bottom footer: connection status (left) + minimal Options gear button (right) */}
        <div className="flex items-center justify-between gap-3 border-t border-white/10 bg-black/80 px-4 py-3.5">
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

          <button
            type="button"
            aria-label="Open Options"
            title="Options"
            onClick={() => {
              onClose();
              onOpenOptions();
            }}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10 hover:text-white active:scale-95 transition cursor-pointer"
          >
            <Settings className="h-4.5 w-4.5" />
          </button>
        </div>
      </aside>
    </div>
  );
}
