import type { CSSProperties } from 'react';
import type { MixSendState } from '../types';

export const METER_SILENT_FLOOR_DB = -90;
export const METER_SCALE_MIN_DB = -60;
export const METER_SCALE_MAX_DB = 0;
export const METER_CLIP_THRESHOLD_DB = -0.5;

/**
 * Maps a meter level in dBFS to a 0..100 bar height percentage using the app's
 * -60..0 dBFS perceptual curve: `((db + 60) / 60) ^ 1.25 * 100`.
 */
export function meterDbToHeightPct(db: number | undefined): number {
  if (typeof db !== 'number' || !Number.isFinite(db) || db <= METER_SCALE_MIN_DB) {
    return 0;
  }
  if (db >= METER_SCALE_MAX_DB) {
    return 100;
  }
  return Math.pow((db + 60) / 60, 1.25) * 100;
}

export interface ChannelMeterInput {
  preFaderDb?: number;
  postFaderDb?: number;
  send: Pick<MixSendState, 'on' | 'levelDb' | 'mode'>;
}

export interface ChannelMeterState {
  preDb: number;
  /** Post-send level in dBFS, or -Infinity when silent, send is off, or post-fader meter is unavailable */
  postSendDb: number;
  prePct: number;
  postPct: number;
  preClip: boolean;
  postClip: boolean;
  clip: boolean;
  showBoostNotch: boolean;
}

/**
 * Computes the effective post-send level (what reaches the musician's bus):
 * - TAP (PRE) sends: pre-fader meter + send level (dB)
 * - POST sends: channel post-fader meter + send level (dB); if postFaderDb is absent
 *   (older bridge), returns -Infinity so the UI falls back to showing pre-fader only.
 * - Send OFF, send <= -90 dB, or tap level <= -90 dB: returns -Infinity (silent).
 */
export function computePostSendDb({
  preFaderDb,
  postFaderDb,
  send,
}: ChannelMeterInput): number {
  if (!send.on || !Number.isFinite(send.levelDb) || send.levelDb <= METER_SILENT_FLOOR_DB) {
    return -Infinity;
  }
  const tapDb = send.mode === 'POST' ? postFaderDb : preFaderDb;
  if (typeof tapDb !== 'number' || !Number.isFinite(tapDb) || tapDb <= METER_SILENT_FLOOR_DB) {
    return -Infinity;
  }
  return tapDb + send.levelDb;
}

export function computeChannelMeterState(input: ChannelMeterInput): ChannelMeterState {
  const preDb =
    typeof input.preFaderDb === 'number' && Number.isFinite(input.preFaderDb)
      ? input.preFaderDb
      : METER_SILENT_FLOOR_DB;
  const postSendDb = computePostSendDb(input);
  const prePct = meterDbToHeightPct(preDb);
  const postPct = meterDbToHeightPct(postSendDb);
  const preClip = preDb >= METER_CLIP_THRESHOLD_DB;
  const postClip = Number.isFinite(postSendDb) && postSendDb >= METER_CLIP_THRESHOLD_DB;
  return {
    preDb,
    postSendDb,
    prePct,
    postPct,
    preClip,
    postClip,
    clip: preClip || postClip,
    showBoostNotch: postPct > prePct,
  };
}

export interface ChannelMeterProps {
  sourceId: string;
  preFaderDb?: number;
  postFaderDb?: number;
  send: Pick<MixSendState, 'on' | 'levelDb' | 'mode'>;
}

/**
 * Concept A overlay channel meter for `/mix` channel strips:
 * - Pre-fader fill rendered at 25% opacity
 * - Post-send fill rendered at 100% opacity on top
 * - 2 px dark boost notch at the pre-fader height when post-send exceeds pre-fader
 * - 5 px rounded clip light above the track when pre-fader or post-send >= -0.5 dBFS
 */
export function ChannelMeter({
  sourceId,
  preFaderDb,
  postFaderDb,
  send,
}: ChannelMeterProps) {
  const state = computeChannelMeterState({ preFaderDb, postFaderDb, send });
  const style = {
    '--mix-meter-pre': `${state.prePct}%`,
  } as CSSProperties;

  return (
    <div
      className="mix-channel-meter"
      style={style}
      aria-hidden="true"
      data-testid={`channel-meter-${sourceId}`}
      data-pre={state.preDb}
      data-post={Number.isFinite(state.postSendDb) ? state.postSendDb : 'off'}
    >
      <div
        data-testid={`channel-meter-clip-${sourceId}`}
        className={`mix-channel-meter-clip${state.clip ? ' mix-channel-meter-clip-on' : ''}`}
      />
      <div className="mix-channel-meter-track">
        <div
          data-testid={`channel-meter-pre-${sourceId}`}
          className="mix-channel-meter-fill mix-channel-meter-pre"
          style={{ height: `${state.prePct}%` }}
        />
        <div
          data-testid={`channel-meter-post-${sourceId}`}
          className="mix-channel-meter-fill mix-channel-meter-post"
          style={{ height: `${state.postPct}%` }}
        />
        {state.showBoostNotch && (
          <div
            data-testid={`channel-meter-boost-${sourceId}`}
            className="mix-channel-meter-boost-mark"
          />
        )}
      </div>
    </div>
  );
}
