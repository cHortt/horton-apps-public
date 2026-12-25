/**
 * Behringer WING scribble-strip color (`col`, 1..18) and icon (`icon`) mappings
 * tuned for pure OLED black (#000000) stage visibility with minimal glare.
 */

export interface WingStageColor {
  col: number;
  name: string;
  /** Solid saturated accent for top bars, dots, left accents, and icons */
  hex: string;
  /** Soft rim/border color for frosted-glass header pills and rings */
  rim: string;
  /** Subtle translucent fill for active rows and badges */
  bgTint: string;
  /** Soft outer glow for active rings */
  glow: string;
}

export const WING_STAGE_COLORS: Record<number, WingStageColor> = {
  1: {
    col: 1,
    name: 'Slate Blue',
    hex: '#7c98b6',
    rim: 'rgba(124, 152, 182, 0.50)',
    bgTint: 'rgba(124, 152, 182, 0.14)',
    glow: 'rgba(124, 152, 182, 0.30)',
  },
  2: {
    col: 2,
    name: 'Blue',
    hex: '#3b82f6',
    rim: 'rgba(59, 130, 246, 0.55)',
    bgTint: 'rgba(59, 130, 246, 0.16)',
    glow: 'rgba(59, 130, 246, 0.35)',
  },
  3: {
    col: 3,
    name: 'Indigo',
    hex: '#6366f1',
    rim: 'rgba(99, 102, 241, 0.55)',
    bgTint: 'rgba(99, 102, 241, 0.16)',
    glow: 'rgba(99, 102, 241, 0.35)',
  },
  4: {
    col: 4,
    name: 'Cyan',
    hex: '#06b6d4',
    rim: 'rgba(6, 182, 212, 0.55)',
    bgTint: 'rgba(6, 182, 212, 0.15)',
    glow: 'rgba(6, 182, 212, 0.35)',
  },
  5: {
    col: 5,
    name: 'Green',
    hex: '#22c55e',
    rim: 'rgba(34, 197, 94, 0.55)',
    bgTint: 'rgba(34, 197, 94, 0.15)',
    glow: 'rgba(34, 197, 94, 0.35)',
  },
  6: {
    col: 6,
    name: 'Lime',
    hex: '#84cc16',
    rim: 'rgba(132, 204, 22, 0.52)',
    bgTint: 'rgba(132, 204, 22, 0.15)',
    glow: 'rgba(132, 204, 22, 0.32)',
  },
  7: {
    col: 7,
    name: 'Yellow',
    hex: '#eab308',
    rim: 'rgba(234, 179, 8, 0.55)',
    bgTint: 'rgba(234, 179, 8, 0.16)',
    glow: 'rgba(234, 179, 8, 0.32)',
  },
  8: {
    col: 8,
    name: 'Amber',
    hex: '#f59e0b',
    rim: 'rgba(245, 158, 11, 0.55)',
    bgTint: 'rgba(245, 158, 11, 0.16)',
    glow: 'rgba(245, 158, 11, 0.34)',
  },
  9: {
    col: 9,
    name: 'Red',
    hex: '#ef4444',
    rim: 'rgba(239, 68, 68, 0.55)',
    bgTint: 'rgba(239, 68, 68, 0.16)',
    glow: 'rgba(239, 68, 68, 0.35)',
  },
  10: {
    col: 10,
    name: 'Coral',
    hex: '#f97316',
    rim: 'rgba(249, 115, 22, 0.55)',
    bgTint: 'rgba(249, 115, 22, 0.16)',
    glow: 'rgba(249, 115, 22, 0.35)',
  },
  11: {
    col: 11,
    name: 'Magenta',
    hex: '#ec4899',
    rim: 'rgba(236, 72, 153, 0.55)',
    bgTint: 'rgba(236, 72, 153, 0.16)',
    glow: 'rgba(236, 72, 153, 0.35)',
  },
  12: {
    col: 12,
    name: 'Purple',
    hex: '#a855f7',
    rim: 'rgba(168, 85, 247, 0.55)',
    bgTint: 'rgba(168, 85, 247, 0.16)',
    glow: 'rgba(168, 85, 247, 0.35)',
  },
  13: {
    col: 13,
    name: 'Silver',
    hex: '#cbd5e1',
    rim: 'rgba(203, 213, 225, 0.45)',
    bgTint: 'rgba(203, 213, 225, 0.12)',
    glow: 'rgba(203, 213, 225, 0.25)',
  },
  14: {
    col: 14,
    name: 'Sky',
    hex: '#38bdf8',
    rim: 'rgba(56, 189, 248, 0.55)',
    bgTint: 'rgba(56, 189, 248, 0.16)',
    glow: 'rgba(56, 189, 248, 0.35)',
  },
  15: {
    col: 15,
    name: 'Mint',
    hex: '#34d399',
    rim: 'rgba(52, 211, 153, 0.55)',
    bgTint: 'rgba(52, 211, 153, 0.15)',
    glow: 'rgba(52, 211, 153, 0.35)',
  },
  16: {
    col: 16,
    name: 'Gold',
    hex: '#facc15',
    rim: 'rgba(250, 204, 21, 0.52)',
    bgTint: 'rgba(250, 204, 21, 0.15)',
    glow: 'rgba(250, 204, 21, 0.30)',
  },
  17: {
    col: 17,
    name: 'Rose',
    hex: '#fb7185',
    rim: 'rgba(251, 113, 133, 0.55)',
    bgTint: 'rgba(251, 113, 133, 0.16)',
    glow: 'rgba(251, 113, 133, 0.34)',
  },
  18: {
    col: 18,
    name: 'Neutral',
    hex: '#71717a',
    rim: 'rgba(113, 113, 122, 0.40)',
    bgTint: 'rgba(113, 113, 122, 0.12)',
    glow: 'rgba(113, 113, 122, 0.22)',
  },
};

