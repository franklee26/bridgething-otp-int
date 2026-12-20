use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use crate::transport::{Capture, ObdTransport, TransportError};

use super::pids::{parse_atrv, supported_pids};

pub struct Elm327 {
    pub transport: Box<dyn ObdTransport>,
    capture: Capture,
}

pub struct AdapterInfo {
    pub id: Option<String>,
    pub protocol: Option<String>,
    pub protocol_detail: Option<String>,
    pub voltage: Option<f32>,
    pub supported: HashSet<u8>,
    pub fast_single_response: bool,
}

impl Elm327 {
    pub fn new(transport: Box<dyn ObdTransport>, capture: Capture) -> Self {
        Self { transport, capture }
    }

    pub async fn raw(&mut self, cmd: &str) -> Result<String, TransportError> {
        let seconds = match cmd {
            "ATZ" => 5,
            "0100" => 12, // ATSP0 may need to search several protocols.
            "03" | "04" | "07" | "0A" => 5,
            _ => 3,
        };
        if self.capture.enabled() {
            self.capture.record("TX", &format!("{cmd}\r")).await?;
        }
        let result = self
            .transport
            .send_command(cmd, Duration::from_secs(seconds))
            .await;
        match &result {
            Ok(raw) => self.capture.record("RX", raw).await?,
            Err(err) if self.capture.enabled() => {
                // A non-ELM dongle may transmit data but never send a prompt.
                let partial = String::from_utf8_lossy(self.transport.partial_response());
                self.capture.record("RX", &partial).await?;
                self.capture.record("ERROR", &err.to_string()).await?;
            }
            Err(_) => {}
        }
        result
    }

    pub async fn request(&mut self, cmd: &str) -> Result<Vec<Vec<u8>>, TransportError> {
        Ok(frames(cmd, &self.raw(cmd).await?))
    }

    async fn text(&mut self, cmd: &str) -> Result<Option<String>, TransportError> {
        Ok(clean_lines(cmd, &self.raw(cmd).await?).into_iter().next())
    }

    pub async fn voltage(&mut self) -> Result<Option<f32>, TransportError> {
        Ok(self.text("ATRV").await?.as_deref().and_then(parse_atrv))
    }

    pub async fn initialize(&mut self) -> Result<AdapterInfo, TransportError> {
        let reset_id = self.text("ATZ").await?;
        for cmd in ["ATE0", "ATL0", "ATS0", "ATH0", "ATSP0", "ATAT2"] {
            // Some clones reject formatting or timing commands but still return usable data.
            self.raw(cmd).await?;
        }
        let id = self.text("ATI").await?.or(reset_id);
        let mut supported = HashSet::new();
        for cmd in ["0100", "0120", "0140"] {
            supported.extend(supported_pids(&self.request(cmd).await?));
        }
        // The suffixed request hides additional responders, so check ordinary RPM first.
        let rpm = self.request("010C").await?;
        if supported.is_empty() && rpm.is_empty() {
            return Err(TransportError::Adapter(
                "No OBD-II response from vehicle; check ignition and adapter".into(),
            ));
        }
        let probe = self.request("010C1").await?;
        let single_rpm = |frames: &[Vec<u8>]| matches!(frames, [frame] if matches!(frame.as_slice(), [0x41, 0x0c, _, _, ..]));
        let fast_single_response = single_rpm(&rpm) && single_rpm(&probe);
        let protocol_detail = self.text("ATDP").await?;
        let protocol = protocol_detail.as_deref().map(|detail| {
            detail
                .trim_start_matches("AUTO,")
                .split('(')
                .next()
                .unwrap_or(detail)
                .trim()
                .into()
        });
        Ok(AdapterInfo {
            id,
            protocol,
            protocol_detail,
            voltage: self.voltage().await?,
            supported,
            fast_single_response,
        })
    }
}

