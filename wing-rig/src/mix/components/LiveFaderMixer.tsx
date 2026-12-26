import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, Minus, Plus, User } from 'lucide-react';
import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
  MIX_MIN_LEVEL_DB,
  clampMusicianFaderLevelDb,
} from '../sandbox';
import type {
  MixBusInfo,
  MixBusSnapshot,
  MixConnectionStatus,
  MixSendState,
  MixSourceInfo,
} from '../types';
import {
  formatMixDb,
  formatStripDb,
  getConnectionDotColor,
  getWingStageColor,
} from '../wingColors';
import { WingStageIcon } from './WingStageIcon';

interface LiveFaderMixerProps {
  bus: MixBusInfo;
  sources: MixSourceInfo[];
  snapshot: MixBusSnapshot;
  metersBySourceId: Record<string, number>;
  connectionStatus: MixConnectionStatus;
  effectiveMeSourceIds: string[];
  hideUnusedChannels: boolean;
  onReturnToChat: () => void;
  onDragFader: (source: MixSourceInfo, levelDb: number) => void;
  onCommitFader: (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => Promise<void>;
  onToggleSendOn: (source: MixSourceInfo) => Promise<void>;
  onDragMaster: (levelDb: number) => void;
  onCommitMaster: (levelDb: number) => Promise<void>;
}

/**
 * Audio-taper fader curve mapping send dB (-90..+3 dB) <-> normalized position (0..1)
 * so the useful -20..+3 dB region has comfortable stage resolution.
 */
export function sendDbToFaderPosition(db: number): number {
  if (!Number.isFinite(db) || db <= MIX_MIN_LEVEL_DB) return 0;
  const clamped = Math.max(MIX_MIN_LEVEL_DB, Math.min(MIX_EAR_SAFETY_MAX_DB, db));
  // Piecewise smooth taper:
  // 0.00 -> -90 dB, 0.25 -> -30 dB, 0.78 -> 0 dB, 1.00 -> +3 dB
  if (clamped >= 0) {
    return 0.78 + (clamped / MIX_EAR_SAFETY_MAX_DB) * 0.22;
  }
  if (clamped >= -30) {
    return 0.25 + ((clamped + 30) / 30) * 0.53;
  }
  return ((clamped + 90) / 60) * 0.25;
}

export function faderPositionToSendDb(pos: number): number {
  const clamped = Math.max(0, Math.min(1, pos));
  if (clamped <= 0.01) return MIX_INFINITY_DB;
  let db: number;
  if (clamped >= 0.78) {
    db = ((clamped - 0.78) / 0.22) * MIX_EAR_SAFETY_MAX_DB;
  } else if (clamped >= 0.25) {
    db = -30 + ((clamped - 0.25) / 0.53) * 30;
  } else {
    db = -90 + (clamped / 0.25) * 60;
  }
  return Math.round(db * 10) / 10;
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
  onDrag: (source: MixSourceInfo, levelDb: number) => void;
  onCommit: (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => Promise<void>;
  onToggleOn: (source: MixSourceInfo) => Promise<void>;
  stripRef?: (el: HTMLDivElement | null) => void;
}

function FaderStrip({
  source,
  send,
  meterDb,
  isMe,
  onDrag,
  onCommit,
  onToggleOn,
  stripRef,
}: FaderStripProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<{
    pointerId: number;
    startLevelDb: number;
    lastLevelDb: number;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const color = getWingStageColor(source.col);
  const faderPos = sendDbToFaderPosition(send.levelDb);
  const meterPct = meterDbToHeightPct(meterDb);
  const unityPos = sendDbToFaderPosition(0);

  const computeDbFromClientY = (clientY: number): number => {
    const track = trackRef.current;
    if (!track) return send.levelDb;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return send.levelDb;
    const relFromBottom = (rect.bottom - clientY) / rect.height;
    return faderPositionToSendDb(relFromBottom);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const nextDb = computeDbFromClientY(e.clientY);
    draggingRef.current = {
      pointerId: e.pointerId,
      startLevelDb: send.levelDb,
      lastLevelDb: nextDb,
    };
    setIsDragging(true);
    onDrag(source, nextDb);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const nextDb = computeDbFromClientY(e.clientY);
    drag.lastLevelDb = nextDb;
    onDrag(source, nextDb);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    draggingRef.current = null;
    setIsDragging(false);
    const finalDb = computeDbFromClientY(e.clientY);
    void onCommit(source, finalDb, drag.startLevelDb);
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
      ref={stripRef}
      data-source-id={source.id}
      style={isMe ? { borderColor: color.rim, backgroundColor: 'rgba(255, 255, 255, 0.045)' } : undefined}
      className={`mix-fader-strip flex h-full shrink-0 flex-col rounded-2xl border bg-[#09090d] overflow-hidden select-none transition-colors ${
        isMe ? '' : 'border-white/8'
      } ${!send.on ? 'opacity-70' : ''}`}
    >
      {/* Solid flat horizontal WING console color bar at top */}
      <div
        aria-hidden="true"
        className="h-2 w-full shrink-0"
        style={{ backgroundColor: color.hex }}
      />

      {/* Channel name + ME badge + live dB readout */}
      <div className="px-1.5 pt-2 pb-1.5 text-center shrink-0">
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
          className="mt-0.5 truncate text-[12px] font-semibold leading-tight text-zinc-100"
        >
          {source.name}
        </div>
        <div className="mt-1 font-mono text-[11px] font-semibold text-zinc-300">
          {formatStripDb(send.levelDb)}
        </div>
      </div>

      {/* Tall vertical fader track + tactile thumb + thin live green signal meter bar alongside */}
      <div className="flex flex-1 min-h-[160px] items-stretch justify-center gap-2 px-2 py-2">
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
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onKeyDown={handleKeyDown}
          style={{ touchAction: 'none' }}
          className="relative flex w-10 cursor-ns-resize items-center justify-center focus:outline-none"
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

          {/* Tactile fader thumb */}
          <div
            aria-hidden="true"
            style={{
              bottom: `calc(${Math.round(faderPos * 100)}% - 18px)`,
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

interface MasterFaderStripProps {
  bus: MixBusInfo;
  masterDb: number;
  sliderRef: React.RefObject<HTMLDivElement | null>;
  onDragMaster: (levelDb: number) => void;
  onCommitMaster: (levelDb: number) => Promise<void>;
}

export function computeNudgedMasterDb(masterDb: number, deltaDb: number): number {
  const base = masterDb <= MIX_MIN_LEVEL_DB ? (deltaDb > 0 ? -18 : MIX_INFINITY_DB) : masterDb;
  return base === MIX_INFINITY_DB
    ? MIX_INFINITY_DB
    : clampMusicianFaderLevelDb(base + deltaDb);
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

function MasterFaderStripView({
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
  const busColor = getWingStageColor(bus.col);
  const faderPos = sendDbToFaderPosition(masterDb);
  const unityPos = sendDbToFaderPosition(0);
  const atMax = masterDb >= MIX_EAR_SAFETY_MAX_DB;
  const atMin = masterDb <= MIX_MIN_LEVEL_DB;

  return (
    <aside
      aria-label={`Bus ${bus.busIndex} Master fader`}
      className="flex h-full shrink-0 border-l border-white/12 bg-[#050508] pl-2 pr-[calc(0.5rem+env(safe-area-inset-right))] pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))]"
    >
      <div
        data-master-bus={bus.busIndex}
        style={{ borderColor: busColor.rim, backgroundColor: 'rgba(255, 255, 255, 0.04)' }}
        className="mix-fader-strip flex h-full shrink-0 flex-col rounded-2xl border overflow-hidden select-none"
      >
        {/* Solid active-bus WING console color bar */}
        <div
          aria-hidden="true"
          className="h-2 w-full shrink-0"
          style={{ backgroundColor: busColor.hex }}
        />

        {/* Master header + live dB readout */}
        <div className="px-1.5 pt-2 pb-1.5 text-center shrink-0">
          <div className="flex items-center justify-center">
            <span
              className="rounded px-1.5 py-0 text-[9px] font-bold tracking-wider text-black"
              style={{ backgroundColor: busColor.hex }}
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
        <div className="flex flex-1 min-h-[160px] items-stretch justify-center px-2 py-2">
          <div
            ref={sliderRef}
            role="slider"
            tabIndex={0}
            aria-label={`Bus ${bus.busIndex} Master level`}
            aria-valuemin={MIX_MIN_LEVEL_DB}
            aria-valuemax={MIX_EAR_SAFETY_MAX_DB}
            aria-valuenow={masterDb <= MIX_MIN_LEVEL_DB ? MIX_MIN_LEVEL_DB : masterDb}
            aria-valuetext={formatMixDb(masterDb)}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onKeyDown={onKeyDown}
            style={{ touchAction: 'none' }}
            className="relative flex w-11 cursor-ns-resize items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 rounded-lg"
          >
            {/* Groove background */}
            <div className="relative h-full w-3 overflow-hidden rounded-full bg-zinc-900 ring-1 ring-white/15">
              {/* Bus-colored fill */}
              <div
                className="absolute inset-x-0 bottom-0 rounded-full transition-[height] duration-75"
                style={{
                  height: `${Math.round(faderPos * 100)}%`,
                  backgroundColor: busColor.hex,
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

            {/* Tactile master fader thumb */}
            <div
              aria-hidden="true"
              style={{
                bottom: `calc(${Math.round(faderPos * 100)}% - 18px)`,
                borderColor: isDragging ? busColor.hex : busColor.rim,
                boxShadow: isDragging
                  ? `0 0 16px ${busColor.glow}, 0 4px 12px rgba(0,0,0,0.85)`
                  : '0 3px 10px rgba(0,0,0,0.8)',
              }}
              className="pointer-events-none absolute left-1/2 flex h-9 w-8.5 -translate-x-1/2 flex-col items-center justify-center gap-1 rounded-lg border bg-gradient-to-b from-zinc-600 via-zinc-800 to-zinc-900"
            >
              <span className="h-[1.5px] w-5 rounded-full bg-white/80" />
              <span className="h-[1px] w-3.5 rounded-full bg-black/75" />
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
            style={
              !atMax
                ? { borderColor: busColor.rim, backgroundColor: busColor.bgTint }
                : undefined
            }
            className="flex h-8 items-center justify-center rounded-full border border-white/12 text-white hover:brightness-110 active:scale-95 disabled:opacity-35 transition cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </aside>
  );
}

/**
 * Toggleable Bus Master fader strip on the right edge of the Live Fader Mixer.
 * Hidden by default; toggled open/closed from the top-right Master dB header button.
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
  const draggingRef = useRef<{ pointerId: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const computeDbFromClientY = (clientY: number): number => {
    const track = sliderRef.current;
    if (!track) return masterDb;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return masterDb;
    const relFromBottom = (rect.bottom - clientY) / rect.height;
    return faderPositionToSendDb(relFromBottom);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const nextDb = computeDbFromClientY(e.clientY);
    draggingRef.current = { pointerId: e.pointerId };
    setIsDragging(true);
    onDragMaster(nextDb);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const nextDb = computeDbFromClientY(e.clientY);
    onDragMaster(nextDb);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    draggingRef.current = null;
    setIsDragging(false);
    const finalDb = computeDbFromClientY(e.clientY);
    void onCommitMaster(finalDb);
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
  visibleSources: MixSourceInfo[];
  meSet: ReadonlySet<string>;
  masterOpen: boolean;
  onToggleMaster: () => void;
  onScrollToMe: () => void;
  setStripElement: (sourceId: string, el: HTMLDivElement | null) => void;
  masterSliderRef: React.RefObject<HTMLDivElement | null>;
}

export function LiveFaderMixerView({
  bus,
  visibleSources,
  snapshot,
  metersBySourceId,
  connectionStatus,
  effectiveMeSourceIds,
  meSet,
  masterOpen,
  onReturnToChat,
  onToggleMaster,
  onScrollToMe,
  setStripElement,
  masterSliderRef,
  onDragFader,
  onCommitFader,
  onToggleSendOn,
  onDragMaster,
  onCommitMaster,
}: LiveFaderMixerViewProps) {
  const busColor = getWingStageColor(bus.col);
  const statusDotColor = getConnectionDotColor(connectionStatus);

  return (
    <div className="flex h-[100dvh] w-full flex-col bg-black text-white overflow-hidden">
      {/* Slim top bar */}
      <header className="flex min-h-[calc(3.5rem+env(safe-area-inset-top))] shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#050507]/95 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2 pl-[calc(0.625rem+env(safe-area-inset-left))] pr-[calc(0.625rem+env(safe-area-inset-right))] sm:pl-[calc(1rem+env(safe-area-inset-left))] sm:pr-[calc(1rem+env(safe-area-inset-right))] backdrop-blur-md">
        {/* Left: Chat return pill */}
        <button
          type="button"
          onClick={onReturnToChat}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-white/12 bg-white/8 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-white/15 active:scale-95 transition cursor-pointer"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          <span>Chat</span>
        </button>

        {/* Center: [bus icon] [status dot] Bus Name · Bus N */}
        <div
          style={{ borderColor: busColor.rim }}
          className="flex min-w-0 items-center gap-2 rounded-full border bg-white/[0.04] px-3 py-1.5"
        >
          <WingStageIcon
            icon={bus.icon}
            label={bus.name}
            color={busColor.hex}
            className="h-4 w-4 shrink-0"
          />
          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: statusDotColor }}
          />
          <span className="truncate text-xs sm:text-sm font-semibold text-zinc-100">
            {bus.name}
            <span className="text-zinc-500"> · Bus {bus.busIndex}</span>
          </span>
        </div>

        {/* Right: Me jump (if mapped) + Master fader toggle pill */}
        <div className="flex items-center gap-1.5 shrink-0">
          {effectiveMeSourceIds.length > 0 && (
            <button
              type="button"
              onClick={onScrollToMe}
              title="Scroll to your Me channel"
              style={{ borderColor: busColor.rim, color: busColor.hex }}
              className="hidden xs:inline-flex sm:inline-flex min-h-[36px] items-center gap-1 rounded-full border bg-white/[0.04] px-2.5 py-1 text-[11px] font-semibold hover:bg-white/10 active:scale-95 transition cursor-pointer"
            >
              <User className="h-3 w-3" />
              <span>Me</span>
            </button>
          )}
          <button
            type="button"
            data-testid="master-toggle-button"
            onClick={onToggleMaster}
            aria-expanded={masterOpen}
            aria-pressed={masterOpen}
            aria-label={`Master level ${formatMixDb(snapshot.masterDb)}`}
            title={masterOpen ? 'Hide Master fader' : 'Show Master fader'}
            style={
              masterOpen
                ? {
                    borderColor: busColor.hex,
                    backgroundColor: busColor.bgTint,
                    boxShadow: `0 0 10px ${busColor.glow}`,
                  }
                : { borderColor: busColor.rim }
            }
            className={`inline-flex min-h-[36px] items-center rounded-full border px-2.5 py-1.5 font-mono text-[11px] font-semibold transition active:scale-95 cursor-pointer ${
              masterOpen ? 'text-white' : 'bg-zinc-950 text-zinc-100 hover:bg-white/10'
            }`}
          >
            <span
              className={`hidden sm:inline mr-1 ${masterOpen ? 'text-zinc-200' : 'text-zinc-400'}`}
            >
              Master
            </span>
            <span>{formatMixDb(snapshot.masterDb)}</span>
          </button>
        </div>
      </header>

      {/* Horizontally scrollable 48-channel fader bank + toggleable right-edge Master fader strip */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <main
          aria-label="Live Fader Mixer"
          style={{ touchAction: 'pan-x' }}
          className={`mix-fader-bank flex flex-1 gap-2 overflow-x-auto overflow-y-hidden pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))] pl-[calc(0.625rem+env(safe-area-inset-left))] sm:pl-[calc(0.75rem+env(safe-area-inset-left))] ${
            masterOpen
              ? 'pr-2.5 sm:pr-3'
              : 'pr-[calc(0.625rem+env(safe-area-inset-right))] sm:pr-[calc(0.75rem+env(safe-area-inset-right))]'
          }`}
        >
          {visibleSources.map((src) => {
            const send: MixSendState = snapshot.sends[src.id] ?? {
              sourceId: src.id,
              kind: src.kind,
              index: src.index,
              levelDb: MIX_INFINITY_DB,
              on: false,
            };
            return (
              <FaderStrip
                key={src.id}
                source={src}
                send={send}
                meterDb={metersBySourceId[src.id]}
                isMe={meSet.has(src.id)}
                onDrag={onDragFader}
                onCommit={onCommitFader}
                onToggleOn={onToggleSendOn}
                stripRef={(el) => setStripElement(src.id, el)}
              />
            );
          })}
        </main>

        {masterOpen && (
          <MasterFaderStrip
            bus={bus}
            masterDb={snapshot.masterDb}
            sliderRef={masterSliderRef}
            onDragMaster={onDragMaster}
            onCommitMaster={onCommitMaster}
          />
        )}
      </div>
    </div>
  );
}

export { MasterFaderStripView };

export function LiveFaderMixer(props: LiveFaderMixerProps) {
  const { sources, effectiveMeSourceIds, hideUnusedChannels } = props;
  const [masterOpen, setMasterOpen] = useState(false);
  const stripElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const masterSliderRef = useRef<HTMLDivElement>(null);
  const meSet = useMemo(() => new Set(effectiveMeSourceIds), [effectiveMeSourceIds]);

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

  // Allow Escape key to hide the Master fader strip when open
  useEffect(() => {
    if (!masterOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMasterOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [masterOpen]);

  const visibleSources = useMemo(() => {
    if (!hideUnusedChannels) return sources;
    return sources.filter((s) => !s.isUnused || meSet.has(s.id));
  }, [sources, hideUnusedChannels, meSet]);

  const scrollToMe = () => {
    const firstMeId = effectiveMeSourceIds.find((id) => stripElementsRef.current.has(id));
    if (!firstMeId) return;
    const el = stripElementsRef.current.get(firstMeId);
    el?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  };

  const setStripElement = (sourceId: string, el: HTMLDivElement | null) => {
    if (el) stripElementsRef.current.set(sourceId, el);
    else stripElementsRef.current.delete(sourceId);
  };

  return (
    <LiveFaderMixerView
      {...props}
      visibleSources={visibleSources}
      meSet={meSet}
      masterOpen={masterOpen}
      onToggleMaster={() => setMasterOpen((open) => !open)}
      onScrollToMe={scrollToMe}
      setStripElement={setStripElement}
      masterSliderRef={masterSliderRef}
    />
  );
}
