use std::collections::HashSet;

use crate::protocol::Telemetry;

pub fn supported_pids(frames: &[Vec<u8>]) -> HashSet<u8> {
    let mut supported = HashSet::new();
    for frame in frames {
        if let &[0x41, base @ (0 | 0x20 | 0x40), a, b, c, d, ..] = frame.as_slice() {
            let mask = u32::from_be_bytes([a, b, c, d]);
            for offset in 1..=32 {
                if mask & (1 << (32 - offset)) != 0 {
                    supported.insert(base + offset);
                }
            }
        }
    }
    supported
}

fn trim(value: u8) -> f32 {
    (value as f32 - 128.) * 100. / 128.
}

fn percent(value: u8) -> f32 {
    value as f32 * 100. / 255.
}

fn word(a: u8, b: u8) -> f32 {
    u16::from_be_bytes([a, b]) as f32
}

/// Mode 02 inserts the freeze-frame number before the same data used by Mode 01.
pub fn decode_frame(frame: &[u8], out: &mut Telemetry) -> bool {
    let (pid, data) = match frame {
        [0x41, pid, data @ ..] | [0x42, pid, 0, data @ ..] => (*pid, data),
        _ => return false,
    };
    match (pid, data) {
        (0x01, &[a, ..]) => {
            out.mil_on = a & 0x80 != 0;
            out.dtc_count = (a & 0x7f) as usize;
        }
        (0x03, &[a, ..]) => {
            let status = match a {
                1 => "OPEN LOOP",
                2 => "CLOSED LOOP",
                4 => "OL-DRIVE",
                8 => "OL-FAULT",
                16 => "CL-FAULT",
                _ => return false,
            };
            out.fuel_system_status = Some(status.into());
        }
        (0x04, &[a, ..]) => out.engine_load_pct = Some(percent(a)),
        (0x05, &[a, ..]) => out.coolant_temp_c = Some(a as f32 - 40.),
        (0x06, &[a, ..]) => out.stft_b1_pct = Some(trim(a)),
        (0x07, &[a, ..]) => out.ltft_b1_pct = Some(trim(a)),
        (0x0b, &[a, ..]) => out.map_kpa = Some(a as f32),
        (0x0c, &[a, b, ..]) => out.rpm = Some(word(a, b) / 4.),
        (0x0d, &[a, ..]) => {
            out.speed_kph = Some(a as f32);
            out.speed_mph = Some(a as f32 * 0.621371);
        }
        (0x0e, &[a, ..]) => out.timing_advance_deg = Some(a as f32 / 2. - 64.),
        (0x0f, &[a, ..]) => out.intake_temp_c = Some(a as f32 - 40.),
        (0x10, &[a, b, ..]) => out.maf_gs = Some(word(a, b) / 100.),
        (0x11, &[a, ..]) => out.throttle_pct = Some(percent(a)),
        (0x14, [a, rest @ ..]) => {
            out.o2_b1_s1_v = Some(*a as f32 / 200.);
            if let Some(&b) = rest.first().filter(|&&b| b != 0xff) {
                out.stft_b1_pct = Some(trim(b));
            }
        }
        (0x15, &[a, ..]) => out.o2_b1_s2_v = Some(a as f32 / 200.),
        (0x24, &[a, b, c, d, ..]) => {
            out.lambda = Some(word(a, b) * 2. / 65536.);
            out.o2_b1_s1_v = Some(word(c, d) * 8. / 65536.);
        }
        (0x33, &[a, ..]) => out.baro_kpa = Some(a as f32),
        (0x42, &[a, b, ..]) => {
            out.voltage_v = Some(word(a, b) / 1000.);
            out.voltage_source = Some("0142".into());
        }
        _ => return false,
    }
    true
}

