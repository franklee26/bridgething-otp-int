use std::collections::{HashSet, VecDeque};
use std::io;
use std::sync::Arc;
use std::time::Duration;

use clap::ValueEnum;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior, interval, timeout_at};
use tracing::{Level, debug, info, warn};

use crate::obd::{dtc, elm327::Elm327, pids};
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
const DTC_PERIOD: Duration = Duration::from_secs(20);
const PUBLISH_PERIOD: Duration = Duration::from_millis(100);
const RATE_WINDOW: Duration = Duration::from_secs(2);
const HISTORY_LEN: usize = 64;

#[derive(Clone)]
pub(crate) struct Hub {
    pub snapshots: watch::Receiver<Arc<Snapshot>>,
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
    let (commands, requests) = mpsc::channel(16);
    let worker = Scheduler {
        explicit_device: options.device.clone(),
        devices,
        remembered_misses: 0,
        options,
        capture,
        state,
        publish,
        requests,
        sensors_view: false,
        backoff: 1,
        last_logged_error: None,
    };
    Ok((
        Hub {
            snapshots,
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
    connected_at: Instant,
    last_data: Instant,
    last_publish: Instant,
    next_slow: Instant,
    next_dtcs: Instant,
    cycle: u64,
    responses: VecDeque<Instant>,
    upstream: VecDeque<f32>,
    downstream: VecDeque<f32>,
}

impl Session {
    fn new(elm: Elm327) -> Self {
        let now = Instant::now();
        Self {
            elm,
            supported: HashSet::new(),
            connected_at: now,
            last_data: now,
            last_publish: now,
            next_slow: now,
            next_dtcs: now,
            cycle: 0,
            responses: VecDeque::new(),
            upstream: VecDeque::with_capacity(HISTORY_LEN),
            downstream: VecDeque::with_capacity(HISTORY_LEN),
        }
    }

    fn supports(&self, pid: u8) -> bool {
        self.supported.is_empty() || self.supported.contains(&pid)
    }

    fn record(&mut self, pid: u8, data: &Telemetry) {
        let now = Instant::now();
        self.last_data = now;
        self.responses.push_back(now);
        let (history, sample) = match pid {
            0x14 | 0x24 => (&mut self.upstream, data.o2_b1_s1_v),
            0x15 => (&mut self.downstream, data.o2_b1_s2_v),
            _ => return,
        };
        if let Some(sample) = sample {
            if history.len() == HISTORY_LEN {
                history.pop_front();
            }
            history.push_back(sample);
        }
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
    fn emit(&mut self) {
        self.state.ts_ms = now_ms();
        self.publish.send_replace(Arc::new(self.state.clone()));
    }

    fn status(&mut self, status: Status) {
        self.state.connection.status = status;
        self.emit();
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
                self.state.dtcs.clear();
                self.state.freeze_frame = None;
                self.status(status);
                let retry = Instant::now() + Duration::from_secs(self.backoff);
                self.backoff = (self.backoff * 2).min(10);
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
        let info = &mut self.state.connection;
        if info.adapter_name.is_none() {
            info.adapter_name = adapter.id;
        }
        info.protocol = adapter.protocol;
        info.protocol_detail = adapter.protocol_detail;
        info.supported_pid_count = adapter.supported.len();
        session.supported = adapter.supported;
        session.connected_at = Instant::now();
        session.last_data = session.connected_at;
        if let Some(volts) = adapter.voltage {
            self.state.telemetry.voltage_v = Some(volts);
            self.state.telemetry.voltage_source = Some("ATRV".into());
        }
        self.poll(session).await?;
        self.remember_connected().await;
        self.backoff = 1;
        self.last_logged_error = None;
        session.update_stats(&mut self.state);
        self.status(Status::Connected);
        info!(transport = ?self.state.connection.transport, "OBD-II connected");
        let mut tick = interval(Duration::from_millis(10));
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
        if !session.supports(pid) {
            return Ok(false);
        }
        let frames = session.elm.request(&format!("01{pid:02X}")).await?;
        let decoded = frames.iter().any(|frame| {
            frame.get(1) == Some(&pid) && pids::decode_frame(frame, &mut self.state.telemetry)
        });
        if decoded {
            session.record(pid, &self.state.telemetry);
        }
        if session.last_publish.elapsed() >= PUBLISH_PERIOD
            && self.state.connection.status == Status::Connected
        {
            session.update_stats(&mut self.state);
            self.emit();
        }
        Ok(decoded)
    }

    async fn refresh(&mut self, session: &mut Session) -> Result<(), TransportError> {
        (self.state.dtcs, self.state.freeze_frame) =
            dtc::refresh(&mut session.elm, self.state.telemetry.mil_on).await?;
        session.next_dtcs = Instant::now() + DTC_PERIOD;
        Ok(())
    }

    async fn poll(&mut self, session: &mut Session) -> Result<(), TransportError> {
        if !session.elm.transport.is_connected() {
            return Err(TransportError::Disconnected);
        }
        let medium = session.cycle.is_multiple_of(2);
        let slow = Instant::now() >= session.next_slow;
        session.cycle = session.cycle.wrapping_add(1);
        for pid in [0x0c, 0x11] {
            self.pid(session, pid).await?;
        }
        if !self.pid(session, 0x14).await? {
            self.pid(session, 0x24).await?;
        }
        if medium {
            for pid in [0x0d, 0x04, 0x06, 0x15] {
                self.pid(session, pid).await?;
            }
        }
        if (self.sensors_view && medium) || (!self.sensors_view && slow) {
            for pid in [0x10, 0x0b, 0x0e, 0x0f, 0x33] {
                self.pid(session, pid).await?;
            }
        }
        if slow {
            session.next_slow = Instant::now() + SLOW_PERIOD;
            self.pid(session, 0x05).await?;
            if !self.pid(session, 0x42).await?
                && let Some(volts) = session.elm.voltage().await?
            {
                self.state.telemetry.voltage_v = Some(volts);
                self.state.telemetry.voltage_source = Some("ATRV".into());
            }
            let monitor = |t: &Telemetry| (t.mil_on, t.dtc_count);
            let before = monitor(&self.state.telemetry);
            for pid in [0x07, 0x03, 0x01] {
                self.pid(session, pid).await?;
            }
            if monitor(&self.state.telemetry) != before {
                session.next_dtcs = Instant::now();
            }
        }
        if Instant::now() >= session.next_dtcs {
            self.refresh(session).await?;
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
                    self.sensors_view = view == "sensors";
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
                session.next_slow = Instant::now();
                session.next_dtcs = Instant::now();
                session.cycle = 0;
                // Suppress intermediate snapshots mixing the old and new scenario.
                self.state.connection.status = Status::Initializing;
                self.poll(session).await?;
                session.update_stats(&mut self.state);
                self.status(Status::Connected);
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
                session.update_stats(&mut self.state);
                self.emit();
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
    use clap::Parser;
    use std::path::Path;

    const SAVED: &str = "00:1D:A5:68:98:8B";
    const OTHER: &str = "FE:00:AB:CD:01:02";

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
            assert_eq!(worker.plan_connection(), &[BleGatt, RfcommSpp]);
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
        worker.connected(&mut session).await.unwrap();
        assert_eq!(worker.remembered_misses, 0);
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
            session.record(0x14, &telemetry);
            session.record(0x15, &telemetry);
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
