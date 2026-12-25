mod native_player;
mod proxy;
mod store;

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, State};

#[derive(Clone)]
struct Account {
    id: String,
    name: String,
    server: String,
    username: String,
    password: String,
}

struct AppState {
    http: reqwest::Client,
    proxy_base: String,
    /// Signed-in sources; index 0 is the primary account.
    accounts: Mutex<Vec<Account>>,
    has_ffmpeg: bool,
    /// Human-readable report of the ffmpeg search, for diagnostics.
    ffmpeg_report: String,
}

/// Finds an ffmpeg binary: an explicit override, then one bundled as a resource
/// next to the app, then whatever is on PATH. Returns the path it will use (if
/// any) plus a report of every candidate tried, for diagnostics.
fn resolve_ffmpeg(app: &tauri::App) -> (Option<String>, String) {
    let exe = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(p) = std::env::var("TUNER_FFMPEG") {
        candidates.push(p.into());
    }
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join("resources").join("ffmpeg").join(exe));
        candidates.push(dir.join("ffmpeg").join(exe));
        candidates.push(dir.join(exe));
    }
    candidates.push(exe.into()); // PATH

    let mut report = String::new();
    let mut found = None;
    for c in &candidates {
        let exists = c.is_absolute() && c.exists();
        let mut cmd = std::process::Command::new(c);
        proxy::no_console(&mut cmd);
        let runs = cmd
            .arg("-version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        report.push_str(&format!(
            "{} exists={} runs={}\n",
            c.display(),
            if c.is_absolute() { exists.to_string() } else { "(PATH)".into() },
            runs
        ));
        if runs && found.is_none() {
            found = Some(c.to_string_lossy().into_owned());
        }
    }
    (found, report)
}

#[derive(Serialize)]
struct LoginResult {
    id: String,
    name: String,
    server: String,
    username: String,
    /// Raw `user_info` + `server_info` from the provider.
    info: Value,
}

#[derive(Serialize)]
struct SourceInfo {
    id: String,
    name: String,
    server: String,
    username: String,
}

/// Accepts "host:port", "http://host:port/" or a full player_api.php URL.
fn normalize_server(input: &str) -> Result<String, String> {
    let mut s = input.trim().to_string();
    if s.is_empty() {
        return Err("Enter the server URL".into());
    }
    if !s.starts_with("http://") && !s.starts_with("https://") {
        s = format!("http://{s}");
    }
    let mut url = reqwest::Url::parse(&s).map_err(|_| "That server URL isn't valid".to_string())?;
    url.set_query(None);
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').trim_end_matches("player_api.php").trim_end_matches('/').to_string();
    url.set_path(&path);
    Ok(url.as_str().trim_end_matches('/').to_string())
}

async fn api_call(
    http: &reqwest::Client,
    acc: &Account,
    action: Option<&str>,
    params: &HashMap<String, String>,
) -> Result<Value, String> {
    let mut query: Vec<(&str, &str)> = vec![("username", &acc.username), ("password", &acc.password)];
    if let Some(a) = action {
        query.push(("action", a));
    }
    for (k, v) in params {
        query.push((k, v));
    }
    let resp = http
        .get(format!("{}/player_api.php", acc.server))
        .query(&query)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| format!("Couldn't reach the server: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("Server returned {status}"));
    }
    // Some servers send JSON with a text/html content type, so parse by hand.
    serde_json::from_str(&text).map_err(|_| "The server sent a response that isn't valid JSON".to_string())
}

/// The account for a given source id, or the primary when `source` is None.
fn find(state: &State<'_, AppState>, source: Option<&str>) -> Result<Account, String> {
    let list = state.accounts.lock().unwrap();
    match source {
        Some(id) => list.iter().find(|a| a.id == id).cloned().ok_or_else(|| "Unknown source".to_string()),
        None => list.first().cloned().ok_or_else(|| "Not signed in".to_string()),
    }
}

