import test from "node:test";
import assert from "node:assert/strict";
import { formatDriverBadge, validateDualTrackInputs } from "/tmp/covers-ui-core-dist/lib/driverStatus.js";
import {
  chordIndexAt,
  getChordDiagram,
  nextChordChange,
  suggestCapoPosition,
  toOctaveChord,
  toPowerChord,
  transposeChord,
} from "/tmp/covers-ui-core-dist/lib/chordCapo.js";
import { remapNotesToGuitarTab } from "/tmp/covers-ui-core-dist/lib/guitarTab.js";
import { detectPitchYin, PitchSmoother, tunerReading } from "/tmp/covers-ui-core-dist/lib/pitchDetect.js";
import { encodeWav, computePeaks } from "/tmp/covers-ui-core-dist/lib/wavEncode.js";
import { beatsInRange, beatInBar, countInClicks, offsetForDownbeatAt } from "/tmp/covers-ui-core-dist/lib/beatGrid.js";
import { assemblePasses } from "/tmp/covers-ui-core-dist/lib/takeAssembly.js";
import { buildRawAudioConstraints, detectActiveInputEffects } from "/tmp/covers-ui-core-dist/lib/rawAudio.js";
import { renderPracticeChannels, timeStretchWsola } from "/tmp/covers-ui-core-dist/lib/dspStretch.js";
import { analyzeMonoClient, DEMO_CLIP_MAX_SEC } from "/tmp/covers-ui-core-dist/lib/clientAnalyzer.js";

test("formatDriverBadge highlights 4SIO/ASIO4ALL when active without conflicts", () => {
  const probe = {
    targetOs: "windows",
    detected4sioOrAsio4all: true,
    selectedDriverId: "asio:ASIO4ALL v2",
    cpalHosts: ["Asio", "Wasapi"],
    cpalDevices: ["ASIO4ALL v2"],
    drivers: [
      {
        id: "asio:ASIO4ALL v2",
        displayName: "ASIO4ALL v2 (4SIO)",
        matched4sioAlias: true,
        kind: "asio4all",
        priority: 100,
        available: true,
        supportsControlPanel: true,
        supportedSampleRates: [44100, 48000],
        supportedBufferSizes: [64, 128, 256],
        activeSampleRate: 48000,
        activeBufferSize: 128,
        channels: [
          { index: 0, name: "USB Mic", deviceGroup: "Mic", direction: "input", status: "active" },
          { index: 1, name: "Guitar USB", deviceGroup: "Guitar", direction: "input", status: "active" },
          { index: 2, name: "Realtek Out", deviceGroup: "Realtek", direction: "output", status: "active" },
        ],
        diagnostic: {
          hasConflict: false,
          blockedPins: [],
          summary: "Listo",
          suggestedAction: "",
        },
        latency: {
          sampleRateHz: 48000,
          bufferSizeSamples: 128,
          inputLatencyMs: 2.67,
          outputLatencyMs: 5.33,
          roundTripMs: 8.0,
          calibratedOffsetSamples: 0,
        },
      },
    ],
  };

  const badge = formatDriverBadge(probe);
  assert.equal(badge.severity, "ok");
  assert.equal(badge.is4sioActive, true);
  assert.match(badge.title, /4SIO \/ ASIO4ALL/);
  assert.match(badge.subtitle, /48 kHz/);
});

test("validateDualTrackInputs allows Voice + Guitar on separate channels and catches overlap", () => {
  const tracks = [
    {
      trackId: "v",
      trackName: "Voz",
      role: "voice",
      armed: true,
      inputChannelIndex: 0,
      monitoring: "off",
      activeTakeLane: 1,
    },
    {
      trackId: "g",
      trackName: "Guitarra",
      role: "guitar",
      armed: true,
      inputChannelIndex: 1,
      monitoring: "software",
      activeTakeLane: 1,
    },
  ];

  const driver = {
    id: "asio:ASIO4ALL v2",
    displayName: "ASIO4ALL v2 (4SIO)",
    matched4sioAlias: true,
    kind: "asio4all",
    priority: 100,
    available: true,
    supportsControlPanel: true,
    supportedSampleRates: [48000],
    supportedBufferSizes: [128],
    activeSampleRate: 48000,
    activeBufferSize: 128,
    channels: [
      { index: 0, name: "Mic", deviceGroup: "USB", direction: "input", status: "active" },
      { index: 1, name: "Gtr", deviceGroup: "USB", direction: "input", status: "active" },
    ],
    diagnostic: { hasConflict: false, blockedPins: [], summary: "", suggestedAction: "" },
    latency: {
      sampleRateHz: 48000,
      bufferSizeSamples: 128,
      inputLatencyMs: 2.6,
      outputLatencyMs: 5.3,
      roundTripMs: 8.0,
      calibratedOffsetSamples: 0,
    },
  };

  assert.equal(validateDualTrackInputs(tracks, driver), null);

  tracks[1].inputChannelIndex = 0;
  const err = validateDualTrackInputs(tracks, driver);
  assert.ok(err && err.includes("comparten el canal"));
});

