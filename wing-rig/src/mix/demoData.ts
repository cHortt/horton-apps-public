import { MIX_INFINITY_DB } from './sandbox';
import type { MixBusInfo, MixBusSnapshot, MixCatalog, MixSendState, MixSourceInfo } from './types';

/**
 * 100% generic demo dataset for offline / GitHub Pages /mix mode.
 * Zero personal names, zero real console/venue names, zero secrets.
 * Includes 16 stereo monitor buses and 40 channels + 8 auxes (48 sources),
 * with realistic band sources plus unused/unlabeled channels for filter demos.
 */

export const DEMO_BUSES: MixBusInfo[] = [
  { busIndex: 1, name: 'Worship Leader', col: 11, icon: 114, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 2, name: 'Acoustic', col: 5, icon: 305, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 3, name: 'Keys', col: 12, icon: 401, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 4, name: 'Electric Guitar', col: 10, icon: 302, mono: false, faderDb: -0.5, muted: false, isUnused: false },
  { busIndex: 5, name: 'Bass', col: 14, icon: 300, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 6, name: 'Drums', col: 9, icon: 210, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 7, name: 'BGV 1', col: 11, icon: 113, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 8, name: 'BGV 2', col: 17, icon: 113, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 9, name: 'BGV 3', col: 3, icon: 112, mono: false, faderDb: -1.0, muted: false, isUnused: false },
  { busIndex: 10, name: 'MD / Talkback', col: 4, icon: 600, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 11, name: 'Synth / Keys 2', col: 12, icon: 408, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 12, name: 'Lead Guitar', col: 8, icon: 303, mono: false, faderDb: 0, muted: false, isUnused: false },
  { busIndex: 13, name: 'Percussion', col: 9, icon: 212, mono: false, faderDb: -1.5, muted: false, isUnused: false },
  { busIndex: 14, name: 'Choir Monitor', col: 15, icon: 112, mono: false, faderDb: -2.0, muted: false, isUnused: false },
  { busIndex: 15, name: 'Spare IEM 1', col: 18, icon: 0, mono: false, faderDb: 0, muted: false, isUnused: true },
  { busIndex: 16, name: 'Spare IEM 2', col: 18, icon: 0, mono: false, faderDb: 0, muted: false, isUnused: true },
];

