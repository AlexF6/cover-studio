//! Elección de la frecuencia de muestreo común a la entrada y la salida.
//! El motor tiene un único reloj, así que ambos streams deben abrirse a la misma frecuencia.

const PREFERRED: [u32; 7] = [48_000, 44_100, 96_000, 88_200, 192_000, 176_400, 32_000];

fn contains(ranges: &[(u32, u32)], rate: u32) -> bool {
    ranges.iter().any(|&(lo, hi)| lo <= rate && rate <= hi)
}

/// Frecuencia que admiten entrada y salida. Prefiere la de la salida por defecto si la entrada la
/// admite; si no, la primera habitual (48 k, 44.1 k, 96 k…) que sirva a ambas. `None` si no hay común.
pub fn pick_common_rate(output: &[(u32, u32)], input: Option<&[(u32, u32)]>, output_default: u32) -> Option<u32> {
    let Some(input) = input else {
        return Some(output_default);
    };
    if contains(output, output_default) && contains(input, output_default) {
        return Some(output_default);
    }
    PREFERRED.iter().copied().find(|&r| contains(output, r) && contains(input, r))
}

pub fn describe(ranges: &[(u32, u32)]) -> String {
    let mut rates: Vec<u32> = PREFERRED.iter().copied().filter(|&r| contains(ranges, r)).collect();
    rates.sort_unstable();
    if rates.is_empty() {
        "ninguna habitual".into()
    } else {
        rates.iter().map(|r| format!("{} Hz", r)).collect::<Vec<_>>().join(", ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_output_default_when_input_supports_it() {
        assert_eq!(pick_common_rate(&[(44_100, 48_000)], Some(&[(44_100, 44_100)]), 44_100), Some(44_100));
    }

    #[test]
    fn falls_back_to_a_rate_both_support() {
        // Salida por defecto a 44.1 k pero la interfaz de entrada solo hace 48 k
        assert_eq!(pick_common_rate(&[(44_100, 48_000)], Some(&[(48_000, 96_000)]), 44_100), Some(48_000));
    }

    #[test]
    fn reports_none_when_there_is_no_common_rate() {
        assert_eq!(pick_common_rate(&[(44_100, 44_100)], Some(&[(48_000, 48_000)]), 44_100), None);
    }

    #[test]
    fn without_input_uses_output_default() {
        assert_eq!(pick_common_rate(&[(48_000, 48_000)], None, 48_000), Some(48_000));
    }
}
