use std::collections::{HashSet, VecDeque};
use std::io;
use std::sync::Arc;
use std::time::Duration;

use clap::ValueEnum;
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior, interval, timeout_at};
use tracing::{Level, debug, info, warn};

use crate::obd::{
    dtc,
    elm327::Elm327,
    pids,
    toyota::{self, AtfSource},
};
use crate::protocol::{
    ClientMessage, ConnectionInfo, O2History, ServerMessage, Snapshot, Status, Telemetry,
    TransportKind, now_ms,
};
use crate::state::{DeviceState, SavedDevice};
use crate::transport::{
    Capture, ObdTransport, TransportError, ble,
    mock::{self, MockTransport, Scenario},
    normalize_mac, rfcomm,
};
use crate::{ServeOptions, TransportMode};

const SLOW_PERIOD: Duration = Duration::from_secs(2);
const PUBLISH_PERIOD: Duration = Duration::from_millis(100);
const RATE_WINDOW: Duration = Duration::from_secs(2);
const HISTORY_LEN: usize = 64;

#[derive(Clone)]
pub(crate) struct Hub {
    pub snapshots: watch::Receiver<Arc<Snapshot>>,
    pub events: broadcast::Sender<Arc<str>>,
    pub commands: mpsc::Sender<Command>,
}

pub(crate) struct Command {
    pub request: ClientMessage,
    pub submitted: Instant,
    pub reply: mpsc::Sender<ServerMessage>,
}

impl Command {
    fn ack(&self, ok: bool, message: impl Into<String>) {
        let _ = self
            .reply
            .try_send(ServerMessage::ack(self.request.name(), ok, message));
    }
}

pub(crate) async fn start(options: ServeOptions) -> io::Result<(Hub, JoinHandle<()>)> {
    let (hub, worker) = prepare(options).await?;
    Ok((hub, tokio::spawn(worker.run())))
}

async fn prepare(options: ServeOptions) -> io::Result<(Hub, Scheduler)> {
    let capture = Capture::open(options.capture.as_deref()).await?;
    let devices = DeviceState::load(options.state_path()).await;
    let state = initial_snapshot(&options, options.device.as_ref(), &devices);
    let (publish, snapshots) = watch::channel(Arc::new(state.clone()));
    let (events, _) = broadcast::channel(32);
    let (commands, requests) = mpsc::channel(16);
    let worker = Scheduler {
        explicit_device: options.device.clone(),
        devices,
        remembered_misses: 0,
        options,
        capture,
        state,
        publish,
        events: events.clone(),
        requests,
        sensors_view: false,
        backoff: 1,
        last_logged_error: None,
    };
    Ok((
        Hub {
            snapshots,
            events,
            commands,
        },
        worker,
    ))
}

fn initial_snapshot(
    options: &ServeOptions,
    explicit_device: Option<&String>,
    devices: &DeviceState,
) -> Snapshot {
    Snapshot {
        ts_ms: now_ms(),
        connection: ConnectionInfo {
            daemon_url: format!("ws://{}", options.bind),
            transport: if options.mock {
                TransportKind::Mock
            } else if options.transport == TransportMode::Rfcomm {
                TransportKind::RfcommSpp
            } else {
                TransportKind::BleGatt
            },
            adapter_mac: explicit_device.cloned(),
            remembered_mac: devices.remembered.as_ref().map(|d| d.mac.clone()),
            ..Default::default()
        },
        ..Default::default()
    }
}

struct Session {
    elm: Elm327,
    supported: HashSet<u8>,
    atf_source: Option<AtfSource>,
    fast_single_response: bool,
    connected_at: Instant,
    last_data: Instant,
    last_publish: Instant,
    next_slow: Instant,
    cycle: u64,
    responses: VecDeque<Instant>,
    upstream: VecDeque<f32>,
    downstream: VecDeque<f32>,
    pending_upstream: Vec<f32>,
    pending_downstream: Vec<f32>,
}

impl Session {
    fn new(elm: Elm327) -> Self {
        let now = Instant::now();
        Self {
            elm,
            supported: HashSet::new(),
            atf_source: None,
            fast_single_response: false,
            connected_at: now,
            last_data: now,
            last_publish: now,
            next_slow: now,
            cycle: 0,
            responses: VecDeque::new(),
            upstream: VecDeque::with_capacity(HISTORY_LEN),
            downstream: VecDeque::with_capacity(HISTORY_LEN),
            pending_upstream: Vec::new(),
            pending_downstream: Vec::new(),
        }
    }

    async fn pid(&mut self, pid: u8, telemetry: &mut Telemetry) -> Result<bool, TransportError> {
        if !self.supported.is_empty() && !self.supported.contains(&pid) {
            return Ok(false);
        }
        let suffix = if self.fast_single_response { "1" } else { "" };
        let frames = self.elm.request(&format!("01{pid:02X}{suffix}")).await?;
        let decoded = frames
            .iter()
            .any(|frame| frame.get(1) == Some(&pid) && pids::decode_frame(frame, telemetry));
        if decoded {
            self.record_pid(pid, telemetry);
        }
        Ok(decoded)
    }

