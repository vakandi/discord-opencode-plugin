//! Probe whether Parakeet Ultra supports transcribe.cpp's buffered stream API.
//!
//!     cargo run --release --example stream_probe -- <model.gguf> <audio.raw> [chunk_ms]

use std::fs;
use std::time::Instant;

use transcribe_cpp::{
    Backend, CommitPolicy, Model, ModelOptions, ParakeetBufferedStreamOptions, RunOptions,
    StreamExtension, StreamOptions,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let model_path = args.next().expect("model.gguf");
    let audio_path = args.next().expect("audio.raw");
    let chunk_ms: usize = args
        .next()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100);

    let raw = fs::read(&audio_path)?;
    let pcm: Vec<f32> = raw
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
        .collect();

    let model = Model::load_with(
        &model_path,
        &ModelOptions {
            backend: Backend::Auto,
            device: None,
            no_mmap: false,
        },
    )?;
    let caps = model.capabilities()?;
    eprintln!(
        "arch={} variant={} backend={} streaming={} max_audio_ms={}",
        model.arch(),
        model.variant(),
        model.backend(),
        caps.supports_streaming,
        caps.max_audio_ms
    );

    let mut session = model.session()?;
    let run = RunOptions {
        language: Some("fr".to_string()),
        ..Default::default()
    };
    let stream_opts = StreamOptions {
        commit_policy: CommitPolicy::Auto,
        family: Some(StreamExtension::ParakeetBuffered(
            ParakeetBufferedStreamOptions {
                left_ms: Some(1600),
                chunk_ms: Some(1600),
                right_ms: Some(320),
            },
        )),
        ..Default::default()
    };

    let started = Instant::now();
    let mut stream = match session.stream(&run, &stream_opts) {
        Ok(stream) => stream,
        Err(err) => {
            eprintln!("stream begin failed: {err}");
            return Ok(());
        }
    };
    eprintln!("stream began in {} ms", started.elapsed().as_millis());

    let frame_samples = 16 * chunk_ms; // 16 samples per ms at 16 kHz
    let mut last = String::new();
    let mut audio_ms = 0usize;
    let feed_started = Instant::now();
    for frame in pcm.chunks(frame_samples) {
        audio_ms += frame.len() / 16;
        let update = match stream.feed(frame) {
            Ok(update) => update,
            Err(err) => {
                eprintln!("feed failed at {audio_ms} ms: {err}");
                return Ok(());
            }
        };
        if update.committed_changed || update.tentative_changed {
            let text = stream.text();
            let display = format!("{}|{}", text.committed, text.tentative);
            if display != last {
                last = display;
                eprintln!(
                    "audio={audio_ms}ms wall={}ms committed={:?} tentative={:?}",
                    feed_started.elapsed().as_millis(),
                    text.committed,
                    text.tentative
                );
            }
        }
    }
    let update = stream.finalize()?;
    eprintln!(
        "final is_final={} wall={}ms text={}",
        update.is_final,
        feed_started.elapsed().as_millis(),
        stream.text().full.trim()
    );
    Ok(())
}
