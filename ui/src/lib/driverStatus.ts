import type { AudioDriverDto, AudioProbeResponse, TrackArmInput } from "../types/audio.js";

export type BadgeSeverity = "ok" | "warning" | "error";

export interface DriverBadgeView {
  severity: BadgeSeverity;
  title: string;
  subtitle: string;
  is4sioActive: boolean;
}

export function pickActiveDriver(probe: AudioProbeResponse): AudioDriverDto | null {
  if (probe.selectedDriverId) {
    const found = probe.drivers.find((d) => d.id === probe.selectedDriverId);
    if (found) return found;
  }
  return probe.drivers.find((d) => d.available) ?? null;
}

export function formatDriverBadge(probe: AudioProbeResponse): DriverBadgeView {
  const driver = pickActiveDriver(probe);
  if (!driver) {
    return {
      severity: "error",
      title: "Sin driver de audio detectado",
      subtitle: "Instala ASIO4ALL v2 (4SIO) o verifica tu dispositivo.",
      is4sioActive: false,
    };
  }

  const khz = (driver.activeSampleRate / 1000).toFixed(1).replace(/\.0$/, "");
  const ms = driver.latency.roundTripMs.toFixed(1);
  const metrics = `${khz} kHz • ${driver.activeBufferSize} smp • ${ms} ms`;

  if (driver.diagnostic.hasConflict) {
    return {
      severity: "warning",
      title: `${driver.displayName} (Conflicto WDM)`,
      subtitle: driver.diagnostic.summary,
      is4sioActive: driver.matched4sioAlias,
    };
  }

  if (driver.matched4sioAlias) {
    return {
      severity: "ok",
      title: `4SIO / ASIO4ALL Activo`,
      subtitle: `${driver.displayName} • ${metrics}`,
      is4sioActive: true,
    };
  }

  return {
    severity: probe.targetOs === "linux" ? "ok" : "warning",
    title: driver.displayName,
    subtitle: metrics,
    is4sioActive: false,
  };
}

export function validateDualTrackInputs(
  tracks: TrackArmInput[],
  driver: AudioDriverDto | null
): string | null {
  const armed = tracks.filter((t) => t.armed);
  if (armed.length === 0) {
    return "Arma al menos una pista (Voz o Guitarra) para grabar.";
  }

  const activeInputs = driver
    ? driver.channels.filter((c) => c.direction === "input" && c.status === "active")
    : [];

  if (driver && activeInputs.length === 0) {
    return "No hay canales de entrada activos en el driver seleccionado.";
  }

  const seenChannels = new Set<number>();
  for (const track of armed) {
    if (driver && track.inputChannelIndex >= activeInputs.length) {
      return `La pista "${track.trackName}" usa el canal ${track.inputChannelIndex + 1}, pero solo hay ${activeInputs.length} entrada(s) activa(s).`;
    }
    if (seenChannels.has(track.inputChannelIndex)) {
      return `Conflicto: dos pistas armadas comparten el canal de entrada ${track.inputChannelIndex + 1}.`;
    }
    seenChannels.add(track.inputChannelIndex);
  }

  return null;
}
