//! Native (libmpv) video player that renders *inside* the Tuner window on macOS.
//!
//! mpv can't embed into a foreign NSView through `--wid` on macOS (its Cocoa
//! backends always open their own window, which is why the beta player used to
//! pop up a separate "mpv" window). Instead this module drives libmpv through
//! its render API: mpv decodes (VideoToolbox hardware decode where possible)
//! and draws each frame into an OpenGL layer that we own. That layer lives in an
//! NSView inserted into the app window *behind* the transparent WKWebView, so
//! the HTML player chrome floats over the picture.
//!
//! libmpv itself is loaded at runtime from the copy bundled in
//! `Contents/Resources/lib` (see `preload_mpv_libs` in lib.rs). If it isn't
//! there, every entry point returns an error and the UI falls back to the
//! ffmpeg transcode path.
//!
//! The module is UI-framework agnostic: lib.rs wires its functions to Tauri
//! commands and passes an emitter for playback events.

use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Clone, Debug)]
pub struct TrackInfo {
    /// mpv's track id (what `aid` / `sid` take).
    pub id: i64,
    /// "audio" | "sub" | "video"
    pub kind: String,
    pub lang: String,
    pub codec: String,
    pub title: String,
    pub selected: bool,
    /// Video tracks: the original picture size (0 otherwise).
    pub w: i64,
    pub h: i64,
}

pub type Emitter = Box<dyn Fn(&str, Value) + Send + Sync + 'static>;

#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(not(target_os = "macos"))]
mod stub {
    use super::*;
    const MSG: &str = "The native player is only available on macOS";
    pub fn init(_lib_dirs: Vec<std::path::PathBuf>, _emit: Emitter) -> Result<(), String> {
        Err(MSG.into())
    }
    #[allow(dead_code)]
    pub fn attach_view(_ns_window: usize) {}
    pub fn hide_view() {}
    pub fn play(_url: &str, _start: f64, _volume: f64, _speed: f64) -> Result<(), String> {
        Err(MSG.into())
    }
    pub fn stop() {}
    pub fn set_property(_name: &str, _value: &str) -> Result<(), String> {
        Err(MSG.into())
    }
    pub fn command(_args: &[String]) -> Result<(), String> {
        Err(MSG.into())
    }
    pub fn tracks() -> Vec<TrackInfo> {
        Vec::new()
    }
}
#[cfg(not(target_os = "macos"))]
pub use stub::*;

#[cfg(target_os = "macos")]
#[allow(non_upper_case_globals, non_snake_case, deprecated, clippy::missing_safety_doc)]
mod mac {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::path::PathBuf;
    use std::ptr::{self, NonNull};
    use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;

    use objc2::rc::Retained;
    use objc2::runtime::Bool;
    use objc2::{define_class, msg_send, ClassType, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSAutoresizingMaskOptions, NSView, NSWindow, NSWindowOrderingMode};
    use objc2_core_video::CVTimeStamp;
    use objc2_open_gl::{
        CGLChoosePixelFormat, CGLContextObj, CGLPixelFormatAttribute, CGLPixelFormatObj, CGLSetCurrentContext,
    };
    use objc2_quartz_core::{CALayer, CAOpenGLLayer};

    // ---------------------------------------------------------------- libmpv FFI

    const MPV_FORMAT_STRING: c_int = 1;
    const MPV_FORMAT_FLAG: c_int = 3;
    const MPV_FORMAT_INT64: c_int = 4;
    const MPV_FORMAT_DOUBLE: c_int = 5;

    const MPV_EVENT_NONE: c_int = 0;
    const MPV_EVENT_SHUTDOWN: c_int = 1;
    const MPV_EVENT_END_FILE: c_int = 7;
    const MPV_EVENT_FILE_LOADED: c_int = 8;
    const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

    const MPV_END_FILE_REASON_ERROR: c_int = 4;

    const MPV_RENDER_PARAM_INVALID: c_int = 0;
    const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
    const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
    const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
    const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;
    const MPV_RENDER_UPDATE_FRAME: u64 = 1;

