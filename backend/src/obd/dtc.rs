use crate::protocol::{Category, DtcEntry, FreezeFrame, FreezeFrameEntry, Telemetry};
use crate::transport::TransportError;

use super::{dtc_db, elm327::Elm327, pids};

pub const DTC_MODES: [(&str, Category); 3] = [
    ("03", Category::Stored),
    ("07", Category::Pending),
    ("0A", Category::Permanent),
];

const FREEZE_PIDS: [u8; 8] = [0x0c, 0x0d, 0x05, 0x04, 0x06, 0x07, 0x10, 0x03];

pub fn decode_code(a: u8, b: u8) -> Option<String> {
    if a == 0 && b == 0 {
        return None;
    }
    let family = ['P', 'C', 'B', 'U'][(a >> 6) as usize];
    Some(format!("{family}{:02X}{b:02X}", a & 0x3f))
}

pub fn decode_codes(frames: &[Vec<u8>], category: Category, mil_on: bool) -> Vec<DtcEntry> {
    let (service, label) = match category {
        Category::Stored => (0x43, if mil_on { "STORED · MIL" } else { "STORED" }),
        Category::Pending => (0x47, "PENDING"),
        Category::Permanent => (0x4a, "PERMANENT"),
    };
    let mut entries: Vec<DtcEntry> = Vec::new();
    for frame in frames {
        let Some((&mode, mut data)) = frame.split_first() else {
            continue;
        };
        if mode != service {
            continue;
        }
        // CAN carries a one-byte code count. Legacy J1979 carries only pairs.
        if data.len() % 2 == 1 {
            let end = 1 + 2 * data[0] as usize;
            if end <= data.len() && data[end..].iter().all(|&b| b == 0) {
                data = &data[1..end];
            } else if data.last() == Some(&0) {
                // Some adapters retain an extra CAN pad byte even without a count.
                data = &data[..data.len() - 1];
            } else {
                data = &data[1..];
            }
        }
        for pair in data.chunks_exact(2) {
            let Some(code) = decode_code(pair[0], pair[1]) else {
                continue;
            };
            if entries.iter().any(|entry| entry.code == code) {
                continue;
            }
            let definition = dtc_db::lookup(&code);
            entries.push(DtcEntry {
                code,
                category,
                status_label: label.into(),
                system: definition.system.into(),
                title: definition.title.into(),
                description: definition.description.into(),
                causes: definition.checks.iter().map(|s| (*s).into()).collect(),
                has_freeze_frame: false,
            });
        }
    }
    entries
}

pub fn trigger_dtc(frames: &[Vec<u8>]) -> Option<String> {
    frames.iter().find_map(|frame| match frame.as_slice() {
        &[0x42, 0x02, 0, a, b, ..] => decode_code(a, b),
        _ => None,
    })
}

