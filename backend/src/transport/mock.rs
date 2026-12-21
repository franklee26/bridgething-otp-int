use std::time::{Duration, Instant};

use async_trait::async_trait;
use clap::ValueEnum;

use super::{ObdTransport, TransportError, TransportMeta};
use crate::protocol::{ScannedDevice, TransportKind};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, ValueEnum)]
pub enum Scenario {
    #[default]
    Fault,
    Healthy,
    Hot,
}

const MAC: &str = "02:00:00:00:00:01";
const NAME: &str = "ELM327 · simulator";
const PIDS: &[u8] = &[
    0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x14, 0x15, 0x20,
    0x33, 0x40, 0x42,
];

pub fn device(connected: bool) -> ScannedDevice {
    ScannedDevice {
        mac: MAC.into(),
        name: NAME.into(),
        rssi: Some(-48),
        transport: TransportKind::BleGatt,
        connected,
        service_uuids: vec![],
    }
}

pub struct MockTransport {
    start: Instant,
    scenario: Scenario,
    has_codes: bool,
    echo: bool,
    spaces: bool,
    searching: bool,
    header: u32,
}

impl MockTransport {
    pub fn new(scenario: Scenario) -> Self {
        Self {
            start: Instant::now(),
            scenario,
            has_codes: scenario == Scenario::Fault,
            echo: true,
            spaces: true,
            searching: true,
            header: 0x7df,
        }
    }

    fn pid(&self, pid: u8) -> Option<Vec<u8>> {
        let t = self.start.elapsed().as_secs_f32();
        let speed = 68. + 22. * (t * 0.17).sin() + 6. * (t * 0.42).sin();
        let load = 42. + 19. * (t * 0.43).cos() + 6. * (t * 0.81).sin();
        let rpm = speed * 26. + load * 9. + 80. * (t * 0.65).sin();
        let fault = self.scenario == Scenario::Fault;
        let short_trim = (if fault { 145. } else { 128. }) + 5. * (t * 2.3).sin();
        let volts = 14.1 + 0.12 * (t * 0.78).sin();
        let word = |v: f32| (v.round() as u16).to_be_bytes().to_vec();
        let mut frame = vec![0x41, pid];
        frame.extend(match pid {
            0 | 0x20 | 0x40 => {
                let mut mask = 0u32;
                for &p in PIDS {
                    if p > pid && p <= pid + 32 {
                        mask |= 1 << (32 - (p - pid));
                    }
                }
                mask.to_be_bytes().to_vec()
            }
            0x01 => vec![if self.has_codes { 0x81 } else { 0 }, 7, 0x65, 0],
            0x03 => vec![2, 0],
            0x04 => vec![(load * 2.55).round() as u8],
            0x05 => {
                let celsius = if self.scenario == Scenario::Hot {
                    116.
                } else {
                    91.
                };
                vec![(celsius + 40. + 2. * (t * 0.12).sin()).round() as u8]
            }
            0x06 => vec![short_trim.round() as u8],
            0x07 => vec![if fault { 151 } else { 130 }],
            0x0b => vec![(17. + load * 0.8) as u8],
            0x0c => word(rpm * 4.),
            0x0d => vec![speed.round() as u8],
            0x0e => vec![(184. - load * 0.3) as u8],
            0x0f => vec![(72. + 3. * (t * 0.09).sin()) as u8],
            0x10 => word(rpm * load * 0.014),
            0x11 => vec![(12. + load * 1.15) as u8],
            0x14 => vec![
                (90. + 76. * (t * 4.7).sin()) as u8,
                short_trim.round() as u8,
            ],
            0x15 => {
                let v = if fault {
                    105. + 43. * (t * 4.7 - 1.2).sin()
                } else {
                    132. + 7. * (t * 1.6).sin()
                };
                vec![v as u8, 0xff]
            }
            0x33 => vec![101],
            0x42 => word(volts * 1000.),
            _ => return None,
        });
        Some(frame)
    }

    fn freeze(&self, pid: u8) -> Option<Vec<u8>> {
        if !self.has_codes {
            return None;
        }
        let mut frame = vec![0x42, pid, 0];
        frame.extend_from_slice(match pid {
            0x02 => &[0x01, 0x71],
            0x0c => &[0x2c, 0x60],
            0x0d => &[86],
            0x05 => &[133],
            0x04 => &[142],
            0x06 => &[154],
            0x07 => &[151],
            0x10 => &[0x08, 0x3e],
            0x03 => &[2, 0],
            _ => return None,
        });
        Some(frame)
    }

