import { invoke } from "@tauri-apps/api/core";
import type {
  AcceleratorStatus,
  AudioProbeResponse,
  LoopbackCalibrationDto,
  TrackArmInput,
} from "../types/audio.js";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function probeAudioDrivers(): Promise<AudioProbeResponse> {
  if (!isTauriRuntime()) {
    return {
      targetOs: "browser-preview",
      detected4sioOrAsio4all: true,
      selectedDriverId: "asio:ASIO4ALL v2",
      cpalHosts: ["Asio (Simulado en Browser)"],
      cpalDevices: ["ASIO4ALL v2"],
      drivers: [
        {
          id: "asio:ASIO4ALL v2",
          displayName: "ASIO4ALL v2 (4SIO Preview)",
          matched4sioAlias: true,
          kind: "asio4all",
          priority: 100,
          available: true,
          supportsControlPanel: true,
          supportedSampleRates: [44100, 48000, 96000],
          supportedBufferSizes: [64, 128, 256, 512],
          activeSampleRate: 48000,
          activeBufferSize: 128,
          channels: [
            {
              index: 0,
              name: "Micrófono USB (Ch 1)",
              deviceGroup: "USB Audio CODEC",
              direction: "input",
              status: "active",
            },
            {
              index: 1,
              name: "Adaptador Guitarra Hi-Z (Ch 2)",
              deviceGroup: "GuitarLink USB",
              direction: "input",
              status: "active",
            },
            {
              index: 2,
              name: "Realtek HD Audio Output 1-2",
              deviceGroup: "Realtek High Definition Audio",
              direction: "output",
              status: "active",
            },
          ],
          diagnostic: {
            hasConflict: false,
            blockedPins: [],
            summary: "Modo preview web: en Tauri consulta el Registro ASIO / PipeWire real.",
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
  }
  return invoke<AudioProbeResponse>("probe_audio_drivers");
}

export async function openAsioControlPanel(): Promise<string> {
  if (!isTauriRuntime()) {
    return "Vista previa de navegador: ejecuta en Tauri Windows para abrir ASIO4ALL Panel.";
  }
  return invoke<string>("open_asio_control_panel");
}

export async function runLoopbackCalibration(
  sampleRateHz: number,
  simulatedDelaySamples?: number
): Promise<LoopbackCalibrationDto> {
  if (!isTauriRuntime()) {
    return {
      offsetSamples: 256,
      offsetMs: (256 / sampleRateHz) * 1000,
      confidence: 0.99,
      valid: true,
      message: "Calibración simulada en modo preview.",
    };
  }
  return invoke<LoopbackCalibrationDto>("run_loopback_calibration", {
    sampleRateHz,
    simulatedDelaySamples,
  });
}

export async function validateRecordingSetup(
  tracks: TrackArmInput[],
  availableInputChannels: number
): Promise<string> {
  if (!isTauriRuntime()) {
    return "Validación local OK (browser preview).";
  }
  return invoke<string>("validate_recording_setup", {
    tracks,
    availableInputChannels,
  });
}

export async function checkAiWorkerHealth(): Promise<AcceleratorStatus | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const resp = await invoke<{ result?: AcceleratorStatus }>("check_ai_worker_health");
  return resp.result ?? null;
}
