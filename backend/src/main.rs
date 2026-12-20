use std::process::ExitCode;

use clap::Parser;
use obd2d::{Cli, Command, probe, server};
use tracing_subscriber::EnvFilter;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("warn,obd2d=info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let result = match Cli::parse().command {
        Command::Serve(options) => server::serve(options).await.map_err(|e| e.to_string()),
        Command::Probe(options) => probe(options).await.map_err(|e| e.to_string()),
    };
    if let Err(err) = result {
        tracing::error!("{err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
