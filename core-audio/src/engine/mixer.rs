//! Mezclador de tiempo real del motor nativo. No asigna memoria ni bloquea en `process`:
//! recibe órdenes ya construidas y devuelve lo que hay que liberar como `MixerEvent::Garbage`.

use std::sync::Arc;

use super::assemble::TransportSegment;

/// Toma lista para sonar: audio mono en memoria y su posición en la canción.
#[derive(Debug, Clone)]
pub struct TakeVoice {
    pub id: u64,
    pub samples: Arc<Vec<f32>>,
    pub start_frame: i64,
    pub gain: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MixParams {
    pub backing_gain: f32,
    pub karaoke: bool,
    /// Ganancia de monitoreo por canal de entrada (0 = apagado).
    pub monitor_gain: [f32; 2],
    pub metronome_gain: f32,
}

impl Default for MixParams {
    fn default() -> Self {
        Self { backing_gain: 0.8, karaoke: false, monitor_gain: [0.0, 0.0], metronome_gain: 0.6 }
    }
}

pub enum MixerCommand {
    /// Audio estéreo entrelazado a la frecuencia del motor (None = sin canción).
    SetSong(Option<Arc<Vec<f32>>>),
    Play { from_frame: i64, count_in_beats: u32, beat_frames: u32 },
    Stop,
    SetLoop { enabled: bool, start: i64, end: i64 },
    SetMetronome { enabled: bool, beat_frames: f64, offset_frames: f64 },
    SetParams(MixParams),
    SetTakes(Vec<TakeVoice>),
    /// Mientras se graba el transporte no se detiene al final de la canción.
    SetKeepRunning(bool),
    /// Clic aislado en un frame de salida concreto (calibración de latencia).
    ScheduleClick { at_out_frame: u64, accent: bool },
}

pub enum Garbage {
    Song(Arc<Vec<f32>>),
    Takes(Vec<TakeVoice>),
}

pub enum MixerEvent {
    Segment(TransportSegment),
    Stopped { song_frame: i64 },
    SongEnded,
    Garbage(Garbage),
}

#[derive(Debug, Clone, Copy)]
struct Click {
    remaining: u32,
    phase: f32,
    step: f32,
    amp: f32,
    decay: f32,
}

const MAX_SCHEDULED: usize = 16;

pub struct Mixer {
    sample_rate: f32,
    song: Option<Arc<Vec<f32>>>,
    takes: Vec<TakeVoice>,
    params: MixParams,
    playing: bool,
    keep_running: bool,
    song_frame: i64,
    out_frame: u64,
    count_in_left: u64,
    count_in_beat_frames: u32,
    loop_enabled: bool,
    loop_start: i64,
    loop_end: i64,
    metro_enabled: bool,
    beat_frames: f64,
    beat_offset: f64,
    last_beat: i64,
    click: Option<Click>,
    scheduled: [Option<(u64, bool)>; MAX_SCHEDULED],
}

impl Mixer {
    pub fn new(sample_rate: u32) -> Self {
        Self {
            sample_rate: sample_rate as f32,
            song: None,
            takes: Vec::new(),
            params: MixParams::default(),
            playing: false,
            keep_running: false,
            song_frame: 0,
            out_frame: 0,
            count_in_left: 0,
            count_in_beat_frames: 0,
            loop_enabled: false,
            loop_start: 0,
            loop_end: 0,
            metro_enabled: false,
            beat_frames: sample_rate as f64 * 0.5,
            beat_offset: 0.0,
            last_beat: i64::MIN,
            click: None,
            scheduled: [None; MAX_SCHEDULED],
        }
    }

    pub fn is_playing(&self) -> bool {
        self.playing
    }
    pub fn song_frame(&self) -> i64 {
        self.song_frame
    }
    pub fn out_frame(&self) -> u64 {
        self.out_frame
    }
    pub fn count_in_left(&self) -> u64 {
        self.count_in_left
    }

    fn song_len_frames(&self) -> i64 {
        self.song.as_ref().map(|s| (s.len() / 2) as i64).unwrap_or(0)
    }

