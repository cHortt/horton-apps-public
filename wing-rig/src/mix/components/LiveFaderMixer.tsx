import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, MessageSquare, Minus, Pencil, Plus } from 'lucide-react';
import {
  computeGroupDeltaTargets,
  computeGroupMetrics,
  formatPanLabel,
} from '../customGroups';
import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
  MIX_MIN_LEVEL_DB,
  MIX_PAN_MAX,
  MIX_PAN_MIN,
  clampMusicianFaderLevelDb,
  clampMusicianPan,
} from '../sandbox';
import type {
  MixBusInfo,
  MixBusSnapshot,
  MixConnectionStatus,
  MixCustomGroup,
  MixSendMode,
  MixSendState,
  MixSourceInfo,
} from '../types';
import { formatMixDb, formatStripDb, getWingStageColor } from '../wingColors';
import {
  ChannelConfigPopover,
  type ChannelConfigAnchor,
} from './ChannelConfigPopover';
import {
  computeNudgedMasterDb,
  faderPositionToSendDb,
  sendDbToFaderPosition,
} from './faderMath';
import { GroupEditorSheet } from './GroupEditorSheet';
import { MixMinimapDock } from './MixMinimapDock';

export { computeNudgedMasterDb, faderPositionToSendDb, sendDbToFaderPosition };

export type MixerViewTab = 'all' | 'groups';

