# Native player (libmpv) — beta, macOS

Tuner can play movies and episodes through an embedded **mpv** engine instead of
the ffmpeg → HLS transcode. mpv demuxes and decodes MKV/HEVC/AC3 itself
(hardware-accelerated through VideoToolbox), so formats WKWebView can't open
play directly, with no conversion step.

Turn it on in **Settings → Native player (beta)**. It is off by default, and
the ffmpeg pipeline is the automatic fallback if mpv can't start or can't open
a file.

## How it works

- `src-tauri/src/native_player.rs` loads libmpv at runtime and drives it
  through mpv's **render API**. Frames are drawn into a `CAOpenGLLayer` hosted
  by an NSView inserted into the Tuner window *behind* the transparent
  WKWebView, so the HTML controls float over the video.
  (mpv's `--wid` embedding is not supported on macOS: mpv opens its own window,
  which is what v1.3.3–v1.3.4 did.)
- `src/mpv.ts` is the frontend side: play/pause/seek/volume/speed, audio and
  subtitle track switching via mpv, and fitting the picture to the player's
  video area.
- Release and test builds bundle a self-contained libmpv into
  `Contents/Resources/lib` via `scripts/bundle-libmpv-macos.sh`.

## Dev builds

`brew install mpv`, then `npm run tauri dev`. Without a bundled copy, the app
falls back to Homebrew's `/opt/homebrew/lib/libmpv.dylib`.
