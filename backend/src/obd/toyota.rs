use super::elm327::{self, Elm327};
use crate::transport::TransportError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AtfPidKind {
    LocalD9,
    Local82,
    Uds1627,
}

use AtfPidKind::{Local82, LocalD9, Uds1627};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AtfSource {
    pub kind: AtfPidKind,
    pub header: Option<&'static str>,
    pub converter_cmd: Option<&'static str>,
}

impl AtfSource {
    fn candidate(kind: AtfPidKind, header: Option<&'static str>) -> Self {
        Self {
            kind,
            header,
            converter_cmd: (kind == Uds1627).then_some("221628"),
        }
    }
}

#[derive(Default)]
pub struct AtfReading {
    pub pan_c: Option<f32>,
    pub converter_c: Option<f32>,
    pub raw: String,
    pub converter_raw: Option<String>,
}

fn decode_u16_temp_c(msb: u8, lsb: u8) -> Option<f32> {
    let raw = u16::from_be_bytes([msb, lsb]);
    if matches!(raw, 0 | 0xffff) {
        return None;
    }
    let c = f32::from(raw) / 256.0 - 40.0;
    (-35.0..=210.0).contains(&c).then_some(c)
}

fn temperature(data: &[u8], offset: usize) -> Option<f32> {
    decode_u16_temp_c(*data.get(offset)?, *data.get(offset + 1)?)
}

impl AtfPidKind {
    pub fn command(self) -> &'static str {
        match self {
            LocalD9 => "21D9",
            Local82 => "2182",
            Uds1627 => "221627",
        }
    }

    fn decode(self, frame: &[u8]) -> Option<(f32, Option<f32>)> {
        match (self, frame) {
            // Fourth-gen 4Runner: E/F and G/H. Some ECUs put TFT1 in A/B instead.
            (LocalD9, [0x61, 0xd9, data @ ..]) => Some((
                temperature(data, 4).or_else(|| temperature(data, 0))?,
                temperature(data, 6),
            )),
            (Local82, [0x61, 0x82, data @ ..]) => {
                Some((temperature(data, 0)?, temperature(data, 2)))
            }
            (Uds1627, [0x62, 0x16, 0x27, data @ ..]) => Some((temperature(data, 0)?, None)),
            _ => None,
        }
    }
}

fn can_switch_headers(protocol_detail: Option<&str>) -> bool {
    protocol_detail.is_some_and(|detail| {
        let detail = detail.to_ascii_uppercase();
        !detail.contains("29")
            && ((detail.contains("CAN") && detail.contains("11")) || detail.contains("15765"))
    })
}

/// The diagnostic CLI checks the whole matrix, not just the first usable source.
pub(crate) fn diagnostic_sources(protocol_detail: Option<&str>) -> impl Iterator<Item = AtfSource> {
    let can_switch = can_switch_headers(protocol_detail);
    [None, Some("7E0"), Some("7E1"), Some("700"), Some("701")]
        .into_iter()
        .filter(move |header| header.is_none() || can_switch)
        .flat_map(|header| {
            [LocalD9, Local82, Uds1627].map(|kind| AtfSource::candidate(kind, header))
        })
}

pub async fn probe_atf(
    elm: &mut Elm327,
    protocol_detail: Option<&str>,
) -> Result<Option<AtfSource>, TransportError> {
    let can_switch = can_switch_headers(protocol_detail);
    for (kind, header) in [
        (LocalD9, None),
        (Local82, None),
        (LocalD9, Some("7E0")),
        (LocalD9, Some("7E1")),
        (Local82, Some("7E0")),
        (Local82, Some("7E1")),
        (Uds1627, Some("700")),
        (Uds1627, Some("701")),
    ] {
        if header.is_some() && !can_switch {
            break;
        }
        let mut source = AtfSource::candidate(kind, header);
        let reading = poll_atf(elm, source).await?;
        if reading.pan_c.is_some() {
            if reading.converter_c.is_none() {
                source.converter_cmd = None;
            }
            return Ok(Some(source));
        }
    }
    Ok(None)
}

