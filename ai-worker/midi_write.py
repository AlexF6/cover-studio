"""Escritor MIDI mínimo (formato 0, un canal) para exportar las notas del análisis."""

from __future__ import annotations


def _vlq(value: int) -> bytes:
    out = [value & 0x7F]
    value >>= 7
    while value:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(out))


def notes_to_midi(notes: list[dict], bpm: float, transpose: int = 0, program: int = 27, ppq: int = 480) -> bytes:
    """`notes`: dicts con startSec, endSec, midi, confidence. `program` 27 = guitarra eléctrica (limpia)."""
    bpm = max(20.0, min(300.0, bpm))
    ticks_per_sec = ppq * bpm / 60.0
    events: list[tuple[int, int, int, int]] = []  # (tick, orden, estado, nota/velocidad)
    for n in notes:
        pitch = max(0, min(127, int(n["midi"]) + transpose))
        start = int(round(n["startSec"] * ticks_per_sec))
        end = max(start + 1, int(round(n["endSec"] * ticks_per_sec)))
        vel = max(30, min(120, int(40 + 80 * float(n.get("confidence", 0.7)))))
        events.append((start, 1, pitch, vel))  # note on
        events.append((end, 0, pitch, 0))  # note off antes que un on en el mismo tick
    events.sort()
    track = bytearray()
    track += b"\x00\xff\x51\x03" + int(60_000_000 / bpm).to_bytes(3, "big")
    track += b"\x00\xc0" + bytes([program & 0x7F])
    last = 0
    for tick, order, pitch, vel in events:
        track += _vlq(tick - last)
        track += (b"\x90" + bytes([pitch, vel])) if order else (b"\x80" + bytes([pitch, 0]))
        last = tick
    track += b"\x00\xff\x2f\x00"
    return b"MThd" + (6).to_bytes(4, "big") + (0).to_bytes(2, "big") + (1).to_bytes(2, "big") + ppq.to_bytes(2, "big") \
        + b"MTrk" + len(track).to_bytes(4, "big") + bytes(track)