pub fn decode_freeze_frame(trigger_dtc: String, frames: &[Vec<u8>]) -> FreezeFrame {
    let mut data = Telemetry::default();
    for frame in frames {
        if frame.first() == Some(&0x42) {
            pids::decode_frame(frame, &mut data);
        }
    }
    let mut entries = Vec::new();
    let mut add = |pid: u8, label: &str, value: String, unit: &str, note: &str| {
        entries.push(FreezeFrameEntry {
            label: label.into(),
            pid_hex: format!("02{pid:02X}00"),
            value,
            unit: unit.into(),
            note: note.into(),
            anomaly: !note.is_empty(),
        });
    };
    if let Some(v) = data.rpm {
        add(0x0c, "RPM", format!("{v:.0}"), "RPM", "");
    }
    if let Some(v) = data.speed_mph {
        add(0x0d, "SPEED", format!("{v:.0}"), "MPH", "");
    }
    let overheat = data.coolant_temp_c.is_some_and(|v| v >= 110.);
    if let Some(v) = data.coolant_temp_c {
        let f = v * 9. / 5. + 32.;
        let note = if overheat {
            "HIGH TEMP"
        } else if v < 60. {
            "COLD"
        } else {
            ""
        };
        add(0x05, "COOLANT", format!("{f:.0}"), "°F", note);
    }
    if let Some(v) = data.engine_load_pct {
        add(0x04, "LOAD", format!("{v:.1}"), "%", "");
    }
    let mut lean = false;
    let mut rich = false;
    for (pid, label, trim, high, low) in [
        (0x06, "STFT B1", data.stft_b1_pct, "▲ LEAN", "▲ RICH"),
        (0x07, "LTFT B1", data.ltft_b1_pct, "▲ HIGH", "▲ LOW"),
    ] {
        if let Some(v) = trim {
            let note = if v > 10. {
                lean = true;
                high
            } else if v < -10. {
                rich = true;
                low
            } else {
                ""
            };
            add(pid, label, format!("{v:+.1}"), "%", note);
        }
    }
    if let Some(v) = data.maf_gs {
        let lb_min = v * 0.132_277_36;
        add(0x10, "MAF", format!("{lb_min:.2}"), "lb/min", "");
    }
    if let Some(v) = data.fuel_system_status {
        add(0x03, "FUEL SYS", v, "", "");
    }
    let status_label = if lean {
        "LEAN EVENT"
    } else if rich {
        "RICH EVENT"
    } else if overheat {
        "OVERHEAT"
    } else {
        "CAPTURED"
    };
    let flagged = entries.iter().filter(|entry| entry.anomaly).count();
    FreezeFrame {
        summary: format!("Captured when {trigger_dtc} was set · {flagged} flagged"),
        trigger_dtc,
        status_label: status_label.into(),
        entries,
    }
}

pub async fn refresh(
    elm: &mut Elm327,
    mil_on: bool,
) -> Result<(Vec<DtcEntry>, Option<FreezeFrame>), TransportError> {
    let mut entries = Vec::new();
    for (cmd, category) in DTC_MODES {
        entries.extend(decode_codes(&elm.request(cmd).await?, category, mil_on));
    }
    if entries.is_empty() {
        return Ok((entries, None));
    }
    let Some(trigger) = trigger_dtc(&elm.request("020200").await?) else {
        return Ok((entries, None));
    };
    let mut frames = Vec::new();
    for pid in FREEZE_PIDS {
        let results = elm.request(&format!("02{pid:02X}00")).await?;
        if let Some(frame) = results.into_iter().find(|f| f.get(1) == Some(&pid)) {
            frames.push(frame);
        }
    }
    for entry in &mut entries {
        entry.has_freeze_frame = entry.code == trigger;
    }
    Ok((entries, Some(decode_freeze_frame(trigger, &frames))))
}