async fn read_atf(elm: &mut Elm327, source: AtfSource) -> Result<AtfReading, TransportError> {
    // Never append the Mode 01 single-response suffix: 21D9 needs the next ISO-TP frame.
    let cmd = source.kind.command();
    let mut reading = AtfReading {
        raw: elm.raw(cmd).await?,
        ..Default::default()
    };
    if let Some((pan, converter)) = elm327::frames(cmd, &reading.raw)
        .iter()
        .find_map(|frame| source.kind.decode(frame))
    {
        reading.pan_c = Some(pan);
        reading.converter_c = converter;
        if let Some(cmd) = source.converter_cmd {
            let raw = elm.raw(cmd).await?;
            reading.converter_c = elm327::frames(cmd, &raw)
                .iter()
                .find_map(|frame| temperature(frame.strip_prefix(&[0x62, 0x16, 0x28])?, 0));
            reading.converter_raw = Some(raw);
        }
    }
    Ok(reading)
}

async fn set_header(elm: &mut Elm327, cmd: &str) -> Result<bool, TransportError> {
    Ok(elm327::clean_lines(cmd, &elm.raw(cmd).await?)
        .iter()
        .any(|line| line.eq_ignore_ascii_case("OK")))
}

pub async fn poll_atf(elm: &mut Elm327, source: AtfSource) -> Result<AtfReading, TransportError> {
    let Some(header) = source.header else {
        return read_atf(elm, source).await;
    };
    let selected = set_header(elm, &format!("ATSH{header}")).await;
    let reading = if matches!(selected, Ok(true)) {
        read_atf(elm, source).await
    } else {
        Ok(AtfReading::default())
    };
    // Restore before propagating either error. Never continue polling after a failed reset.
    let restored = set_header(elm, "ATSH7DF").await?;
    if selected? && !restored {
        return Err(TransportError::Adapter(
            "ELM327 did not restore the broadcast CAN header".into(),
        ));
    }
    reading
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{Capture, ObdTransport, TransportMeta};
    use std::{collections::VecDeque, time::Duration};

    #[test]
    fn fixed_point_temperatures_reject_sentinels_and_implausible_values() {
        let pan = decode_u16_temp_c(0x7a, 0x39).unwrap();
        assert_eq!(pan, 82.0 + 57.0 / 256.0);
        assert!((pan * 1.8 + 32.0 - 180.0).abs() < 0.001);
        assert_eq!(decode_u16_temp_c(5, 0), Some(-35.0));
        assert_eq!(decode_u16_temp_c(250, 0), Some(210.0));
        for (a, b) in [(0, 0), (0xff, 0xff), (4, 0xff), (250, 1)] {
            assert_eq!(decode_u16_temp_c(a, b), None);
        }
    }

    #[test]
    fn fourth_gen_4runner_uses_ef_and_gh_across_frames() {
        for raw in [
            "21D9\r00B\r0: 61 D9 4E 80 00 00\r1: 7B 40 83 80 00\r>",
            "7E8 10 0B 61 D9 4E 80 00 00\r7E8 21 7B 40 83 80 00 00 00\r>",
        ] {
            let frames = elm327::frames("21D9", raw);
            assert_eq!(LocalD9.decode(&frames[0]), Some((83.25, Some(91.5))));
        }
    }

    #[test]
    fn d9_falls_back_to_ab_only_for_missing_or_invalid_ef() {
        for data in [
            &[0x61, 0xd9, 0x7a, 0x80][..],
            &[0x61, 0xd9, 0x7a, 0x80, 0x83, 0x40],
            &[0x61, 0xd9, 0x7a, 0x80, 0, 0, 0, 0, 0xff, 0xff],
            &[0x61, 0xd9, 0x7a, 0x80, 0, 0, 0xff, 0xff, 0, 0],
        ] {
            assert_eq!(LocalD9.decode(data), Some((82.5, None)));
        }
        assert_eq!(LocalD9.decode(&[0x61, 0xd9, 0, 0, 0, 0, 0xff, 0xff]), None);
        assert_eq!(LocalD9.decode(&[0x61, 0xd9, 0x7a]), None);
    }

    #[test]
    fn local_82_reads_ab_and_optional_cd_and_checks_pid() {
        let frame = [0x61, 0x82, 0x7b, 0x80, 0x83, 0x40];
        assert_eq!(Local82.decode(&frame), Some((83.5, Some(91.25))));
        assert_eq!(Local82.decode(&frame[..5]), Some((83.5, None)));
        assert_eq!(LocalD9.decode(&frame), None);
        assert_eq!(Uds1627.decode(&[0x62, 0x16, 0x28, 0x83, 0x40]), None);
    }

    struct Script(VecDeque<(&'static str, &'static str)>);

    #[async_trait::async_trait]
    impl ObdTransport for Script {
        async fn send_command(&mut self, cmd: &str, _: Duration) -> Result<String, TransportError> {
            let (expected, reply) = self.0.pop_front().expect("unexpected command");
            assert_eq!(cmd, expected);
            if reply == "<timeout>" {
                return Err(TransportError::Timeout("scripted adapter"));
            }
            Ok(format!("{reply}\r>"))
        }

        fn meta(&self) -> TransportMeta {
            unreachable!()
        }

        fn is_connected(&self) -> bool {
            true
        }
    }

    fn scripted(steps: impl Into<VecDeque<(&'static str, &'static str)>>) -> Elm327 {
        Elm327::new(Box::new(Script(steps.into())), Capture::default())
    }

    #[tokio::test]
    async fn defaults_work_on_legacy_protocols_and_only_11_bit_can_switches_headers() {
        let mut elm = scripted([("21D9", "NO DATA"), ("2182", "61827B80")]);
        let src = probe_atf(&mut elm, Some("ISO 9141-2")).await.unwrap();
        assert_eq!(src, Some(AtfSource::candidate(Local82, None)));

        for detail in [None, Some("ISO 9141-2"), Some("ISO 15765-4 (CAN 29/500)")] {
            let mut elm = scripted([("21D9", "NO DATA"), ("2182", "7F 21 12")]);
            assert_eq!(probe_atf(&mut elm, detail).await.unwrap(), None);
        }
    }

    #[tokio::test]
    async fn probe_restores_every_header_and_only_polls_supported_uds_identifiers() {
        for (detail, companion, converter) in [
            ("CAN 11/500", "62 16 28 83 40", Some(91.25)),
            ("AUTO, ISO 15765-4", "7F 22 31", None),
        ] {
            let mut steps = vec![
                ("21D9", "NO DATA"),
                ("2182", "7F 21 12"),
                ("ATSH7E0", "OK"),
                ("21D9", "NO DATA"),
                ("ATSH7DF", "OK"),
                ("ATSH7E1", "OK"),
                ("21D9", "7F 21 12"),
                ("ATSH7DF", "OK"),
                ("ATSH7E0", "OK"),
                ("2182", "7F 21 12"),
                ("ATSH7DF", "OK"),
                ("ATSH7E1", "OK"),
                ("2182", "NO DATA"),
                ("ATSH7DF", "OK"),
                ("ATSH700", "OK"),
                ("221627", "7F 22 31"),
                ("ATSH7DF", "OK"),
                ("ATSH701", "OK"),
                ("221627", "62 16 27 7B 80"),
                ("221628", companion),
                ("ATSH7DF", "OK"),
                ("ATSH701", "OK"),
                ("221627", "62 16 27 7B 80"),
            ];
            if converter.is_some() {
                steps.push(("221628", companion));
            }
            steps.extend([("ATSH7DF", "OK"), ("010C", "410C0000")]);
            let mut elm = scripted(steps);
            let source = probe_atf(&mut elm, Some(detail)).await.unwrap().unwrap();
            assert_eq!(source.kind, Uds1627);
            assert_eq!(source.header, Some("701"));
            assert_eq!(source.converter_cmd, converter.map(|_| "221628"));
            let reading = poll_atf(&mut elm, source).await.unwrap();
            assert_eq!(reading.pan_c, Some(83.5));
            assert_eq!(reading.converter_c, converter);
            elm.request("010C").await.unwrap();
        }
    }

    #[tokio::test]
    async fn even_transport_errors_restore_broadcast_and_a_failed_restore_aborts_polling() {
        let source = AtfSource::candidate(LocalD9, Some("7E0"));
        for mut steps in [
            vec![("ATSH7E0", "<timeout>")],
            vec![("ATSH7E0", "OK"), ("21D9", "<timeout>")],
        ] {
            steps.extend([("ATSH7DF", "OK"), ("010C", "410C0000")]);
            let mut elm = scripted(steps);
            assert!(matches!(
                poll_atf(&mut elm, source).await,
                Err(TransportError::Timeout(_))
            ));
            elm.request("010C").await.unwrap();
        }
        let mut elm = scripted([("ATSH7E0", "OK"), ("21D9", "61D97B80"), ("ATSH7DF", "?")]);
        assert!(matches!(
            poll_atf(&mut elm, source).await,
            Err(TransportError::Adapter(_))
        ));
    }
}