test("chord transposition and Capo optimizer convert F#m progression to open shapes", () => {
  assert.equal(transposeChord("Am", 2), "Bm");
  assert.equal(transposeChord("Bb", -2), "G#");

  const rec = suggestCapoPosition(["F#m", "D", "A", "E"]);
  assert.equal(rec.capoFret, 2);
  assert.deepEqual(rec.playableChords, ["Em", "C", "G", "D"]);
  assert.equal(rec.openShapeMatches, 4);
});

test("remapNotesToGuitarTab maps riffs ergonomically across Standard E and Drop D", () => {
  const notes = [
    { startSec: 0, endSec: 0.25, midi: 40, confidence: 0.9 }, // E2
    { startSec: 0.25, endSec: 0.5, midi: 43, confidence: 0.9 }, // G2
    { startSec: 0.5, endSec: 0.75, midi: 45, confidence: 0.9 }, // A2
  ];
  const std = remapNotesToGuitarTab(notes, "standard", 0);
  assert.equal(std[0].stringIdx, 0);
  assert.equal(std[0].fret, 0);
  assert.equal(std[1].stringIdx, 0);
  assert.equal(std[1].fret, 3);

  const dropD = remapNotesToGuitarTab(notes, "dropd", -2);
  assert.equal(dropD[0].midi, 38); // D2
  assert.equal(dropD[0].stringIdx, 0);
  assert.equal(dropD[0].fret, 0);
});

function sine(freq, sr, len, harmonics = [1]) {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    let v = 0;
    harmonics.forEach((amp, h) => {
      v += amp * Math.sin((2 * Math.PI * freq * (h + 1) * i) / sr);
    });
    out[i] = v * 0.3;
  }
  return out;
}

test("detectPitchYin finds low E2 with strong harmonics (no octave error)", () => {
  const sr = 48000;
  // Cuerda grave con 2º armónico más fuerte que la fundamental (típico de pastilla de puente)
  const est = detectPitchYin(sine(82.41, sr, 2048, [0.6, 1.0, 0.5, 0.3]), sr);
  assert.ok(est, "debe detectar tono");
  assert.ok(Math.abs(est.freqHz - 82.41) < 0.5, `esperado ~82.41 Hz, obtenido ${est.freqHz}`);
});

test("detectPitchYin is precise to a few cents and ignores silence", () => {
  const sr = 44100;
  const est = detectPitchYin(sine(440 * Math.pow(2, 7 / 1200), sr, 2048), sr);
  const reading = tunerReading(est.freqHz, "standard");
  assert.equal(reading.noteName, "A4");
  assert.ok(Math.abs(reading.cents - 7) <= 2, `cents ${reading.cents}`);
  assert.equal(detectPitchYin(new Float32Array(2048), sr), null);
});

test("tunerReading targets the nearest open string for each tuning", () => {
  const lowD = tunerReading(73.42, "dropd");
  assert.equal(lowD.stringIdx, 0);
  assert.equal(lowD.stringNoteName, "D2");
  assert.ok(Math.abs(lowD.stringCents) <= 1);

  const flatB = tunerReading(246.94 * Math.pow(2, -20 / 1200), "standard");
  assert.equal(flatB.stringIdx, 4);
  assert.ok(flatB.stringCents < -15);
});

test("PitchSmoother returns the median and resets on note change", () => {
  const s = new PitchSmoother(3);
  s.push(60.0);
  s.push(60.2);
  assert.equal(s.push(59.9), 60.0);
  assert.equal(s.push(64), 64);
  assert.equal(s.push(null), null);
});

