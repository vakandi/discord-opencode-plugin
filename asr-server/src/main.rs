//! Local Metal ASR server for Parakeet Ultra (transcribe.cpp).
//!
//! Loads the GGUF once, then accepts raw PCM chunks over localhost.
//! POST /transcribe?language=fr  body: s16le mono 16 kHz
//! GET  /health
//! POST /shutdown

use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::json;
use tiny_http::{Header, Method, Response, Server};
use transcribe_cpp::{Backend, Model, ModelOptions, RunOptions, Session, TimestampKind};

struct Args {
    model: String,
    port: u16,
    language: String,
    token: String,
}

fn parse_args() -> Result<Args, String> {
    let mut model = String::new();
    let mut port = 8790u16;
    let mut language = "fr".to_string();
    let mut token = std::env::var("ASR_TOKEN").unwrap_or_default();

    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut take = |name: &str| {
            it.next()
                .ok_or_else(|| format!("missing value for {name}"))
        };
        match arg.as_str() {
            "--model" => model = take("--model")?,
            "--port" => {
                port = take("--port")?
                    .parse()
                    .map_err(|_| "invalid --port".to_string())?
            }
            "--language" => language = take("--language")?,
            "--token" => token = take("--token")?,
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    if model.is_empty() {
        return Err("--model <path.gguf> is required".to_string());
    }
    if token.is_empty() {
        return Err("--token or ASR_TOKEN is required".to_string());
    }

    Ok(Args {
        model,
        port,
        language,
        token,
    })
}

struct State {
    model: Model,
    session: Mutex<Session>,
    model_path: String,
    language: String,
    started: Instant,
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn respond_json(request: tiny_http::Request, status: u16, body: serde_json::Value) {
    let response = Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header(header("Content-Type", "application/json"))
        .with_header(header("Cache-Control", "no-store"));
    let _ = request.respond(response);
}

fn authorized(request: &tiny_http::Request, token: &str) -> bool {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Token"))
        .map(|h| h.value.as_str() == token)
        .unwrap_or(false)
}

fn query_param(url: &str, name: &str) -> Option<String> {
    let (_, query) = url.split_once('?')?;
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k == name {
            Some(urldecode(v))
        } else {
            None
        }
    })
}

fn urldecode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars();
    while let Some(c) = chars.next() {
        match c {
            '%' => {
                let hex: String = chars.by_ref().take(2).collect();
                if let Ok(byte) = u8::from_str_radix(&hex, 16) {
                    out.push(byte as char);
                }
            }
            '+' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

fn pcm16_to_f32(body: &[u8]) -> Vec<f32> {
    body.chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
        .collect()
}

fn main() {
    if let Err(err) = run() {
        eprintln!("[asr] fatal: {err}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args = parse_args()?;
    let load_started = Instant::now();

    let options = ModelOptions {
        backend: Backend::Auto,
        device: None,
        no_mmap: false,
    };
    let model = Model::load_with(&args.model, &options)?;
    let session = model.session()?;
    let backend = model.backend();
    let device = model.device().map(|d| format!("{:?}", d)).unwrap_or_default();

    eprintln!(
        "[asr] loaded {} in {} ms (backend={} device={})",
        args.model,
        load_started.elapsed().as_millis(),
        backend,
        device
    );

    let state = Arc::new(State {
        model,
        session: Mutex::new(session),
        model_path: args.model.clone(),
        language: args.language.clone(),
        started: Instant::now(),
    });

    let server = Server::http(("127.0.0.1", args.port))
        .map_err(|e| format!("cannot bind 127.0.0.1:{}: {e}", args.port))?;
    eprintln!("[asr] listening on 127.0.0.1:{}", args.port);

    for mut request in server.incoming_requests() {
        let state = Arc::clone(&state);
        let token = args.token.clone();
        let method = request.method().clone();
        let url = request.url().to_string();

        if !authorized(&request, &token) {
            respond_json(request, 401, json!({ "ok": false, "error": "unauthorized" }));
            continue;
        }

        match (method, url.split('?').next().unwrap_or("")) {
            (Method::Get, "/health") => {
                let device = state
                    .model
                    .device()
                    .map(|d| format!("{:?}", d))
                    .unwrap_or_default();
                respond_json(
                    request,
                    200,
                    json!({
                        "ok": true,
                        "model": state.model_path,
                        "backend": state.model.backend(),
                        "device": device,
                        "language": state.language,
                        "uptime_ms": state.started.elapsed().as_millis() as u64,
                    }),
                );
            }
            (Method::Post, "/transcribe") => {
                let language = query_param(&url, "language").unwrap_or_else(|| state.language.clone());
                let mut body = Vec::new();
                if let Err(err) = request
                    .as_reader()
                    .take(32 * 1024 * 1024)
                    .read_to_end(&mut body)
                {
                    respond_json(
                        request,
                        400,
                        json!({ "ok": false, "error": format!("read body: {err}") }),
                    );
                    continue;
                }
                if body.len() < 2 {
                    respond_json(
                        request,
                        400,
                        json!({ "ok": false, "error": "empty pcm body" }),
                    );
                    continue;
                }

                let pcm = pcm16_to_f32(&body);
                let started = Instant::now();
                let result = {
                    let mut session = state.session.lock().expect("session lock");
                    session.run(
                        &pcm,
                        &RunOptions {
                            language: Some(language.clone()),
                            timestamps: TimestampKind::None,
                            ..Default::default()
                        },
                    )
                };

                match result {
                    Ok(transcript) => respond_json(
                        request,
                        200,
                        json!({
                            "ok": true,
                            "text": transcript.text.trim(),
                            "language": transcript.language.unwrap_or(language),
                            "ms": started.elapsed().as_millis() as u64,
                            "audio_ms": (pcm.len() as u64 * 1000) / 16000,
                        }),
                    ),
                    Err(err) => respond_json(
                        request,
                        500,
                        json!({ "ok": false, "error": err.to_string() }),
                    ),
                }
            }
            (Method::Post, "/shutdown") => {
                respond_json(request, 200, json!({ "ok": true, "bye": true }));
                std::process::exit(0);
            }
            _ => respond_json(
                request,
                404,
                json!({ "ok": false, "error": "not found" }),
            ),
        }
    }

    Ok(())
}
