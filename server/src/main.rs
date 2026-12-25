use std::io;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use tandem_server::connection::Limits;
use tandem_server::{Config, build};
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;
use tokio::time::timeout;

const USAGE: &str = "\
Usage: tandem-server [options]

  --listen ADDRESS          where to listen (127.0.0.1:9180)
  --data FOLDER             where to store documents (data)
  --web FOLDER              the built editor page (dist)
  --max-document-mb N       the largest log of one document (16)
  --max-connections N       open connections in total (1000)
";

fn parse(mut args: impl Iterator<Item = String>) -> Result<(String, Config), String> {
    let mut listen = "127.0.0.1:9180".to_owned();
    let mut config = Config {
        data: "data".into(),
        web: "dist".into(),
        max_document_bytes: 16_000_000,
        max_connections: 1000,
        limits: Limits::default(),
    };
    while let Some(option) = args.next() {
        let value = args.next().ok_or(format!("{option} needs a value"))?;
        let number = || {
            value
                .parse::<u32>()
                .map_err(|error| format!("{option}: {error}"))
        };
        match option.as_str() {
            "--listen" => listen = value,
            "--data" => config.data = PathBuf::from(value),
            "--web" => config.web = PathBuf::from(value),
            "--max-document-mb" => config.max_document_bytes = u64::from(number()?) * 1_000_000,
            "--max-connections" => config.max_connections = number()? as usize,
            _ => return Err(format!("unknown option {option}")),
        }
    }
    Ok((listen, config))
}

async fn run(listen: String, config: Config) -> io::Result<()> {
    if !config.web.join("index.html").exists() {
        eprintln!(
            "{} has no index.html, so there is no page to open. Run `npm run build`.",
            config.web.display()
        );
    }
    let (stop, stopped) = watch::channel(false);
    let server = build(config, stopped.clone())?;
    let listener = TcpListener::bind(&listen).await?;
    println!("listening on http://{}", listener.local_addr()?);

    let mut terminate = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
        stop.send_replace(true);
    });
    let mut stopping = stopped;
    axum::serve(listener, server.router.clone())
        .with_graceful_shutdown(async move {
            let _ = stopping.wait_for(|&stop| stop).await;
        })
        .await?;
    // Tell every browser why the connection ends before leaving.
    let _ = timeout(Duration::from_secs(5), server.drained()).await;
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut args = std::env::args().skip(1).peekable();
    if args
        .peek()
        .is_some_and(|arg| arg == "--help" || arg == "-h")
    {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    let (listen, config) = match parse(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            eprint!("{message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(listen, config).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