test("encodeWav writes a valid 24-bit stereo header and clamps samples", () => {
  const l = new Float32Array([0, 1, -1, 2]);
  const r = new Float32Array([0.5, -0.5, 0, -2]);
  const buf = encodeWav([l, r], 48000, 24);
  const v = new DataView(buf);
  assert.equal(buf.byteLength, 44 + 4 * 2 * 3);
  assert.equal(String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)), "RIFF");
  assert.equal(v.getUint16(22, true), 2);
  assert.equal(v.getUint32(24, true), 48000);
  assert.equal(v.getUint16(34, true), 24);
  const read24 = (off) => {
    const x = v.getUint8(off) | (v.getUint8(off + 1) << 8) | (v.getUint8(off + 2) << 16);
    return x & 0x800000 ? x - 0x1000000 : x;
  };
  assert.equal(read24(44 + 6), 0x7fffff); // L[1] = 1.0
  assert.equal(read24(44 + 12), -0x800000); // L[2] = -1.0
  assert.equal(read24(44 + 18), 0x7fffff); // L[3] = 2.0 recortado
  assert.deepEqual(computePeaks(new Float32Array([0.1, -0.9, 0.2, 0.3]), 2), [0.8999999761581421, 0.30000001192092896]);
});

test("beat grid schedules clicks, downbeats and count-in", () => {
  const ticks = beatsInRange(0, 2.01, 120, 0);
  assert.deepEqual(ticks.map((t) => t.timeSec), [0, 0.5, 1, 1.5, 2]);
  assert.deepEqual(ticks.map((t) => t.downbeat), [true, false, false, false, true]);
  assert.equal(beatInBar(1.6, 120, 0), 3);
  assert.equal(beatInBar(0.1, 120, 0.25), 3);
  const clicks = countInClicks(100, 1);
  assert.equal(clicks.length, 4);
  assert.ok(Math.abs(clicks[3].atSec - 1.8) < 1e-9);
  assert.ok(Math.abs(offsetForDownbeatAt(9.3, 120) - 1.3) < 1e-9);
});

test("assemblePasses compensates latency, drops count-in and splits loop passes", () => {
  const sr = 1000;
  // 3 s capturados desde ctx 10.0 con un valor por muestra = su índice
  const data = Float32Array.from({ length: 3000 }, (_, i) => i);
  const chunks = [{ ctxTime: 10, channels: [data, data] }];
  const segments = [
    { ctxStart: 10.5, songStart: 20 }, // tras 0.5 s de cuenta previa
    { ctxStart: 11.5, songStart: 20 }, // vuelta de loop
  ];
  const passes = assemblePasses(chunks, segments, sr, 0.1, 12.6, 0.5);
  assert.equal(passes.length, 2);
  // Con 100 ms de latencia, la muestra capturada en 10.6 s es la que coincide con 10.5 s
  assert.equal(passes[0].channels[0][0], 600);
  assert.ok(Math.abs(passes[0].songStartSec - 20) < 1e-6);
  assert.equal(passes[0].channels[0].length, 1000);
  assert.equal(passes[1].channels[0][0], 1600);
  assert.equal(passes[1].channels[0].length, 1000); // se corta en stopCtxTime = 12.6
});

test("getChordDiagram covers barre, power and seventh chords from the analyzer", () => {
  assert.equal(getChordDiagram("G").kind, "open");
  const fsm = getChordDiagram("F#m");
  assert.deepEqual(fsm.frets, [2, 4, 4, 2, 2, 2]);
  assert.equal(fsm.barreFret, 2);
  const bb = getChordDiagram("A#");
  assert.deepEqual(bb.frets, [-1, 1, 3, 3, 3, 1]);
  const c5 = getChordDiagram("C5");
  assert.equal(c5.kind, "power");
  assert.deepEqual(c5.frets, [-1, 3, 5, 5, -1, -1]);
  assert.ok(getChordDiagram("G#m7"));
  assert.equal(toPowerChord("Bbm7"), "A#5");
  assert.equal(toOctaveChord("Bbm7"), "A#8");
  const c8 = getChordDiagram("C8");
  assert.equal(c8.kind, "octave");
  assert.equal(c8.barreFret, null);
  assert.deepEqual(c8.frets, [-1, 3, -1, 5, -1, -1]);
  const g8 = getChordDiagram("G8");
  assert.equal(g8.kind, "octave");
  assert.deepEqual(g8.frets, [3, -1, 5, -1, -1, -1]);
  const d8 = getChordDiagram("D8");
  assert.equal(d8.kind, "octave");
  assert.deepEqual(d8.frets, [-1, -1, 0, -1, 3, -1]);
});

test("chordIndexAt and nextChordChange follow the song", () => {
  const chords = [
    { startSec: 0, endSec: 2, chord: "Am" },
    { startSec: 2, endSec: 4, chord: "Am" },
    { startSec: 4, endSec: 6, chord: "F" },
  ];
  assert.equal(chordIndexAt(chords, 2.5), 1);
  assert.equal(chordIndexAt(chords, 7), -1);
  assert.equal(nextChordChange(chords, 0.5).chord, "F");
  assert.equal(nextChordChange(chords, 5), null);
});

