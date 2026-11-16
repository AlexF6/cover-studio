import type { StudioEngine } from "./engineTypes.js";
import { webEngine } from "./webEngine.js";

/**
 * Motor activo. Empieza con el del navegador; en Tauri `selectEngine("native")` cambia al motor
 * Rust (WASAPI/ASIO) sin que la UI note la diferencia.
 */
export let engine: StudioEngine = webEngine;

export async function selectEngine(kind: "web" | "native"): Promise<void> {
  if (kind === engine.kind) return;
  engine.stopTransport(0);
  await engine.closeInput();
  if (kind === "native") {
    const { nativeEngine } = await import("./nativeEngine.js");
    engine = nativeEngine;
  } else {
    engine = webEngine;
  }
}
