import type { AudioProbeResponse, LoopbackCalibrationDto } from "../types/audio.js";
import {
  demoAiHealth,
  demoAnalyzeUpload,
  demoFetchPracticeAudio,
  demoGetDeepStatus,
  demoLoopbackSelfTest,
  demoMidiExportUrl,
  demoProbeDrivers,
} from "./demoBackend.js";
import type { AiHealthPayload, DeepAnalysis, DeepState, PracticeMix, ProbeMode, TrackAnalysis } from "./state.js";

/**
 * Backend HTTP de análisis (scripts/dev_preview_server.py). En la rama `demo`, fuera de Tauri
 * todas las llamadas se atienden 100 % en cliente con `demoBackend.ts` (GitHub Pages / Vercel).
 */
let baseUrl = "";

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isStaticDemo(): boolean {
  return !isTauri();
}

export async function initBackend(): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  baseUrl = await invoke<string>("backend_url");
}

export function apiUrl(path: string): string {
  return `${baseUrl}${path}`;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(apiUrl(path), init);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error((data && (data.error as string)) || `HTTP ${resp.status}`);
  return data as T;
}

export interface UploadResult {
  trackHash: string;
  analysis: TrackAnalysis;
  /** Ruta en disco de la caché (la usa el motor nativo para cargar el audio). */
  localPath?: string;
  /** En demo web: recorte WAV (hasta 45 s) listo para cargar en Web Audio. */
  clippedBytes?: ArrayBuffer;
  wasClipped?: boolean;
  originalDurationSec?: number;
}

export function analyzeUpload(
  file: File,
  bytes: ArrayBuffer,
  onProgress?: (stage: string, progress: number) => void
): Promise<UploadResult> {
  if (isStaticDemo()) return demoAnalyzeUpload(file, bytes, onProgress);
  return fetchJson<UploadResult>(`/api/analyze-track?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
  });
}

export type DeepResponse = DeepState & { result?: DeepAnalysis };

export function startDeepAnalysis(trackHash: string): Promise<DeepResponse> {
  if (isStaticDemo()) return Promise.resolve(demoGetDeepStatus(trackHash));
  return fetchJson<DeepResponse>(`/api/deep-analysis?trackHash=${trackHash}`, { method: "POST" });
}

export function getDeepAnalysis(trackHash: string): Promise<DeepResponse> {
  if (isStaticDemo()) return Promise.resolve(demoGetDeepStatus(trackHash));
  return fetchJson<DeepResponse>(`/api/deep-analysis?trackHash=${trackHash}`);
}

function practiceQuery(trackHash: string, semitones: number, speed: number, mix: PracticeMix): string {
  return `trackHash=${trackHash}&semitones=${semitones}&speed=${speed.toFixed(2)}&mix=${mix}`;
}

/** Audio de práctica como WAV (motor del navegador). */
export async function fetchPracticeAudio(
  trackHash: string,
  semitones: number,
  speed: number,
  mix: PracticeMix
): Promise<ArrayBuffer> {
  if (isStaticDemo()) return demoFetchPracticeAudio(trackHash, semitones, speed, mix);
  const resp = await fetch(apiUrl(`/api/render-practice?${practiceQuery(trackHash, semitones, speed, mix)}`));
  if (!resp.ok) {
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `HTTP ${resp.status}`);
  }
  return resp.arrayBuffer();
}

/** Ruta en disco del audio de práctica (motor nativo: lo lee directamente). */
export async function practiceAudioPath(
  trackHash: string,
  semitones: number,
  speed: number,
  mix: PracticeMix
): Promise<string> {
  const res = await fetchJson<{ path: string }>(
    `/api/render-practice?${practiceQuery(trackHash, semitones, speed, mix)}&format=path`
  );
  return res.path;
}

export function midiExportUrl(trackHash: string, transpose: number): string {
  if (isStaticDemo()) return demoMidiExportUrl(trackHash);
  return apiUrl(`/api/export-midi?trackHash=${trackHash}&transpose=${transpose}`);
}

export function notesMidiUrl(trackHash: string, source: "guitar" | "voice", transpose: number): string {
  if (isStaticDemo()) return demoMidiExportUrl(trackHash);
  return apiUrl(`/api/export-notes-midi?trackHash=${trackHash}&source=${source}&transpose=${transpose}`);
}

export function probeDrivers(mode: ProbeMode): Promise<AudioProbeResponse> {
  if (isStaticDemo()) return Promise.resolve(demoProbeDrivers(mode));
  return fetchJson<AudioProbeResponse>(`/api/probe?mode=${mode}`);
}

export function aiHealth(): Promise<AiHealthPayload> {
  if (isStaticDemo()) return Promise.resolve(demoAiHealth());
  return fetchJson<AiHealthPayload>("/api/ai-health");
}

export function rustLoopbackSelfTest(sampleRate: number): Promise<LoopbackCalibrationDto> {
  if (isStaticDemo()) return Promise.resolve(demoLoopbackSelfTest(sampleRate));
  return fetchJson<LoopbackCalibrationDto>(`/api/calibrate?sr=${sampleRate}&delay=288`);
}
