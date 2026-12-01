/** Restricciones extendidas de captura de audio (W3C + extensiones Chromium/WebRTC). */
export interface RawAudioTrackConstraints extends MediaTrackConstraints {
  voiceIsolation?: ConstrainBoolean;
  googEchoCancellation?: boolean;
  googAutoGainControl?: boolean;
  googNoiseSuppression?: boolean;
  googNoiseSuppression2?: boolean;
  googHighpassFilter?: boolean;
  googTypingNoiseDetection?: boolean;
  googDAEchoCancellation?: boolean;
  googAudioMirroring?: boolean;
}

export interface RawAudioTrackSettings extends MediaTrackSettings {
  latency?: number;
  voiceIsolation?: boolean;
}

/** Preferencias de efectos de entrada del navegador/SO (por defecto todo desactivado = sonido limpio). */
export interface InputEffectsConfig {
  enabled: boolean;
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  voiceIsolation: boolean;
}

export const CLEAN_INPUT_EFFECTS: InputEffectsConfig = {
  enabled: false,
  noiseSuppression: false,
  echoCancellation: false,
  autoGainControl: false,
  voiceIsolation: false,
};

function resolvedEffects(effects?: InputEffectsConfig): Omit<InputEffectsConfig, "enabled"> {
  if (!effects || !effects.enabled) {
    return {
      noiseSuppression: false,
      echoCancellation: false,
      autoGainControl: false,
      voiceIsolation: false,
    };
  }
  return {
    noiseSuppression: effects.noiseSuppression,
    echoCancellation: effects.echoCancellation,
    autoGainControl: effects.autoGainControl,
    voiceIsolation: effects.voiceIsolation,
  };
}

/**
 * Construye restricciones de `getUserMedia` según las preferencias de efectos de entrada.
 * Cuando los efectos están desactivados (valor por defecto), solicita sonido limpio sin
 * cancelación de eco, supresión de ruido, AGC, aislamiento de voz ni filtros paso-alto de WebRTC.
 * Con `strict = true` exige `{ exact: false }` en los efectos que el usuario quiere apagados.
 */
export function buildRawAudioConstraints(
  opts: { deviceId?: string; strict?: boolean; effects?: InputEffectsConfig } = {}
): RawAudioTrackConstraints {
  const fx = resolvedEffects(opts.effects);
  const flag = (wantOn: boolean): ConstrainBoolean => (wantOn ? true : opts.strict ? { exact: false } : false);
  const constraints: RawAudioTrackConstraints = {
    echoCancellation: flag(fx.echoCancellation),
    noiseSuppression: flag(fx.noiseSuppression),
    autoGainControl: flag(fx.autoGainControl),
    voiceIsolation: fx.voiceIsolation,
    googEchoCancellation: fx.echoCancellation,
    googAutoGainControl: fx.autoGainControl,
    googNoiseSuppression: fx.noiseSuppression,
    googNoiseSuppression2: fx.noiseSuppression,
    googHighpassFilter: fx.noiseSuppression,
    googTypingNoiseDetection: fx.noiseSuppression,
    googDAEchoCancellation: fx.echoCancellation,
    googAudioMirroring: false,
    channelCount: { ideal: 2 },
  };
  if (opts.deviceId) constraints.deviceId = { exact: opts.deviceId };
  return constraints;
}

/**
 * Devuelve los efectos de entrada que el navegador/SO dejó activos pese a que el usuario los pidió
 * desactivados (ignora los que el usuario activó explícitamente).
 */
export function detectActiveInputEffects(
  settings: RawAudioTrackSettings,
  wanted?: InputEffectsConfig
): string[] {
  const fx = resolvedEffects(wanted);
  const unexpected: string[] = [];
  if (!fx.noiseSuppression && settings.noiseSuppression === true) unexpected.push("supresión de ruido");
  if (!fx.echoCancellation && settings.echoCancellation === true) unexpected.push("cancelación de eco");
  if (!fx.autoGainControl && settings.autoGainControl === true) unexpected.push("control automático de ganancia (AGC)");
  if (!fx.voiceIsolation && settings.voiceIsolation === true) unexpected.push("aislamiento de voz");
  return unexpected;
}