    fn reset_beat_tracker(&mut self) {
        self.last_beat = self.beat_index(self.song_frame - 1);
    }

    fn beat_index(&self, frame: i64) -> i64 {
        ((frame as f64 - self.beat_offset) / self.beat_frames).floor() as i64
    }

    fn start_click(&mut self, accent: bool) {
        let freq = if accent { 1500.0 } else { 1000.0 };
        self.click = Some(Click {
            remaining: (self.sample_rate * 0.05) as u32,
            phase: 0.0,
            step: 2.0 * std::f32::consts::PI * freq / self.sample_rate,
            amp: if accent { 0.9 } else { 0.55 },
            decay: (-1.0 / (0.012 * self.sample_rate)).exp(),
        });
    }

    pub fn handle(&mut self, cmd: MixerCommand, emit: &mut impl FnMut(MixerEvent)) {
        match cmd {
            MixerCommand::SetSong(song) => {
                if let Some(old) = std::mem::replace(&mut self.song, song) {
                    emit(MixerEvent::Garbage(Garbage::Song(old)));
                }
            }
            MixerCommand::Play { from_frame, count_in_beats, beat_frames } => {
                self.song_frame = from_frame.max(0);
                self.count_in_beat_frames = beat_frames.max(1);
                self.count_in_left = count_in_beats as u64 * self.count_in_beat_frames as u64;
                self.playing = true;
                self.reset_beat_tracker();
                if self.count_in_left == 0 {
                    emit(MixerEvent::Segment(TransportSegment { out_frame: self.out_frame, song_frame: self.song_frame }));
                }
            }
            MixerCommand::Stop => {
                if self.playing {
                    self.playing = false;
                    self.count_in_left = 0;
                    emit(MixerEvent::Stopped { song_frame: self.song_frame });
                }
            }
            MixerCommand::SetLoop { enabled, start, end } => {
                self.loop_enabled = enabled && end > start;
                self.loop_start = start.max(0);
                self.loop_end = end;
            }
            MixerCommand::SetMetronome { enabled, beat_frames, offset_frames } => {
                self.metro_enabled = enabled;
                self.beat_frames = beat_frames.max(1.0);
                self.beat_offset = offset_frames;
                self.reset_beat_tracker();
            }
            MixerCommand::SetParams(p) => self.params = p,
            MixerCommand::SetTakes(takes) => {
                let old = std::mem::replace(&mut self.takes, takes);
                emit(MixerEvent::Garbage(Garbage::Takes(old)));
            }
            MixerCommand::SetKeepRunning(v) => self.keep_running = v,
            MixerCommand::ScheduleClick { at_out_frame, accent } => {
                if let Some(slot) = self.scheduled.iter_mut().find(|s| s.is_none()) {
                    *slot = Some((at_out_frame, accent));
                }
            }
        }
    }

