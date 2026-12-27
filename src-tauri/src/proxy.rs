//! Local HTTP relay for streams and images.
//!
//! The webview can't fetch provider streams directly: providers send no CORS
//! headers and usually serve plain http. Everything goes through this relay on
//! 127.0.0.1, which adds CORS headers, forwards Range requests (for seeking in
//! movies) and rewrites HLS playlists so their segments also go through it.
//! Requests must carry a random per-launch token, so other local software
//! can't use the relay.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use reqwest::Url;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
struct ProxyState {
    token: String,
    base: String,
    client: reqwest::Client,
    /// Path to an ffmpeg binary, if one is available for in-app transcoding.
    ffmpeg: Option<String>,
    /// The one live transcode session (the app plays one thing at a time).
    hls: Arc<Mutex<Option<HlsSession>>>,
    /// Counts starts and stops, so a slow start can tell it's been superseded.
    hls_turn: Arc<AtomicU64>,
}

/// A running ffmpeg producing an HLS playlist + segments in its own temp dir.
struct HlsSession {
    id: String,
    dir: PathBuf,
    child: tokio::process::Child,
}

impl Drop for HlsSession {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Starts the relay and returns its base URL, e.g. `http://127.0.0.1:51234/<token>`.
pub async fn start(client: reqwest::Client, ffmpeg: Option<String>) -> std::io::Result<String> {
    let token = uuid::Uuid::new_v4().simple().to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let base = format!("http://127.0.0.1:{port}/{token}");

    let state = ProxyState {
        token,
        base: base.clone(),
        client,
        ffmpeg,
        hls: Arc::new(Mutex::new(None)),
        hls_turn: Arc::new(AtomicU64::new(0)),
    };
    let app = Router::new()
        .route("/{token}/p", get(relay).options(preflight))
        .route("/{token}/hlsstart", get(hls_start).options(preflight))
        .route("/{token}/hlsstop", get(hls_stop).options(preflight))
        .route("/{token}/probe", get(probe).options(preflight))
        .route("/{token}/tracks", get(tracks).options(preflight))
        .route("/{token}/hls/{id}/{file}", get(hls_file).options(preflight))
        .with_state(state);

    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("stream relay stopped: {e}");
        }
    });
    Ok(base)
}

pub fn proxied(base: &str, upstream: &str) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(upstream.as_bytes()).collect();
    format!("{base}/p?u={encoded}")
}

fn cors(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges"),
    );
    res
}

async fn preflight() -> Response {
    let mut res = StatusCode::NO_CONTENT.into_response();
    let h = res.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, OPTIONS"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"));
    res
}

fn fail(status: StatusCode, msg: impl Into<String>) -> Response {
    cors((status, msg.into()).into_response())
}

async fn relay(
    State(st): State<ProxyState>,
    Path(token): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
    let Some(raw) = q.get("u") else {
        return fail(StatusCode::BAD_REQUEST, "missing u");
    };
    let url = match Url::parse(raw) {
        Ok(u) if matches!(u.scheme(), "http" | "https") => u,
        _ => return fail(StatusCode::BAD_REQUEST, "bad url"),
    };

    let mut req = st.client.get(url.clone());
    if let Some(range) = headers.get(header::RANGE) {
        req = req.header(header::RANGE, range.clone());
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, e.to_string()),
    };

    let status = resp.status();
    let final_url = resp.url().clone();
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_playlist = content_type.contains("mpegurl")
        || final_url.path().ends_with(".m3u8")
        || url.path().ends_with(".m3u8");

    if is_playlist && status.is_success() {
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => return fail(StatusCode::BAD_GATEWAY, e.to_string()),
        };
        let body = rewrite_playlist(&text, &final_url, &st.base);
        let mut res = (status, body).into_response();
        res.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        return cors(res);
    }

    let mut out = Response::builder().status(status);
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(v) = resp.headers().get(&name) {
            out = out.header(name, v.clone());
        }
    }
    match out.body(Body::from_stream(resp.bytes_stream())) {
        Ok(res) => cors(res),
        Err(e) => fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Points every URI in an HLS playlist back at the relay, resolved against the
/// playlist's final URL (after redirects), so relative segment paths still work.
fn rewrite_playlist(text: &str, playlist_url: &Url, base: &str) -> String {
    let resolve = |u: &str| -> String {
        match playlist_url.join(u.trim()) {
            Ok(abs) => proxied(base, abs.as_str()),
            Err(_) => u.to_string(),
        }
    };

    let mut out = String::with_capacity(text.len() * 2);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            out.push_str(&rewrite_uri_attrs(trimmed, &resolve));
        } else {
            out.push_str(&resolve(trimmed));
        }
        out.push('\n');
    }
    out
}