    #[repr(C)]
    struct MpvEvent {
        event_id: c_int,
        error: c_int,
        reply_userdata: u64,
        data: *mut c_void,
    }
    #[repr(C)]
    struct MpvEventProperty {
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    }
    #[repr(C)]
    struct MpvEventEndFile {
        reason: c_int,
        error: c_int,
    }
    #[repr(C)]
    struct MpvRenderParam {
        type_: c_int,
        data: *mut c_void,
    }
    #[repr(C)]
    struct MpvOpenGlInitParams {
        get_proc_address: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
        get_proc_address_ctx: *mut c_void,
    }
    #[repr(C)]
    struct MpvOpenGlFbo {
        fbo: c_int,
        w: c_int,
        h: c_int,
        internal_format: c_int,
    }

    type Handle = *mut c_void;
    type RenderCtx = *mut c_void;

    struct Api {
        create: unsafe extern "C" fn() -> Handle,
        initialize: unsafe extern "C" fn(Handle) -> c_int,
        set_option_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
        set_property_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
        get_property: unsafe extern "C" fn(Handle, *const c_char, c_int, *mut c_void) -> c_int,
        command: unsafe extern "C" fn(Handle, *mut *const c_char) -> c_int,
        observe_property: unsafe extern "C" fn(Handle, u64, *const c_char, c_int) -> c_int,
        wait_event: unsafe extern "C" fn(Handle, f64) -> *mut MpvEvent,
        error_string: unsafe extern "C" fn(c_int) -> *const c_char,
        free: unsafe extern "C" fn(*mut c_void),
        render_context_create: unsafe extern "C" fn(*mut RenderCtx, Handle, *mut MpvRenderParam) -> c_int,
        render_context_set_update_callback:
            unsafe extern "C" fn(RenderCtx, Option<unsafe extern "C" fn(*mut c_void)>, *mut c_void),
        render_context_update: unsafe extern "C" fn(RenderCtx) -> u64,
        render_context_render: unsafe extern "C" fn(RenderCtx, *mut MpvRenderParam) -> c_int,
        render_context_report_swap: unsafe extern "C" fn(RenderCtx),
    }

    struct Player {
        api: Api,
        handle: usize,
        emit: Emitter,
    }

    static PLAYER: OnceLock<Player> = OnceLock::new();
    static INIT_LOCK: Mutex<()> = Mutex::new(());