pub fn clean_lines(cmd: &str, raw: &str) -> Vec<String> {
    let cmd = compact(cmd);
    let mut started = false;
    raw.replace('\0', "")
        .split(['\r', '\n', '>'])
        .filter_map(|line| {
            let mut line = line.trim();
            if line.to_ascii_uppercase().starts_with("SEARCHING") {
                line = line[9..].trim_start_matches(['.', ' ']);
            }
            if compact(line).starts_with("BUSINIT") {
                let (_, tail) = line.split_once("...")?;
                line = tail.trim().trim_start_matches("OK").trim();
            }
            let key = compact(line);
            if key.is_empty()
                || (!started && key == cmd)
                || matches!(
                    key.as_str(),
                    "?" | "NODATA"
                        | "STOPPED"
                        | "UNABLETOCONNECT"
                        | "CANERROR"
                        | "BUSERROR"
                        | "BUSBUSY"
                        | "DATAERROR"
                        | "BUFFERFULL"
                        | "ERROR"
                )
            {
                return None;
            }
            started = true;
            Some(line.to_owned())
        })
        .collect()
}

fn compact(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_ascii_whitespace())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

#[derive(Default)]
struct Assembly {
    bytes: Vec<u8>,
    limit: Option<usize>,
    next_seq: Option<u8>,
    iso_tp: bool,
}

impl Assembly {
    fn finish(&mut self, output: &mut Vec<Vec<u8>>) {
        let mut frame = std::mem::take(self);
        if let Some(len) = frame.limit {
            if frame.iso_tp && frame.bytes.len() < len {
                return;
            }
            frame.bytes.truncate(len);
        }
        if !frame.bytes.is_empty() {
            output.push(frame.bytes);
        }
    }

    fn append(&mut self, seq: u8, bytes: &[u8]) {
        if self.next_seq == Some(seq) {
            self.bytes.extend_from_slice(bytes);
            self.next_seq = Some((seq + 1) & 0xf);
        } else {
            *self = Self::default();
        }
    }
}