/// Rewrites `URI="..."` attributes in tags like #EXT-X-KEY and #EXT-X-MEDIA.
fn rewrite_uri_attrs(line: &str, resolve: &dyn Fn(&str) -> String) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(i) = rest.find("URI=\"") {
        let start = i + 5;
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        match after.find('"') {
            Some(end) => {
                out.push_str(&resolve(&after[..end]));
                rest = &after[end..];
            }
            None => {
                rest = after;
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

// ---------- In-app transcoding (HLS) ----------
//
// The webview (WKWebView on macOS especially) won't play a streamed fragmented
// MP4 from a pipe, but it plays HLS reliably via hls.js — the same path live TV
// uses. So ffmpeg writes an HLS playlist + segments into a temp dir, and the
// relay serves them. The app plays one thing at a time, so there's a single
// session slot; starting a new one tears down the old ffmpeg and its files.

/// Starts an ffmpeg HLS transcode and returns the session id (plain text).
///
/// `mode=audio` copies the video and only re-encodes audio to AAC (cheap; fixes
/// MKV / AC3 / DTS). `mode=full` also re-encodes video to H.264 (for HEVC etc.).
/// `start` seeks by starting ffmpeg at that offset in seconds. `height` (with
/// `mode=full`) shrinks the picture to that resolution, e.g. 480 for 480p.
async fn hls_start(
    State(st): State<ProxyState>,
    Path(token): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
    let Some(ffmpeg) = st.ffmpeg.as_ref() else {
        return fail(StatusCode::NOT_IMPLEMENTED, "no ffmpeg");
    };
    let Some(raw) = q.get("u") else {
        return fail(StatusCode::BAD_REQUEST, "missing u");
    };
    let url = match Url::parse(raw) {
        Ok(u) if matches!(u.scheme(), "http" | "https") => u,
        _ => return fail(StatusCode::BAD_REQUEST, "bad url"),
    };
    let full = q.get("mode").map(|m| m == "full").unwrap_or(false);
    let start = q
        .get("start")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|s| s.is_finite() && *s >= 0.0 && *s < 86_400.0);
    // Optional track selection. `audio` is the Nth audio stream to use; `sub` is
    // the Nth subtitle stream to extract to a sidecar WebVTT, both 0-based within
    // their type (ffmpeg's 0:a:N / 0:s:N addressing).
    let audio = q.get("audio").and_then(|s| s.parse::<usize>().ok()).filter(|n| *n < 64);
    let sub = q.get("sub").and_then(|s| s.parse::<usize>().ok()).filter(|n| *n < 64);

    // Reading the source's codecs below can take a second; if another start or a
    // stop comes in meanwhile, this one must not take the slot from it.
    let turn = st.hls_turn.fetch_add(1, Ordering::SeqCst) + 1;
    let height = q.get("height").and_then(|s| s.parse::<u32>().ok()).filter(|h| (100..=2160).contains(h));

    let id = uuid::Uuid::new_v4().simple().to_string();
    let dir = std::env::temp_dir().join(format!("tuner-hls-{id}"));
    if std::fs::create_dir_all(&dir).is_err() {
        return fail(StatusCode::INTERNAL_SERVER_ERROR, "mkdir failed");
    }

    // Feed ffmpeg from our relay, not the provider directly (right user-agent,
    // follows redirects, handles TLS).
    let input = proxied(&st.base, url.as_str());

    // Detect the source codecs up front — a short header read that finishes and
    // closes before the transcode opens its own connection. It lets the copy path
    // keep HEVC as hvc1-tagged fMP4 (which Safari/VideoToolbox decode natively,
    // unlike HEVC in MPEG-TS) and pass already-AAC audio through untouched, so the
    // common macOS case becomes a near-instant remux instead of a full re-encode.
    let (is_hevc, is_aac) = if full { (false, false) } else { probe_codecs(ffmpeg, &input, audio).await };

    let stderr = std::fs::File::create(std::env::temp_dir().join("tuner-ffmpeg.log"))
        .map(std::process::Stdio::from)
        .unwrap_or_else(|_| std::process::Stdio::null());

    let mut cmd = tokio::process::Command::new(ffmpeg);
    no_console(cmd.as_std_mut());
    cmd.kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stderr(stderr)
        .stdout(std::process::Stdio::null())
        // `info` (without the per-frame stats line) makes ffmpeg log the input's
        // stream list, which /probe reads to list audio and subtitle tracks
        // without opening a second connection to the provider.
        .args(["-hide_banner", "-loglevel", "info", "-nostats"]);
    // Limit probing so playback starts quickly on a slow remote source. Kept
    // modest (2s / 3MB) — enough to detect H264/AAC/AC3 reliably, but far less
    // than ffmpeg's default upper bound, so it commits and starts emitting
    // sooner. This is the main lever on how fast the first segment appears when
    // the video is copied (the common macOS case: MKV the webview can't open).
    cmd.args(["-analyzeduration", "2000000", "-probesize", "3000000"]);
    if let Some(s) = start {
        cmd.arg("-ss").arg(format!("{s:.3}"));
    }
    cmd.arg("-i").arg(&input);
    // Explicit stream maps when a specific audio track is chosen or a subtitle is
    // muxed; otherwise ffmpeg's default selection (best video + audio) is fine.
    if audio.is_some() || sub.is_some() {
        cmd.args(["-map", "0:v:0?"]);
        cmd.arg("-map").arg(format!("0:a:{}?", audio.unwrap_or(0)));
    }
    if full {
        // Force a keyframe every second so the first HLS segment can finalize at
        // ~1s instead of waiting a whole GOP — a faster first frame on screen.
        cmd.args([
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-g", "48", "-sc_threshold", "0",
            "-force_key_frames", "expr:gte(t,n_forced*1)",
            // 10-bit sources (most 4K HEVC) would otherwise become 10-bit H.264,
            // which neither webview can decode.
            "-pix_fmt", "yuv420p",
        ]);
        if let Some(h) = height {
            cmd.arg("-vf").arg(scale_filter(h));
        }
    } else {
        cmd.args(["-c:v", "copy"]);
        if is_hevc {
            // Safari's HLS needs the hvc1 tag (ffmpeg defaults to hev1, which it
            // won't decode); required for VideoToolbox playback, free on a copy.
            cmd.args(["-tag:v", "hvc1"]);
        }
    }
    if is_aac {
        cmd.args(["-c:a", "copy"]); // already AAC — no re-encode
    } else {
        cmd.args(["-c:a", "aac", "-ac", "2", "-b:a", "192k"]);
    }
    cmd.args([
        "-f", "hls",
        // 1s target segments: the player gets something to show sooner (for a
        // copied video, segments still break on the source's keyframes).
        "-hls_time", "1",
        "-hls_list_size", "0",
        "-hls_flags", "independent_segments+temp_file",
        // fMP4 (CMAF) segments: Safari/WKWebView plays HEVC and H.264 in fMP4 HLS
        // natively with hardware (VideoToolbox) decode — MPEG-TS can't carry HEVC
        // for Safari, which forced a full re-encode before. hls.js handles fMP4 too.
        "-hls_segment_type", "fmp4",
    ]);
    cmd.arg("-hls_fmp4_init_filename").arg("init.mp4");
    cmd.arg("-hls_segment_filename").arg(ffmpeg_path(&dir.join("s%05d.m4s")));
    cmd.arg(ffmpeg_path(&dir.join("index.m3u8")));
    // Second output: extract the chosen subtitle to a growing WebVTT sidecar, in
    // the same pass (one read of the source). Text subtitles only — the frontend
    // never asks for bitmap subs, which can't become WebVTT.
    if let Some(s) = sub {
        cmd.arg("-map").arg(format!("0:s:{s}"));
        cmd.args(["-c:s", "webvtt", "-f", "webvtt"]);
        if cfg!(windows) {
            // Write each cue out as it's read; otherwise ffmpeg holds back the
            // first 32 KB and subtitles show up many minutes late.
            cmd.args(["-flush_packets", "1"]);
        }
        cmd.arg(ffmpeg_path(&dir.join("sub.vtt")));
    }

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return fail(StatusCode::INTERNAL_SERVER_ERROR, format!("ffmpeg: {e}")),
    };

    // Install as the single active session; dropping the old one kills it and
    // removes its files.
    let playlist = dir.join("index.m3u8");
    {
        let mut slot = st.hls.lock().unwrap();
        let session = HlsSession { id: id.clone(), dir, child };
        if st.hls_turn.load(Ordering::SeqCst) != turn {
            return fail(StatusCode::CONFLICT, "superseded");
        }
        *slot = Some(session);
    }

    // Wait until the playlist exists and lists a segment, so the player never
    // sees a 404 and gives up. A remote movie can take a while to start. Poll
    // tightly (100ms) so we hand off the instant the first segment is ready
    // instead of sitting on a coarse tick; the overall timeout stays ~32s.
    #[cfg(windows)]
    let mut exited = false; // seen on one pass, acted on after one last playlist check
    for _ in 0..320 {
        if let Ok(txt) = std::fs::read_to_string(&playlist) {
            if txt.contains(".m4s") || txt.contains(".ts") {
                return cors((StatusCode::OK, id).into_response());
            }
        }
        // Windows: if ffmpeg already quit without a segment, report it now rather
        // than sit out the timeout. (Also stop if a newer session took the slot.)
        #[cfg(windows)]
        match st.hls.lock().unwrap().as_mut() {
            Some(s) if s.id == id => {
                if exited {
                    break;
                }
                exited = matches!(s.child.try_wait(), Ok(Some(_)));
            }
            _ => return fail(StatusCode::CONFLICT, "superseded"),
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    // ffmpeg never produced a segment. Report its error and clean up.
    let log = std::fs::read_to_string(std::env::temp_dir().join("tuner-ffmpeg.log")).unwrap_or_default();
    // Only our own session: a newer one may have taken the slot meanwhile.
    let mut slot = st.hls.lock().unwrap();
    if slot.as_ref().is_some_and(|s| s.id == id) {
        *slot = None;
    }
    drop(slot);
    fail(StatusCode::GATEWAY_TIMEOUT, format!("transcode produced nothing. {log}"))
}

/// Shrinks the picture to fit resolution `h`'s 16:9 frame (480 -> 853x480),
/// keeping its shape and never enlarging it. H.264 needs even dimensions.
fn scale_filter(h: u32) -> String {
    let w = (h * 16 + 4) / 9;
    format!("scale=w='min({w},iw)':h='min({h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2")
}

/// An output path the way ffmpeg needs it. Its HLS muxer finds the playlist's
/// folder by looking for '/', so with `C:\...\index.m3u8` it put init.mp4 in the
/// app's working directory instead, and no converted video could start on Windows.
fn ffmpeg_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy();
    if cfg!(windows) { s.replace('\\', "/") } else { s.into_owned() }
}

/// Keeps a console program from opening a black terminal window on Windows.
pub fn no_console(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Reads the source's video/audio codecs from ffmpeg's stream list (a short
/// header read, closed before the transcode opens its own connection). Used so
/// the copy path can hvc1-tag HEVC and pass AAC audio through. `audio` is the
/// chosen audio track; without one ffmpeg picks, so off macOS every track has to be
/// AAC to copy it (a file often pairs an AAC track with an AC3 one). Returns
/// `(is_hevc, is_aac)`; on any failure `(false, false)`, which just re-encodes.
async fn probe_codecs<S: AsRef<std::ffi::OsStr>>(ffmpeg: S, input: &str, audio: Option<usize>) -> (bool, bool) {
    let log = read_header(ffmpeg, input).await;
    let l = log.to_lowercase();
    let is_hevc = l.contains("video: hevc") || l.contains("video: h265");
    // macOS plays AC3 and the like itself, so there one AAC track is reason enough
    // to copy; Chromium (Windows) goes silent unless the played track is AAC.
    let copy = if cfg!(target_os = "macos") { l.contains("audio: aac") } else { copies_aac(&parse_streams(&log).0, audio) };
    (is_hevc, copy)
}

/// Whether the audio that will be played is already AAC.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn copies_aac(tracks: &[serde_json::Value], chosen: Option<usize>) -> bool {
    match chosen {
        Some(n) => tracks.get(n).is_some_and(|t| t["codec"] == "aac"),
        None => !tracks.is_empty() && tracks.iter().all(|t| t["codec"] == "aac"),
    }
}

/// ffmpeg's description of a source (its stream list), from a short header read.
/// Empty on failure.
async fn read_header<S: AsRef<std::ffi::OsStr>>(ffmpeg: S, input: &str) -> String {
    use tokio::io::AsyncReadExt;
    let mut cmd = tokio::process::Command::new(ffmpeg);
    no_console(cmd.as_std_mut());
    cmd.kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        // No output file: ffmpeg prints the input's stream list to stderr, then
        // exits. Small probe limits keep the header read quick.
        .args(["-hide_banner", "-analyzeduration", "1500000", "-probesize", "2500000", "-i", input]);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return String::new(),
    };
    let mut buf = Vec::new();
    if let Some(mut err) = child.stderr.take() {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(6),
            err.read_to_end(&mut buf),
        )
        .await;
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
    String::from_utf8_lossy(&buf).into_owned() // titles aren't always valid UTF-8
}

/// Serves a file (playlist or segment) from the active HLS session's temp dir.
async fn hls_file(State(st): State<ProxyState>, Path((token, id, file)): Path<(String, String, String)>) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
    // Only hex ids and simple segment/playlist names — no path traversal.
    if !id.chars().all(|c| c.is_ascii_hexdigit())
        || !file.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
        || file.contains("..")
    {
        return fail(StatusCode::BAD_REQUEST, "bad path");
    }
    // Resolve the dir from the active session (so stale ids can't be read).
    let dir = {
        let guard = st.hls.lock().unwrap();
        match guard.as_ref() {
            Some(s) if s.id == id => s.dir.clone(),
            _ => return fail(StatusCode::NOT_FOUND, "no session"),
        }
    };
    let path = dir.join(&file);
    let bytes = match tokio::fs::read(&path).await {
        Ok(b) => b,
        Err(_) => return fail(StatusCode::NOT_FOUND, "not ready"), // hls.js retries
    };
    let ct = if file.ends_with(".m3u8") {
        "application/vnd.apple.mpegurl"
    } else if file.ends_with(".ts") {
        "video/mp2t"
    } else if file.ends_with(".m4s") || file.ends_with(".mp4") {
        "video/mp4" // fMP4 init segment (init.mp4) and media segments (.m4s)
    } else {
        "application/octet-stream"
    };
    let mut res = ([(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, "no-store")], bytes).into_response();
    res = cors(res);
    res
}

/// Stops and cleans up the active HLS session (called when the player closes),
/// so a lingering ffmpeg doesn't keep transcoding after playback stops.
async fn hls_stop(State(st): State<ProxyState>, Path(token): Path<String>) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
    st.hls_turn.fetch_add(1, Ordering::SeqCst);
    *st.hls.lock().unwrap() = None;
    cors(StatusCode::NO_CONTENT.into_response())
}

