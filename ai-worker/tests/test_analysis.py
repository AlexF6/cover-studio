import sys
import tempfile
import unittest
from pathlib import Path

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

try:
    import numpy as np
    import scipy  # noqa: F401
except ImportError:  # pragma: no cover
    np = None

from worker import handle_request  # noqa: E402


def synth_progression(chords, bpm=100.0, sr=22050, beats_per_chord=4):
    """Acordes tríada + bajo con ataque en cada pulso (como una guitarra rasgueada)."""
    beat = 60.0 / bpm
    n_per = int(sr * beat * beats_per_chord)
    t = np.arange(n_per) / sr
    env = np.exp(-4.0 * (t % beat))
    out = []
    for notes in chords:
        sig = sum(np.sin(2 * np.pi * 440 * 2 ** ((m - 69) / 12) * t) for m in notes) * 0.15
        sig += np.sin(2 * np.pi * 440 * 2 ** ((notes[0] - 12 - 69) / 12) * t) * 0.25
        out.append(sig * env)
    return np.concatenate(out).astype(np.float32)


@unittest.skipIf(np is None, "numpy/scipy no instalados (usa ai-worker/.venv)")
class MusicDspTests(unittest.TestCase):
    def test_tempo_beats_chords_and_bar_phase_on_synthetic_progression(self) -> None:
        import analysis  # noqa: PLC0415

        am, f, c, g = [57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]
        audio = synth_progression([am, f, c, g] * 3, bpm=100.0)
        res = analysis.analyze_rhythm_and_harmony(audio, audio, None, 22050, use_hpss=True)
        self.assertAlmostEqual(res["bpm"], 100.0, delta=1.0)
        seq = [ch["chord"] for ch in res["chords"]]
        self.assertEqual(seq[:8], ["Am", "F", "C", "G", "Am", "F", "C", "G"])
        # Los cambios de acorde caen en tiempos 1 de compás (2.4 s a 100 BPM)
        for ch in res["chords"][1:6]:
            self.assertLess(abs((ch["startSec"] / 2.4) - round(ch["startSec"] / 2.4)), 0.06)
        self.assertIn(res["key"], {"C", "Am"})

    def test_power_chords_are_recognized_when_third_is_missing(self) -> None:
        import analysis  # noqa: PLC0415

        e5, a5 = [52, 59, 64], [57, 64, 69]  # raíz + quinta + octava
        audio = synth_progression([e5, a5, e5, a5], bpm=120.0)
        res = analysis.analyze_rhythm_and_harmony(audio, audio, None, 22050, use_hpss=True)
        self.assertEqual([ch["chord"] for ch in res["chords"]][:4], ["E5", "A5", "E5", "A5"])

    def test_key_estimation_major_scale(self) -> None:
        import music_dsp as dsp  # noqa: PLC0415

        c_major = np.array([5, 0, 3, 0, 4, 3, 0, 5, 0, 3, 0, 2], dtype=float)
        self.assertEqual(dsp.estimate_key(c_major)[0], "C")
        self.assertEqual(dsp.estimate_key(np.roll(c_major, 7))[0], "G")

    def test_basic_pitch_decoder_extracts_sustained_note(self) -> None:
        import analysis  # noqa: PLC0415

        frames = 200
        note = np.zeros((frames, 88), dtype=np.float32)
        onset = np.zeros((frames, 88), dtype=np.float32)
        note[20:80, 55 - 21] = 0.8  # G3 sostenido
        onset[20, 55 - 21] = 0.9
        note[100:104, 60 - 21] = 0.9  # demasiado corta: descartada
        onset[100, 60 - 21] = 0.9
        times = np.arange(frames) * analysis.BP_HOP / analysis.BP_SR
        notes = analysis.decode_notes(note, onset, times)
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["midi"], 55)
        self.assertAlmostEqual(notes[0]["startSec"], 20 * 256 / 22050, places=3)
        self.assertAlmostEqual(notes[0]["endSec"], 80 * 256 / 22050, places=3)


@unittest.skipIf(np is None, "numpy/scipy no instalados (usa ai-worker/.venv)")
class VocalMelodyTests(unittest.TestCase):
    def test_monophonic_keeps_strongest_line_and_trims_overlaps(self) -> None:
        import analysis  # noqa: PLC0415

        notes = [
            {"startSec": 0.0, "endSec": 1.0, "midi": 60, "confidence": 0.8},
            {"startSec": 0.9, "endSec": 2.0, "midi": 62, "confidence": 0.7},   # recorta la anterior
            {"startSec": 1.0, "endSec": 1.4, "midi": 71, "confidence": 0.3},   # armónico débil: se descarta
            {"startSec": 2.0, "endSec": 2.03, "midi": 64, "confidence": 0.9},  # demasiado corta
        ]
        mono = analysis.monophonic(notes)
        self.assertEqual([n["midi"] for n in mono], [60, 62])
        self.assertAlmostEqual(mono[0]["endSec"], 0.9, places=3)

    def test_midi_writer_roundtrips_note_events(self) -> None:
        from midi_write import notes_to_midi  # noqa: PLC0415

        data = notes_to_midi([{"startSec": 0.5, "endSec": 1.0, "midi": 64, "confidence": 0.8}], 120.0, transpose=2)
        self.assertTrue(data.startswith(b"MThd"))
        self.assertIn(b"\x90\x42", data)  # E4 + 2 = F#4 (66 = 0x42)
        self.assertIn(b"\x80\x42", data)


class AnalyzeTrackSecurityTests(unittest.TestCase):
    def test_analyze_track_blocks_paths_outside_workspace(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            resp = handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "analyze_track",
                    "params": {"input_path": "../../etc/passwd", "out_dir": "x"},
                },
                workspace_root=Path(tmp),
            )
        self.assertEqual(resp["error"]["code"], -32001)


if __name__ == "__main__":
    unittest.main()