pub async fn clear(elm: &mut Elm327) -> Result<bool, TransportError> {
    Ok(!elm.request("04").await?.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obd::elm327::frames;

    #[test]
    fn decodes_all_families_skips_padding_and_marks_only_stored_mil() {
        let raw = "03\r43 01 71 04 20 00 00\r43 40 35 80 01 C1 00\r43 01 71 00 00 00 00\r>";
        let codes = decode_codes(&frames("03", raw), Category::Stored, true);
        assert_eq!(
            codes.iter().map(|e| &e.code[..]).collect::<Vec<_>>(),
            ["P0171", "P0420", "C0035", "B0001", "U0100"]
        );
        assert!(
            codes
                .iter()
                .all(|e| e.status_label == "STORED · MIL" && !e.causes.is_empty())
        );
        assert_eq!(decode_code(0xff, 0xff).as_deref(), Some("U3FFF"));
        assert!(decode_code(0, 0).is_none());
        for (cmd, raw, category, expected, label) in [
            (
                "07",
                "47 01 04 20 00 00\r>",
                Category::Pending,
                "P0420",
                "PENDING",
            ),
            (
                "0A",
                "4A 03 01\r>",
                Category::Permanent,
                "P0301",
                "PERMANENT",
            ),
        ] {
            let codes = decode_codes(&frames(cmd, raw), category, true);
            assert_eq!(codes.len(), 1);
            assert_eq!(codes[0].code, expected);
            assert_eq!(codes[0].status_label, label);
        }
    }

    #[test]
    fn distinguishes_can_count_from_extra_padding() {
        for raw in [
            "43 02 01 71 04 20 00 00\r>",
            "43 01 71 04 20 00 00 00\r>",
            "7E8 06 43 02 01 71 04 20 00\r>",
        ] {
            let codes = decode_codes(&frames("03", raw), Category::Stored, true);
            assert_eq!(
                codes.iter().map(|e| &e.code[..]).collect::<Vec<_>>(),
                ["P0171", "P0420"]
            );
        }
    }

    #[test]
    fn mode_02_frame_zero_only_and_flagged_readings() {
        assert!(trigger_dtc(&frames("020200", "4202000000\r>")).is_none());
        let trigger = trigger_dtc(&frames("020200", "4202000171\r>")).unwrap();
        let freeze = decode_freeze_frame(
            trigger,
            &[
                vec![0x42, 0x0c, 0, 0x2c, 0x60],
                vec![0x42, 0x0d, 0, 100],
                vec![0x42, 5, 0, 155],
                vec![0x42, 4, 0, 51],
                vec![0x42, 6, 0, 160],
                vec![0x42, 7, 0, 96],
                vec![0x42, 0x10, 0, 4, 0xd2],
                vec![0x42, 3, 0, 2, 0],
                vec![0x42, 5, 1, 120],
            ],
        );
        assert_eq!(freeze.trigger_dtc, "P0171");
        assert_eq!(freeze.status_label, "LEAN EVENT");
        assert_eq!(
            freeze
                .entries
                .iter()
                .map(|e| (&e.label[..], &e.value[..], &e.unit[..], &e.note[..]))
                .collect::<Vec<_>>(),
            [
                ("RPM", "2840", "RPM", ""),
                ("SPEED", "62", "MPH", ""),
                ("COOLANT", "239", "°F", "HIGH TEMP"),
                ("LOAD", "20.0", "%", ""),
                ("STFT B1", "+25.0", "%", "▲ LEAN"),
                ("LTFT B1", "-25.0", "%", "▲ LOW"),
                ("MAF", "1.63", "lb/min", ""),
                ("FUEL SYS", "CLOSED LOOP", "", ""),
            ]
        );
        assert_eq!(
            freeze
                .entries
                .iter()
                .filter(|e| e.anomaly)
                .map(|e| &e.pid_hex[..])
                .collect::<Vec<_>>(),
            ["020500", "020600", "020700"]
        );
    }

    #[test]
    fn freeze_frame_status_and_notes_use_unrounded_pid_thresholds() {
        for (pid, raw, note, status) in [
            (5, 99, "COLD", "CAPTURED"),
            (5, 100, "", "CAPTURED"),
            (5, 149, "", "CAPTURED"),
            (5, 150, "HIGH TEMP", "OVERHEAT"),
            (6, 115, "▲ RICH", "RICH EVENT"),
            (6, 116, "", "CAPTURED"),
            (7, 115, "▲ LOW", "RICH EVENT"),
            (7, 140, "", "CAPTURED"),
            (7, 141, "▲ HIGH", "LEAN EVENT"),
        ] {
            let freeze = decode_freeze_frame("P0171".into(), &[vec![0x42, pid, 0, raw]]);
            assert_eq!(freeze.status_label, status);
            assert_eq!(freeze.entries[0].note, note);
            assert_eq!(freeze.entries[0].anomaly, !note.is_empty());
        }
    }

    #[test]
    fn unknown_codes_have_actionable_fallbacks() {
        for (code, system) in [
            ("P1ABC", "Powertrain"),
            ("U3FFF", "Network"),
            ("B1410", "Body"),
            ("C0285", "Chassis"),
            ("P0799", "Transmission"),
        ] {
            let definition = dtc_db::lookup(code);
            assert_eq!(definition.system, system);
            assert!(
                !definition.title.is_empty()
                    && !definition.checks.is_empty()
                    && !definition.description.is_empty()
            );
        }
    }
}