    async fn atf(&mut self, telemetry: &mut Telemetry) -> Result<(), TransportError> {
        let Some(source) = self.atf_source else {
            return Ok(());
        };
        let reading = toyota::poll_atf(&mut self.elm, source).await?;
        telemetry.trans_temp_pid = Some(source.kind.command().into());
        telemetry.trans_temp_c = reading.pan_c;
        telemetry.trans_converter_temp_c = reading.converter_c;
        if reading.pan_c.is_some() {
            self.record();
        }
        if source.converter_cmd.is_some() && reading.converter_c.is_some() {
            self.record();
        }
        Ok(())
    }

    fn record(&mut self) {
        let now = Instant::now();
        self.last_data = now;
        self.responses.push_back(now);
    }

    fn record_pid(&mut self, pid: u8, data: &Telemetry) {
        self.record();
        let (history, pending, sample) = match pid {
            0x14 | 0x24 => (
                &mut self.upstream,
                &mut self.pending_upstream,
                data.o2_b1_s1_v,
            ),
            0x15 => (
                &mut self.downstream,
                &mut self.pending_downstream,
                data.o2_b1_s2_v,
            ),
            _ => return,
        };
        if let Some(sample) = sample {
            if history.len() == HISTORY_LEN {
                history.pop_front();
            }
            history.push_back(sample);
            pending.push(sample);
        }
    }

    fn clear_pending(&mut self) {
        self.pending_upstream.clear();
        self.pending_downstream.clear();
    }

    fn update_stats(&mut self, snapshot: &mut Snapshot) {
        let now = Instant::now();
        while self
            .responses
            .front()
            .is_some_and(|&t| now - t > RATE_WINDOW)
        {
            self.responses.pop_front();
        }
        let seconds = (now - self.connected_at)
            .min(RATE_WINDOW)
            .as_secs_f32()
            .max(0.1);
        snapshot.connection.poll_hz = self.responses.len() as f32 / seconds;
        snapshot.o2_history.b1s1.clear();
        snapshot.o2_history.b1s1.extend(&self.upstream);
        snapshot.o2_history.b1s2.clear();
        snapshot.o2_history.b1s2.extend(&self.downstream);
        self.last_publish = now;
    }
}

/// The sole owner of the adapter. Requests and polling never interleave ELM commands.
struct Scheduler {
    options: ServeOptions,
    explicit_device: Option<String>,
    devices: DeviceState,
    remembered_misses: u8,
    capture: Capture,
    state: Snapshot,
    publish: watch::Sender<Arc<Snapshot>>,
    events: broadcast::Sender<Arc<str>>,
    requests: mpsc::Receiver<Command>,
    sensors_view: bool,
    backoff: u64,
    last_logged_error: Option<String>,
}

fn classify_retry(err: &TransportError, last_logged_error: &mut Option<String>) -> (Status, Level) {
    if matches!(err, TransportError::NoAdapter) {
        return (Status::Disconnected, Level::DEBUG);
    }
    let message = err.to_string();
    if last_logged_error.as_ref() == Some(&message) {
        return (Status::Error, Level::DEBUG);
    }
    *last_logged_error = Some(message);
    (Status::Error, Level::WARN)
}

impl Scheduler {
    fn publish_snapshot(&mut self) -> Arc<Snapshot> {
        self.state.ts_ms = now_ms();
        self.publish.send_replace(Arc::new(self.state.clone()))
    }

    fn broadcast(&self, message: impl FnOnce() -> ServerMessage) {
        if self.events.receiver_count() == 0 {
            return;
        }
        match serde_json::to_string(&message()) {
            Ok(text) => {
                let _ = self.events.send(Arc::from(text));
            }
            Err(err) => warn!("Cannot encode WebSocket event: {err}"),
        }
    }

    fn emit_changes(&mut self) {
        let previous = self.publish_snapshot();
        if previous.connection != self.state.connection {
            self.broadcast(|| ServerMessage::Connection {
                ts_ms: self.state.ts_ms,
                connection: self.state.connection.clone(),
            });
        }
        if previous.dtcs != self.state.dtcs || previous.freeze_frame != self.state.freeze_frame {
            self.broadcast(|| ServerMessage::Diagnostics {
                ts_ms: self.state.ts_ms,
                dtcs: self.state.dtcs.clone(),
                freeze_frame: self.state.freeze_frame.clone(),
            });
        }
    }

    fn emit_telemetry(&mut self, session: &mut Session) {
        session.update_stats(&mut self.state);
        self.publish_snapshot();
        self.broadcast(|| ServerMessage::Telemetry {
            ts_ms: self.state.ts_ms,
            poll_hz: self.state.connection.poll_hz,
            telemetry: self.state.telemetry.clone(),
            o2_delta: O2History {
                b1s1: std::mem::take(&mut session.pending_upstream),
                b1s2: std::mem::take(&mut session.pending_downstream),
            },
        });
        // Samples published without listeners belong only to the next client's snapshot.
        session.clear_pending();
    }

    fn status(&mut self, status: Status) {
        self.state.connection.status = status;
        self.emit_changes();
    }

    fn retry_delay(&mut self) -> Duration {
        let delay = Duration::from_secs(self.backoff);
        self.backoff = if self.backoff < 15 {
            (self.backoff * 2).min(15)
        } else {
            30
        };
        delay
    }

