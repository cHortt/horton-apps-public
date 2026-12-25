import { ArrowDown, ArrowUp } from 'lucide-react';
import type { MixBusInfo, MixQuickStepDb } from '../types';
import { getWingStageColor } from '../wingColors';

interface QuickActionsPopupProps {
  open: boolean;
  bus: MixBusInfo;
  stepDb: MixQuickStepDb;
  busy: boolean;
  onTrigger: (target: 'me' | 'click', direction: 1 | -1) => Promise<void>;
  onClose: () => void;
}

/**
 * Compact floating 2×2 Quick Actions pop-up titled "Quick Actions · Bus N":
 *   Top row:    More Me (+N dB)    | More Click (+N dB)
 *   Bottom row: Less Me (-N dB)    | Less Click (-N dB)
 * Strictly excludes View Mix, Undo, Mute Click, and Save as Baseline.
 */
export function QuickActionsPopup({
  open,
  bus,
  stepDb,
  busy,
  onTrigger,
  onClose,
}: QuickActionsPopupProps) {
  if (!open) return null;

  const busColor = getWingStageColor(bus.col);

  const handleTap = async (target: 'me' | 'click', direction: 1 | -1) => {
    onClose();
    await onTrigger(target, direction);
  };

  return (
    <div
      role="dialog"
      aria-label={`Quick Actions · Bus ${bus.busIndex}`}
      style={{
        borderColor: busColor.rim,
        boxShadow: `0 16px 40px rgba(0, 0, 0, 0.85), 0 0 24px ${busColor.glow}`,
      }}
      className="w-[min(92vw,312px)] rounded-3xl border bg-[#0c0c10]/95 p-3.5 backdrop-blur-xl"
    >
      <div className="mb-2.5 flex items-center justify-between px-1">
        <span className="text-xs font-semibold tracking-wide text-zinc-300">
          Quick Actions · Bus {bus.busIndex}
        </span>
        <span
          aria-hidden="true"
          className="h-2 w-2 rounded-full"
          style={{ backgroundColor: busColor.hex }}
        />
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        {/* Top-left: More Me */}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleTap('me', 1)}
          style={{ borderColor: busColor.rim, backgroundColor: busColor.bgTint }}
          className="flex min-h-[68px] flex-col items-start justify-between rounded-2xl border p-3 text-left transition hover:brightness-110 active:scale-[0.97] disabled:opacity-45 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-white">
            <ArrowUp className="h-3.5 w-3.5" style={{ color: busColor.hex }} />
            <span>More Me</span>
          </span>
          <span className="font-mono text-xs font-semibold text-zinc-200">+{stepDb} dB</span>
        </button>

        {/* Top-right: More Click */}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleTap('click', 1)}
          className="flex min-h-[68px] flex-col items-start justify-between rounded-2xl border border-white/12 bg-white/[0.06] p-3 text-left transition hover:bg-white/[0.11] active:scale-[0.97] disabled:opacity-45 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-white">
            <ArrowUp className="h-3.5 w-3.5 text-amber-400" />
            <span>More Click</span>
          </span>
          <span className="font-mono text-xs font-semibold text-zinc-300">+{stepDb} dB</span>
        </button>

        {/* Bottom-left: Less Me */}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleTap('me', -1)}
          className="flex min-h-[68px] flex-col items-start justify-between rounded-2xl border border-white/10 bg-white/[0.04] p-3 text-left transition hover:bg-white/[0.09] active:scale-[0.97] disabled:opacity-45 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-zinc-100">
            <ArrowDown className="h-3.5 w-3.5 text-zinc-400" />
            <span>Less Me</span>
          </span>
          <span className="font-mono text-xs font-semibold text-zinc-400">-{stepDb} dB</span>
        </button>

        {/* Bottom-right: Less Click */}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleTap('click', -1)}
          className="flex min-h-[68px] flex-col items-start justify-between rounded-2xl border border-white/10 bg-white/[0.04] p-3 text-left transition hover:bg-white/[0.09] active:scale-[0.97] disabled:opacity-45 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-zinc-100">
            <ArrowDown className="h-3.5 w-3.5 text-zinc-400" />
            <span>Less Click</span>
          </span>
          <span className="font-mono text-xs font-semibold text-zinc-400">-{stepDb} dB</span>
        </button>
      </div>
    </div>
  );
}
