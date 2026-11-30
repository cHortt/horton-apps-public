# Behringer WING Snapshot Fixtures

This directory holds real Behringer WING `.snap` files used to verify schema assumptions and run automated parser/merge regression tests in Vitest.

## `SHC-Monitor.snap`

- **Format:** `type: "snapshot.11"`
- **Creator:** `WING Edit` `3.3.2` (`creator_model: "wing"`, `creator_name: "SHC-MONITOR"`)
- **Console role:** Stage WING Rack monitor console (`LCL` 24 inputs / 8 outputs, `AUX` 8/8, `AES50-A` stage box 32×16, `AES50-B` second Midas DL32 sending 8 IEM outputs `out.B.1..8` + `in.B.1` preamp, `AES50-C` 48×48 digital split to FOH, `CRD` stereo cue output).
- **Notable routing behaviors covered by tests:**
  - `clink` source-name inheritance vs. explicit channel override (`ch.17` = `"PCORR"` overriding `LCL.1` `"Andrew"`).
  - Direct cross-trunk pass-throughs: `out.C.1..23 <- A.1..23`, `out.C.25..48 <- LCL.*`, and FOH Sub return `out.A.16 <- C.48`.
  - AES50-B IEM expansion routing: `out.B.1..8 <- BUS.25..32` (`Bus 13` `"Vox 6"`, `Bus 14` `"Vox 7"`, `Bus 15`, `Bus 16` stereo L/R) plus `in.B.1` (`+30 dB` gain) and `LCL.7` (`"Vx 7"` `+27.5 dB` gain).
  - Stereo L/R output slot indexing (`BUS.1..32`, `MAIN.1..2`) and Monitor source indirection (`MON.1..2` → `cfg.mon.1.src = "BUS.7"`).
  - Phantom power (`+48V`), stereo pairs (`mode: "ST"`), and preamp gain metadata.
- **Policy status:** Verified clean against `scripts/pii_scan.py`.