export function createDemoSources(): MixSourceInfo[] {
  const chDefs: Array<Omit<MixSourceInfo, 'id' | 'kind'>> = [
    // Drums (CH 1..8)
    { index: 1, name: 'Kick', col: 9, icon: 201, isUnused: false },
    { index: 2, name: 'Snare', col: 9, icon: 202, isUnused: false },
    { index: 3, name: 'Hi-Hat', col: 9, icon: 204, isUnused: false },
    { index: 4, name: 'Rack Tom', col: 9, icon: 205, isUnused: false },
    { index: 5, name: 'Floor Tom', col: 9, icon: 206, isUnused: false },
    { index: 6, name: 'Overhead L/R', col: 9, icon: 210, isStereo: true, isUnused: false },
    { index: 7, name: 'Percussion', col: 9, icon: 212, isUnused: false },
    { index: 8, name: 'Drum Room', col: 8, icon: 210, isUnused: false },

    // Bass & Guitars (CH 9..14)
    { index: 9, name: 'Bass', col: 14, icon: 300, isUnused: false },
    { index: 10, name: 'Acoustic Gtr', col: 5, icon: 305, isUnused: false },
    { index: 11, name: 'Electric Gtr 1', col: 10, icon: 302, isUnused: false },
    { index: 12, name: 'Electric Gtr 2', col: 8, icon: 303, isUnused: false },
    { index: 13, name: 'Baritone Gtr', col: 10, icon: 302, isUnused: false },
    { index: 14, name: 'CH 14', col: 18, icon: 0, isUnused: true },

    // Keys (CH 15..18)
    { index: 15, name: 'Keys L/R', col: 12, icon: 401, isStereo: true, isUnused: false },
    { index: 16, name: 'Synth Pad', col: 3, icon: 408, isStereo: true, isUnused: false },
    { index: 17, name: 'Organ', col: 12, icon: 405, isStereo: true, isUnused: false },
    { index: 18, name: 'CH 18', col: 18, icon: 0, isUnused: true },

    // Vocals (CH 19..26)
    { index: 19, name: 'Lead Vocal', col: 11, icon: 114, isUnused: false },
    { index: 20, name: 'BGV 1', col: 11, icon: 113, isUnused: false },
    { index: 21, name: 'BGV 2', col: 17, icon: 113, isUnused: false },
    { index: 22, name: 'BGV 3', col: 17, icon: 112, isUnused: false },
    { index: 23, name: 'Choir L/R', col: 15, icon: 112, isStereo: true, isUnused: false },
    { index: 24, name: 'Host Mic', col: 13, icon: 102, isUnused: false },
    { index: 25, name: 'CH 25', col: 18, icon: 0, isUnused: true },
    { index: 26, name: 'CH 26', col: 18, icon: 0, isUnused: true },

    // Tracks & Cues (CH 27..32)
    { index: 27, name: 'Click', col: 7, icon: 601, isUnused: false },
    { index: 28, name: 'Guide', col: 16, icon: 602, isUnused: false },
    { index: 29, name: 'Tracks Drums', col: 6, icon: 610, isStereo: true, isUnused: false },
    { index: 30, name: 'Tracks Keys', col: 6, icon: 610, isStereo: true, isUnused: false },
    { index: 31, name: 'Tracks Gtr', col: 6, icon: 610, isStereo: true, isUnused: false },
    { index: 32, name: 'Tracks BGV', col: 6, icon: 610, isStereo: true, isUnused: false },

    // Unused / Unlabeled channels (CH 33..40)
    { index: 33, name: 'CH 33', col: 18, icon: 0, isUnused: true },
    { index: 34, name: 'CH 34', col: 18, icon: 0, isUnused: true },
    { index: 35, name: 'CH 35', col: 18, icon: 0, isUnused: true },
    { index: 36, name: 'CH 36', col: 18, icon: 0, isUnused: true },
    { index: 37, name: 'CH 37', col: 18, icon: 0, isUnused: true },
    { index: 38, name: 'CH 38', col: 18, icon: 0, isUnused: true },
    { index: 39, name: 'CH 39', col: 18, icon: 0, isUnused: true },
    { index: 40, name: 'CH 40', col: 18, icon: 0, isUnused: true },
  ];

  const auxDefs: Array<Omit<MixSourceInfo, 'id' | 'kind'>> = [
    { index: 1, name: 'MD Talkback', col: 4, icon: 600, isUnused: false },
    { index: 2, name: 'Playback L/R', col: 15, icon: 610, isStereo: true, isUnused: false },
    { index: 3, name: 'Click Backup', col: 7, icon: 601, isUnused: false },
    { index: 4, name: 'Ambient Mics', col: 13, icon: 605, isStereo: true, isUnused: false },
    { index: 5, name: 'FX Return', col: 3, icon: 610, isStereo: true, isUnused: false },
    { index: 6, name: 'Media Return', col: 2, icon: 610, isStereo: true, isUnused: false },
    { index: 7, name: 'AUX 7', col: 18, icon: 0, isUnused: true },
    { index: 8, name: 'AUX 8', col: 18, icon: 0, isUnused: true },
  ];

  return [
    ...chDefs.map((c) => ({ ...c, kind: 'ch' as const, id: `ch:${c.index}` })),
    ...auxDefs.map((a) => ({ ...a, kind: 'aux' as const, id: `aux:${a.index}` })),
  ];
}