export const DEFAULT_WING_STAGE_COLOR: WingStageColor = WING_STAGE_COLORS[1];

/**
 * Resolves a Behringer WING `col` integer (1..18) to its OLED dark-mode stage color.
 * Safely handles undefined, 0, or out-of-range indices.
 */
export function getWingStageColor(col?: number | null): WingStageColor {
  if (typeof col !== 'number' || !Number.isFinite(col)) {
    return DEFAULT_WING_STAGE_COLOR;
  }
  const rounded = Math.round(col);
  if (rounded in WING_STAGE_COLORS) {
    return WING_STAGE_COLORS[rounded];
  }
  if (rounded <= 0) {
    return WING_STAGE_COLORS[18];
  }
  const wrapped = ((rounded - 1) % 18) + 1;
  return WING_STAGE_COLORS[wrapped] ?? DEFAULT_WING_STAGE_COLOR;
}

/**
 * Strict connection status dot colors — NEVER tinted by bus color.
 * Green (connected) / Amber (reconnecting or demo) / Red (offline).
 */
export function getConnectionDotColor(
  status: 'connected' | 'reconnecting' | 'demo' | 'offline',
): string {
  switch (status) {
    case 'connected':
      return '#22c55e';
    case 'reconnecting':
    case 'demo':
      return '#f59e0b';
    case 'offline':
      return '#ef4444';
  }
}

export type WingIconKind =
  | 'mic'
  | 'vocals'
  | 'drums'
  | 'bass'
  | 'guitar'
  | 'keys'
  | 'synth'
  | 'click'
  | 'tracks'
  | 'talkback'
  | 'headphones';

/**
 * Maps a Behringer WING console icon number (with name-based fallback)
 * to a clean Lucide stage icon category.
 */
export function resolveWingIconKind(icon?: number, label?: string): WingIconKind {
  const lower = (label ?? '').toLowerCase();

  // Check Behringer WING icon family ranges first when explicitly set (> 0)
  if (typeof icon === 'number' && Number.isFinite(icon) && icon > 0) {
    if (icon >= 100 && icon < 200) {
      return icon === 112 ? 'vocals' : 'mic';
    }
    if (icon >= 200 && icon < 300) {
      return 'drums';
    }
    if (icon >= 300 && icon < 302) {
      return 'bass';
    }
    if (icon >= 302 && icon < 400) {
      return 'guitar';
    }
    if (icon >= 400 && icon < 406) {
      return 'keys';
    }
    if (icon >= 406 && icon < 500) {
      return 'synth';
    }
    if (icon >= 600 && icon < 700) {
      if (lower.includes('click') || lower.includes('guide')) return 'click';
      if (lower.includes('track') || lower.includes('play') || lower.includes('media')) return 'tracks';
      return 'talkback';
    }
  }

  // Name-based fallback for unlabeled or custom icons
  if (/\b(drum|kick|snare|tom|hat|overhead|perc|kit)\b/.test(lower)) return 'drums';
  if (/\b(bass)\b/.test(lower)) return 'bass';
  if (/\b(gtr|guitar|acoustic|electric|baritone)\b/.test(lower)) return 'guitar';
  if (/\b(synth|pad|organ)\b/.test(lower)) return 'synth';
  if (/\b(key|piano|rhodes|nord)\b/.test(lower)) return 'keys';
  if (/\b(click|guide|metronome|cue)\b/.test(lower)) return 'click';
  if (/\b(track|playback|loop|media|ableton)\b/.test(lower)) return 'tracks';
  if (/\b(md|talkback|tb|comms)\b/.test(lower)) return 'talkback';
  if (/\b(choir|bgv|harmony)\b/.test(lower)) return 'vocals';
  if (/\b(vox|vocal|lead|worship|singer|host|mic)\b/.test(lower)) return 'mic';

  return 'headphones';
}

/**
 * Formats a dB send value cleanly for dark OLED strips & chat confirmations.
 */
export function formatMixDb(db: number): string {
  if (!Number.isFinite(db) || db <= -90) return '-∞';
  const rounded = Math.round(db * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0.0 dB';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

/**
 * Compact dB readout without unit for narrow fader strip headers.
 */
export function formatStripDb(db: number): string {
  if (!Number.isFinite(db) || db <= -90) return '-∞';
  const rounded = Math.round(db * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0.0';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}`;
}
