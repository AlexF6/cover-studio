import { setChordStyle } from "../studio/actions.js";
import { useStudio } from "../studio/hooks.js";
import type { ChordStyle } from "../studio/state.js";
import { Segmented } from "./common.js";

const OPTIONS: Array<{ value: ChordStyle; label: string; title: string }> = [
  { value: "full", label: "Acordes", title: "Acordes completos (abiertos o con cejilla y capo automático)" },
  { value: "power", label: "Power chords", title: "Quintas (5: tónica + quinta)" },
  { value: "octave", label: "Octavas", title: "Octavas (8: tónica + su octava en dos cuerdas)" },
];

export function ChordStyleControl() {
  const s = useStudio();
  return <Segmented label="Cómo sugerir acordes" value={s.chordStyle} options={OPTIONS} onChange={setChordStyle} />;
}