/// Lists the audio and subtitle tracks of the thing currently transcoding, read
/// from the active ffmpeg's own log (so no second connection to the provider).
/// Returns `{ "audio": [...], "subs": [...], "video": {w, h} | null }` (`video` is
/// the source's picture size); each track entry has `i` (the 0-based
<<<<<<< HEAD
/// index within its type, for 0:a:i / 0:s:i), `lang`, `codec`, and for subs
/// `text` (whether it can become WebVTT).
=======
/// index within its type, for 0:a:i / 0:s:i), `lang`, `title`, `codec`, for audio
/// `on` (whether it's the one being converted), and for subs `text` (whether it
/// can become WebVTT).
>>>>>>> fix/audio-tracks-and-overlay
async fn probe(State(st): State<ProxyState>, Path(token): Path<String>) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
<<<<<<< HEAD
    let log = std::fs::read_to_string(std::env::temp_dir().join("tuner-ffmpeg.log")).unwrap_or_default();
    let (audio, subs) = parse_streams(&log);
    let video = parse_video_size(&log).map(|(w, h)| serde_json::json!({ "w": w, "h": h }));
=======
    let log = std::fs::read(std::env::temp_dir().join("tuner-ffmpeg.log")).unwrap_or_default();
    track_list(&String::from_utf8_lossy(&log))
}

