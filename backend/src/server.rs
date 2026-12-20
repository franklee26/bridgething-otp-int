use std::io;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::{Json, Router, routing::get};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{broadcast::error::RecvError, mpsc};
use tokio::time::{Instant, timeout};

use crate::ServeOptions;
use crate::protocol::{ClientMessage, ServerMessage, Status};
use crate::scheduler::{self, Command, Hub};

pub async fn serve(options: ServeOptions) -> io::Result<()> {
    let listener = TcpListener::bind(options.bind).await?;
    serve_on(listener, options).await
}

pub async fn serve_on(listener: TcpListener, mut options: ServeOptions) -> io::Result<()> {
    options.bind = listener.local_addr()?;
    let addr = options.bind;
    let (hub, worker) = scheduler::start(options).await?;
    let router = Router::new()
        .route("/", get(upgrade))
        .route("/ws", get(upgrade))
        .route("/health", get(health))
        .with_state(hub);
    tracing::info!("Serving OBD-II telemetry on ws://{addr}");
    let result = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await;
    let _ = timeout(Duration::from_secs(5), worker).await;
    result
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = term.recv() => (),
            _ = tokio::signal::ctrl_c() => (),
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn health(State(hub): State<Hub>) -> Json<Value> {
    let status = hub.snapshots.borrow().connection.status;
    Json(json!({ "ok": true, "status": status }))
}

async fn upgrade(ws: WebSocketUpgrade, State(hub): State<Hub>) -> Response {
    ws.max_message_size(4096)
        .max_frame_size(4096)
        .on_upgrade(move |socket| client(socket, hub))
}

async fn send(socket: &mut WebSocket, message: ServerMessage) -> bool {
    let Ok(text) = serde_json::to_string(&message) else {
        return false;
    };
    send_text(socket, text.into()).await
}

// Let axum hold a share of the serialized event rather than copying it per socket.
struct EventText(Arc<str>);

impl AsRef<[u8]> for EventText {
    fn as_ref(&self) -> &[u8] {
        self.0.as_bytes()
    }
}

async fn send_text(socket: &mut WebSocket, text: Utf8Bytes) -> bool {
    matches!(
        timeout(Duration::from_secs(5), socket.send(Message::Text(text))).await,
        Ok(Ok(()))
    )
}

async fn client(mut socket: WebSocket, hub: Hub) {
    let (reply, mut replies) = mpsc::channel(16);
    let mut events = hub.events.subscribe();
    let initial = hub.snapshots.borrow().clone();
    if !send(&mut socket, ServerMessage::Snapshot(initial)).await {
        return;
    }
    loop {
        let message = tokio::select! {
            _ = hub.commands.closed() => break,
            event = events.recv() => match event {
                Ok(text) => {
                    let Ok(text) = Utf8Bytes::try_from(Bytes::from_owner(EventText(text))) else { break };
                    if !send_text(&mut socket, text).await { break }
                    continue;
                }
                Err(RecvError::Lagged(_)) => {
                    // Queued samples are already represented in the latest history.
                    events = events.resubscribe();
                    ServerMessage::Snapshot(hub.snapshots.borrow().clone())
                }
                Err(RecvError::Closed) => break,
            },
            Some(message) = replies.recv() => message,
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => continue,
                };
                match serde_json::from_str::<ClientMessage>(&text) {
                    Err(_) => ServerMessage::ack("unknown", false, "Invalid command"),
                    Ok(ClientMessage::ClearDtcs) if hub.snapshots.borrow().connection.status != Status::Connected => {
                        ServerMessage::ack("clear_dtcs", false, "No adapter connected")
                    }
                    Ok(request) => {
                        let name = request.name();
                        let command = Command { request, submitted: Instant::now(), reply: reply.clone() };
                        if hub.commands.try_send(command).is_ok() {
                            continue;
                        }
                        ServerMessage::ack(name, false, "Adapter busy or unavailable")
                    }
                }
            }
        };
        if !send(&mut socket, message).await {
            break;
        }
    }
}