pub fn parse_atrv(text: &str) -> Option<f32> {
    let text = text.trim();
    let volts: f32 = text.strip_suffix(['V', 'v'])?.trim().parse().ok()?;
    (0.0..100.0).contains(&volts).then_some(volts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_masks_across_ecus_and_ranges_msb_first() {
        let supported = supported_pids(&[
            vec![0x41, 0, 0x80, 0x10, 0, 1],
            vec![0x41, 0, 0, 0x08, 0, 0],
            vec![0x41, 0x20, 0x10, 0, 0x20, 1],
            vec![0x41, 0x40, 0x40, 0, 0, 1],
            vec![0x41, 0x40, 0xff],
            vec![0x42, 0, 0xff, 0xff, 0xff, 0xff],
        ]);
        assert_eq!(
            supported,
            HashSet::from([1, 0x0c, 0x0d, 0x20, 0x24, 0x33, 0x40, 0x42, 0x60])
        );
    }

    #[test]
    fn status_and_fuel_system_values() {
        let mut t = Telemetry::default();
        assert!(decode_frame(&[0x41, 1, 0xff, 0, 0, 0], &mut t));
        assert!(t.mil_on);
        assert_eq!(t.dtc_count, 127);
        assert!(decode_frame(&[0x41, 1, 0], &mut t));
        assert!(!t.mil_on);
        assert_eq!(t.dtc_count, 0);
        for (byte, status) in [
            (1, "OPEN LOOP"),
            (2, "CLOSED LOOP"),
            (4, "OL-DRIVE"),
            (8, "OL-FAULT"),
            (16, "CL-FAULT"),
        ] {
            assert!(decode_frame(&[0x41, 3, byte, 0], &mut t));
            assert_eq!(t.fuel_system_status.as_deref(), Some(status));
        }
        assert!(!decode_frame(&[0x41, 3, 0], &mut t));
    }

    #[test]
    fn engine_air_flow_temperature_and_speed() {
        let mut t = Telemetry::default();
        for (pid, value) in [
            (4, 255),
            (5, 0),
            (6, 0),
            (7, 255),
            (0x0b, 39),
            (0x0d, 100),
            (0x0e, 0),
            (0x0f, 255),
            (0x11, 51),
            (0x33, 101),
        ] {
            assert!(decode_frame(&[0x41, pid, value], &mut t));
        }
        assert_eq!(t.engine_load_pct, Some(100.));
        assert_eq!(t.coolant_temp_c, Some(-40.));
        assert_eq!(t.stft_b1_pct, Some(-100.));
        assert_eq!(t.ltft_b1_pct, Some(99.21875));
        assert_eq!(t.map_kpa, Some(39.));
        assert_eq!(t.speed_kph, Some(100.));
        assert!((t.speed_mph.unwrap() - 62.1371).abs() < 0.0001);
        assert_eq!(t.timing_advance_deg, Some(-64.));
        assert_eq!(t.intake_temp_c, Some(215.));
        assert_eq!(t.throttle_pct, Some(20.));
        assert_eq!(t.baro_kpa, Some(101.));
        for (pid, a, b) in [(0x0c, 0x2c, 0x60), (0x10, 0x04, 0xd2), (0x42, 0x37, 0x78)] {
            assert!(decode_frame(&[0x41, pid, a, b], &mut t));
        }
        assert_eq!(t.rpm, Some(2840.));
        assert_eq!(t.maf_gs, Some(12.34));
        assert_eq!(t.voltage_v, Some(14.2));
        assert_eq!(t.voltage_source.as_deref(), Some("0142"));
        assert!(decode_frame(&[0x41, 0x0c, 0xff, 0xff], &mut t));
        assert_eq!(t.rpm, Some(16383.75));
    }

    #[test]
    fn oxygen_sensors_and_unavailable_trim() {
        let mut t = Telemetry::default();
        assert!(decode_frame(&[0x41, 0x14, 170, 160], &mut t));
        assert_eq!(t.o2_b1_s1_v, Some(0.85));
        assert_eq!(t.stft_b1_pct, Some(25.));
        assert!(decode_frame(&[0x41, 0x14, 10, 0xff], &mut t));
        assert!(decode_frame(&[0x41, 0x14, 0], &mut t));
        assert_eq!(t.stft_b1_pct, Some(25.));
        assert!(decode_frame(&[0x41, 0x15, 140, 0], &mut t));
        assert_eq!(t.o2_b1_s2_v, Some(0.7));
        assert!(decode_frame(&[0x41, 0x24, 0x80, 0, 0x40, 0], &mut t));
        assert_eq!(t.lambda, Some(1.));
        assert_eq!(t.o2_b1_s1_v, Some(2.));
    }

    #[test]
    fn invalid_or_truncated_frames_do_not_change_data() {
        let mut t = Telemetry::default();
        for frame in [
            &[][..],
            &[0x41, 0x0c, 1],
            &[0x41, 0x24, 0, 1, 2],
            &[0x42, 5, 1, 80],
            &[0x41, 0xff, 1],
        ] {
            assert!(!decode_frame(frame, &mut t));
        }
        assert!(t.rpm.is_none() && t.lambda.is_none() && t.coolant_temp_c.is_none());
    }

    #[test]
    fn reads_adapter_voltage_without_accepting_junk() {
        assert_eq!(parse_atrv("14.2V"), Some(14.2));
        assert_eq!(parse_atrv(" 12.8 v\r"), Some(12.8));
        for raw in ["NaNV", "-10V", "", "?", "12.3V junk", "NO DATA"] {
            assert!(parse_atrv(raw).is_none());
        }
    }
}