/// Verifies an Xtream account is valid and active (returns its `user_info`).
async fn verify(http: &reqwest::Client, acc: &Account) -> Result<Value, String> {
    let info = api_call(http, acc, None, &HashMap::new()).await?;
    let auth = &info["user_info"]["auth"];
    let ok = auth == 1 || auth == "1" || auth == true;
    if !ok {
        return Err("Wrong username or password".into());
    }
    let status = info["user_info"]["status"].as_str().unwrap_or("Active");
    if !status.eq_ignore_ascii_case("active") {
        return Err(format!("Account status: {status}"));
    }
    Ok(info)
}

fn host_name(server: &str) -> String {
    server.trim_start_matches("https://").trim_start_matches("http://").split(':').next().unwrap_or(server).to_string()
}

fn persist(app: &tauri::AppHandle, state: &State<'_, AppState>) {
    if let Ok(dir) = app.path().app_config_dir() {
        let list = state.accounts.lock().unwrap();
        let saved: Vec<(store::SavedSource, String)> = list
            .iter()
            .map(|a| (store::SavedSource { id: a.id.clone(), name: a.name.clone(), server: a.server.clone(), username: a.username.clone() }, a.password.clone()))
            .collect();
        if let Err(e) = store::save(&dir, &saved) {
            eprintln!("{e}");
        }
    }
}

#[tauri::command]
fn proxy_base(state: State<'_, AppState>) -> String {
    state.proxy_base.clone()
}

/// Whether in-app transcoding is available (ffmpeg was found at startup).
#[tauri::command]
fn transcode_ready(state: State<'_, AppState>) -> bool {
    state.has_ffmpeg
}

/// Last few lines of ffmpeg's stderr, for diagnosing a failed transcode.
#[tauri::command]
fn ffmpeg_log() -> String {
    std::fs::read_to_string(std::env::temp_dir().join("tuner-ffmpeg.log"))
        .map(|s| {
            let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
            lines.iter().rev().take(4).rev().cloned().collect::<Vec<_>>().join("\n")
        })
        .unwrap_or_default()
}

/// Full diagnostic: whether ffmpeg was found, the paths tried, and its last log.
#[tauri::command]
fn diagnostics(state: State<'_, AppState>) -> String {
    let mut out = format!(
        "ffmpeg found: {}\n--- paths tried ---\n{}",
        state.has_ffmpeg, state.ffmpeg_report
    );
    let log = ffmpeg_log();
    if !log.is_empty() {
        out.push_str(&format!("--- ffmpeg log ---\n{log}"));
    }
    out
}

/// Primary sign-in. Replaces any existing sources with this one account.
#[tauri::command]
async fn login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    server: String,
    username: String,
    password: String,
    remember: bool,
) -> Result<LoginResult, String> {
    let server = normalize_server(&server)?;
    let acc = Account {
        id: "primary".into(),
        name: host_name(&server),
        server,
        username: username.trim().to_string(),
        password,
    };
    let info = verify(&state.http, &acc).await?;
    *state.accounts.lock().unwrap() = vec![acc.clone()];
    if remember {
        persist(&app, &state);
    } else if let Ok(dir) = app.path().app_config_dir() {
        store::clear(&dir);
    }
    Ok(LoginResult { id: acc.id, name: acc.name, server: acc.server, username: acc.username, info })
}

/// Adds another source (kept alongside the primary).
#[tauri::command]
async fn add_source(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    name: String,
    server: String,
    username: String,
    password: String,
) -> Result<SourceInfo, String> {
    let server = normalize_server(&server)?;
    let nm = {
        let n = name.trim();
        if n.is_empty() { host_name(&server) } else { n.to_string() }
    };
    let acc = Account {
        id: uuid::Uuid::new_v4().simple().to_string(),
        name: nm,
        server,
        username: username.trim().to_string(),
        password,
    };
    verify(&state.http, &acc).await?;
    state.accounts.lock().unwrap().push(acc.clone());
    persist(&app, &state);
    Ok(SourceInfo { id: acc.id, name: acc.name, server: acc.server, username: acc.username })
}

#[tauri::command]
fn remove_source(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    if id == "primary" {
        return Err("Can't remove the primary source; sign out instead.".into());
    }
    state.accounts.lock().unwrap().retain(|a| a.id != id);
    persist(&app, &state);
    Ok(())
}