    async fn run(mut self) {
        while !self.requests.is_closed() {
            self.state =
                initial_snapshot(&self.options, self.explicit_device.as_ref(), &self.devices);
            if let Err(err) = self.attempt().await {
                let (status, level) = if self.remembered_misses > 0
                    && self.state.connection.status == Status::Connecting
                {
                    (Status::Disconnected, Level::DEBUG)
                } else {
                    classify_retry(&err, &mut self.last_logged_error)
                };
                if level == Level::WARN {
                    warn!("OBD-II: {err}");
                } else {
                    debug!("OBD-II: {err}");
                }
                self.state.connection.error = (status == Status::Error).then(|| err.to_string());
                self.state.connection.poll_hz = 0.;
                self.state.telemetry = Telemetry::default();
                self.state.o2_history = O2History::default();
                self.state.dtcs = Arc::default();
                self.state.freeze_frame = Arc::default();
                self.status(status);
                let retry = Instant::now() + self.retry_delay();
                while let Ok(Some(command)) = timeout_at(retry, self.requests.recv()).await {
                    if self.command(command, None).await.unwrap_or(false) {
                        break;
                    }
                }
            }
        }
    }

    fn plan_connection(&mut self) -> &'static [TransportKind] {
        use TransportKind::{BleGatt, RfcommSpp};

