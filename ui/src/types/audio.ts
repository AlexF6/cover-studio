export type ChannelDirection = "input" | "output";
export type PinStatus = "active" | "inactive" | "blocked" | "sync_error";

export interface ChannelPinDto {
  index: number;
  name: string;
  deviceGroup: string;
  direction: ChannelDirection;
  status: PinStatus;
}

export interface ExclusivityDiagnosticDto {
  hasConflict: boolean;
  blockedPins: string[];
  summary: string;
  suggestedAction: string;
}

export interface LatencyBreakdownDto {
  sampleRateHz: number;
  bufferSizeSamples: number;
  inputLatencyMs: number;
  outputLatencyMs: number;
  roundTripMs: number;
  calibratedOffsetSamples: number;
}

export interface AudioDriverDto {
  id: string;
  displayName: string;
  matched4sioAlias: boolean;
  kind: string;
  priority: number;
  available: boolean;
  supportsControlPanel: boolean;
  supportedSampleRates: number[];
  supportedBufferSizes: number[];
  activeSampleRate: number;
  activeBufferSize: number;
  channels: ChannelPinDto[];
  diagnostic: ExclusivityDiagnosticDto;
  latency: LatencyBreakdownDto;
}

export interface AudioProbeResponse {
  targetOs: string;
  detected4sioOrAsio4all: boolean;
  selectedDriverId: string | null;
  cpalHosts: string[];
  cpalDevices: string[];
  drivers: AudioDriverDto[];
}

export interface TrackArmInput {
  trackId: string;
  trackName: string;
  role: "voice" | "guitar" | "backing";
  armed: boolean;
  inputChannelIndex: number;
  monitoring: "off" | "software";
  activeTakeLane: number;
}

export interface LoopbackCalibrationDto {
  offsetSamples: number;
  offsetMs: number;
  confidence: number;
  valid: boolean;
  message: string;
}

export interface AcceleratorStatus {
  os: string;
  pytorch_installed: boolean;
  onnxruntime_available: boolean;
  onnxruntime_providers: string[];
  directml_ready: boolean;
  preferred_ort_provider: string | null;
  whisper_cpp_binary: string | null;
  ffmpeg_binary: string | null;
}