#[tauri::command]
fn list_sources(state: State<'_, AppState>) -> Vec<SourceInfo> {
    state
        .accounts
        .lock()
        .unwrap()
        .iter()
        .map(|a| SourceInfo { id: a.id.clone(), name: a.name.clone(), server: a.server.clone(), username: a.username.clone() })
        .collect()
}

/// Restores the saved sources. Returns the primary's login result (and loads the
/// extra sources into state so they're usable immediately).
#[tauri::command]
async fn restore_session(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<LoginResult>, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let saved = store::load(&dir);
    if saved.is_empty() {
        return Ok(None);
    }
    let accounts: Vec<Account> = saved
        .iter()
        .map(|(s, pw)| Account { id: s.id.clone(), name: s.name.clone(), server: s.server.clone(), username: s.username.clone(), password: pw.clone() })
        .collect();
    let primary = accounts[0].clone();
    *state.accounts.lock().unwrap() = accounts;
    // Verify the primary; extras are validated lazily when first used.
    match verify(&state.http, &primary).await {
        Ok(info) => Ok(Some(LoginResult { id: primary.id, name: primary.name, server: primary.server, username: primary.username, info })),
        Err(e) => Err(e),
    }
}

#[tauri::command]
fn saved_login(app: tauri::AppHandle) -> Option<(String, String)> {
    let dir = app.path().app_config_dir().ok()?;
    store::load(&dir).into_iter().next().map(|(s, _)| (s.server, s.username))
}

#[tauri::command]
fn logout(app: tauri::AppHandle, state: State<'_, AppState>) {
    state.accounts.lock().unwrap().clear();
    if let Ok(dir) = app.path().app_config_dir() {
        store::clear(&dir);
    }
}

/// Generic Xtream Codes API call against one source (the primary when `source` is None).
#[tauri::command]
async fn xtream(
    state: State<'_, AppState>,
    action: String,
    params: Option<HashMap<String, String>>,
    source: Option<String>,
) -> Result<Value, String> {
    let acc = find(&state, source.as_deref())?;
    api_call(&state.http, &acc, Some(&action), &params.unwrap_or_default()).await
}

/// Builds the provider's stream URL. kind = "live" | "movie" | "series".
#[tauri::command]
fn stream_url(state: State<'_, AppState>, kind: String, id: String, ext: String, source: Option<String>) -> Result<String, String> {
    let acc = find(&state, source.as_deref())?;
    let path = match kind.as_str() {
        "live" => "live",
        "movie" => "movie",
        "series" => "series",
        _ => return Err("unknown stream kind".into()),
    };
    let enc = |s: &str| -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect() };
    let ext = ext.trim_start_matches('.');
    Ok(format!(
        "{}/{path}/{}/{}/{}.{ext}",
        acc.server,
        enc(&acc.username),
        enc(&acc.password),
        enc(&id)
    ))
}

/// Opens a stream in VLC (or IINA / mpv) for formats the built-in player can't handle.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    use std::process::Command;

    #[cfg(target_os = "macos")]
    {
        for app in ["VLC", "IINA"] {
            if Command::new("open").args(["-a", app, &url]).status().map(|s| s.success()).unwrap_or(false) {
                return Ok(());
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let mut candidates = vec![];
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(pf) = std::env::var(var) {
                candidates.push(format!("{pf}\\VideoLAN\\VLC\\vlc.exe"));
            }
        }
        for exe in candidates {
            if std::path::Path::new(&exe).exists() && Command::new(&exe).arg(&url).spawn().is_ok() {
                return Ok(());
            }
        }
    }

    for exe in ["vlc", "mpv"] {
        if Command::new(exe).arg(&url).spawn().is_ok() {
            return Ok(());
        }
    }
    Err("Couldn't find VLC. Install it from videolan.org and try again.".into())
}

/// Opens a URL in the user's default web browser.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("bad url".into());
    }
    use std::process::Command;
    #[cfg(target_os = "macos")]
    let ok = Command::new("open").arg(&url).spawn().is_ok();
    #[cfg(target_os = "windows")]
    let ok = Command::new("cmd").args(["/C", "start", "", &url]).spawn().is_ok();
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let ok = Command::new("xdg-open").arg(&url).spawn().is_ok();
    if ok { Ok(()) } else { Err("couldn't open browser".into()) }
}

