import type { PracticeMix, RecordedTake } from "./state.js";

/**
 * Contrato común de los motores de audio. La UI solo habla con esta interfaz:
 * - `web`: Web Audio + AudioWorklet (navegador o WebView de Tauri).
 * - `native`: motor Rust/cpal (WASAPI o ASIO) expuesto por comandos de Tauri.
 */
export interface StudioEngine {
  readonly kind: "web" | "native";

  // Canción
  loadSong(file: File, bytes: ArrayBuffer, localPath?: string): Promise<void>;
  unloadSong(): void;
  applyPractice(semitones: number, speed: number, mix: PracticeMix): Promise<boolean>;
  clearPracticeCache(): void;
  setBackingVolume(v: number): void;
  setKaraoke(on: boolean): void;

  // Transporte
  getSongTime(heard?: boolean): number;
  isCountingIn(): boolean;
  countInBeatsLeft(): number;
  togglePlay(): void;
  stopTransport(resetTo?: number | null): void;
  seekTo(t: number): void;
  hasValidLoop(): boolean;
  refreshPlayback(): void;
  setMetronomeVolume(v: number): void;

  // Entrada
  refreshInputDevices(): Promise<void>;
  openInput(): Promise<boolean>;
  closeInput(): Promise<void>;
  reopenInput(): Promise<void>;
  setInputGainDb(db: number): void;
  setMonitorVolume(v: number): void;
  applyMonitoring(): void;
  /** Lee medidores y afinador; se llama en cada frame. */
  pollInput(nowMs: number): void;
  autoLatencyMs(): number;
  calibrateLatency(): Promise<void>;

  // Grabación y exportación
  toggleRecording(): void;
  hasUnexportedTakes(): boolean;
  downloadTake(take: RecordedTake): Promise<void>;
  deleteTake(take: RecordedTake): void;
  exportMix(kind: "mix" | "guitar" | "takes", normalize: boolean): Promise<void>;
}