test("buildRawAudioConstraints disables all default input effects and supports optional enabling", () => {
  const strict = buildRawAudioConstraints({ deviceId: "mic-1", strict: true });
  assert.deepEqual(strict.echoCancellation, { exact: false });
  assert.deepEqual(strict.noiseSuppression, { exact: false });
  assert.deepEqual(strict.autoGainControl, { exact: false });
  assert.equal(strict.voiceIsolation, false);
  assert.equal(strict.googHighpassFilter, false);
  assert.equal(strict.googNoiseSuppression, false);
  assert.deepEqual(strict.deviceId, { exact: "mic-1" });

  const relaxed = buildRawAudioConstraints({ strict: false });
  assert.equal(relaxed.echoCancellation, false);
  assert.equal(relaxed.noiseSuppression, false);
  assert.equal(relaxed.autoGainControl, false);
  assert.equal(relaxed.deviceId, undefined);

  const customEffects = {
    enabled: true,
    noiseSuppression: true,
    echoCancellation: false,
    autoGainControl: false,
    voiceIsolation: true,
  };
  const withFx = buildRawAudioConstraints({ strict: true, effects: customEffects });
  assert.equal(withFx.noiseSuppression, true);
  assert.equal(withFx.googNoiseSuppression, true);
  assert.deepEqual(withFx.echoCancellation, { exact: false });
  assert.deepEqual(withFx.autoGainControl, { exact: false });
  assert.equal(withFx.voiceIsolation, true);

  assert.deepEqual(
    detectActiveInputEffects({ noiseSuppression: false, echoCancellation: false, autoGainControl: false, voiceIsolation: false }),
    []
  );
  assert.deepEqual(
    detectActiveInputEffects({ noiseSuppression: true, echoCancellation: false, autoGainControl: true, voiceIsolation: true }),
    ["supresión de ruido", "control automático de ganancia (AGC)", "aislamiento de voz"]
  );
  // No avisa sobre efectos que el usuario activó explícitamente
  assert.deepEqual(
    detectActiveInputEffects(
      { noiseSuppression: true, echoCancellation: false, autoGainControl: true, voiceIsolation: true },
      customEffects
    ),
    ["control automático de ganancia (AGC)"]
  );
});

test("renderPracticeChannels changes speed and transposes pitch independently", () => {
  const sr = 22050;
  const sig = new Float32Array(sr);
  for (let i = 0; i < sr; i += 1) sig[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5;

  const halfSpeed = timeStretchWsola(sig, sr, 0.5);
  assert.ok(Math.abs(halfSpeed.length - sr * 2) < 64, `expected ~${sr * 2}, got ${halfSpeed.length}`);

  const [upTwo] = renderPracticeChannels([sig], sr, 2, 1.0);
  assert.equal(upTwo.length, sr);
  const est = detectPitchYin(upTwo.subarray(4096, 4096 + 2048), sr);
  assert.ok(est && Math.abs(est.freqHz - 493.88) < 12, `expected ~494 Hz (B4), got ${est?.freqHz}`);
});

test("analyzeMonoClient extracts real chords and trims clips longer than DEMO_CLIP_MAX_SEC", async () => {
  const sr = 11025;
  // 2 s de Am (A3=220, C4=261.63, E4=329.63) + 2 s de G (G3=196, B3=246.94, D4=293.66)
  const total = sr * 4;
  const audio = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const t = i / sr;
    const freqs = t < 2 ? [220, 261.63, 329.63] : [196, 246.94, 293.66];
    let v = 0;
    for (const f of freqs) v += Math.sin(2 * Math.PI * f * t) / freqs.length;
    audio[i] = v * 0.6;
  }
  const stages = [];
  const res = await analyzeMonoClient(audio, sr, (stage, p) => stages.push([stage, p]));
  assert.equal(res.wasClipped, false);
  assert.ok(stages.length >= 4, "emits progress updates");
  assert.ok(res.chords.some((c) => c.chord.startsWith("Am")), `expected Am in ${JSON.stringify(res.chords)}`);
  assert.ok(res.chords.some((c) => c.chord === "G" || c.chord === "G7"), `expected G in ${JSON.stringify(res.chords)}`);

  // Verifica que canciones > DEMO_CLIP_MAX_SEC se recortan automáticamente
  const longSig = new Float32Array(sr * (DEMO_CLIP_MAX_SEC + 5));
  const clipped = await analyzeMonoClient(longSig, sr);
  assert.equal(clipped.wasClipped, true);
  assert.equal(Math.round(clipped.durationSec), DEMO_CLIP_MAX_SEC);
});