        let info = &mut self.state.connection;
        let remembered = self.devices.remembered.as_ref();
        info.adapter_mac = if let Some(mac) = &self.explicit_device {
            Some(mac.clone())
        } else if let Some(saved) = remembered
            && self.remembered_misses < 2
        {
            // Count this attempt until a successful first poll confirms the adapter.
            self.remembered_misses += 1;
            Some(saved.mac.clone())
        } else {
            self.remembered_misses = 0;
            None
        };
        let matching = remembered.filter(|saved| Some(&saved.mac) == info.adapter_mac.as_ref());
        info.adapter_name = matching.and_then(|saved| saved.name.clone());
        match (
            self.options.transport,
            matching.map(|saved| saved.transport),
        ) {
            (TransportMode::Ble, _) => &[BleGatt],
            (TransportMode::Rfcomm, _) => &[RfcommSpp],
            (TransportMode::Auto, _) if info.adapter_mac.is_none() => &[BleGatt],
            (TransportMode::Auto, Some(RfcommSpp)) => &[RfcommSpp, BleGatt],
            (TransportMode::Auto, _) => &[BleGatt, RfcommSpp],
        }
    }

    async fn open(&mut self) -> Result<Box<dyn ObdTransport>, TransportError> {
        if self.options.mock {
            self.status(Status::Connecting);
            return Ok(Box::new(MockTransport::new(self.options.scenario)));
        }
        let transports = self.plan_connection();
        for (index, &transport) in transports.iter().enumerate() {
            self.state.connection.transport = transport;
            if self.state.connection.adapter_mac.is_none() {
                self.status(Status::Scanning);
                let Some(device) =
                    ble::discover_candidate(&self.options.adapter, transport).await?
                else {
                    continue;
                };
                self.state.connection.adapter_name = Some(device.name);
                self.state.connection.adapter_mac = Some(device.mac);
            }
            self.status(Status::Connecting);
            let mac = self
                .state
                .connection
                .adapter_mac
                .as_deref()
                .ok_or(TransportError::NoAdapter)?;
            let adapter = &self.options.adapter;
            let result = match transport {
                TransportKind::BleGatt => ble::connect(adapter, mac, false).await,
                TransportKind::RfcommSpp => rfcomm::connect(adapter, mac).await,
                TransportKind::Mock => unreachable!(),
            };
            match result {
                Err(err) if index + 1 < transports.len() => {
                    debug!("{transport:?}: {err}; trying {:?}", transports[index + 1]);
                }
                result => return result,
            }
        }
        Err(TransportError::NoAdapter)
    }

    async fn attempt(&mut self) -> Result<(), TransportError> {
        let transport = self.open().await?;
        let meta = transport.meta();
        let info = &mut self.state.connection;
        info.transport = meta.transport;
        info.adapter_mac = meta.mac;
        info.adapter_name = meta.name.or_else(|| info.adapter_name.take());
        info.service_uuid = meta.service_uuid;
        self.status(Status::Initializing);
        let mut session = Session::new(Elm327::new(transport, self.capture.clone()));
        let result = self.connected(&mut session).await;
        session.elm.transport.disconnect().await;
        result
    }

    async fn connected(&mut self, session: &mut Session) -> Result<(), TransportError> {
        let adapter = session.elm.initialize().await?;
        session.atf_source =
            toyota::probe_atf(&mut session.elm, adapter.protocol_detail.as_deref()).await?;
        if let Some(source) = session.atf_source {
            info!(
                pid = source.kind.command(),
                header = source.header.unwrap_or("default"),
                "Detected Toyota ATF sensor"
            );
        }
        let info = &mut self.state.connection;
        if info.adapter_name.is_none() {
            info.adapter_name = adapter.id;
        }
        info.protocol = adapter.protocol;
        info.protocol_detail = adapter.protocol_detail;
        info.supported_pid_count = adapter.supported.len();
        session.supported = adapter.supported;
        session.fast_single_response = adapter.fast_single_response;
        session.connected_at = Instant::now();
        session.last_data = session.connected_at;
        if let Some(volts) = adapter.voltage {
            self.state.telemetry.voltage_v = Some(volts);
            self.state.telemetry.voltage_source = Some("ATRV".into());
        }
        self.poll(session).await?;
        self.refresh(session).await?;
        self.remember_connected().await;
        self.backoff = 1;
        self.last_logged_error = None;
        self.status(Status::Connected);
        self.emit_telemetry(session);
        info!(transport = ?self.state.connection.transport, "OBD-II connected");
        let mut tick = interval(Duration::from_millis(if self.options.mock {
            50
        } else {
            10
        }));
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                request = self.requests.recv() => {
                    let Some(command) = request else { return Ok(()) };
                    if self.command(command, Some(session)).await? {
                        return Ok(());
                    }
                }
                _ = tick.tick() => {
                    self.poll(session).await?;
                }
            }
        }
    }

    async fn remember_connected(&mut self) {
        self.remembered_misses = 0;
        // Only --device stays pinned. A UI selection can fall back after a later disconnect.
        if self.explicit_device != self.options.device {
            self.explicit_device = None;
        }
        let info = &mut self.state.connection;
        if let Some(mac) = &info.adapter_mac {
            let device = SavedDevice {
                mac: mac.clone(),
                name: info.adapter_name.clone(),
                transport: info.transport,
            };
            if let Err(err) = self.devices.save(device).await {
                warn!("Cannot save OBD-II adapter: {err}");
            }
            info.remembered_mac = self.devices.remembered.as_ref().map(|d| d.mac.clone());
        }
    }

    async fn pid(&mut self, session: &mut Session, pid: u8) -> Result<bool, TransportError> {
        let decoded = session.pid(pid, &mut self.state.telemetry).await?;
        if session.last_publish.elapsed() >= PUBLISH_PERIOD
            && self.state.connection.status == Status::Connected
        {
            self.emit_telemetry(session);
        }
        Ok(decoded)
    }

    async fn refresh(&mut self, session: &mut Session) -> Result<(), TransportError> {
        let (dtcs, freeze_frame) =
            dtc::refresh(&mut session.elm, self.state.telemetry.mil_on).await?;
        self.state.dtcs = Arc::new(dtcs);
        self.state.freeze_frame = Arc::new(freeze_frame);
        if self.state.connection.status == Status::Connected {
            self.emit_changes();
        }
        Ok(())
    }

    async fn poll(&mut self, session: &mut Session) -> Result<(), TransportError> {
        if !session.elm.transport.is_connected() {
            return Err(TransportError::Disconnected);
        }
        let (fast, medium): (&[u8], &[u8]) = if self.sensors_view {
            (&[0x14, 0x15, 0x0c], &[0x06, 0x11, 0x04, 0x10, 0x0b, 0x0e])
        } else {
            (&[0x0c], &[0x0d, 0x04])
        };
        let poll_medium = session.cycle.is_multiple_of(2);
        session.cycle = session.cycle.wrapping_add(1);
        for &pid in fast {
            if !self.pid(session, pid).await? && pid == 0x14 {
                self.pid(session, 0x24).await?;
            }
        }
        if poll_medium {
            for &pid in medium {
                self.pid(session, pid).await?;
            }
        }
        if Instant::now() >= session.next_slow {
            session.next_slow = Instant::now() + SLOW_PERIOD;
            if self.sensors_view {
                self.pid(session, 0x07).await?;
                self.pid(session, 0x0f).await?;
            }
            self.pid(session, 0x05).await?;
            if !self.pid(session, 0x42).await?
                && let Some(volts) = session.elm.voltage().await?
            {
                self.state.telemetry.voltage_v = Some(volts);
                self.state.telemetry.voltage_source = Some("ATRV".into());
            }
            if !self.sensors_view {
                session.atf(&mut self.state.telemetry).await?;
                self.pid(session, 0x03).await?;
            }
            let monitor = |t: &Telemetry| (t.mil_on, t.dtc_count);
            let before = monitor(&self.state.telemetry);
            self.pid(session, 0x01).await?;
            if self.state.connection.status == Status::Connected
                && monitor(&self.state.telemetry) != before
            {
                self.refresh(session).await?;
            }
        }
        if session.last_data.elapsed() > Duration::from_secs(15) {
            return Err(TransportError::Timeout("vehicle PID data"));
        }
        Ok(())
    }

    async fn command(
        &mut self,
        command: Command,
        session: Option<&mut Session>,
    ) -> Result<bool, TransportError> {
        if command.reply.is_closed() {
            return Ok(false);
        }
        let result = self.execute(&command, session).await;
        if let Err(err) = &result {
            command.ack(false, err.to_string());
        }
        result
    }

    /// True requests a fresh connection (or an immediate retry during backoff).
    async fn execute(
        &mut self,
        command: &Command,
        session: Option<&mut Session>,
    ) -> Result<bool, TransportError> {
        match &command.request {
            ClientMessage::SetView { view } => {
                if matches!(view.as_str(), "cockpit" | "sensors" | "codes" | "freeze") {
                    let sensors = view == "sensors";
                    if (sensors || self.sensors_view)
                        && let Some(session) = session
                    {
                        session.next_slow = Instant::now();
                        session.cycle = 0;
                        if !sensors {
                            session.clear_pending();
                        }
                    }
                    self.sensors_view = sensors;
                    command.ack(true, "Polling priorities updated");
                } else {
                    command.ack(false, "Unknown view");
                }
            }
            ClientMessage::ConnectDevice { mac } => {
                let target = match mac.as_deref().map(normalize_mac).transpose() {
                    Ok(target) => target,
                    Err(err) => {
                        command.ack(false, err.to_string());
                        return Ok(false);
                    }
                };
                self.explicit_device = target;
                self.remembered_misses = 0;
                self.backoff = 1;
                if self.explicit_device.is_none() {
                    self.state.connection.remembered_mac = None;
                    if let Err(err) = self.devices.clear().await {
                        warn!("Cannot clear saved OBD-II adapter: {err}");
                        command.ack(
                            false,
                            "Auto-discovery requested, but could not clear saved adapter",
                        );
                        return Ok(true);
                    }
                }
                command.ack(true, "Connection requested");
                return Ok(true);
            }
            ClientMessage::ScanDevices => {
                let previous = self.state.connection.status;
                self.status(Status::Scanning);
                let result = if self.options.mock {
                    Ok(vec![mock::device(session.is_some())])
                } else {
                    ble::scan_ble_devices(&self.options.adapter, Duration::from_secs(4)).await
                };
                self.status(previous);
                match result {
                    Ok(devices) => {
                        let _ = command
                            .reply
                            .try_send(ServerMessage::ScanResult { devices });
                        command.ack(true, "Scan complete");
                    }
                    Err(err) => command.ack(false, err.to_string()),
                }
            }
            ClientMessage::SetMockScenario { scenario } => {
                let Ok(scenario) = Scenario::from_str(scenario, false) else {
                    command.ack(false, "Unknown mock scenario");
                    return Ok(false);
                };
                let Some(session) = session.filter(|_| self.options.mock) else {
                    command.ack(false, "Mock mode is not active");
                    return Ok(false);
                };
                session.elm.transport.set_scenario(scenario);
                self.options.scenario = scenario;
                session.upstream.clear();
                session.downstream.clear();
                session.clear_pending();
                session.next_slow = Instant::now();
                session.cycle = 0;
                // Publish the new scenario atomically, without deltas for the old one.
                self.state.connection.status = Status::Initializing;
                self.state.telemetry = Telemetry::default();
                self.poll(session).await?;
                if self.sensors_view {
                    // A new mock scenario needs one fresh ATF reading even outside Cockpit.
                    session.atf(&mut self.state.telemetry).await?;
                }
                self.refresh(session).await?;
                session.update_stats(&mut self.state);
                session.clear_pending();
                self.state.connection.status = Status::Connected;
                self.publish_snapshot();
                self.broadcast(|| ServerMessage::Snapshot(self.publish.borrow().clone()));
                command.ack(true, "Mock scenario updated");
            }
            ClientMessage::RefreshDtcs | ClientMessage::ClearDtcs => {
                let Some(session) = session else {
                    command.ack(false, "No adapter connected");
                    return Ok(false);
                };
                let clear = matches!(command.request, ClientMessage::ClearDtcs);
                if clear {
                    if command.submitted < session.connected_at {
                        command.ack(false, "Connection changed; request not applied");
                        return Ok(false);
                    }
                    if !dtc::clear(&mut session.elm).await? {
                        command.ack(false, "ECU did not confirm Mode 04");
                        return Ok(false);
                    }
                }
                self.pid(session, 0x01).await?;
                self.refresh(session).await?;
                command.ack(
                    true,
                    if clear {
                        "ECU confirmed Mode 04"
                    } else {
                        "Codes refreshed"
                    },
                );
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::TransportMeta;
    use clap::Parser;
    use std::path::Path;
    use std::sync::Mutex;

    const SAVED: &str = "00:1D:A5:68:98:8B";
    const OTHER: &str = "FE:00:AB:CD:01:02";

    type CommandLog = Arc<Mutex<Vec<String>>>;

    struct RecordingAdapter {
        mock: MockTransport,
        commands: CommandLog,
        rpm: Option<&'static str>,
        probe: Option<&'static str>,
    }

    #[async_trait::async_trait]
    impl ObdTransport for RecordingAdapter {
        async fn send_command(
            &mut self,
            cmd: &str,
            timeout: Duration,
        ) -> Result<String, TransportError> {
            self.commands.lock().unwrap().push(cmd.into());
            let override_response = match cmd {
                "ATAT2" => Some("?\r>"),
                "010C" => self.rpm,
                "010C1" => self.probe,
                _ => None,
            };
            if let Some(raw) = override_response {
                return Ok(raw.into());
            }
            self.mock.send_command(cmd, timeout).await
        }

        fn meta(&self) -> TransportMeta {
            self.mock.meta()
        }

        fn is_connected(&self) -> bool {
            self.mock.is_connected()
        }

        fn set_scenario(&mut self, scenario: Scenario) -> bool {
            self.mock.set_scenario(scenario)
        }
    }

    fn recorded_session(
        rpm: Option<&'static str>,
        probe: Option<&'static str>,
    ) -> (Session, CommandLog) {
        let commands = CommandLog::default();
        let adapter = RecordingAdapter {
            mock: MockTransport::new(Scenario::Fault),
            commands: commands.clone(),
            rpm,
            probe,
        };
        (
            Session::new(Elm327::new(Box::new(adapter), Capture::default())),
            commands,
        )
    }

    async fn mock_worker() -> (Hub, Scheduler) {
        let crate::Command::Serve(options) =
            crate::Cli::parse_from(["obd2d", "serve", "--mock"]).command
        else {
            unreachable!()
        };
        prepare(options).await.unwrap()
    }

    async fn with_saved_adapter(path: &Path, explicit: Option<&str>) -> (Hub, Scheduler) {
        let crate::Command::Serve(mut options) = crate::Cli::parse_from(["obd2d", "serve"]).command
        else {
            unreachable!()
        };
        options.state_file = Some(path.to_owned());
        options.device = explicit.map(str::to_owned);
        let saved = SavedDevice {
            mac: SAVED.into(),
            name: Some("OBD".into()),
            transport: TransportKind::RfcommSpp,
        };
        tokio::fs::write(path, serde_json::to_vec(&saved).unwrap())
            .await
            .unwrap();
        prepare(options).await.unwrap()
    }

    async fn select_device(worker: &mut Scheduler, mac: Option<&str>) {
        let (reply, mut replies) = mpsc::channel(1);
        let command = Command {
            request: ClientMessage::ConnectDevice {
                mac: mac.map(str::to_owned),
            },
            submitted: Instant::now(),
            reply,
        };
        assert!(worker.command(command, None).await.unwrap());
        assert!(matches!(
            replies.recv().await,
            Some(ServerMessage::CommandAck { ok: true, .. })
        ));
    }

    #[tokio::test]
    async fn explicit_precedes_remembered_and_respects_transport_overrides() {
        use TransportKind::{BleGatt, RfcommSpp};
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        let (_hub, mut worker) = with_saved_adapter(&path, Some(OTHER)).await;
        for _ in 0..3 {
            assert_eq!(worker.plan_connection(), &[BleGatt, RfcommSpp]);
            assert_eq!(worker.state.connection.adapter_mac.as_deref(), Some(OTHER));
            assert!(worker.state.connection.adapter_name.is_none());
        }
        select_device(&mut worker, Some(SAVED)).await;
        assert_eq!(worker.plan_connection(), &[RfcommSpp, BleGatt]);
        assert_eq!(worker.state.connection.adapter_name.as_deref(), Some("OBD"));
        worker.options.transport = TransportMode::Ble;
        assert_eq!(worker.plan_connection(), &[BleGatt]);
        worker.options.transport = TransportMode::Rfcomm;
        assert_eq!(worker.plan_connection(), &[RfcommSpp]);
    }

    #[tokio::test]
    async fn two_misses_then_discovery_repeats_until_first_successful_poll() {
        use TransportKind::{BleGatt, RfcommSpp};
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        let (hub, mut worker) = with_saved_adapter(&path, None).await;
        for _ in 0..2 {
            for _ in 0..2 {
                assert_eq!(worker.plan_connection(), &[RfcommSpp, BleGatt]);
                assert_eq!(worker.state.connection.adapter_mac.as_deref(), Some(SAVED));
            }
            assert_eq!(worker.plan_connection(), &[BleGatt]);
            assert!(worker.state.connection.adapter_mac.is_none());
            assert_eq!(
                worker.state.connection.remembered_mac.as_deref(),
                Some(SAVED)
            );
            assert!(path.exists());
        }
        worker.plan_connection();
        worker.state.connection.transport = RfcommSpp;
        let mut session = Session::new(Elm327::new(
            Box::new(MockTransport::new(Scenario::Healthy)),
            Capture::default(),
        ));
        drop(hub);
        worker.backoff = 30;
        worker.connected(&mut session).await.unwrap();
        assert_eq!(worker.remembered_misses, 0);
        assert_eq!(worker.backoff, 1);
    }

    #[tokio::test]
    async fn idle_auto_scans_only_ble_and_backs_off_until_user_selection() {
        let (_hub, mut worker) = mock_worker().await;
        for delay in [1, 2, 4, 8, 15, 30, 30] {
            assert_eq!(worker.plan_connection(), &[TransportKind::BleGatt]);
            assert!(worker.state.connection.adapter_mac.is_none());
            assert_eq!(worker.retry_delay(), Duration::from_secs(delay));
        }
        worker.options.transport = TransportMode::Rfcomm;
        assert_eq!(worker.plan_connection(), &[TransportKind::RfcommSpp]);
        select_device(&mut worker, Some(OTHER)).await;
        assert_eq!(worker.retry_delay(), Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn cli_probe_checks_all_atf_headers_and_leaves_broadcast_polling_ready() {
        let (mut session, commands) = recorded_session(None, None);
        crate::probe_commands(&mut session.elm).await.unwrap();
        assert!(!session.elm.request("010C").await.unwrap().is_empty());
        let commands = commands.lock().unwrap();
        assert!(!commands.iter().any(|cmd| cmd == "04"));
        assert!(
            commands
                .windows(4)
                .any(|cmds| cmds == ["020200", "21D9", "2182", "221627"])
        );
        for header in ["ATSH7E0", "ATSH7E1", "ATSH700", "ATSH701"] {
            for pid in ["21D9", "2182", "221627"] {
                assert!(
                    commands
                        .windows(3)
                        .any(|cmds| cmds == [header, pid, "ATSH7DF"])
                );
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn rejected_invalid_or_multi_ecu_rpm_keeps_normal_pid_commands() {
        for (rpm, probe) in [
            (None, Some("?\r>")),
            (None, Some("41 0C 01\r>")),
            (None, Some("41 0D 42 00\r>")),
            (Some("7E8 04 41 0C 11 00\r7E9 04 41 0C 12 00\r>"), None),
        ] {
            let (hub, mut worker) = mock_worker().await;
            drop(hub);
            let (mut session, commands) = recorded_session(rpm, probe);
            worker.connected(&mut session).await.unwrap();
            assert!(!session.fast_single_response);
            let commands = commands.lock().unwrap();
            assert_eq!(commands.iter().filter(|s| *s == "010C1").count(), 1);
            assert!(commands.iter().any(|s| s == "010D"));
            assert!(worker.state.telemetry.rpm.is_some());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn fast_polling_tracks_the_view_and_refreshes_only_on_monitor_changes() {
        let (hub, mut worker) = mock_worker().await;
        drop(hub);
        let (mut session, commands) = recorded_session(None, None);
        let take_commands = || std::mem::take(&mut *commands.lock().unwrap());
        worker.connected(&mut session).await.unwrap();
        assert!(session.fast_single_response);
        let startup = take_commands();
        assert!(startup.iter().any(|s| s == "ATAT2"));
        assert!(startup.windows(2).any(|cmd| cmd == ["010C", "010C1"]));
        assert_eq!(startup.iter().filter(|s| *s == "03").count(), 1);
        assert_eq!(startup.iter().filter(|s| *s == "21D9").count(), 2);
        assert!(!startup.iter().any(|s| s.starts_with("ATSH") || s == "2182"));
        let data = &worker.state.telemetry;
        assert_eq!(data.trans_temp_pid.as_deref(), Some("21D9"));
        assert!((data.trans_temp_c.unwrap() - 83.3).abs() < 1.1);
        assert!((data.trans_converter_temp_c.unwrap() - 91.1).abs() < 1.6);
        assert!(data.stft_b1_pct.is_none());
        assert!(worker.state.o2_history.b1s1.is_empty());
        assert!(worker.state.o2_history.b1s2.is_empty());
        assert!(!worker.state.dtcs.is_empty());

        tokio::time::advance(Duration::from_secs(21)).await;
        session.cycle = 0;
        worker.poll(&mut session).await.unwrap();
        worker.poll(&mut session).await.unwrap();
        let cockpit = take_commands();
        assert_eq!(
            cockpit,
            [
                "010C1", "010D1", "01041", "01051", "01421", "21D9", "01031", "01011", "010C1",
            ]
        );
        assert_eq!(session.responses.len(), cockpit.len());

        let (reply, _replies) = mpsc::channel(1);
        let command = Command {
            request: ClientMessage::SetView {
                view: "sensors".into(),
            },
            submitted: Instant::now(),
            reply,
        };
        worker.command(command, Some(&mut session)).await.unwrap();
        worker.poll(&mut session).await.unwrap();
        worker.poll(&mut session).await.unwrap();
        assert_eq!(
            take_commands(),
            [
                "01141", "01151", "010C1", "01061", "01111", "01041", "01101", "010B1", "010E1",
                "01071", "010F1", "01051", "01421", "01011", "01141", "01151", "010C1",
            ]
        );
        assert!(!session.upstream.is_empty() && !session.downstream.is_empty());

        session.elm.transport.set_scenario(Scenario::Healthy);
        tokio::time::advance(SLOW_PERIOD).await;
        worker.poll(&mut session).await.unwrap();
        let commands = take_commands();
        assert_eq!(commands[commands.len() - 4..], ["01011", "03", "07", "0A"]);
        assert!(worker.state.dtcs.is_empty());
        assert!(worker.state.freeze_frame.is_none());
    }

    #[tokio::test]
    async fn new_subscribers_get_history_once_and_share_only_fresh_samples() {
        let (hub, mut worker) = mock_worker().await;
        let (mut session, _) = recorded_session(None, None);
        let mut data = Telemetry {
            o2_b1_s1_v: Some(0.1),
            ..Default::default()
        };
        session.record_pid(0x14, &data);
        worker.emit_telemetry(&mut session);
        assert_eq!(hub.snapshots.borrow().o2_history.b1s1, [0.1]);

        let mut first = hub.events.subscribe();
        let mut second = hub.events.subscribe();
        for sample in [0.2, 0.3] {
            data.o2_b1_s1_v = Some(sample);
            session.record_pid(0x14, &data);
        }
        worker.emit_telemetry(&mut session);
        let event = first.try_recv().unwrap();
        assert!(Arc::ptr_eq(&event, &second.try_recv().unwrap()));
        let ServerMessage::Telemetry { o2_delta, .. } = serde_json::from_str(&event).unwrap()
        else {
            panic!("expected telemetry")
        };
        assert_eq!(o2_delta.b1s1, [0.2, 0.3]);
        assert!(o2_delta.b1s2.is_empty());
        assert_eq!(hub.snapshots.borrow().o2_history.b1s1, [0.1, 0.2, 0.3]);
    }

    #[tokio::test(start_paused = true)]
    async fn explicit_refresh_broadcasts_changed_diagnostics_only_once() {
        let (hub, mut worker) = mock_worker().await;
        let (mut session, _) = recorded_session(None, None);
        worker.status(Status::Connected);
        let mut events = hub.events.subscribe();
        let (reply, _replies) = mpsc::channel(2);
        for _ in 0..2 {
            let command = Command {
                request: ClientMessage::RefreshDtcs,
                submitted: Instant::now(),
                reply: reply.clone(),
            };
            worker.command(command, Some(&mut session)).await.unwrap();
        }
        let event = events.try_recv().unwrap();
        let ServerMessage::Diagnostics {
            dtcs, freeze_frame, ..
        } = serde_json::from_str(&event).unwrap()
        else {
            panic!("expected diagnostics")
        };
        assert_eq!(dtcs[0].code, "P0171");
        assert!(freeze_frame.is_some());
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn selection_waits_for_confirmation_and_auto_clears_state() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        let (_hub, mut worker) = with_saved_adapter(&path, None).await;
        worker.plan_connection();
        worker.backoff = 10;
        select_device(&mut worker, Some(&OTHER.to_lowercase())).await;
        assert_eq!(worker.backoff, 1);
        assert_eq!(worker.remembered_misses, 0);
        assert_eq!(worker.explicit_device.as_deref(), Some(OTHER));
        assert_eq!(
            worker.state.connection.remembered_mac.as_deref(),
            Some(SAVED)
        );
        worker.plan_connection();
        let saved = DeviceState::load(Some(path.clone())).await;
        assert_eq!(saved.remembered.unwrap().mac, SAVED);
        worker.remember_connected().await;
        let saved = DeviceState::load(Some(path.clone())).await;
        assert_eq!(saved.remembered.unwrap().mac, OTHER);
        assert_eq!(
            worker.state.connection.remembered_mac.as_deref(),
            Some(OTHER)
        );

        worker.plan_connection();
        worker.backoff = 10;
        select_device(&mut worker, None).await;
        assert_eq!(worker.backoff, 1);
        assert_eq!(worker.remembered_misses, 0);
        assert!(worker.explicit_device.is_none());
        assert!(worker.devices.remembered.is_none());
        assert!(worker.state.connection.remembered_mac.is_none());
        assert!(!path.exists());
        worker.plan_connection();
        assert!(worker.state.connection.adapter_mac.is_none());
    }

    #[test]
    fn idle_discovery_is_quiet_and_only_new_failures_warn() {
        let mut last = None;
        let idle = (Status::Disconnected, Level::DEBUG);
        let first = (Status::Error, Level::WARN);
        let repeat = (Status::Error, Level::DEBUG);
        let timeout = TransportError::Timeout("GATT response");
        let elm = TransportError::Adapter("ELM327 initialization failed".into());

        assert_eq!(classify_retry(&TransportError::NoAdapter, &mut last), idle);
        assert_eq!(classify_retry(&timeout, &mut last), first);
        assert_eq!(classify_retry(&timeout, &mut last), repeat);
        assert_eq!(classify_retry(&TransportError::NoAdapter, &mut last), idle);
        assert_eq!(classify_retry(&timeout, &mut last), repeat);
        assert_eq!(classify_retry(&elm, &mut last), first);
        assert_eq!(classify_retry(&elm, &mut last), repeat);
    }

    #[test]
    fn oxygen_rings_keep_newest_64_and_rate_expires_old_responses() {
        let elm = Elm327::new(
            Box::new(MockTransport::new(Scenario::Healthy)),
            Capture::default(),
        );
        let mut session = Session::new(elm);
        session.connected_at = Instant::now() - Duration::from_secs(5);
        session.responses.push_back(session.connected_at);
        for index in 0..70 {
            let telemetry = Telemetry {
                o2_b1_s1_v: Some(index as f32),
                o2_b1_s2_v: Some(index as f32 + 100.),
                ..Default::default()
            };
            session.record_pid(0x14, &telemetry);
            session.record_pid(0x15, &telemetry);
        }
        let mut snapshot = Snapshot::default();
        session.update_stats(&mut snapshot);
        assert_eq!(snapshot.connection.poll_hz, 70.);
        assert_eq!(
            snapshot.o2_history.b1s1,
            (6..70).map(|n| n as f32).collect::<Vec<_>>()
        );
        assert_eq!(
            snapshot.o2_history.b1s2,
            (106..170).map(|n| n as f32).collect::<Vec<_>>()
        );
    }
}