    /// Mezcla `frames` frames en `out` (entrelazado con `out_channels`). `monitor_in` trae frames
    /// estéreo de la entrada (puede ser más corto: el resto se trata como silencio).
    pub fn process(&mut self, out: &mut [f32], out_channels: usize, monitor_in: &[f32], emit: &mut impl FnMut(MixerEvent)) {
        let ch = out_channels.max(1);
        let frames = out.len() / ch;
        let song_len = self.song_len_frames();
        for i in 0..frames {
            let mut l = 0.0f32;
            let mut r = 0.0f32;

            // Clics programados (calibración)
            for slot in self.scheduled.iter_mut() {
                if let Some((at, accent)) = *slot {
                    if at <= self.out_frame {
                        *slot = None;
                        let freq = if accent { 1500.0 } else { 1000.0 };
                        self.click = Some(Click {
                            remaining: (self.sample_rate * 0.03) as u32,
                            phase: 0.0,
                            step: 2.0 * std::f32::consts::PI * freq / self.sample_rate,
                            amp: 1.0,
                            decay: (-1.0 / (0.006 * self.sample_rate)).exp(),
                        });
                    }
                }
            }

            if self.playing {
                if self.count_in_left > 0 {
                    let total = self.count_in_left;
                    let elapsed_in_beat = (total % self.count_in_beat_frames as u64) == 0;
                    if elapsed_in_beat {
                        let beats_left = total / self.count_in_beat_frames as u64;
                        self.start_click(beats_left % 4 == 0);
                    }
                    self.count_in_left -= 1;
                    if self.count_in_left == 0 {
                        self.reset_beat_tracker();
                        emit(MixerEvent::Segment(TransportSegment {
                            out_frame: self.out_frame + 1,
                            song_frame: self.song_frame,
                        }));
                    }
                } else {
                    let f = self.song_frame;
                    if let Some(song) = &self.song {
                        if f >= 0 && f < song_len {
                            let sl = song[(f as usize) * 2];
                            let sr = song[(f as usize) * 2 + 1];
                            let g = self.params.backing_gain;
                            if self.params.karaoke {
                                let side = (sl - sr) * 0.7 * g;
                                l += side;
                                r += side;
                            } else {
                                l += sl * g;
                                r += sr * g;
                            }
                        }
                    }
                    for take in &self.takes {
                        let idx = f - take.start_frame;
                        if idx >= 0 && (idx as usize) < take.samples.len() {
                            let s = take.samples[idx as usize] * take.gain;
                            l += s;
                            r += s;
                        }
                    }
                    if self.metro_enabled {
                        let beat = self.beat_index(f);
                        if beat != self.last_beat {
                            self.last_beat = beat;
                            self.start_click(beat.rem_euclid(4) == 0);
                        }
                    }

                    self.song_frame += 1;
                    if self.loop_enabled && self.song_frame >= self.loop_end {
                        self.song_frame = self.loop_start;
                        self.reset_beat_tracker();
                        emit(MixerEvent::Segment(TransportSegment {
                            out_frame: self.out_frame + 1,
                            song_frame: self.loop_start,
                        }));
                    } else if song_len > 0 && self.song_frame >= song_len && !self.keep_running && !self.loop_enabled {
                        self.playing = false;
                        emit(MixerEvent::SongEnded);
                    }
                }
            }

            if let Some(c) = &mut self.click {
                let s = c.amp * c.phase.sin() * self.params.metronome_gain.max(0.15);
                l += s;
                r += s;
                c.phase += c.step;
                c.amp *= c.decay;
                c.remaining = c.remaining.saturating_sub(1);
                if c.remaining == 0 {
                    self.click = None;
                }
            }

            if i * 2 + 1 < monitor_in.len() {
                let m = monitor_in[i * 2] * self.params.monitor_gain[0] + monitor_in[i * 2 + 1] * self.params.monitor_gain[1];
                l += m;
                r += m;
            }

            let base = i * ch;
            if ch == 1 {
                out[base] = (l + r) * 0.5;
            } else {
                out[base] = l;
                out[base + 1] = r;
                for extra in 2..ch {
                    out[base + extra] = 0.0;
                }
            }
            self.out_frame += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect(m: &mut Mixer, frames: usize) -> (Vec<f32>, Vec<TransportSegment>, bool) {
        let mut out = vec![0.0; frames * 2];
        let mut segs = Vec::new();
        let mut ended = false;
        m.process(&mut out, 2, &[], &mut |e| match e {
            MixerEvent::Segment(s) => segs.push(s),
            MixerEvent::SongEnded => ended = true,
            _ => {}
        });
        (out, segs, ended)
    }

    #[test]
    fn loop_wraps_sample_accurately_and_reports_segments() {
        let mut m = Mixer::new(1000);
        let song: Vec<f32> = (0..2000).flat_map(|i| [i as f32 / 2000.0, 0.0]).collect();
        let mut sink = |_e: MixerEvent| {};
        m.handle(MixerCommand::SetSong(Some(Arc::new(song))), &mut sink);
        m.handle(MixerCommand::SetParams(MixParams { backing_gain: 1.0, ..MixParams::default() }), &mut sink);
        m.handle(MixerCommand::SetLoop { enabled: true, start: 100, end: 200 }, &mut sink);
        let mut segs = Vec::new();
        m.handle(MixerCommand::Play { from_frame: 150, count_in_beats: 0, beat_frames: 500 }, &mut |e| {
            if let MixerEvent::Segment(s) = e {
                segs.push(s)
            }
        });
        let (out, more, _) = collect(&mut m, 120);
        segs.extend(more);
        assert_eq!(segs[0], TransportSegment { out_frame: 0, song_frame: 150 });
        // 50 frames hasta B (200) y vuelta exacta a A (100) en el frame de salida 50
        assert_eq!(segs[1], TransportSegment { out_frame: 50, song_frame: 100 });
        assert!((out[49 * 2] - 199.0 / 2000.0).abs() < 1e-6);
        assert!((out[50 * 2] - 100.0 / 2000.0).abs() < 1e-6);
    }

    #[test]
    fn count_in_delays_song_and_clicks_each_beat() {
        let mut m = Mixer::new(48_000);
        let mut sink = |_e: MixerEvent| {};
        m.handle(MixerCommand::SetSong(Some(Arc::new(vec![0.0; 2 * 96_000]))), &mut sink);
        m.handle(MixerCommand::Play { from_frame: 0, count_in_beats: 4, beat_frames: 12_000 }, &mut sink);
        let (out, segs, _) = collect(&mut m, 52_800);
        // 4 clics de cuenta (frames 0, 12000, 24000, 36000) y la canción entra en el 48000
        for beat in 0..4 {
            assert!(out[(beat * 12_000 + 5) * 2].abs() > 0.01, "falta el clic {}", beat);
        }
        assert!(out[6_000 * 2].abs() < 1e-3);
        assert_eq!(segs, vec![TransportSegment { out_frame: 48_000, song_frame: 0 }]);
        assert_eq!(m.song_frame(), 4_800);
    }

    #[test]
    fn metronome_clicks_on_the_beat_grid_and_song_end_stops() {
        let mut m = Mixer::new(48_000);
        let mut sink = |_e: MixerEvent| {};
        m.handle(MixerCommand::SetSong(Some(Arc::new(vec![0.0; 2 * 57_600]))), &mut sink);
        m.handle(MixerCommand::SetMetronome { enabled: true, beat_frames: 24_000.0, offset_frames: 4_800.0 }, &mut sink);
        m.handle(MixerCommand::Play { from_frame: 0, count_in_beats: 0, beat_frames: 24_000 }, &mut sink);
        let (out, _, ended) = collect(&mut m, 62_400);
        // Arrancar a mitad del pulso -1 no debe sonar; los pulsos caen en 4800 y 28800
        assert!(out[480 * 2].abs() < 1e-3);
        assert!(out[4_805 * 2].abs() > 0.01, "clic en el tiempo 4800");
        assert!(out[(4_800 + 3_000) * 2].abs() < 1e-3);
        assert!(out[28_805 * 2].abs() > 0.01, "clic en el tiempo 28800");
        assert!(ended);
        assert!(!m.is_playing());
    }

    #[test]
    fn takes_and_monitor_are_mixed() {
        let mut m = Mixer::new(1000);
        let mut sink = |_e: MixerEvent| {};
        let take = TakeVoice { id: 1, samples: Arc::new(vec![0.5; 10]), start_frame: 5, gain: 1.0 };
        m.handle(MixerCommand::SetTakes(vec![take]), &mut sink);
        m.handle(MixerCommand::SetParams(MixParams { monitor_gain: [1.0, 0.0], ..MixParams::default() }), &mut sink);
        m.handle(MixerCommand::Play { from_frame: 0, count_in_beats: 0, beat_frames: 500 }, &mut sink);
        let monitor: Vec<f32> = (0..20).flat_map(|_| [0.25, 0.9]).collect();
        let mut out = vec![0.0; 40];
        m.process(&mut out, 2, &monitor, &mut sink);
        assert!((out[0] - 0.25).abs() < 1e-6); // solo monitor (entrada 1)
        assert!((out[6 * 2] - 0.75).abs() < 1e-6); // monitor + toma
    }
}