    fn atf(&self) -> String {
        let t = self.start.elapsed().as_secs_f32();
        let (pan, converter) = if self.scenario == Scenario::Hot {
            (111.1, 118.9)
        } else {
            (83.3, 91.1)
        };
        let encode = |c: f32| (((c + 40.) * 256.).round() as u16).to_be_bytes();
        let [e, f] = encode(pan + (t * 0.09).sin());
        let [g, h] = encode(converter + 1.5 * (t * 0.12).sin());
        let frames = format!("00B\r0: 61 D9 2C 80 00 00\r1: {e:02X} {f:02X} {g:02X} {h:02X} 00");
        if self.spaces {
            frames
        } else {
            frames.replace(' ', "")
        }
    }

    fn response(&mut self, cmd: &str) -> String {
        let frame = match cmd {
            "ATZ" => {
                self.echo = true;
                self.spaces = true;
                self.searching = true;
                self.header = 0x7df;
                return "ELM327 v1.5".into();
            }
            "ATI" => return "ELM327 v1.5".into(),
            "ATE0" => {
                self.echo = false;
                return "OK".into();
            }
            "ATS0" => {
                self.spaces = false;
                return "OK".into();
            }
            "ATH0" | "ATL0" | "ATSP0" | "ATAT2" => return "OK".into(),
            "ATDP" => return "AUTO, ISO 15765-4 (CAN 11/500)".into(),
            "ATRV" => return "14.1V".into(),
            _ if cmd.starts_with("ATSH") => {
                let Ok(header) = u32::from_str_radix(&cmd[4..], 16) else {
                    return "?".into();
                };
                self.header = header;
                return "OK".into();
            }
            "21D9" if matches!(self.header, 0x7df | 0x7e0) => return self.atf(),
            "21D9" | "2182" | "221627" | "221628" => return "NO DATA".into(),
            _ if self.header != 0x7df => return "NO DATA".into(),
            "03" if self.has_codes => Some(vec![0x43, 1, 0x01, 0x71]),
            "07" if self.has_codes => Some(vec![0x47, 1, 0x04, 0x20]),
            "03" | "07" | "0A" => return "NO DATA".into(),
            "04" => {
                self.has_codes = false;
                Some(vec![0x44])
            }
            _ if cmd.starts_with("01")
                && (cmd.len() == 4 || (cmd.len() == 5 && cmd.ends_with('1'))) =>
            {
                u8::from_str_radix(&cmd[2..4], 16)
                    .ok()
                    .and_then(|pid| self.pid(pid))
            }
            _ if cmd.starts_with("02") && cmd.ends_with("00") && cmd.len() == 6 => {
                u8::from_str_radix(&cmd[2..4], 16)
                    .ok()
                    .and_then(|pid| self.freeze(pid))
            }
            _ => return "?".into(),
        };
        let Some(frame) = frame else {
            return "NO DATA".into();
        };
        let hex = frame
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(if self.spaces { " " } else { "" });
        if cmd == "0100" && self.searching {
            self.searching = false;
            format!("SEARCHING...\r{hex}")
        } else {
            hex
        }
    }
}

#[async_trait]
impl ObdTransport for MockTransport {
    async fn send_command(
        &mut self,
        cmd: &str,
        timeout: Duration,
    ) -> Result<String, TransportError> {
        if cmd.starts_with("01") {
            tokio::time::timeout(timeout, tokio::time::sleep(Duration::from_millis(8)))
                .await
                .map_err(|_| TransportError::Timeout("mock adapter"))?;
        }
        let echo = if self.echo {
            format!("{cmd}\r")
        } else {
            String::new()
        };
        Ok(format!("{echo}{}\r>", self.response(cmd)))
    }

    fn meta(&self) -> TransportMeta {
        TransportMeta {
            transport: TransportKind::Mock,
            name: Some(NAME.into()),
            mac: Some(MAC.into()),
            service_uuid: None,
        }
    }

    fn is_connected(&self) -> bool {
        true
    }

    fn set_scenario(&mut self, scenario: Scenario) -> bool {
        self.scenario = scenario;
        self.has_codes = scenario == Scenario::Fault;
        true
    }
}