/// The same list for a source that's playing directly, where there's no
/// conversion to learn it from. This reads the file's header over a short second
/// connection, so the player only asks when the Audio menu is opened.
async fn tracks(
    State(st): State<ProxyState>,
    Path(token): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if token != st.token {
        return fail(StatusCode::FORBIDDEN, "bad token");
    }
    let Some(ffmpeg) = st.ffmpeg.as_ref() else {
        return fail(StatusCode::NOT_IMPLEMENTED, "no ffmpeg");
    };
    let url = match q.get("u").and_then(|u| Url::parse(u).ok()) {
        Some(u) if matches!(u.scheme(), "http" | "https") => u,
        _ => return fail(StatusCode::BAD_REQUEST, "bad url"),
    };
    let log = read_header(ffmpeg, &proxied(&st.base, url.as_str())).await;
    if !log.contains("Stream #") {
        return fail(StatusCode::BAD_GATEWAY, "couldn't read the file's tracks");
    }
    track_list(&log)
}

fn track_list(log: &str) -> Response {
    let (audio, subs) = parse_streams(log);
    let video = parse_video_size(log).map(|(w, h)| serde_json::json!({ "w": w, "h": h }));
>>>>>>> fix/audio-tracks-and-overlay
    let body = serde_json::json!({ "audio": audio, "subs": subs, "video": video }).to_string();
    let mut res = (StatusCode::OK, body).into_response();
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    cors(res)
}