    // Render state shared with the layer (Core Animation calls into it on its
    // own thread, so plain atomics rather than anything main-thread bound).
    static RENDER_CTX: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());
    static RENDER_FAILED: AtomicBool = AtomicBool::new(false);
    static NEEDS_UPDATE: AtomicBool = AtomicBool::new(false);
    static FORCE_DRAW: AtomicBool = AtomicBool::new(true);
    static LAST_SIZE: AtomicU64 = AtomicU64::new(0);
    static OPENGL: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

    unsafe fn sym<T>(lib: *mut c_void, name: &str) -> Result<T, String> {
        let c = CString::new(name).unwrap();
        let p = libc::dlsym(lib, c.as_ptr());
        if p.is_null() {
            return Err(format!("libmpv is missing {name}"));
        }
        Ok(std::mem::transmute_copy(&p))
    }

    fn open_libmpv(dirs: &[PathBuf]) -> Result<*mut c_void, String> {
        let mut candidates: Vec<String> = Vec::new();
        for d in dirs {
            candidates.push(d.join("libmpv.dylib").to_string_lossy().into_owned());
            candidates.push(d.join("libmpv.2.dylib").to_string_lossy().into_owned());
        }
        // Dev builds: a Homebrew install.
        for p in ["/opt/homebrew/lib/libmpv.dylib", "/usr/local/lib/libmpv.dylib", "libmpv.dylib", "libmpv.2.dylib"] {
            candidates.push(p.to_string());
        }
        let mut last = String::from("libmpv not found");
        for c in candidates {
            if c.starts_with('/') && !std::path::Path::new(&c).exists() {
                continue;
            }
            let cs = CString::new(c.clone()).unwrap();
            let h = unsafe { libc::dlopen(cs.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
            if !h.is_null() {
                eprintln!("[native-mpv] using {c}");
                return Ok(h);
            }
            let e = unsafe { libc::dlerror() };
            if !e.is_null() {
                last = unsafe { CStr::from_ptr(e) }.to_string_lossy().into_owned();
            }
        }
        Err(last)
    }

    fn load_api(lib: *mut c_void) -> Result<Api, String> {
        unsafe {
            Ok(Api {
                create: sym(lib, "mpv_create")?,
                initialize: sym(lib, "mpv_initialize")?,
                set_option_string: sym(lib, "mpv_set_option_string")?,
                set_property_string: sym(lib, "mpv_set_property_string")?,
                get_property: sym(lib, "mpv_get_property")?,
                command: sym(lib, "mpv_command")?,
                observe_property: sym(lib, "mpv_observe_property")?,
                wait_event: sym(lib, "mpv_wait_event")?,
                error_string: sym(lib, "mpv_error_string")?,
                free: sym(lib, "mpv_free")?,
                render_context_create: sym(lib, "mpv_render_context_create")?,
                render_context_set_update_callback: sym(lib, "mpv_render_context_set_update_callback")?,
                render_context_update: sym(lib, "mpv_render_context_update")?,
                render_context_render: sym(lib, "mpv_render_context_render")?,
                render_context_report_swap: sym(lib, "mpv_render_context_report_swap")?,
            })
        }
    }

    fn player() -> Result<&'static Player, String> {
        PLAYER.get().ok_or_else(|| "native player not started".to_string())
    }

    fn cstr(s: &str) -> CString {
        CString::new(s.replace('\0', "")).unwrap()
    }

    fn err_str(api: &Api, code: c_int) -> String {
        unsafe { CStr::from_ptr((api.error_string)(code)) }.to_string_lossy().into_owned()
    }

    /// Loads libmpv and creates the (single, app-lifetime) mpv instance.
    /// Idempotent; safe to call before every play.
    pub fn init(lib_dirs: Vec<PathBuf>, emit: Emitter) -> Result<(), String> {
        let _g = INIT_LOCK.lock().unwrap();
        if PLAYER.get().is_some() {
            return Ok(());
        }
        let lib = open_libmpv(&lib_dirs)?;
        let api = load_api(lib)?;
        unsafe {
            let h = (api.create)();
            if h.is_null() {
                return Err("mpv_create failed".into());
            }
            let opt = |k: &str, v: &str| {
                let (k, v) = (cstr(k), cstr(v));
                (api.set_option_string)(h, k.as_ptr(), v.as_ptr());
            };
            // Render through our own OpenGL layer, never an mpv-owned window.
            opt("vo", "libmpv");
            opt("hwdec", "auto-safe"); // VideoToolbox for HEVC / H.264
            opt("keep-open", "yes"); // stay on the last frame at EOF (eof-reached fires)
            opt("idle", "yes");
            opt("cache", "yes");
            opt("config", "no");
            opt("terminal", "no");
            opt("input-default-bindings", "no");
            opt("input-vo-keyboard", "no");
            opt("osc", "no");
            opt("audio-client-name", "Tuner");
            opt("msg-level", "all=warn");
            let rc = (api.initialize)(h);
            if rc < 0 {
                return Err(format!("mpv_initialize failed: {}", err_str(&api, rc)));
            }
            for (id, name, fmt) in [
                (1u64, "pause", MPV_FORMAT_FLAG),
                (2, "time-pos", MPV_FORMAT_DOUBLE),
                (3, "duration", MPV_FORMAT_DOUBLE),
                (4, "eof-reached", MPV_FORMAT_FLAG),
                (5, "paused-for-cache", MPV_FORMAT_FLAG),
            ] {
                let n = cstr(name);
                (api.observe_property)(h, id, n.as_ptr(), fmt);
            }
            let _ = PLAYER.set(Player { api, handle: h as usize, emit });
        }
        std::thread::Builder::new()
            .name("mpv-events".into())
            .spawn(event_loop)
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn event_loop() {
        let Ok(p) = player() else { return };
        let h = p.handle as Handle;
        let mut last_time_emit = Instant::now();
        let mut last_time = -1.0f64;
        loop {
            let ev = unsafe { &*(p.api.wait_event)(h, -1.0) };
            match ev.event_id {
                MPV_EVENT_NONE => continue,
                MPV_EVENT_SHUTDOWN => break,
                MPV_EVENT_FILE_LOADED => (p.emit)("file-loaded", Value::Null),
                MPV_EVENT_END_FILE => {
                    if !ev.data.is_null() {
                        let ef = unsafe { &*(ev.data as *const MpvEventEndFile) };
                        if ef.reason == MPV_END_FILE_REASON_ERROR {
                            (p.emit)("error", Value::String(err_str(&p.api, ef.error)));
                        }
                    }
                }
                MPV_EVENT_PROPERTY_CHANGE => {
                    if ev.data.is_null() {
                        continue;
                    }
                    let prop = unsafe { &*(ev.data as *const MpvEventProperty) };
                    let name = unsafe { CStr::from_ptr(prop.name) }.to_string_lossy().into_owned();
                    let data = unsafe {
                        match prop.format {
                            MPV_FORMAT_FLAG if !prop.data.is_null() => Value::Bool(*(prop.data as *const c_int) != 0),
                            MPV_FORMAT_DOUBLE if !prop.data.is_null() => {
                                serde_json::Number::from_f64(*(prop.data as *const f64)).map(Value::Number).unwrap_or(Value::Null)
                            }
                            _ => Value::Null,
                        }
                    };
                    if name == "time-pos" {
                        // mpv reports this every frame; ~4 updates/s is plenty for
                        // the seek bar, but always pass seeks (big jumps) through.
                        let t = data.as_f64().unwrap_or(-1.0);
                        if last_time_emit.elapsed().as_millis() < 250 && (t - last_time).abs() < 1.5 {
                            continue;
                        }
                        last_time_emit = Instant::now();
                        last_time = t;
                    }
                    (p.emit)(&name, data);
                }
                _ => {}
            }
        }
    }

    pub fn set_property(name: &str, value: &str) -> Result<(), String> {
        let p = player()?;
        let (n, v) = (cstr(name), cstr(value));
        let rc = unsafe { (p.api.set_property_string)(p.handle as Handle, n.as_ptr(), v.as_ptr()) };
        if rc < 0 {
            return Err(format!("set {name}: {}", err_str(&p.api, rc)));
        }
        Ok(())
    }

    pub fn command(args: &[String]) -> Result<(), String> {
        let p = player()?;
        let owned: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
        let mut ptrs: Vec<*const c_char> = owned.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(ptr::null());
        let rc = unsafe { (p.api.command)(p.handle as Handle, ptrs.as_mut_ptr()) };
        if rc < 0 {
            return Err(format!("{}: {}", args.first().map(String::as_str).unwrap_or(""), err_str(&p.api, rc)));
        }
        Ok(())
    }

    fn get_string(name: &str) -> Option<String> {
        let p = player().ok()?;
        let n = cstr(name);
        let mut out: *mut c_char = ptr::null_mut();
        let rc = unsafe {
            (p.api.get_property)(p.handle as Handle, n.as_ptr(), MPV_FORMAT_STRING, &mut out as *mut _ as *mut c_void)
        };
        if rc < 0 || out.is_null() {
            return None;
        }
        let s = unsafe { CStr::from_ptr(out) }.to_string_lossy().into_owned();
        unsafe { (p.api.free)(out as *mut c_void) };
        Some(s)
    }

    fn get_i64(name: &str) -> Option<i64> {
        let p = player().ok()?;
        let n = cstr(name);
        let mut out: i64 = 0;
        let rc =
            unsafe { (p.api.get_property)(p.handle as Handle, n.as_ptr(), MPV_FORMAT_INT64, &mut out as *mut _ as *mut c_void) };
        (rc >= 0).then_some(out)
    }

    /// The current file's audio / subtitle / video tracks.
    pub fn tracks() -> Vec<TrackInfo> {
        let n = get_i64("track-list/count").unwrap_or(0);
        (0..n)
            .filter_map(|i| {
                let g = |k: &str| get_string(&format!("track-list/{i}/{k}")).unwrap_or_default();
                Some(TrackInfo {
                    id: get_i64(&format!("track-list/{i}/id"))?,
                    kind: g("type"),
                    lang: g("lang"),
                    codec: g("codec"),
                    title: g("title"),
                    selected: g("selected") == "yes",
                    w: get_i64(&format!("track-list/{i}/demux-w")).unwrap_or(0),
                    h: get_i64(&format!("track-list/{i}/demux-h")).unwrap_or(0),
                })
            })
            .collect()
    }

    /// Starts playing `url` (mpv keeps running between titles).
    pub fn play(url: &str, start: f64, volume: f64, speed: f64) -> Result<(), String> {
        player()?;
        // `start` is a global option in mpv; set it for every file (or clear it)
        // rather than passing per-file loadfile options, whose argument layout
        // changed between mpv versions.
        set_property("start", &if start > 0.0 { format!("{}", start.floor()) } else { "none".into() })?;
        set_property("volume", &format!("{}", (volume.clamp(0.0, 1.0) * 100.0).round()))?;
        set_property("speed", &format!("{speed}"))?;
        set_property("mute", "no")?;
        set_property("pause", "no")?;
        // Reset any track choices from the previous title.
        let _ = set_property("aid", "auto");
        let _ = set_property("sid", "auto");
        FORCE_DRAW.store(true, Ordering::SeqCst);
        command(&["loadfile".into(), url.into(), "replace".into()])
    }

    pub fn stop() {
        let _ = command(&["stop".into()]);
    }

    // ------------------------------------------------------------- OpenGL layer

    #[link(name = "OpenGL", kind = "framework")]
    extern "C" {
        fn glGetIntegerv(pname: u32, data: *mut i32);
        fn glClearColor(r: f32, g: f32, b: f32, a: f32);
        fn glClear(mask: u32);
    }
    const GL_DRAW_FRAMEBUFFER_BINDING: u32 = 0x8CA6;
    const GL_VIEWPORT: u32 = 0x0BA2;
    const GL_COLOR_BUFFER_BIT: u32 = 0x4000;

    unsafe extern "C" fn get_proc_address(_ctx: *mut c_void, name: *const c_char) -> *mut c_void {
        let mut lib = OPENGL.load(Ordering::Acquire);
        if lib.is_null() {
            let path = c"/System/Library/Frameworks/OpenGL.framework/OpenGL";
            lib = libc::dlopen(path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            OPENGL.store(lib, Ordering::Release);
        }
        if lib.is_null() {
            return ptr::null_mut();
        }
        libc::dlsym(lib, name)
    }

    unsafe extern "C" fn on_render_update(_: *mut c_void) {
        // Called on an mpv thread; may not call back into mpv. Just flag it —
        // the layer polls once per display refresh.
        NEEDS_UPDATE.store(true, Ordering::Release);
    }

    /// Creates the render context. Must run with the layer's CGL context current.
    unsafe fn create_render_ctx() -> RenderCtx {
        let Ok(p) = player() else { return ptr::null_mut() };
        let mut init = MpvOpenGlInitParams { get_proc_address, get_proc_address_ctx: ptr::null_mut() };
        let api_type = c"opengl";
        let mut params = [
            MpvRenderParam { type_: MPV_RENDER_PARAM_API_TYPE, data: api_type.as_ptr() as *mut c_void },
            MpvRenderParam { type_: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, data: &mut init as *mut _ as *mut c_void },
            MpvRenderParam { type_: MPV_RENDER_PARAM_INVALID, data: ptr::null_mut() },
        ];
        let mut ctx: RenderCtx = ptr::null_mut();
        let rc = (p.api.render_context_create)(&mut ctx, p.handle as Handle, params.as_mut_ptr());
        if rc < 0 || ctx.is_null() {
            eprintln!("[native-mpv] render context failed: {}", err_str(&p.api, rc));
            RENDER_FAILED.store(true, Ordering::SeqCst);
            (p.emit)("error", Value::String(format!("video output failed: {}", err_str(&p.api, rc))));
            return ptr::null_mut();
        }
        (p.api.render_context_set_update_callback)(ctx, Some(on_render_update), ptr::null_mut());
        eprintln!("[native-mpv] render context created");
        ctx
    }

    define_class!(
        // SAFETY: CAOpenGLLayer may be subclassed; we only override documented
        // drawing hooks and keep no ivars.
        #[unsafe(super(CAOpenGLLayer, CALayer))]
        #[name = "TunerMpvLayer"]
        struct MpvLayer;

        impl MpvLayer {
            #[unsafe(method(copyCGLPixelFormatForDisplayMask:))]
            fn copy_pixel_format(&self, mask: u32) -> CGLPixelFormatObj {
                // mpv's GL renderer wants a 3.2 core profile; the CAOpenGLLayer
                // default is the legacy 2.1 one.
                let attrs: [u32; 8] = [
                    99,     // kCGLPFAOpenGLProfile
                    0x3200, // kCGLOGLPVersion_3_2_Core
                    73,     // kCGLPFAAccelerated
                    5,      // kCGLPFADoubleBuffer
                    96,     // kCGLPFAAllowOfflineRenderers
                    101,    // kCGLPFASupportsAutomaticGraphicsSwitching
                    0,
                    0,
                ];
                let mut pf: CGLPixelFormatObj = ptr::null_mut();
                let mut n: i32 = 0;
                unsafe {
                    CGLChoosePixelFormat(
                        NonNull::new(attrs.as_ptr() as *mut CGLPixelFormatAttribute).unwrap(),
                        NonNull::from(&mut pf),
                        NonNull::from(&mut n),
                    );
                }
                if pf.is_null() {
                    eprintln!("[native-mpv] 3.2 core pixel format unavailable; using default");
                    return unsafe { msg_send![super(self), copyCGLPixelFormatForDisplayMask: mask] };
                }
                pf
            }

            #[unsafe(method(canDrawInCGLContext:pixelFormat:forLayerTime:displayTime:))]
            fn can_draw(&self, _ctx: CGLContextObj, _pf: CGLPixelFormatObj, _t: f64, _ts: *const CVTimeStamp) -> Bool {
                let rc = RENDER_CTX.load(Ordering::Acquire);
                if rc.is_null() {
                    // First frame: draw() creates the render context.
                    return Bool::new(!RENDER_FAILED.load(Ordering::Relaxed));
                }
                // Redraw when the drawable size changes (resize, fullscreen,
                // moving to a different-DPI screen), even while paused.
                let b = self.bounds();
                let s = self.contentsScale();
                let size = (((b.size.width * s) as u64) << 32) | ((b.size.height * s) as u64 & 0xffff_ffff);
                let resized = LAST_SIZE.swap(size, Ordering::AcqRel) != size;
                let forced = FORCE_DRAW.swap(false, Ordering::AcqRel);
                let mut frame = false;
                if NEEDS_UPDATE.swap(false, Ordering::AcqRel) {
                    if let Ok(p) = player() {
                        frame = unsafe { (p.api.render_context_update)(rc) } & MPV_RENDER_UPDATE_FRAME != 0;
                    }
                }
                Bool::new(frame || resized || forced)
            }

            #[unsafe(method(drawInCGLContext:pixelFormat:forLayerTime:displayTime:))]
            fn draw(&self, ctx: CGLContextObj, pf: CGLPixelFormatObj, t: f64, ts: *const CVTimeStamp) {
                unsafe {
                    CGLSetCurrentContext(ctx);
                    let mut rc = RENDER_CTX.load(Ordering::Acquire);
                    if rc.is_null() && !RENDER_FAILED.load(Ordering::Relaxed) {
                        rc = create_render_ctx();
                        RENDER_CTX.store(rc, Ordering::Release);
                    }
                    let mut fbo: i32 = 0;
                    glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &mut fbo);
                    let mut vp = [0i32; 4];
                    glGetIntegerv(GL_VIEWPORT, vp.as_mut_ptr());
                    let p = player().ok();
                    match p {
                        Some(p) if !rc.is_null() && vp[2] > 0 && vp[3] > 0 => {
                            let mut target = MpvOpenGlFbo { fbo, w: vp[2], h: vp[3], internal_format: 0 };
                            let mut flip: c_int = 1;
                            let mut params = [
                                MpvRenderParam { type_: MPV_RENDER_PARAM_OPENGL_FBO, data: &mut target as *mut _ as *mut c_void },
                                MpvRenderParam { type_: MPV_RENDER_PARAM_FLIP_Y, data: &mut flip as *mut _ as *mut c_void },
                                MpvRenderParam { type_: MPV_RENDER_PARAM_INVALID, data: ptr::null_mut() },
                            ];
                            (p.api.render_context_render)(rc, params.as_mut_ptr());
                        }
                        _ => {
                            glClearColor(0.0, 0.0, 0.0, 1.0);
                            glClear(GL_COLOR_BUFFER_BIT);
                        }
                    }
                    // Super flushes the context to the layer.
                    let _: () = msg_send![super(self), drawInCGLContext: ctx, pixelFormat: pf, forLayerTime: t, displayTime: ts];
                    if let (Some(p), false) = (p, rc.is_null()) {
                        (p.api.render_context_report_swap)(rc);
                    }
                }
            }
        }
    );

    /// The video NSView and its layer. Only touched on the main thread.
    struct ViewSlot {
        view: Retained<NSView>,
        layer: Retained<MpvLayer>,
    }
    // SAFETY: only ever dereferenced on the main thread (attach/hide are
    // dispatched there by the caller); the Mutex just guards the slot.
    unsafe impl Send for ViewSlot {}
    static VIEW: Mutex<Option<ViewSlot>> = Mutex::new(None);

    /// Shows the video surface behind the webview of `ns_window` (an NSWindow
    /// pointer). Must be called on the main thread.
    pub fn attach_view(ns_window: usize) {
        let Some(mtm) = MainThreadMarker::new() else {
            eprintln!("[native-mpv] attach_view off the main thread");
            return;
        };
        if ns_window == 0 {
            return;
        }
        let window: &NSWindow = unsafe { &*(ns_window as *const NSWindow) };
        let Some(content) = window.contentView() else { return };
        let mut slot = VIEW.lock().unwrap();
        if slot.is_none() {
            let view = NSView::initWithFrame(NSView::alloc(mtm), content.bounds());
            view.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable);
            let layer: Retained<MpvLayer> = unsafe { msg_send![MpvLayer::class(), new] };
            layer.setOpaque(true);
            layer.setNeedsDisplayOnBoundsChange(true);
            // Layer-hosting view: set the layer first, then turn layers on.
            view.setLayer(Some(&layer));
            view.setWantsLayer(true);
            // Below every sibling, i.e. behind the WKWebView.
            content.addSubview_positioned_relativeTo(&view, NSWindowOrderingMode::Below, None);
            *slot = Some(ViewSlot { view, layer });
        }
        let s = slot.as_ref().unwrap();
        if unsafe { s.view.superview() }.map(|v| !ptr::eq(&*v, &*content)).unwrap_or(true) {
            // The content view was replaced (shouldn't happen, but be safe).
            s.view.removeFromSuperview();
            s.view.setFrame(content.bounds());
            content.addSubview_positioned_relativeTo(&s.view, NSWindowOrderingMode::Below, None);
        }
        s.layer.setContentsScale(window.backingScaleFactor());
        s.view.setHidden(false);
        FORCE_DRAW.store(true, Ordering::SeqCst);
        // Asynchronous: Core Animation polls canDraw… every display refresh.
        s.layer.setAsynchronous(true);
        s.layer.setNeedsDisplay();
        let f = s.view.frame();
        eprintln!(
            "[native-mpv] video view shown {}x{} (subviews in content: {})",
            f.size.width,
            f.size.height,
            content.subviews().len()
        );
    }

    /// Hides the video surface (between titles / when the player closes).
    /// Must be called on the main thread.
    pub fn hide_view() {
        if MainThreadMarker::new().is_none() {
            return;
        }
        if let Some(s) = VIEW.lock().unwrap().as_ref() {
            s.layer.setAsynchronous(false);
            s.view.setHidden(true);
        }
    }

}