/// Remove optional 11/29-bit CAN identifiers and a separately printed DLC.
fn can_payload(line: &str) -> Option<(u32, Vec<u8>)> {
    let mut text = compact(line).replace(':', "");
    if !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let first = line.split_ascii_whitespace().next()?.trim_end_matches(':');
    let header_len = if text.starts_with("18DA") || text.starts_with("18DB") {
        8
    } else if first.len() == 3 || !text.len().is_multiple_of(2) {
        3
    } else {
        0
    };
    let id = if header_len > 0 {
        let id = u32::from_str_radix(text.get(..header_len)?, 16).ok()?;
        text.drain(..header_len);
        if !text.len().is_multiple_of(2) {
            text.remove(0);
        }
        id
    } else {
        0
    };
    let mut data = (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect::<Option<Vec<_>>>()?;
    if header_len > 0 && data.len() == 9 && data[0] == 8 {
        data.remove(0);
    }
    (!data.is_empty()).then_some((id, data))
}

/// Return complete, positive service payloads including the response service byte.
/// ELM automatic formatting uses `0:`, `1:` lines; raw CAN uses ISO-TP PCI bytes.
pub fn frames(cmd: &str, raw: &str) -> Vec<Vec<u8>> {
    let Some(service) = cmd
        .get(..2)
        .and_then(|s| u8::from_str_radix(s, 16).ok())
        .and_then(|s| s.checked_add(0x40))
    else {
        return Vec::new();
    };
    let mut output = Vec::new();
    let mut by_ecu = BTreeMap::<u32, Assembly>::new();
    let mut length_hint = None;
    for line in clean_lines(cmd, raw) {
        if line.len() == 3
            && let Ok(len) = usize::from_str_radix(&line, 16)
        {
            length_hint = Some(len);
            continue;
        }
        let (index, payload) = match line.split_once(':') {
            Some((i, data)) if i.trim().len() == 1 => (u8::from_str_radix(i.trim(), 16).ok(), data),
            _ => (None, line.as_str()),
        };
        let Some((id, bytes)) = can_payload(payload) else {
            continue;
        };
        let state = by_ecu.entry(id).or_default();
        if let Some(seq) = index
            && (seq != 0 || state.next_seq == Some(0))
        {
            state.append(seq, &bytes);
        } else if bytes[0] == service {
            state.finish(&mut output);
            state.bytes = bytes;
            state.limit = length_hint.take();
            state.next_seq = index.map(|_| 1);
        } else if bytes[0] >> 4 == 1 && bytes.get(2) == Some(&service) {
            state.finish(&mut output);
            state.limit = Some(((bytes[0] as usize & 0xf) << 8) | bytes[1] as usize);
            state.bytes.extend_from_slice(&bytes[2..]);
            state.next_seq = Some(1);
            state.iso_tp = true;
        } else if state.iso_tp && bytes[0] >> 4 == 2 {
            state.append(bytes[0] & 0xf, &bytes[1..]);
        } else if (1..=7).contains(&bytes[0]) && bytes.get(1) == Some(&service) {
            state.finish(&mut output);
            state.bytes.extend_from_slice(&bytes[1..]);
            state.limit = Some(bytes[0] as usize);
            state.iso_tp = true;
        } else if !state.bytes.is_empty() && state.next_seq.is_none() && bytes[0] != 0x7f {
            state.bytes.extend_from_slice(&bytes);
        }
    }
    for state in by_ecu.values_mut() {
        state.finish(&mut output);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_needs_positive_mode_04_not_ok_or_negative_reply() {
        for raw in ["04\rOK\r>", "NO DATA\r>", "7F 04 22\r>", "?", "41 04 44\r>"] {
            assert!(frames("04", raw).is_empty());
        }
        assert_eq!(
            frames("04", "04\r7E8 01 44 00 00 00 00 00 00\r>"),
            [vec![0x44]]
        );
    }

    #[test]
    fn accepts_echo_nulls_search_noise_and_residual_spaces() {
        let raw = "01 0c\r\n\0BUS INIT: ...OK\rSEARCHING...41 0c 2C\0 60\r>";
        assert_eq!(frames("010C", raw), [vec![0x41, 0x0c, 0x2c, 0x60]]);
        assert_eq!(clean_lines("ATI", "ati\rELM327 v1.5\r>"), ["ELM327 v1.5"]);
        for text in [
            "?",
            "NO DATA",
            "UNABLE TO CONNECT",
            "STOPPED",
            "CAN ERROR",
            "SEARCHING...",
        ] {
            assert!(clean_lines("0100", &format!("0100\r{text}\r>")).is_empty());
        }
        assert!(frames("010C", "7F 01 12\r>").is_empty());
    }

    #[test]
    fn reassembles_indexed_and_bare_elm_multiline_responses() {
        let data = vec![0x43, 6, 1, 0x71, 4, 0x20, 3, 0, 3, 1, 3, 2, 3, 3];
        let indexed = "03\r00E\r0: 43 06 01 71 04 20\r1: 03 00 03 01 03 02 03\r2: 03 00 00\r>";
        assert_eq!(frames("03", indexed), std::slice::from_ref(&data));
        assert_eq!(frames("03", "430601710420\r03000301030203\r03\r>"), [data]);
        assert_eq!(
            frames("020200", "42 02 00 01 71\r>"),
            [vec![0x42, 2, 0, 1, 0x71]]
        );
        assert_eq!(frames("07", "47 04 20\r>"), [vec![0x47, 4, 0x20]]);
        assert_eq!(frames("0A", "4A0171\r>"), [vec![0x4a, 1, 0x71]]);
    }

    #[test]
    fn keeps_can_ecus_separate_discards_padding_and_rejects_lost_frames() {
        let raw = "7E8 8 10 0A 43 04 01 71 04 20\r7E9 03 43 03 02 00 00 00 00\r7E8 21 03 00 03 01 00 00 00\r>";
        let frames = frames("03", raw);
        assert_eq!(
            frames,
            [
                vec![0x43, 4, 1, 0x71, 4, 0x20, 3, 0, 3, 1],
                vec![0x43, 3, 2]
            ]
        );
        assert_eq!(
            super::frames("010C", "18DAF11004410C2C60000000\r>"),
            [vec![0x41, 0x0c, 0x2c, 0x60]]
        );
        assert_eq!(
            super::frames("010C", "BUS INIT: ...OK 7E8 08 04 41 0C 2C 60 00 00 00\r>"),
            [vec![0x41, 0x0c, 0x2c, 0x60]]
        );
        assert!(
            super::frames("03", &raw.replace("21 03", "22 03"))
                .iter()
                .all(|f| f.len() == 3)
        );
        assert!(super::frames("03", "10 0A 43 04 01 71 04 20\r>").is_empty());
    }
}