// ---------- Native player (libmpv, macOS) ----------

/// Where the bundled libmpv lives: `Contents/Resources/lib` in the app bundle,
/// or `src-tauri/lib` in a dev build.
fn mpv_lib_dirs(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        dirs.push(dir.join("lib"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            dirs.push(d.join("../Resources/lib"));
            dirs.push(d.join("lib"));
        }
    }
    dirs.push(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("lib"));
    dirs
}

/// Starts native playback of `url`, rendered inside this window behind the
/// webview. Playback state arrives as `native-mpv` events ({name, data}).
#[tauri::command]
async fn native_mpv_play(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    url: String,
    start: f64,
    volume: f64,
    speed: f64,
) -> Result<(), String> {
    let emit_app = app.clone();
    native_player::init(
        mpv_lib_dirs(&app),
        Box::new(move |name, data| {
            let _ = emit_app.emit("native-mpv", serde_json::json!({ "name": name, "data": data }));
        }),
    )?;
    #[cfg(target_os = "macos")]
    {
        let ns_window = window.ns_window().map_err(|e| e.to_string())? as usize;
        app.run_on_main_thread(move || native_player::attach_view(ns_window)).map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    native_player::play(&url, start, volume, speed)
}

#[tauri::command]
async fn native_mpv_stop(app: tauri::AppHandle) {
    native_player::stop();
    let _ = app.run_on_main_thread(native_player::hide_view);
}

#[tauri::command]
async fn native_mpv_set(name: String, value: String) -> Result<(), String> {
    native_player::set_property(&name, &value)
}

#[tauri::command]
async fn native_mpv_command(args: Vec<String>) -> Result<(), String> {
    native_player::command(&args)
}

#[tauri::command]
async fn native_mpv_tracks() -> Vec<native_player::TrackInfo> {
    native_player::tracks()
}

/// Toggles real window fullscreen and returns the new state. Used instead of
/// HTML element fullscreen while the native player is up: WebKit's element
/// fullscreen moves the webview into its own window, leaving the video behind.
#[tauri::command]
fn toggle_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let fs = window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(!fs).map_err(|e| e.to_string())?;
    Ok(!fs)
}

#[tauri::command]
fn window_is_fullscreen(window: tauri::WebviewWindow) -> bool {
    window.is_fullscreen().unwrap_or(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let http = reqwest::Client::builder()
                // Many IPTV servers reject unknown clients; present as a common player.
                .user_agent("VLC/3.0.21 LibVLC/3.0.21")
                .connect_timeout(Duration::from_secs(15))
                .build()?;
            let (ffmpeg, ffmpeg_report) = resolve_ffmpeg(app);
            let has_ffmpeg = ffmpeg.is_some();
            let proxy_base = tauri::async_runtime::block_on(proxy::start(http.clone(), ffmpeg))?;
            app.manage(AppState { http, proxy_base, accounts: Mutex::new(Vec::new()), has_ffmpeg, ffmpeg_report });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            proxy_base,
            transcode_ready,
            ffmpeg_log,
            diagnostics,
            login,
            add_source,
            remove_source,
            list_sources,
            restore_session,
            saved_login,
            logout,
            xtream,
            stream_url,
            open_external,
            open_url,
            native_mpv_play,
            native_mpv_stop,
            native_mpv_set,
            native_mpv_command,
            native_mpv_tracks,
            toggle_window_fullscreen,
            window_is_fullscreen
        ])
        .run(tauri::generate_context!())
        .expect("error while running app");
}

#[cfg(test)]
mod tests {
    use super::normalize_server;

    #[test]
    fn normalizes_server_urls() {
        assert_eq!(normalize_server("host.tv:8080").unwrap(), "http://host.tv:8080");
        assert_eq!(normalize_server(" http://host.tv:8080/ ").unwrap(), "http://host.tv:8080");
        assert_eq!(
            normalize_server("https://host.tv/player_api.php?username=a&password=b").unwrap(),
            "https://host.tv"
        );
        assert_eq!(normalize_server("http://host.tv/sub/").unwrap(), "http://host.tv/sub");
        assert!(normalize_server("").is_err());
    }
}