export interface LiveFaderMixerProps {
  bus: MixBusInfo;
  sources: MixSourceInfo[];
  snapshot: MixBusSnapshot;
  metersBySourceId: Record<string, number>;
  connectionStatus: MixConnectionStatus;
  effectiveMeSourceIds: string[];
  hideUnusedChannels: boolean;
  customGroups?: MixCustomGroup[];
  onReturnToChat: () => void;
  onOpenBusPicker?: () => void;
  onDragFader: (source: MixSourceInfo, levelDb: number) => void;
  onCommitFader: (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => Promise<void>;
  onToggleSendOn: (source: MixSourceInfo) => Promise<void>;
  onDragSendPan?: (source: MixSourceInfo, pan: number) => void;
  onCommitSendPan?: (source: MixSourceInfo, pan: number) => Promise<void>;
  onSetSendMode?: (source: MixSourceInfo, mode: MixSendMode) => Promise<void>;
  onDragMultipleFaders?: (updates: Array<{ source: MixSourceInfo; levelDb: number }>) => void;
  onCommitMultipleFaders?: (
    updates: Array<{ source: MixSourceInfo; levelDb: number; dragStartLevelDb: number }>,
  ) => Promise<void>;
  onSetMultipleSendOn?: (sources: MixSourceInfo[], on: boolean) => Promise<void>;
  onSaveCustomGroup?: (group: MixCustomGroup) => void;
  onDeleteCustomGroup?: (groupId: string) => void;
  onDragMaster: (levelDb: number) => void;
  onCommitMaster: (levelDb: number) => Promise<void>;
}

function meterDbToHeightPct(db: number | undefined): number {
  if (typeof db !== 'number' || !Number.isFinite(db) || db <= -60) return 0;
  if (db >= 0) return 100;
  return Math.round(Math.pow((db + 60) / 60, 1.25) * 100);
}

interface FaderStripProps {
  source: MixSourceInfo;
  send: MixSendState;
  meterDb?: number;
  isMe: boolean;
  isConfigOpen: boolean;
  onOpenConfig: (sourceId: string, anchorEl: HTMLElement) => void;
  onDrag: (source: MixSourceInfo, levelDb: number) => void;
  onCommit: (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => Promise<void>;
  onToggleOn: (source: MixSourceInfo) => Promise<void>;
}

export interface ChannelStripConfigTriggerProps {
  source: MixSourceInfo;
  send: MixSendState;
  isConfigOpen: boolean;
  onOpenConfig: (sourceId: string, anchorEl: HTMLElement) => void;
}

/**
 * Pure tappable Pan + TAP/POST control region under a channel/aux name.
 * Tapping ALWAYS opens the Channel Configuration Popover — never toggles Pre/Post directly.
 */
export function ChannelStripConfigTrigger({
  source,
  send,
  isConfigOpen,
  onOpenConfig,
}: ChannelStripConfigTriggerProps) {
  const color = getWingStageColor(source.col);
  const pan = clampMusicianPan(send.pan);
  const panPct = ((pan - MIX_PAN_MIN) / (MIX_PAN_MAX - MIX_PAN_MIN)) * 100;
  const panFillLeft = Math.min(50, panPct);
  const panFillWidth = Math.abs(panPct - 50);
  const isPost = send.mode === 'POST';

  return (
    <button
      type="button"
      data-channel-config-trigger={source.id}
      data-testid={`channel-config-trigger-${source.id}`}
      aria-label={`Configure ${source.name} pan and send mode`}
      aria-expanded={isConfigOpen}
      aria-haspopup="dialog"
      onClick={(e) => onOpenConfig(source.id, e.currentTarget)}
      className={`flex w-full flex-col items-center gap-1 rounded-lg border px-1 py-1 transition active:scale-[0.98] cursor-pointer ${
        isConfigOpen
          ? 'border-white/25 bg-white/10'
          : 'border-white/6 bg-white/[0.025] hover:bg-white/[0.06]'
      }`}
    >
      {/* Compact pan bar + readout */}
      <div className="flex w-full items-center gap-1">
        <div
          aria-hidden="true"
          style={{ height: '6px', borderRadius: '999px', background: '#1c1c22' }}
          className="relative flex-1 overflow-visible"
        >
          {/* Center tick */}
          <span className="absolute left-1/2 top-0 bottom-0 w-px -translate-x-1/2 bg-white/30" />
          {/* Colored fill from center */}
          {panFillWidth > 0 && (
            <span
              className="absolute inset-y-0 rounded-full"
              style={{
                left: `${panFillLeft}%`,
                width: `${panFillWidth}%`,
                backgroundColor: color.hex,
              }}
            />
          )}
          {/* Thumb dot */}
          <span
            className="absolute top-1/2 h-[7px] w-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
            style={{ left: `${panPct}%` }}
          />
        </div>
        <span
          data-testid={`strip-pan-label-${source.id}`}
          className="shrink-0 font-mono text-[8.5px] font-semibold leading-none text-zinc-300"
        >
          {formatPanLabel(pan)}
        </span>
      </div>

      {/* Compact Send Mode pill: TAP (cyan) vs POST (amber) */}
      <span
        data-testid={`strip-mode-pill-${source.id}`}
        style={
          isPost
            ? {
                height: '16px',
                borderRadius: '999px',
                fontSize: '8.5px',
                color: '#fcd34d',
                border: '1px solid rgba(245,158,11,0.50)',
                background: 'rgba(69,42,6,0.55)',
              }
            : {
                height: '16px',
                borderRadius: '999px',
                fontSize: '8.5px',
                color: '#67e8f9',
                border: '1px solid rgba(34,211,238,0.45)',
                background: 'rgba(8,51,68,0.55)',
              }
        }
        className="inline-flex w-full items-center justify-center font-mono font-bold tracking-wider"
      >
        {isPost ? 'POST' : 'TAP'}
      </span>
    </button>
  );
}

function FaderStrip({
  source,
  send,
  meterDb,
  isMe,
  isConfigOpen,
  onOpenConfig,
  onDrag,
  onCommit,
  onToggleOn,
}: FaderStripProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<{
    pointerId: number;
    startLevelDb: number;
    lastLevelDb: number;
    startClientY: number;
    startPos: number;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const color = getWingStageColor(source.col);
  const faderPos = sendDbToFaderPosition(send.levelDb);
  const meterPct = meterDbToHeightPct(meterDb);
  const unityPos = sendDbToFaderPosition(0);

  // Cap-only drag: the level follows the finger's vertical delta from where the cap was grabbed,
  // so grabbing the cap never jumps the send to the touch point.
  const computeDbFromDelta = (clientY: number): number => {
    const drag = draggingRef.current;
    const track = trackRef.current;
    if (!drag || !track) return send.levelDb;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return drag.startLevelDb;
    const deltaPos = (drag.startClientY - clientY) / rect.height;
    const targetPos = Math.max(0, Math.min(1, drag.startPos + deltaPos));
    return faderPositionToSendDb(targetPos);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = {
      pointerId: e.pointerId,
      startLevelDb: send.levelDb,
      lastLevelDb: send.levelDb,
      startClientY: e.clientY,
      startPos: sendDbToFaderPosition(send.levelDb),
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const nextDb = computeDbFromDelta(e.clientY);
    drag.lastLevelDb = nextDb;
    onDrag(source, nextDb);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const finalDb = computeDbFromDelta(e.clientY);
    draggingRef.current = null;
    setIsDragging(false);
    if (finalDb !== drag.startLevelDb || drag.lastLevelDb !== drag.startLevelDb) {
      void onCommit(source, finalDb, drag.startLevelDb);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowUp') delta = 1;
    else if (e.key === 'ArrowDown') delta = -1;
    else if (e.key === 'PageUp') delta = 3;
    else if (e.key === 'PageDown') delta = -3;
    else return;
    e.preventDefault();
    const base = send.levelDb <= MIX_MIN_LEVEL_DB ? -18 : send.levelDb;
    const nextDb = clampMusicianFaderLevelDb(base + delta);
    onDrag(source, nextDb);
    void onCommit(source, nextDb, send.levelDb);
  };

  return (
    <div
      data-source-id={source.id}
      data-config-active={isConfigOpen ? 'true' : 'false'}
      style={
        isConfigOpen
          ? {
              borderColor: color.hex,
              boxShadow: `0 0 0 1px ${color.hex}, 0 0 16px ${color.glow}`,
              backgroundColor: 'rgba(255, 255, 255, 0.05)',
            }
          : isMe
            ? { borderColor: color.rim, backgroundColor: 'rgba(255, 255, 255, 0.045)' }
            : undefined
      }
      className={`mix-fader-strip flex h-full shrink-0 flex-col rounded-2xl border bg-[#09090d] overflow-hidden select-none transition-colors ${
        isConfigOpen || isMe ? '' : 'border-white/8'
      } ${!send.on ? 'opacity-70' : ''}`}
    >
      {/* Solid flat horizontal WING console color bar at top */}
      <div
        aria-hidden="true"
        className="h-2 w-full shrink-0"
        style={{ backgroundColor: color.hex }}
      />

      {/* Channel header: index + ME badge + name */}
      <div className="px-1.5 pt-1.5 text-center shrink-0">
        <div className="flex items-center justify-center gap-1">
          <span className="font-mono text-[9.5px] uppercase text-zinc-500">
            {source.kind === 'aux' ? `A${source.index}` : `${source.index}`}
          </span>
          {isMe && (
            <span
              className="rounded px-1 py-0 text-[9px] font-bold tracking-wide text-black"
              style={{ backgroundColor: color.hex }}
            >
              ME
            </span>
          )}
        </div>
        <div
          title={source.name}
          className="mt-0.5 truncate text-[11.5px] font-semibold leading-tight text-zinc-100"
        >
          {source.name}
        </div>
      </div>

      {/* Tappable Pan & Send Mode region (ALWAYS opens Channel Configuration Popover on tap) */}
      <div className="px-1.5 pt-1 shrink-0">
        <ChannelStripConfigTrigger
          source={source}
          send={send}
          isConfigOpen={isConfigOpen}
          onOpenConfig={onOpenConfig}
        />

        {/* Live dB readout */}
        <div className="mt-1 text-center font-mono text-[11px] font-semibold text-zinc-300">
          {formatStripDb(send.levelDb)}
        </div>
      </div>

      {/* Tall vertical fader track + tactile thumb + thin live green signal meter bar alongside */}
      <div className="mix-fader-track-section flex flex-1 min-h-[60px] items-stretch justify-center gap-2 px-2 py-1.5">
        {/* Vertical fader track */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label={`${source.name} send level`}
          aria-valuemin={MIX_MIN_LEVEL_DB}
          aria-valuemax={MIX_EAR_SAFETY_MAX_DB}
          aria-valuenow={send.levelDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : send.levelDb}
          aria-valuetext={formatMixDb(send.levelDb)}
          onKeyDown={handleKeyDown}
          data-fader-lane="channel"
          style={{ touchAction: 'pan-x' }}
          className="relative flex w-10 items-center justify-center focus:outline-none"
        >
          {/* Groove background */}
          <div className="relative h-full w-2.5 overflow-hidden rounded-full bg-zinc-900 ring-1 ring-white/10">
            {/* Colored fill */}
            <div
              className="absolute inset-x-0 bottom-0 rounded-full transition-[height] duration-75"
              style={{
                height: `${Math.round(faderPos * 100)}%`,
                backgroundColor: send.on ? color.hex : '#52525b',
                opacity: send.on ? 0.85 : 0.45,
              }}
            />
          </div>

          {/* 0 dB unity tick mark */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0.5 h-px bg-white/30"
            style={{ bottom: `${Math.round(unityPos * 100)}%` }}
          />

          {/* Tactile fader thumb — only this ~44px cap hit target changes the send level */}
          <div
            data-testid={`fader-cap-${source.id}`}
            data-fader-cap="channel"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            style={{
              bottom: `calc(${Math.round(faderPos * 100)}% - 22px)`,
              touchAction: 'none',
            }}
            className="absolute left-1/2 flex h-11 w-11 -translate-x-1/2 cursor-ns-resize items-center justify-center"
          >
          <div
            aria-hidden="true"
            style={{
              borderColor: isDragging ? color.hex : 'rgba(255,255,255,0.22)',
              boxShadow: isDragging
                ? `0 0 14px ${color.glow}, 0 4px 12px rgba(0,0,0,0.8)`
                : '0 3px 10px rgba(0,0,0,0.75)',
            }}
            className="pointer-events-none absolute left-1/2 flex h-9 w-8 -translate-x-1/2 flex-col items-center justify-center gap-1 rounded-lg border bg-gradient-to-b from-zinc-700 via-zinc-800 to-zinc-900"
          >
            <span className="h-[1.5px] w-4.5 rounded-full bg-white/65" />
            <span className="h-[1px] w-3.5 rounded-full bg-black/70" />
          </div>
          </div>
        </div>

        {/* Thin live green signal meter bar alongside */}
        <div
          aria-hidden="true"
          className="relative my-1 w-1.5 overflow-hidden rounded-full bg-zinc-900/90 ring-1 ring-white/6"
        >
          <div
            className="absolute inset-x-0 bottom-0 rounded-full transition-[height] duration-100"
            style={{
              height: `${meterPct}%`,
              background:
                meterPct > 92
                  ? 'linear-gradient(to top, #22c55e 0%, #eab308 78%, #ef4444 100%)'
                  : 'linear-gradient(to top, #16a34a 0%, #22c55e 75%, #4ade80 100%)',
            }}
          />
        </div>
      </div>

      {/* Subtle ON toggle pill at bottom */}
      <div className="px-1.5 pb-2 pt-1 shrink-0">
        <button
          type="button"
          aria-pressed={send.on}
          aria-label={`Toggle ${source.name} send ${send.on ? 'off' : 'on'}`}
          onClick={() => void onToggleOn(source)}
          style={
            send.on
              ? {
                  borderColor: color.rim,
                  backgroundColor: color.bgTint,
                  color: '#ffffff',
                }
              : undefined
          }
          className={`flex h-8 w-full items-center justify-center rounded-full border font-mono text-[10.5px] font-bold tracking-wider transition active:scale-95 cursor-pointer ${
            send.on
              ? ''
              : 'border-white/10 bg-zinc-950 text-zinc-500 hover:text-zinc-300'
          }`}
        >
          {send.on ? 'ON' : 'OFF'}
        </button>
      </div>
    </div>
  );
}

interface GroupFaderStripProps {
  group: MixCustomGroup;
  memberSources: MixSourceInfo[];
  sends: Record<string, MixSendState>;
  onEditGroup: (group: MixCustomGroup) => void;
  onDragGroup: (updates: Array<{ source: MixSourceInfo; levelDb: number }>) => void;
  onCommitGroup: (
    updates: Array<{ source: MixSourceInfo; levelDb: number; dragStartLevelDb: number }>,
  ) => Promise<void>;
  onToggleGroupOn: (sources: MixSourceInfo[], nextOn: boolean) => Promise<void>;
}

/**
 * WING-Q MCA–style Custom Group fader strip:
 * - Tappable colored header with group name & member count pill ("N ch" + edit icon)
 * - Average dB readout + muted min–max range readout
 * - Range-filled fader track spanning ONLY from lowest member to highest member (with end-ticks
 *   and a subtle wider translucent color band behind the metallic cap)
 * - Metallic cap positioned at the average of member send levels
 * - Dragging shifts all member channels by the same dB delta (clamped at -90 dB / -∞ and +3 dB)
 */
function GroupFaderStrip({
  group,
  memberSources,
  sends,
  onEditGroup,
  onDragGroup,
  onCommitGroup,
  onToggleGroupOn,
}: GroupFaderStripProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientY: number;
    startAvgPos: number;
    startAvgDb: number;
    startLevels: Record<string, number>;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const color = getWingStageColor(group.col);
  const metrics = computeGroupMetrics(group.sourceIds, sends);
  const avgPos = sendDbToFaderPosition(metrics.avgDb);
  const minPos = sendDbToFaderPosition(metrics.minDb);
  const maxPos = sendDbToFaderPosition(metrics.maxDb);
  const unityPos = sendDbToFaderPosition(0);

  const rangeBottomPct = Math.round(minPos * 100);
  const rangeHeightPct = Math.max(2, Math.round((maxPos - minPos) * 100));

  const sourceById = useMemo(
    () => new Map(memberSources.map((s) => [s.id, s])),
    [memberSources],
  );

  const computeDeltaFromClientY = (clientY: number): number => {
    const drag = dragRef.current;
    const track = trackRef.current;
    if (!drag || !track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return 0;
    const deltaPos = (drag.startClientY - clientY) / rect.height;
    const targetPos = Math.max(0, Math.min(1, drag.startAvgPos + deltaPos));
    const targetDb = faderPositionToSendDb(targetPos);
    const startBase = drag.startAvgDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : drag.startAvgDb;
    const targetBase = targetDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : targetDb;
    return Math.round((targetBase - startBase) * 10) / 10;
  };

  const buildUpdates = (startLevels: Record<string, number>, deltaDb: number) => {
    const targets = computeGroupDeltaTargets(group.sourceIds, startLevels, deltaDb);
    return targets
      .map((t) => {
        const source = sourceById.get(t.sourceId);
        if (!source) return null;
        return {
          source,
          levelDb: t.levelDb,
          dragStartLevelDb: t.startLevelDb,
        };
      })
      .filter(
        (u): u is { source: MixSourceInfo; levelDb: number; dragStartLevelDb: number } =>
          u !== null,
      );
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startLevels: Record<string, number> = {};
    for (const id of group.sourceIds) {
      startLevels[id] = sends[id]?.levelDb ?? MIX_INFINITY_DB;
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startClientY: e.clientY,
      startAvgPos: avgPos,
      startAvgDb: metrics.avgDb,
      startLevels,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const deltaDb = computeDeltaFromClientY(e.clientY);
    const updates = buildUpdates(drag.startLevels, deltaDb);
    onDragGroup(updates);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const deltaDb = computeDeltaFromClientY(e.clientY);
    const updates = buildUpdates(drag.startLevels, deltaDb);
    dragRef.current = null;
    setIsDragging(false);
    void onCommitGroup(updates);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowUp') delta = 1;
    else if (e.key === 'ArrowDown') delta = -1;
    else if (e.key === 'PageUp') delta = 3;
    else if (e.key === 'PageDown') delta = -3;
    else return;
    e.preventDefault();
    const startLevels: Record<string, number> = {};
    for (const id of group.sourceIds) {
      startLevels[id] = sends[id]?.levelDb ?? MIX_INFINITY_DB;
    }
    const updates = buildUpdates(startLevels, delta);
    onDragGroup(updates);
    void onCommitGroup(updates);
  };

  const rangeText = `${formatStripDb(metrics.minDb)} to ${formatStripDb(metrics.maxDb)}`;

  return (
    <div
      data-group-id={group.id}
      data-testid={`group-strip-${group.id}`}
      style={{ borderColor: color.rim }}
      className={`mix-fader-strip flex h-full shrink-0 flex-col rounded-2xl border bg-[#09090d] overflow-hidden select-none transition-colors ${
        !metrics.anyOn ? 'opacity-70' : ''
      }`}
    >
      {/* Colored top scribble bar */}
      <div
        aria-hidden="true"
        className="h-2 w-full shrink-0"
        style={{ backgroundColor: color.hex }}
      />

      {/* Tappable group header -> opens Edit Group sheet */}
      <button
        type="button"
        data-testid={`edit-group-trigger-${group.id}`}
        aria-label={`Edit group ${group.name}`}
        onClick={() => onEditGroup(group)}
        className="flex w-full shrink-0 flex-col items-center px-1.5 pt-2 pb-1.5 text-center hover:bg-white/[0.04] active:bg-white/[0.08] transition cursor-pointer"
      >
        <div
          title={group.name}
          className="w-full truncate text-[12px] font-semibold leading-tight text-white"
        >
          {group.name}
        </div>
        <span
          style={{ borderColor: color.rim, backgroundColor: color.bgTint, color: color.hex }}
          className="mt-1 inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-bold"
        >
          <span>{metrics.memberCount} ch</span>
          <Pencil className="h-2.5 w-2.5" />
        </span>
      </button>

      {/* Average dB + muted min–max range readout */}
      <div className="px-1.5 pb-1 text-center shrink-0">
        <div
          data-testid={`group-avg-db-${group.id}`}
          className="font-mono text-[11.5px] font-bold text-zinc-100"
        >
          {formatStripDb(metrics.avgDb)}
        </div>
        <div
          data-testid={`group-range-db-${group.id}`}
          className="mt-0.5 truncate font-mono text-[9px] text-zinc-500"
        >
          {rangeText}
        </div>
      </div>

      {/* Range-filled fader track + average-positioned metallic cap */}
      <div className="mix-fader-track-section flex flex-1 min-h-[60px] items-stretch justify-center px-2 py-2">
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label={`${group.name} group level`}
          aria-valuemin={MIX_MIN_LEVEL_DB}
          aria-valuemax={MIX_EAR_SAFETY_MAX_DB}
          aria-valuenow={metrics.avgDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : metrics.avgDb}
          aria-valuetext={`${formatMixDb(metrics.avgDb)} average (${rangeText})`}
          onKeyDown={handleKeyDown}
          data-fader-lane="group"
          style={{ touchAction: 'pan-x' }}
          className="relative flex w-11 items-center justify-center focus:outline-none"
        >
          {/* Subtle wider translucent color band behind metallic cap so range stays visible past cap */}
          <div
            aria-hidden="true"
            data-testid={`group-range-band-${group.id}`}
            style={{
              bottom: `${rangeBottomPct}%`,
              height: `${rangeHeightPct}%`,
              backgroundColor: metrics.anyOn ? color.hex : '#52525b',
              opacity: metrics.anyOn ? 0.2 : 0.1,
            }}
            className="pointer-events-none absolute left-1/2 w-9 -translate-x-1/2 rounded-md transition-[bottom,height] duration-75"
          />

          {/* Groove background */}
          <div className="relative h-full w-2.5 overflow-hidden rounded-full bg-zinc-900 ring-1 ring-white/10">
            {/* Range-only fill from minPos to maxPos */}
            <div
              data-testid={`group-range-fill-${group.id}`}
              className="absolute inset-x-0 rounded-full transition-[bottom,height] duration-75"
              style={{
                bottom: `${rangeBottomPct}%`,
                height: `${rangeHeightPct}%`,
                backgroundColor: metrics.anyOn ? color.hex : '#52525b',
                opacity: metrics.anyOn ? 0.92 : 0.45,
              }}
            />
          </div>

          {/* Min & Max range end-ticks */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 h-[2px] w-7 -translate-x-1/2 rounded-full"
            style={{
              bottom: `${Math.round(maxPos * 100)}%`,
              backgroundColor: metrics.anyOn ? color.hex : '#71717a',
            }}
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 h-[2px] w-7 -translate-x-1/2 rounded-full"
            style={{
              bottom: `${Math.round(minPos * 100)}%`,
              backgroundColor: metrics.anyOn ? color.hex : '#71717a',
            }}
          />

          {/* 0 dB unity tick mark */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0.5 h-px bg-white/30"
            style={{ bottom: `${Math.round(unityPos * 100)}%` }}
          />

          {/* Average-positioned metallic fader cap — only this ~44px cap hit target moves the group */}
          <div
            data-fader-cap="group"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            style={{
              bottom: `calc(${Math.round(avgPos * 100)}% - 22px)`,
              touchAction: 'none',
            }}
            className="absolute left-1/2 flex h-11 w-11 -translate-x-1/2 cursor-ns-resize items-center justify-center"
          >
          <div
            aria-hidden="true"
            data-testid={`group-avg-cap-${group.id}`}
            style={{
              borderColor: isDragging ? color.hex : 'rgba(255,255,255,0.28)',
              boxShadow: isDragging
                ? `0 0 14px ${color.glow}, 0 4px 12px rgba(0,0,0,0.85)`
                : '0 3px 10px rgba(0,0,0,0.8)',
            }}
            className="pointer-events-none absolute left-1/2 flex h-9 w-8 -translate-x-1/2 flex-col items-center justify-center gap-1 rounded-lg border bg-gradient-to-b from-zinc-600 via-zinc-800 to-zinc-900"
          >
            <span className="h-[1.5px] w-4.5 rounded-full bg-white/75" />
            <span className="h-[1px] w-3.5 rounded-full bg-black/75" />
          </div>
          </div>
        </div>
      </div>

      {/* ON mute/unmute toggle at bottom */}
      <div className="px-1.5 pb-2 pt-1 shrink-0">
        <button
          type="button"
          aria-pressed={metrics.anyOn}
          aria-label={`Toggle ${group.name} group ${metrics.anyOn ? 'off' : 'on'}`}
          data-testid={`group-on-toggle-${group.id}`}
          onClick={() => void onToggleGroupOn(memberSources, !metrics.anyOn)}
          style={
            metrics.anyOn
              ? {
                  borderColor: color.rim,
                  backgroundColor: color.bgTint,
                  color: '#ffffff',
                }
              : undefined
          }
          className={`flex h-8 w-full items-center justify-center rounded-full border font-mono text-[10.5px] font-bold tracking-wider transition active:scale-95 cursor-pointer ${
            metrics.anyOn
              ? ''
              : 'border-white/10 bg-zinc-950 text-zinc-500 hover:text-zinc-300'
          }`}
        >
          {metrics.anyOn ? 'ON' : 'OFF'}
        </button>
      </div>
    </div>
  );
}

interface MasterFaderStripProps {
  bus: MixBusInfo;
  masterDb: number;
  sliderRef: React.RefObject<HTMLDivElement | null>;
  onDragMaster: (levelDb: number) => void;
  onCommitMaster: (levelDb: number) => Promise<void>;
}

interface MasterFaderStripViewProps extends MasterFaderStripProps {
  isDragging: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onNudgeMaster: (deltaDb: number) => void;
}

export function MasterFaderStripView({
  bus,
  masterDb,
  sliderRef,
  isDragging,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onKeyDown,
  onNudgeMaster,
}: MasterFaderStripViewProps) {
  const faderPos = sendDbToFaderPosition(masterDb);
  const unityPos = sendDbToFaderPosition(0);
  const atMax = masterDb >= MIX_EAR_SAFETY_MAX_DB;
  const atMin = masterDb <= MIX_MIN_LEVEL_DB;

  return (
    <div
      data-master-bus={bus.busIndex}
      data-testid="master-fader-strip"
      aria-label={`Bus ${bus.busIndex} Master fader`}
      style={{
        borderColor: 'rgba(228, 228, 231, 0.35)',
        backgroundColor: 'rgba(255, 255, 255, 0.045)',
      }}
      className="mix-fader-strip flex h-full shrink-0 flex-col rounded-2xl border overflow-hidden select-none"
    >
      {/* Silver-white top bar matching the far-right minimap Master bar */}
      <div
        aria-hidden="true"
        className="h-2 w-full shrink-0"
        style={{ backgroundColor: '#e4e4e7' }}
      />

      {/* Master header + live dB readout */}
      <div className="px-1.5 pt-2 pb-1.5 text-center shrink-0">
        <div className="flex items-center justify-center">
          <span
            className="rounded px-1.5 py-0 text-[9px] font-bold tracking-wider text-black"
            style={{ backgroundColor: '#e4e4e7' }}
          >
            MASTER
          </span>
        </div>
        <div className="mt-0.5 truncate text-[12px] font-semibold leading-tight text-zinc-100">
          Bus {bus.busIndex}
        </div>
        <div
          data-testid="master-db-readout"
          className="mt-1 font-mono text-[11px] font-semibold text-white"
        >
          {formatStripDb(masterDb)}
        </div>
      </div>

      {/* Tall vertical master fader track + tactile thumb */}
      <div className="mix-fader-track-section flex flex-1 min-h-[60px] items-stretch justify-center px-2 py-2">
        <div
          ref={sliderRef}
          role="slider"
          tabIndex={0}
          aria-label={`Bus ${bus.busIndex} Master level`}
          aria-valuemin={MIX_MIN_LEVEL_DB}
          aria-valuemax={MIX_EAR_SAFETY_MAX_DB}
          aria-valuenow={masterDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : masterDb}
          aria-valuetext={formatMixDb(masterDb)}
          onKeyDown={onKeyDown}
          data-fader-lane="master"
          style={{ touchAction: 'pan-x' }}
          className="relative flex w-11 items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 rounded-lg"
        >
          {/* Groove background */}
          <div className="relative h-full w-3 overflow-hidden rounded-full bg-zinc-900 ring-1 ring-white/15">
            {/* Silver-white fill */}
            <div
              className="absolute inset-x-0 bottom-0 rounded-full transition-[height] duration-75"
              style={{
                height: `${Math.round(faderPos * 100)}%`,
                backgroundColor: '#e4e4e7',
                opacity: 0.9,
              }}
            />
          </div>

          {/* 0 dB unity tick mark */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0.5 h-px bg-white/35"
            style={{ bottom: `${Math.round(unityPos * 100)}%` }}
          />

          {/* Tactile master fader thumb — only this ~44px cap hit target changes the master level */}
          <div
            data-testid="master-fader-cap"
            data-fader-cap="master"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            style={{
              bottom: `calc(${Math.round(faderPos * 100)}% - 22px)`,
              touchAction: 'none',
            }}
            className="absolute left-1/2 flex h-11 w-11 -translate-x-1/2 cursor-ns-resize items-center justify-center"
          >
          <div
            aria-hidden="true"
            style={{
              borderColor: isDragging ? '#ffffff' : 'rgba(228,228,231,0.5)',
              boxShadow: isDragging
                ? '0 0 16px rgba(228,228,231,0.45), 0 4px 12px rgba(0,0,0,0.85)'
                : '0 3px 10px rgba(0,0,0,0.8)',
            }}
            className="pointer-events-none absolute left-1/2 flex h-9 w-8.5 -translate-x-1/2 flex-col items-center justify-center gap-1 rounded-lg border bg-gradient-to-b from-zinc-500 via-zinc-700 to-zinc-900"
          >
            <span className="h-[1.5px] w-5 rounded-full bg-white/90" />
            <span className="h-[1px] w-3.5 rounded-full bg-black/75" />
          </div>
          </div>
        </div>
      </div>

      {/* Fine -1 dB / +1 dB manual nudge controls */}
      <div className="grid grid-cols-2 gap-1 px-1.5 pb-2 pt-1 shrink-0">
        <button
          type="button"
          disabled={atMin}
          aria-label="Decrease master level"
          title="Master -1 dB"
          onClick={() => onNudgeMaster(-1)}
          className="flex h-8 items-center justify-center rounded-full border border-white/12 bg-zinc-950 text-zinc-200 hover:bg-white/10 active:scale-95 disabled:opacity-35 transition cursor-pointer"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={atMax}
          aria-label="Increase master level"
          title="Master +1 dB"
          onClick={() => onNudgeMaster(1)}
          className="flex h-8 items-center justify-center rounded-full border border-white/25 bg-white/10 text-white hover:bg-white/20 active:scale-95 disabled:opacity-35 transition cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

/**
 * Bus Master fader strip placed as the final strip at the far right of the rail.
 * Controls `bus.<selectedBus>.fdr` directly (ear-safety clamped to -90..+3 dB / -∞).
 * Manual control only — never logged to undo/history.
 */
function MasterFaderStrip({
  bus,
  masterDb,
  sliderRef,
  onDragMaster,
  onCommitMaster,
}: MasterFaderStripProps) {
  const draggingRef = useRef<{
    pointerId: number;
    startClientY: number;
    startPos: number;
    startLevelDb: number;
    lastLevelDb: number;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Cap-only relative drag: follow the vertical delta from the grab point.
  const computeDbFromDelta = (clientY: number): number => {
    const drag = draggingRef.current;
    const track = sliderRef.current;
    if (!drag || !track) return masterDb;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return drag.startLevelDb;
    const deltaPos = (drag.startClientY - clientY) / rect.height;
    const targetPos = Math.max(0, Math.min(1, drag.startPos + deltaPos));
    return faderPositionToSendDb(targetPos);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = {
      pointerId: e.pointerId,
      startClientY: e.clientY,
      startPos: sendDbToFaderPosition(masterDb),
      startLevelDb: masterDb,
      lastLevelDb: masterDb,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const nextDb = computeDbFromDelta(e.clientY);
    drag.lastLevelDb = nextDb;
    onDragMaster(nextDb);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const finalDb = computeDbFromDelta(e.clientY);
    draggingRef.current = null;
    setIsDragging(false);
    if (finalDb !== drag.startLevelDb || drag.lastLevelDb !== drag.startLevelDb) {
      void onCommitMaster(finalDb);
    }
  };

  const nudgeMaster = (deltaDb: number) => {
    const nextDb = computeNudgedMasterDb(masterDb, deltaDb);
    onDragMaster(nextDb);
    void onCommitMaster(nextDb);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowUp') delta = 1;
    else if (e.key === 'ArrowDown') delta = -1;
    else if (e.key === 'PageUp') delta = 3;
    else if (e.key === 'PageDown') delta = -3;
    else return;
    e.preventDefault();
    nudgeMaster(delta);
  };

  return (
    <MasterFaderStripView
      bus={bus}
      masterDb={masterDb}
      sliderRef={sliderRef}
      onDragMaster={onDragMaster}
      onCommitMaster={onCommitMaster}
      isDragging={isDragging}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onKeyDown={handleKeyDown}
      onNudgeMaster={nudgeMaster}
    />
  );
}

export interface LiveFaderMixerViewProps extends LiveFaderMixerProps {
  activeView: MixerViewTab;
  visibleSources: MixSourceInfo[];
  groups: MixCustomGroup[];
  meSet: ReadonlySet<string>;
  scrollRatio: number;
  scrollOffsetPx: number;
  visibleFraction: number;
  visibleRange: { start: number; end: number; totalSources: number };
  activeConfigSourceId: string | null;
  activeConfigAnchor: ChannelConfigAnchor | null;
  groupEditorOpen: boolean;
  editingGroup: MixCustomGroup | null;
  railViewportRef: React.RefObject<HTMLDivElement | null>;
  railTrackRef: React.RefObject<HTMLDivElement | null>;
  masterSliderRef: React.RefObject<HTMLDivElement | null>;
  onSelectView: (view: MixerViewTab) => void;
  onScrubMinimap: (nextRatio: number) => void;
  onRailScroll?: (e: React.UIEvent<HTMLDivElement>) => void;
  onOpenChannelConfig: (sourceId: string, anchorEl: HTMLElement) => void;
  onCloseChannelConfig: () => void;
  onOpenCreateGroup: () => void;
  onOpenEditGroup: (group: MixCustomGroup) => void;
  onCloseGroupEditor: () => void;
}

export function LiveFaderMixerView({
  bus,
  sources,
  visibleSources,
  groups,
  snapshot,
  metersBySourceId,
  meSet,
  activeView,
  scrollRatio,
  visibleFraction,
  visibleRange,
  activeConfigSourceId,
  activeConfigAnchor,
  groupEditorOpen,
  editingGroup,
  railViewportRef,
  railTrackRef,
  masterSliderRef,
  onReturnToChat,
  onOpenBusPicker,
  onSelectView,
  onScrubMinimap,
  onRailScroll,
  onOpenChannelConfig,
  onCloseChannelConfig,
  onOpenCreateGroup,
  onOpenEditGroup,
  onCloseGroupEditor,
  onDragFader,
  onCommitFader,
  onToggleSendOn,
  onDragSendPan,
  onCommitSendPan,
  onSetSendMode,
  onDragMultipleFaders,
  onCommitMultipleFaders,
  onSetMultipleSendOn,
  onSaveCustomGroup,
  onDeleteCustomGroup,
  onDragMaster,
  onCommitMaster,
}: LiveFaderMixerViewProps) {
  const busColor = getWingStageColor(bus.col);
  const sourcesById = new Map(sources.map((s) => [s.id, s]));

  const activeConfigSource = activeConfigSourceId
    ? sourcesById.get(activeConfigSourceId) ?? null
    : null;
  const activeConfigSend: MixSendState | null = activeConfigSource
    ? snapshot.sends[activeConfigSource.id] ?? {
        sourceId: activeConfigSource.id,
        kind: activeConfigSource.kind,
        index: activeConfigSource.index,
        levelDb: MIX_INFINITY_DB,
        on: false,
        pan: 0,
        mode: 'PRE',
      }
    : null;

  const isEmptyGroups = activeView === 'groups' && groups.length === 0;

  return (
    <div className="flex h-[100dvh] w-full flex-col bg-black text-white overflow-hidden">
      {/* Feature 1: Single-Row Top Bar (All | Groups | Bus pill | Chat) */}
      <header
        data-testid="mixer-top-bar"
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr auto 1fr',
          gap: '8px',
        }}
        className="mix-top-bar shrink-0 items-center border-b border-white/10 bg-black pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2 pl-[calc(10px+env(safe-area-inset-left))] pr-[calc(10px+env(safe-area-inset-right))]"
      >
        {/* Left (justify-self: start): All | Groups segmented toggle */}
        <div
          role="group"
          aria-label="Mixer view"
          data-testid="mixer-view-toggle"
          style={{
            height: '36px',
            padding: '3px',
            borderRadius: '999px',
            background: '#07070a',
            border: '1px solid rgba(255,255,255,0.10)',
          }}
          className="justify-self-start inline-flex shrink-0 items-center gap-0.5"
        >
          <button
            type="button"
            data-testid="view-toggle-all"
            aria-pressed={activeView === 'all'}
            onClick={() => onSelectView('all')}
            style={
              activeView === 'all'
                ? {
                    color: '#fff',
                    background:
                      'linear-gradient(to bottom, rgba(255,255,255,0.13), rgba(255,255,255,0.07))',
                    border: '1px solid rgba(255,255,255,0.16)',
                  }
                : { border: '1px solid transparent' }
            }
            className={`inline-flex h-full items-center justify-center rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
              activeView === 'all' ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            All
          </button>

          <button
            type="button"
            data-testid="view-toggle-groups"
            aria-pressed={activeView === 'groups'}
            onClick={() => onSelectView('groups')}
            style={
              activeView === 'groups'
                ? {
                    color: '#fff',
                    background:
                      'linear-gradient(to bottom, rgba(255,255,255,0.13), rgba(255,255,255,0.07))',
                    border: '1px solid rgba(255,255,255,0.16)',
                  }
                : { border: '1px solid transparent' }
            }
            className={`inline-flex h-full items-center justify-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
              activeView === 'groups' ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Groups</span>
            {groups.length > 0 && (
              <span
                data-testid="groups-count-badge"
                className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-white/15 px-1 font-mono text-[9.5px] font-bold text-white"
              >
                {groups.length}
              </span>
            )}
          </button>
        </div>
        {/* Center (justify-self: center): Tappable Bus pill -> Bus 1–16 picker */}
        <button
          type="button"
          data-testid="mixer-bus-pill"
          aria-label="Select Your Mix"
          aria-haspopup="dialog"
          onClick={onOpenBusPicker}
          style={{ borderColor: busColor.rim }}
          className="justify-self-center inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border bg-white/[0.04] px-2.5 py-1.5 text-xs sm:text-sm font-semibold text-zinc-100 hover:bg-white/10 active:scale-[0.98] transition cursor-pointer"
        >
          <span
            aria-hidden="true"
            data-testid="mixer-bus-color-dot"
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{
              backgroundColor: busColor.hex,
              boxShadow: `0 0 6px ${busColor.glow}`,
            }}
          />
          <span className="truncate">
            {bus.name}
            <span className="text-zinc-400"> · Bus {bus.busIndex}</span>
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
        </button>

        {/* Right (justify-self: end): Chat return pill — same thumb spot as the Chat view Mix button */}
        <button
          type="button"
          data-testid="mixer-chat-button"
          onClick={onReturnToChat}
          style={{
            minHeight: '38px',
            border: '1px solid rgba(255,255,255,0.12)',
            background: 'rgba(255,255,255,0.08)',
          }}
          className="justify-self-end inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 active:scale-95 transition cursor-pointer whitespace-nowrap"
        >
          <MessageSquare className="h-3.5 w-3.5 shrink-0" />
          <span>Chat</span>
        </button>

      </header>

      {/* Main Mixer Area */}
      {isEmptyGroups ? (
        <main
          aria-label="Custom Groups"
          className="flex flex-1 min-h-0 items-center justify-center px-6 pb-[calc(1rem+env(safe-area-inset-bottom))]"
        >
          <button
            type="button"
            data-testid="empty-add-group-card"
            onClick={onOpenCreateGroup}
            className="flex w-full max-w-[270px] flex-col items-center justify-center gap-2 rounded-3xl border-2 border-dashed border-white/18 bg-white/[0.025] px-6 py-9 text-center hover:border-white/32 hover:bg-white/[0.05] active:scale-[0.98] transition cursor-pointer"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] text-white">
              <Plus className="h-6 w-6" />
            </span>
            <span className="mt-1 font-display text-base font-semibold text-white">
              Add Group
            </span>
            <span className="text-xs leading-relaxed text-zinc-400">
              Combine channels into one group fader
            </span>
          </button>
        </main>
      ) : (
        <>
          {/* Horizontal Fader Rail: native swipe/scroll, synced both ways with the bottom minimap */}
          <main
            ref={railViewportRef}
            aria-label="Live Fader Mixer"
            data-testid="fader-rail-viewport"
            onScroll={onRailScroll}
            style={{ touchAction: 'pan-x' }}
            className="mix-fader-rail relative flex-1 min-h-0 overflow-x-auto overflow-y-hidden pt-2 pb-2 pl-[calc(10px+env(safe-area-inset-left))] pr-[calc(10px+env(safe-area-inset-right))]"
          >
            <div
              ref={railTrackRef}
              data-testid="fader-rail-track"
              className="flex h-full w-max items-stretch gap-2"
            >
              {activeView === 'all' ? (
                <>
                  {visibleSources.map((src) => {
                    const send: MixSendState = snapshot.sends[src.id] ?? {
                      sourceId: src.id,
                      kind: src.kind,
                      index: src.index,
                      levelDb: MIX_INFINITY_DB,
                      on: false,
                      pan: 0,
                      mode: 'PRE',
                    };
                    return (
                      <FaderStrip
                        key={src.id}
                        source={src}
                        send={send}
                        meterDb={metersBySourceId[src.id]}
                        isMe={meSet.has(src.id)}
                        isConfigOpen={activeConfigSourceId === src.id}
                        onOpenConfig={onOpenChannelConfig}
                        onDrag={onDragFader}
                        onCommit={onCommitFader}
                        onToggleOn={onToggleSendOn}
                      />
                    );
                  })}

                  {/* Master Fader at far right end of rail */}
                  <MasterFaderStrip
                    bus={bus}
                    masterDb={snapshot.masterDb}
                    sliderRef={masterSliderRef}
                    onDragMaster={onDragMaster}
                    onCommitMaster={onCommitMaster}
                  />
                </>
              ) : (
                <>
                  {groups.map((grp) => {
                    const memberSources = grp.sourceIds
                      .map((id) => sourcesById.get(id))
                      .filter((s): s is MixSourceInfo => Boolean(s));
                    return (
                      <GroupFaderStrip
                        key={grp.id}
                        group={grp}
                        memberSources={memberSources}
                        sends={snapshot.sends}
                        onEditGroup={onOpenEditGroup}
                        onDragGroup={(updates) => {
                          if (onDragMultipleFaders) {
                            onDragMultipleFaders(updates);
                          } else {
                            for (const u of updates) onDragFader(u.source, u.levelDb);
                          }
                        }}
                        onCommitGroup={async (updates) => {
                          if (onCommitMultipleFaders) {
                            await onCommitMultipleFaders(updates);
                          } else {
                            for (const u of updates) {
                              await onCommitFader(u.source, u.levelDb, u.dragStartLevelDb);
                            }
                          }
                        }}
                        onToggleGroupOn={async (members, nextOn) => {
                          if (onSetMultipleSendOn) {
                            await onSetMultipleSendOn(members, nextOn);
                          } else {
                            for (const m of members) {
                              const cur = snapshot.sends[m.id]?.on ?? false;
                              if (cur !== nextOn) await onToggleSendOn(m);
                            }
                          }
                        }}
                      />
                    );
                  })}

                  {/* Slimmer dashed + Add Group strip before Master */}
                  <button
                    type="button"
                    data-testid="inline-add-group-strip"
                    aria-label="Add Group"
                    onClick={onOpenCreateGroup}
                    className="flex h-full w-[68px] shrink-0 flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-white/16 bg-white/[0.02] px-2 text-center text-zinc-400 hover:border-white/30 hover:bg-white/[0.05] hover:text-white active:scale-[0.98] transition cursor-pointer"
                  >
                    <Plus className="h-5 w-5" />
                    <span className="font-mono text-[10px] font-semibold leading-tight">
                      Add Group
                    </span>
                  </button>

                  {/* Master Fader at far right end of Groups rail */}
                  <MasterFaderStrip
                    bus={bus}
                    masterDb={snapshot.masterDb}
                    sliderRef={masterSliderRef}
                    onDragMaster={onDragMaster}
                    onCommitMaster={onCommitMaster}
                  />
                </>
              )}
            </div>
          </main>

          {/* Feature 2: VS Code–Style Bottom Minimap Scrollbar Dock */}
          <MixMinimapDock
            mode={activeView}
            sources={visibleSources}
            sends={snapshot.sends}
            groups={groups}
            masterDb={snapshot.masterDb}
            meSet={meSet}
            scrollRatio={scrollRatio}
            visibleFraction={visibleFraction}
            visibleRange={visibleRange}
            onScrub={onScrubMinimap}
          />
        </>
      )}

      {/* Feature 4: Per-Channel Stereo Pan & Send Mode Popover */}
      {activeConfigSource && activeConfigSend && (
        <ChannelConfigPopover
          source={activeConfigSource}
          send={activeConfigSend}
          anchor={activeConfigAnchor}
          onDragPan={(src, pan) => onDragSendPan?.(src, pan)}
          onCommitPan={async (src, pan) => {
            await onCommitSendPan?.(src, pan);
          }}
          onChangeMode={async (src, mode) => {
            await onSetSendMode?.(src, mode);
          }}
          onClose={onCloseChannelConfig}
        />
      )}

      {/* Feature 5: Edit / Create Custom Group Bottom Sheet */}
      <GroupEditorSheet
        open={groupEditorOpen}
        editingGroup={editingGroup}
        sources={sources}
        onSave={(group) => onSaveCustomGroup?.(group)}
        onDelete={onDeleteCustomGroup}
        onClose={onCloseGroupEditor}
      />
    </div>
  );
}

export function LiveFaderMixer(props: LiveFaderMixerProps) {
  const { sources, effectiveMeSourceIds, hideUnusedChannels, customGroups = [], bus } = props;

  const [activeView, setActiveView] = useState<MixerViewTab>('all');
  const [scrollRatioByView, setScrollRatioByView] = useState<Record<MixerViewTab, number>>({
    all: 0,
    groups: 0,
  });
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 393,
  );
  const [trackWidth, setTrackWidth] = useState<number>(0);

  const [activeConfigSourceId, setActiveConfigSourceId] = useState<string | null>(null);
  const [activeConfigAnchor, setActiveConfigAnchor] = useState<ChannelConfigAnchor | null>(null);

  const [groupEditorOpen, setGroupEditorOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<MixCustomGroup | null>(null);

  const railViewportRef = useRef<HTMLDivElement>(null);
  const railTrackRef = useRef<HTMLDivElement>(null);
  const masterSliderRef = useRef<HTMLDivElement>(null);
  const meSet = useMemo(() => new Set(effectiveMeSourceIds), [effectiveMeSourceIds]);

  const visibleSources = useMemo(() => {
    if (!hideUnusedChannels) return sources;
    return sources.filter((s) => !s.isUnused || meSet.has(s.id));
  }, [sources, hideUnusedChannels, meSet]);

  // Close open channel popover if bus or view changes
  useEffect(() => {
    setActiveConfigSourceId(null);
    setActiveConfigAnchor(null);
  }, [bus.busIndex, activeView]);

  // Attempt landscape orientation lock where supported (gracefully ignored on iOS Safari / desktop)
  useEffect(() => {
    const orient =
      typeof screen !== 'undefined'
        ? (screen.orientation as ScreenOrientation & {
            lock?: (mode: string) => Promise<void>;
            unlock?: () => void;
          })
        : undefined;
    if (orient?.lock) {
      void orient.lock('landscape').catch(() => {});
    }
    return () => {
      try {
        orient?.unlock?.();
      } catch {
        // Ignore unlock errors on unsupported browsers
      }
    };
  }, []);

  // Measure rail viewport and track width for smooth minimap lens & horizontal translation
  const measureRail = useCallback(() => {
    const vp = railViewportRef.current;
    const tr = railTrackRef.current;
    if (vp) {
      const style = window.getComputedStyle(vp);
      const padL = Number.parseFloat(style.paddingLeft) || 0;
      const padR = Number.parseFloat(style.paddingRight) || 0;
      setViewportWidth(Math.max(1, vp.clientWidth - padL - padR));
    }
    if (tr) {
      setTrackWidth(tr.scrollWidth);
    }
  }, []);

  useEffect(() => {
    measureRail();
    const vp = railViewportRef.current;
    const tr = railTrackRef.current;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => measureRail());
      if (vp) ro.observe(vp);
      if (tr) ro.observe(tr);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measureRail);
    return () => window.removeEventListener('resize', measureRail);
  }, [measureRail, activeView, visibleSources.length, customGroups.length]);

  const estimatedStripCount =
    activeView === 'all' ? visibleSources.length + 1 : customGroups.length + 2;
  const fallbackStripWidth = 86;
  const effectiveViewportW = Math.max(1, viewportWidth);
  const effectiveTrackW =
    trackWidth > 0 ? trackWidth : estimatedStripCount * fallbackStripWidth - 8;
  const maxScrollPx = Math.max(0, effectiveTrackW - effectiveViewportW);
  const visibleFraction =
    effectiveTrackW > 0 ? Math.min(1, effectiveViewportW / effectiveTrackW) : 1;

  const scrollRatio = maxScrollPx > 0 ? scrollRatioByView[activeView] : 0;
  const scrollOffsetPx = Math.round(scrollRatio * maxScrollPx);

  const visibleRange = useMemo(() => {
    const totalSources = visibleSources.length;
    if (totalSources === 0) return { start: 0, end: 0, totalSources: 0 };
    const totalItems = totalSources + 1; // + Master
    const avgItemWidth = effectiveTrackW / totalItems;
    const firstIdx = Math.min(
      totalSources - 1,
      Math.max(0, Math.floor(scrollOffsetPx / Math.max(1, avgItemWidth))),
    );
    const visibleCount = Math.max(1, Math.round(effectiveViewportW / Math.max(1, avgItemWidth)));
    const lastIdx = Math.min(totalSources - 1, firstIdx + visibleCount - 1);
    return {
      start: firstIdx + 1,
      end: Math.max(firstIdx + 1, lastIdx + 1),
      totalSources,
    };
  }, [visibleSources.length, effectiveTrackW, effectiveViewportW, scrollOffsetPx]);

  const scrollRatioRef = useRef(scrollRatioByView);
  scrollRatioRef.current = scrollRatioByView;

  const railMaxScroll = (vp: HTMLDivElement): number =>
    Math.max(0, vp.scrollWidth - vp.clientWidth);

  const handleScrubMinimap = useCallback(
    (nextRatio: number) => {
      setActiveConfigSourceId(null);
      setActiveConfigAnchor(null);
      const clamped = Math.max(0, Math.min(1, nextRatio));
      const vp = railViewportRef.current;
      if (vp) {
        vp.scrollLeft = clamped * railMaxScroll(vp);
      }
      setScrollRatioByView((prev) => ({
        ...prev,
        [activeView]: clamped,
      }));
    },
    [activeView],
  );

  const handleRailScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      const max = railMaxScroll(vp);
      const ratio = max > 0 ? Math.max(0, Math.min(1, vp.scrollLeft / max)) : 0;
      setScrollRatioByView((prev) =>
        Math.abs(prev[activeView] - ratio) < 0.0005 ? prev : { ...prev, [activeView]: ratio },
      );
    },
    [activeView],
  );

  // Restore the saved horizontal position for this view when the rail mounts or the view switches.
  useEffect(() => {
    const vp = railViewportRef.current;
    if (!vp) return;
    const ratio = scrollRatioRef.current[activeView] ?? 0;
    vp.scrollLeft = ratio * railMaxScroll(vp);
  }, [activeView, visibleSources.length, customGroups.length]);

  const handleOpenChannelConfig = useCallback((sourceId: string, anchorEl: HTMLElement) => {
    setActiveConfigSourceId((prev) => {
      if (prev === sourceId) {
        setActiveConfigAnchor(null);
        return null;
      }
      const rect = anchorEl.getBoundingClientRect();
      setActiveConfigAnchor({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        bottom: rect.bottom,
      });
      return sourceId;
    });
  }, []);

  const handleCloseChannelConfig = useCallback(() => {
    setActiveConfigSourceId(null);
    setActiveConfigAnchor(null);
  }, []);

  const handleOpenCreateGroup = useCallback(() => {
    setEditingGroup(null);
    setGroupEditorOpen(true);
  }, []);

  const handleOpenEditGroup = useCallback((group: MixCustomGroup) => {
    setEditingGroup(group);
    setGroupEditorOpen(true);
  }, []);

  const handleCloseGroupEditor = useCallback(() => {
    setGroupEditorOpen(false);
    setEditingGroup(null);
  }, []);

  return (
    <LiveFaderMixerView
      {...props}
      activeView={activeView}
      visibleSources={visibleSources}
      groups={customGroups}
      meSet={meSet}
      scrollRatio={scrollRatio}
      scrollOffsetPx={scrollOffsetPx}
      visibleFraction={visibleFraction}
      visibleRange={visibleRange}
      activeConfigSourceId={activeConfigSourceId}
      activeConfigAnchor={activeConfigAnchor}
      groupEditorOpen={groupEditorOpen}
      editingGroup={editingGroup}
      railViewportRef={railViewportRef}
      railTrackRef={railTrackRef}
      masterSliderRef={masterSliderRef}
      onSelectView={setActiveView}
      onScrubMinimap={handleScrubMinimap}
      onRailScroll={handleRailScroll}
      onOpenChannelConfig={handleOpenChannelConfig}
      onCloseChannelConfig={handleCloseChannelConfig}
      onOpenCreateGroup={handleOpenCreateGroup}
      onOpenEditGroup={handleOpenEditGroup}
      onCloseGroupEditor={handleCloseGroupEditor}
    />
  );
}