/// A subtitle codec we can convert to WebVTT (text, not bitmap).
fn is_text_sub(codec: &str) -> bool {
    matches!(
        codec,
        "subrip" | "srt" | "ass" | "ssa" | "mov_text" | "webvtt" | "vtt" | "text" | "subviewer" | "subviewer1" | "microdvd" | "stl"
    )
}

/// Parses ffmpeg's `Stream #0:N(lang): Audio|Subtitle: codec ...` lines into
/// per-type track lists. Indices are assigned in order of appearance within each
/// type, matching ffmpeg's `0:a:i` / `0:s:i` addressing.
fn parse_streams(log: &str) -> (Vec<serde_json::Value>, Vec<serde_json::Value>) {
    let mut audio: Vec<serde_json::Value> = Vec::new();
    let mut subs: Vec<serde_json::Value> = Vec::new();
    let mut audio_ids: Vec<&str> = Vec::new(); // each audio track's "0:N"
    let mut last = ' '; // the kind of stream the current metadata lines belong to
    let mut in_mapping = false;
    // Only the input's stream list, not ffmpeg's "Output #0" block (which has its
    // own re-encoded Stream lines) or the "Stream mapping:" section.
    let mut in_input = false;
    for line in log.lines() {
        let t = line.trim();
        if t.starts_with("Input #") {
            in_input = true;
            in_mapping = false;
            continue;
        }
        if t.starts_with("Output #") || t.starts_with("Stream mapping:") {
            in_input = false;
            in_mapping = t.starts_with("Stream mapping:");
            continue;
        }
        if in_mapping {
            // "Stream #0:2 -> #0:1 (ac3 (native) -> aac (native))"
            if let Some((from, _)) = t.strip_prefix("Stream #").and_then(|r| r.split_once(" -> ")) {
                if let Some(n) = audio_ids.iter().position(|id| *id == from) {
                    audio[n]["on"] = true.into();
                }
            }
        }
        if !in_input {
            continue;
        }
        let Some(rest) = t.strip_prefix("Stream #") else {
            // A track's own name, e.g. "title           : Latin American Dub".
            if let Some((_, title)) = t.split_once(": ").filter(|(k, _)| k.trim() == "title") {
                let track = match last {
                    'a' => audio.last_mut(),
                    's' => subs.last_mut(),
                    _ => None,
                };
                if let Some(track) = track {
                    track["title"] = title.trim().into();
                }
            }
            continue;
        };
        last = ' ';
        // Language, if present, is in parens before the "): " that ends the id.
        let lang = rest
            .split_once("): ")
            .and_then(|(id, _)| id.rsplit_once('(').map(|(_, l)| l))
            .filter(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphabetic()))
            .unwrap_or("");
        let codec_after = |marker: &str| -> Option<String> {
            rest.find(marker).map(|p| {
                rest[p + marker.len()..]
                    .trim_start()
                    .split(|c: char| c == ' ' || c == ',' || c == '(')
                    .next()
                    .unwrap_or("")
                    .to_string()
            })
        };
        if let Some(codec) = codec_after(": Audio: ") {
            last = 'a';
            audio_ids.push(&rest[..rest.find(|c: char| c != ':' && !c.is_ascii_digit()).unwrap_or(rest.len())].trim_end_matches(':'));
            audio.push(serde_json::json!({ "i": audio.len(), "lang": lang, "title": "", "codec": codec, "on": false }));
        } else if let Some(codec) = codec_after(": Subtitle: ") {
            last = 's';
            subs.push(serde_json::json!({ "i": subs.len(), "lang": lang, "title": "", "codec": codec, "text": is_text_sub(&codec) }));
        }
    }
    (audio, subs)
}