export function createDemoCatalog(): MixCatalog {
  return {
    consoleNodeId: 'stage-wing',
    consoleName: 'Monitor Console (Demo)',
    readOnlyEnforced: false,
    tcpLocked: false,
    mode: 'demo',
    buses: DEMO_BUSES.map((b) => ({ ...b })),
    sources: createDemoSources(),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Auto-infers the musician's "Me" channel(s) from the active bus name.
 */
export function inferMeSourceIds(busName: string, sources: MixSourceInfo[]): string[] {
  const lower = busName.toLowerCase().trim();
  const active = sources.filter((s) => !s.isUnused);
  const byPattern = (rx: RegExp) => active.filter((s) => rx.test(s.name.toLowerCase())).map((s) => s.id);

  if (!lower || lower === '.' || lower.startsWith('spare')) return [];

  if (/\bworship\s*lead|\blead\s*(voc|vox)/.test(lower)) {
    const lead = byPattern(/\blead\s*(voc|vox)/);
    if (lead.length > 0) return [lead[0]];
  }
  if (/\bacoustic\b/.test(lower)) {
    const ac = byPattern(/\bacoustic\b/);
    if (ac.length > 0) return [ac[0]];
  }
  if (/\bsynth\b/.test(lower)) {
    const syn = byPattern(/\bsynth\b/);
    if (syn.length > 0) return [syn[0]];
  }
  if (/\bkeys?\b|\bpiano\b/.test(lower)) {
    const keys = byPattern(/\bkeys?\b|\bpiano\b/);
    if (keys.length > 0) return [keys[0]];
  }
  if (/\blead\s*g(ui)?t(a)?r\b/.test(lower)) {
    const eg2 = byPattern(/\belectric\s*gtr\s*2\b|\blead\s*gtr\b/);
    if (eg2.length > 0) return [eg2[0]];
  }
  if (/\belectric\b|\bguitar\b|\bgtr\b/.test(lower)) {
    const eg = byPattern(/\belectric\b/);
    if (eg.length > 0) return [eg[0]];
  }
  if (/\bbass\b/.test(lower)) {
    const bass = byPattern(/\bbass\b/);
    if (bass.length > 0) return [bass[0]];
  }
  if (/\bdrums?\b/.test(lower)) {
    const drums = byPattern(/\b(kick|snare|overhead)\b/);
    if (drums.length > 0) return drums.slice(0, 2);
  }
  if (/\bpercussion\b|\bperc\b/.test(lower)) {
    const perc = byPattern(/\bperc/);
    if (perc.length > 0) return [perc[0]];
  }
  if (/\bmd\b|\btalkback\b/.test(lower)) {
    const tb = byPattern(/\btalkback\b|\bmd\b/);
    if (tb.length > 0) return [tb[0]];
  }
  if (/\bchoir\b/.test(lower)) {
    const choir = byPattern(/\bchoir\b/);
    if (choir.length > 0) return [choir[0]];
  }

  // Direct substring match (e.g. "BGV 1" -> "BGV 1")
  const direct = active.find(
    (s) =>
      s.name.toLowerCase() === lower ||
      s.name.toLowerCase().includes(lower) ||
      lower.includes(s.name.toLowerCase()),
  );
  if (direct) return [direct.id];

  return [];
}

/**
 * Generates realistic starting send levels & ON state for a demo bus (1..16).
 */
export function createDemoBusSnapshot(
  busIndex: number,
  sources: MixSourceInfo[],
  buses: MixBusInfo[] = DEMO_BUSES,
): MixBusSnapshot {
  const bus = buses.find((b) => b.busIndex === busIndex) ?? buses[0];
  const meIds = new Set(inferMeSourceIds(bus?.name ?? '', sources));
  const sends: Record<string, MixSendState> = {};

  for (const src of sources) {
    if (src.isUnused) {
      sends[src.id] = {
        sourceId: src.id,
        kind: src.kind,
        index: src.index,
        levelDb: MIX_INFINITY_DB,
        on: false,
        pan: 0,
        mode: 'PRE',
      };
      continue;
    }

    let levelDb = -10;
    let on = true;
    let pan = 0;
    let mode: 'PRE' | 'POST' = 'PRE';
    const lower = src.name.toLowerCase();

    if (meIds.has(src.id)) {
      levelDb = 0.0;
    } else if (lower === 'click') {
      levelDb = busIndex === 6 ? -1.5 : -6.0; // Drummer gets hotter click
    } else if (lower === 'guide') {
      levelDb = -5.5;
    } else if (lower.includes('talkback')) {
      levelDb = -4.0;
    } else if (lower.includes('lead vocal')) {
      levelDb = -3.0;
    } else if (lower.includes('keys l/r')) {
      levelDb = -4.0;
    } else if (lower.includes('kick') || lower.includes('snare')) {
      levelDb = busIndex === 5 ? -3.5 : -8.5; // Bassist gets more kick/snare
    } else if (lower.includes('bass')) {
      levelDb = busIndex === 6 ? -4.0 : -7.5;
    } else if (lower.includes('acoustic')) {
      levelDb = -6.5;
      pan = -20;
    } else if (lower.includes('electric gtr 1')) {
      levelDb = -7.0;
      pan = -35;
    } else if (lower.includes('electric gtr 2')) {
      levelDb = -9.5;
      pan = 35;
    } else if (lower.includes('bgv 1')) {
      levelDb = -9.0;
      pan = -25;
    } else if (lower.includes('bgv 2')) {
      levelDb = -9.0;
      pan = 25;
    } else if (lower.includes('bgv')) {
      levelDb = -9.0;
    } else if (lower.includes('hi-hat')) {
      levelDb = -12.0;
      pan = -30;
    } else if (lower.includes('rack tom')) {
      levelDb = -12.0;
      pan = -20;
    } else if (lower.includes('floor tom')) {
      levelDb = -12.0;
      pan = 30;
    } else if (lower.includes('percussion')) {
      levelDb = -12.0;
      pan = 25;
    } else if (lower.includes('drum room')) {
      levelDb = -12.0;
      mode = 'POST';
    } else if (lower.includes('choir')) {
      levelDb = -10.0;
      mode = 'POST';
    } else if (lower.includes('tracks')) {
      levelDb = -10.5;
    } else if (lower.includes('ambient')) {
      levelDb = -14.0;
      mode = 'POST';
    } else if (lower.includes('fx return')) {
      levelDb = -12.0;
      mode = 'POST';
    } else if (lower.includes('backup') || lower.includes('media')) {
      levelDb = -24.0;
      on = false;
    } else {
      levelDb = -12.0;
    }

    // Slight deterministic bus-specific variance so switching buses feels alive
    if (!meIds.has(src.id) && on && levelDb > -20) {
      const nudge = (((busIndex * 7 + src.index * 3) % 5) - 2) * 0.5;
      levelDb = Math.round(Math.max(-24, Math.min(1.5, levelDb + nudge)) * 10) / 10;
    }

    sends[src.id] = {
      sourceId: src.id,
      kind: src.kind,
      index: src.index,
      levelDb,
      on,
      pan,
      mode,
    };
  }

  const now = new Date().toISOString();
  return {
    busIndex,
    masterDb: bus?.faderDb ?? 0,
    sends,
    sessionStartedAt: now,
    updatedAt: now,
  };
}

/**
 * Generates smooth animated simulated pre-fader dBFS meter levels (-90..0 dBFS)
 * for offline/demo mode so the Live Fader Mixer shows realistic green signal bars.
 */
export function sampleDemoMeters(
  sources: MixSourceInfo[],
  timeMs: number,
): Record<string, number> {
  const result: Record<string, number> = {};
  const t = timeMs / 1000;

  for (const src of sources) {
    if (src.isUnused) {
      result[src.id] = -90;
      continue;
    }
    const lower = src.name.toLowerCase();
    const phase = src.index * 1.37 + (src.kind === 'aux' ? 19.3 : 0);

    if (lower.includes('backup') || lower.includes('media') || lower.includes('host')) {
      result[src.id] = -68 + Math.sin(t * 1.1 + phase) * 3;
      continue;
    }
    if (lower === 'click') {
      // 120 BPM sharp pulse
      const beat = (t * 2) % 1;
      result[src.id] = beat < 0.12 ? -10 : -52;
      continue;
    }
    if (lower.includes('kick')) {
      const beat = (t * 2) % 1;
      result[src.id] = beat < 0.16 ? -7 - beat * 45 : -42 + Math.sin(t * 7 + phase) * 4;
      continue;
    }
    if (lower.includes('snare')) {
      const backbeat = ((t * 2 + 0.5) % 1);
      result[src.id] = backbeat < 0.14 ? -8 - backbeat * 50 : -44 + Math.sin(t * 9 + phase) * 4;
      continue;
    }
    if (lower.includes('talkback') || lower.includes('guide')) {
      const burst = Math.sin(t * 0.45 + phase) > 0.65;
      result[src.id] = burst ? -16 + Math.sin(t * 11 + phase) * 5 : -62;
      continue;
    }

    // Musical sustained sources (keys, vocals, guitars, bass, tracks)
    const base =
      lower.includes('vocal') || lower.includes('keys') || lower.includes('bass') ? -15 : -20;
    const wave =
      Math.sin(t * 2.4 + phase) * 5.5 +
      Math.sin(t * 6.3 + phase * 1.7) * 3.0 +
      Math.cos(t * 1.1 + phase * 0.5) * 2.5;
    result[src.id] = Math.round(Math.max(-60, Math.min(-3, base + wave)) * 10) / 10;
  }

  return result;
}