/// The source picture's size, from the input's `Video: h264, yuv420p, 1920x1080`
/// line. Cover art is listed as a video stream too, so it's skipped.
fn parse_video_size(log: &str) -> Option<(u32, u32)> {
    log.lines()
        .map(str::trim)
        .skip_while(|t| !t.starts_with("Input #"))
        .take_while(|t| !t.starts_with("Output #") && !t.starts_with("Stream mapping:"))
        .filter(|t| t.starts_with("Stream #") && t.contains(": Video: ") && !t.contains("(attached pic)"))
        .find_map(|t| {
            t.split([' ', ',']).find_map(|s| {
                let (w, h) = s.split_once('x')?;
                let (w, h) = (w.parse().ok()?, h.parse().ok()?);
                (w > 0 && h > 0).then_some((w, h)) // not a codec tag like 0x31637661
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Conversions share one ffmpeg log file, so tests that start one take turns.
    static CONVERTING: Mutex<()> = Mutex::new(());

    #[test]
    fn parses_audio_and_subtitle_streams() {
        let log = "\
Input #0, matroska,webm, from 'http://x':
  Duration: 00:42:00.00, start: 0.000000, bitrate: 3000 kb/s
  Metadata:
    title           : The Movie
  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080
    Metadata:
      title           : Encoded by someone
  Stream #0:1(eng): Audio: aac (LC), 48000 Hz, stereo
  Stream #0:2(fre): Audio: ac3, 48000 Hz, 5.1
    Metadata:
      title           : French: Dub
  Stream #0:3(eng): Subtitle: subrip (default)
  Stream #0:4(spa): Subtitle: hdmv_pgs_subtitle
Stream mapping:
  Stream #0:0 -> #0:0 (copy)
  Stream #0:2 -> #0:1 (ac3 (native) -> aac (native))
Output #0, hls, to 'index.m3u8':
  Stream #0:0: Video: h264, yuv420p, 1920x1080
  Stream #0:1: Audio: aac (LC), 48000 Hz, stereo
[hls @ 0x55] Opening 's00000.ts.tmp' for writing
";
        let (audio, subs) = parse_streams(log);
        // Only the 2 input audio tracks — the Output block's audio is ignored.
        assert_eq!(audio.len(), 2);
        assert_eq!(audio[0]["i"], 0);
        assert_eq!(audio[0]["lang"], "eng");
        assert_eq!(audio[0]["codec"], "aac");
        assert_eq!(audio[1]["lang"], "fre");
        assert_eq!(audio[1]["codec"], "ac3");
        assert_eq!(audio[0]["title"], "");
        assert_eq!(audio[1]["title"], "French: Dub");
        // ffmpeg picked the second track, so that's the one playing.
        assert_eq!(audio[0]["on"], false);
        assert_eq!(audio[1]["on"], true);
        // Only an AAC track is copied as is; the AC3 one must be converted.
        assert!(copies_aac(&audio, Some(0)));
        assert!(!copies_aac(&audio, Some(1)));
        assert!(!copies_aac(&audio, None));
        assert_eq!(subs.len(), 2);
        assert_eq!(subs[0]["i"], 0);
        assert_eq!(subs[0]["codec"], "subrip");
        assert_eq!(subs[0]["text"], true);
        // Bitmap subtitle: listed but marked not-text (the UI skips it).
        assert_eq!(subs[1]["text"], false);
    }

    #[test]
    fn parses_source_video_size() {
        let log = "\
Input #0, matroska,webm, from 'http://x':
  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 600x900, 90k tbr (attached pic)
  Stream #0:1(eng): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x800 [SAR 1:1 DAR 12:5], 24 fps
Stream mapping:
Output #0, hls, to 'index.m3u8':
  Stream #0:0: Video: h264, yuv420p, 1152x480
";
        assert_eq!(parse_video_size(log), Some((1920, 800)));
        assert_eq!(parse_video_size("Stream mapping:"), None);
    }

    #[test]
    fn rewrites_segments_and_keys() {
        let base = "http://127.0.0.1:1/t";
        let pl = Url::parse("http://host:8080/live/u/p/1.m3u8").unwrap();
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\nseg1.ts\nhttp://cdn/x/seg2.ts\n";
        let out = rewrite_playlist(text, &pl, base);
        assert!(out.contains(&proxied(base, "http://host:8080/live/u/p/key.bin")));
        assert!(out.contains(&proxied(base, "http://host:8080/live/u/p/seg1.ts")));
        assert!(out.contains(&proxied(base, "http://cdn/x/seg2.ts")));
        assert!(out.starts_with("#EXTM3U\n"));
    }

    /// Runs a fake provider and checks the relay end to end: token check,
    /// playlist rewriting, and Range passthrough (needed for seeking in movies).
    #[tokio::test]
    async fn relays_playlists_and_ranges() {
        async fn playlist() -> impl IntoResponse {
            ([(header::CONTENT_TYPE, "application/x-mpegURL")], "#EXTM3U\n#EXTINF:6,\nseg1.ts\n")
        }
        async fn movie(headers: HeaderMap) -> Response {
            let body = b"0123456789";
            match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                Some("bytes=2-5") => Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_RANGE, "bytes 2-5/10")
                    .header(header::ACCEPT_RANGES, "bytes")
                    .body(Body::from(&body[2..6]))
                    .unwrap(),
                _ => Response::new(Body::from(&body[..])),
            }
        }
        let upstream = Router::new()
            .route("/live/u/p/1.m3u8", get(playlist))
            .route("/movie/u/p/2.mp4", get(movie));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, upstream).await.unwrap() });

        let client = reqwest::Client::new();
        let base = start(client.clone(), None).await.unwrap();

        // Playlist: segment URL is rewritten to go back through the relay.
        let res = client.get(proxied(&base, &format!("{up}/live/u/p/1.m3u8"))).send().await.unwrap();
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        let text = res.text().await.unwrap();
        assert!(text.contains(&proxied(&base, &format!("{up}/live/u/p/seg1.ts"))), "{text}");

        // Range request passes through with 206 and Content-Range.
        let res = client
            .get(proxied(&base, &format!("{up}/movie/u/p/2.mp4")))
            .header(header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.headers()[header::CONTENT_RANGE], "bytes 2-5/10");
        assert_eq!(res.text().await.unwrap(), "2345");

        // Wrong token is rejected.
        let bad = base.rsplit_once('/').unwrap().0.to_string() + "/nope";
        let res = client.get(proxied(&bad, &format!("{up}/movie/u/p/2.mp4"))).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    /// Serves a real MKV (H.264 + AC3) and checks the HLS transcode produces a
    /// valid playlist and a playable segment. Skips if ffmpeg isn't installed.
    #[tokio::test]
    async fn transcodes_mkv_to_hls() {
        let _turn = CONVERTING.lock().unwrap_or_else(|e| e.into_inner());
        if which("ffmpeg").is_none() {
            eprintln!("skipping: ffmpeg not found");
            return;
        }
        let dir = std::env::temp_dir().join(format!("tuner-xc-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let mkv = dir.join("s.mkv");
        let ok = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                   "testsrc=duration=6:size=320x180:rate=25", "-f", "lavfi", "-i",
                   "sine=frequency=440:duration=6", "-c:v", "libx264", "-c:a", "ac3",
                   "-t", "6", "-y"])
            .arg(&mkv)
            .status()
            .unwrap()
            .success();
        assert!(ok, "failed to make test mkv");

        async fn serve_mkv(State(p): State<std::path::PathBuf>) -> Response {
            let bytes = tokio::fs::read(&p).await.unwrap();
            ([(header::CONTENT_TYPE, "video/x-matroska")], bytes).into_response()
        }
        let app = Router::new().route("/s.mkv", get(serve_mkv)).with_state(mkv.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let client = reqwest::Client::new();
        let base = start(client.clone(), Some("ffmpeg".into())).await.unwrap();

        // Start the HLS session.
        let enc: String = url::form_urlencoded::byte_serialize(format!("{up}/s.mkv").as_bytes()).collect();
        let res = client.get(format!("{base}/hlsstart?u={enc}&mode=audio&start=0")).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let id = res.text().await.unwrap();
        assert!(!id.is_empty());

        // Poll the playlist until ffmpeg has written it and a segment.
        let playlist_url = format!("{base}/hls/{id}/index.m3u8");
        let mut playlist = String::new();
        for _ in 0..60 {
            if let Ok(r) = client.get(&playlist_url).send().await {
                if r.status() == StatusCode::OK {
                    let t = r.text().await.unwrap();
                    if t.contains(".m4s") {
                        playlist = t;
                        break;
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        assert!(playlist.contains("#EXTM3U"), "no playlist: {playlist:?}");
        assert!(playlist.contains(".m4s"), "no segments listed: {playlist}");

        // The first segment must be fetchable and non-trivial.
        let seg_name = playlist.lines().find(|l| l.ends_with(".m4s")).unwrap();
        let seg = client.get(format!("{base}/hls/{id}/{seg_name}")).send().await.unwrap();
        assert_eq!(seg.status(), StatusCode::OK);
        assert!(seg.bytes().await.unwrap().len() > 1000, "segment too small");

        // So must the fMP4 header: without it no segment can be decoded.
        let init = client.get(format!("{base}/hls/{id}/init.mp4")).send().await.unwrap();
        assert_eq!(init.status(), StatusCode::OK, "init.mp4 not in the session dir");

        // Path traversal is rejected.
        let bad = client.get(format!("{base}/hls/{id}/..%2f..%2fetc")).send().await.unwrap();
        assert_ne!(bad.status(), StatusCode::OK);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A two-language file: both tracks are listed without converting it, and
    /// picking the AC3 dub gives that track, as AAC the webviews can play.
    #[tokio::test]
    async fn lists_and_switches_audio_languages() {
        let _turn = CONVERTING.lock().unwrap_or_else(|e| e.into_inner());
        if which("ffmpeg").is_none() || which("ffprobe").is_none() {
            eprintln!("skipping: ffmpeg/ffprobe not found");
            return;
        }
        let dir = std::env::temp_dir().join(format!("tuner-dub-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("d.mkv");
        let ok = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error",
                   "-f", "lavfi", "-i", "testsrc=duration=4:size=320x180:rate=25",
                   "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                   "-f", "lavfi", "-i", "sine=frequency=880:duration=4",
                   "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast",
                   "-c:a:0", "aac", "-c:a:1", "ac3", "-metadata:s:a:0", "language=jpn",
                   "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=English Dub", "-y"])
            .arg(&src)
            .status().unwrap().success();
        assert!(ok, "failed to make test video");
        let bytes = std::fs::read(&src).unwrap();
        let app = Router::new().route("/d.mkv", get(move || async move { bytes }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let client = reqwest::Client::new();
        let base = start(client.clone(), Some("ffmpeg".into())).await.unwrap();
        let enc: String = url::form_urlencoded::byte_serialize(format!("{up}/d.mkv").as_bytes()).collect();
        let json = |t: String| serde_json::from_str::<serde_json::Value>(&t).unwrap();

        let j = json(client.get(format!("{base}/tracks?u={enc}")).send().await.unwrap().text().await.unwrap());
        assert_eq!(j["audio"].as_array().unwrap().len(), 2, "{j}");
        assert_eq!(j["audio"][0]["lang"], "jpn");
        assert_eq!(j["audio"][1]["title"], "English Dub");

        let res = client.get(format!("{base}/hlsstart?u={enc}&mode=audio&start=0&audio=1")).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let id = res.text().await.unwrap();
        let j = json(client.get(format!("{base}/probe")).send().await.unwrap().text().await.unwrap());
        assert_eq!(j["audio"][0]["on"], false, "{j}");
        assert_eq!(j["audio"][1]["on"], true, "{j}");
        let init = std::env::temp_dir().join(format!("tuner-hls-{id}")).join("init.mp4");
        let out = std::process::Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name:stream_tags=language", "-of", "csv=p=0"])
            .arg(&init)
            .output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "aac,eng");

        let missing = client.get(format!("{base}/tracks?u={enc}x")).send().await.unwrap();
        assert_eq!(missing.status(), StatusCode::BAD_GATEWAY);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Builds an MKV with video, audio and a text subtitle, then checks the
    /// transcode muxes that subtitle to a WebVTT sidecar. Skips without ffmpeg.
    #[tokio::test]
    async fn muxes_subtitle_to_webvtt() {
        let _turn = CONVERTING.lock().unwrap_or_else(|e| e.into_inner());
        if which("ffmpeg").is_none() {
            eprintln!("skipping: ffmpeg not found");
            return;
        }
        let dir = std::env::temp_dir().join(format!("tuner-sub-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let srt = dir.join("s.srt");
        std::fs::write(&srt, "1\n00:00:00,500 --> 00:00:03,000\nHello there\n\n2\n00:00:03,500 --> 00:00:05,500\nGeneral Kenobi\n").unwrap();
        let mkv = dir.join("s.mkv");
        let ok = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error",
                   "-f", "lavfi", "-i", "testsrc=duration=6:size=320x180:rate=25",
                   "-f", "lavfi", "-i", "sine=frequency=440:duration=6"])
            .arg("-i").arg(&srt)
            .args(["-map", "0:v", "-map", "1:a", "-map", "2:s",
                   "-c:v", "libx264", "-c:a", "aac", "-c:s", "srt", "-t", "6", "-y"])
            .arg(&mkv)
            .status().unwrap().success();
        assert!(ok, "failed to make test mkv with subtitle");

        // Range-capable server: muxing a matroska subtitle makes ffmpeg seek, so
        // the source must answer Range requests (as real providers and the relay
        // do). A whole-file-only server would stall the subtitle extraction.
        async fn serve_mkv(State(p): State<std::path::PathBuf>, headers: HeaderMap) -> Response {
            let bytes = tokio::fs::read(&p).await.unwrap();
            let len = bytes.len();
            if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                if let Some(start) = r.strip_prefix("bytes=").and_then(|s| s.split('-').next()).and_then(|s| s.parse::<usize>().ok()) {
                    let start = start.min(len);
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, "video/x-matroska")
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_RANGE, format!("bytes {start}-{}/{len}", len - 1))
                        .body(Body::from(bytes[start..].to_vec()))
                        .unwrap();
                }
            }
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "video/x-matroska")
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, len)
                .body(Body::from(bytes))
                .unwrap()
        }
        let app = Router::new().route("/s.mkv", get(serve_mkv)).with_state(mkv.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let client = reqwest::Client::new();
        let base = start(client.clone(), Some("ffmpeg".into())).await.unwrap();
        let enc: String = url::form_urlencoded::byte_serialize(format!("{up}/s.mkv").as_bytes()).collect();
        let res = client.get(format!("{base}/hlsstart?u={enc}&mode=audio&start=0&sub=0")).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let id = res.text().await.unwrap();

        // The subtitle sidecar should appear and be real WebVTT with our cue text.
        let mut vtt = String::new();
        for _ in 0..60 {
            if let Ok(r) = client.get(format!("{base}/hls/{id}/sub.vtt")).send().await {
                if r.status() == StatusCode::OK {
                    let t = r.text().await.unwrap();
                    if t.contains("Kenobi") {
                        vtt = t;
                        break;
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        assert!(vtt.starts_with("WEBVTT"), "not webvtt: {vtt:?}");
        assert!(vtt.contains("Hello there"), "missing cue: {vtt}");

        // /probe lists the audio and subtitle tracks from the ffmpeg log.
        let p = client.get(format!("{base}/probe")).send().await.unwrap();
        let j: serde_json::Value = serde_json::from_str(&p.text().await.unwrap()).unwrap();
        assert!(j["audio"].as_array().unwrap().len() >= 1, "probe audio: {j}");
        assert_eq!(j["subs"][0]["text"], true, "probe subs: {j}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Asks for a lower resolution from a 10-bit widescreen file and checks what
    /// comes out: fits the 16:9 frame, keeps its shape, 8-bit so it's playable.
    #[tokio::test]
    async fn converts_to_a_lower_resolution() {
        let _turn = CONVERTING.lock().unwrap_or_else(|e| e.into_inner());
        if which("ffmpeg").is_none() || which("ffprobe").is_none() {
            eprintln!("skipping: ffmpeg/ffprobe not found");
            return;
        }
        let dir = std::env::temp_dir().join(format!("tuner-res-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("r.mp4");
        let ok = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=1280x534:rate=25",
                   "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le", "-movflags", "+faststart", "-y"])
            .arg(&src)
            .status().unwrap().success();
        assert!(ok, "failed to make test video");
        let bytes = std::fs::read(&src).unwrap();
        let app = Router::new().route("/r.mp4", get(move || async move { bytes }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let client = reqwest::Client::new();
        let base = start(client.clone(), Some("ffmpeg".into())).await.unwrap();
        let enc: String = url::form_urlencoded::byte_serialize(format!("{up}/r.mp4").as_bytes()).collect();
        // 480p shrinks it; 1080p is above the source, so the size stays put.
        for (height, want) in [(480, "h264,852,356,yuv420p"), (1080, "h264,1280,534,yuv420p")] {
            let res = client.get(format!("{base}/hlsstart?u={enc}&mode=full&start=0&height={height}")).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let id = res.text().await.unwrap();
            // The init file alone doesn't carry the pixel format; add the first segment.
            let session = std::env::temp_dir().join(format!("tuner-hls-{id}"));
            let mut clip = std::fs::read(session.join("init.mp4")).unwrap();
            clip.extend(std::fs::read(session.join("s00000.m4s")).unwrap());
            let sample = dir.join("out.mp4");
            std::fs::write(&sample, clip).unwrap();
            let out = std::process::Command::new("ffprobe")
                .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,pix_fmt", "-of", "csv=p=0"])
                .arg(&sample)
                .output().unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), want);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn which(bin: &str) -> Option<()> {
        std::process::Command::new(bin)
            .arg("-version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .ok()
            .filter(|s| s.success())
            .map(|_| ())
    }
}
