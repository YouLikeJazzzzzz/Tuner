# Tuner

A native desktop IPTV player for **Windows** and **macOS**. Sign in with any
provider's Xtream Codes details (server URL, username, password) and browse and
watch live TV, movies and series in a fast, lightweight app.

Built with [Tauri 2](https://tauri.app) — a Rust backend with an
HTML/TypeScript UI, compiled to a small native binary that uses the operating
system's own webview for rendering.

> **Bring your own provider.** Tuner is a player, like VLC. It ships with no
> channels, movies or playlists and is not affiliated with any content
> provider. You supply your own Xtream Codes account; you are responsible for
> ensuring you have the right to access whatever you connect it to.

---

## Contents

- [Features](#features)
- [Install](#install)
- [Usage](#usage)
- [Controller navigation](#controller-navigation)
- [Appearance](#appearance)
- [Build from source](#build-from-source)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Privacy & security](#privacy--security)
- [License](#license)

---

## Features

- **Live TV** organized by category, with now/next programme info from the EPG
  and quick channel zapping (`PageUp` / `PageDown`).
- **Movies & series** with posters, synopses, ratings, cast, and full
  season/episode browsing.
- **In-player browse.** Press `L` or use the left edge of the video to open a
  searchable list without leaving the player — channels for live TV, or season
  tabs and an episode list (with artwork and watch progress) for series. Picking
  a channel or episode keeps the player fullscreen.
- **Subtitles and audio tracks.** For movies and episodes, the player can switch
  between embedded audio tracks (languages/codecs) and turn on embedded text
  subtitles, both pulled straight from the file. See [Subtitles & audio](#subtitles--audio-tracks).
- **Aspect ratio and resolution.** Fit the picture as Original, Fill, Cover or
  Stretch to screen, and play movies and episodes at a lower resolution. See
  [Aspect ratio & resolution](#aspect-ratio--resolution).
- **Controller navigation.** Drive the whole app with a gamepad — **Xbox**,
  **PlayStation (DualSense)** or the **Xbox Ally X's** built-in pads. The stick
  or D-pad moves a focus cursor through the UI; the buttons select, go back and
  run the player. See [Controller navigation](#controller-navigation).
- **Keyboard transport.** For movies and episodes, `Space` pauses and plays and
  the arrow keys skip ten seconds, on top of the in-player shortcuts below.
- **Multiple servers at once.** Add more Xtream accounts in Settings and Tuner
  merges their live, movie and series libraries into one. Each source keeps its
  own favorites and resume positions.
- **Signed auto-updates.** New versions are detected, downloaded and installed
  from inside the app.
- **Plays the formats the system can't.** Files the webview can't decode on its
  own — MKV containers, AC3/DTS audio, HEVC video — are transcoded on the fly by
  a bundled **ffmpeg** and played in-app. See [Transcoding](#transcoding).
- **Resume playback** on movies and episodes, picking up where you left off.
- **Favorites and instant search** across any list.
- **Appearance** — 30 built-in themes, import/export of custom themes as JSON,
  and a frosted-glass background: pick one of ten built-in backgrounds (one is
  set on first launch) or use your own photo. See [Appearance](#appearance).
- **Secure credential storage** — your password is kept in the OS keychain
  (macOS Keychain / Windows Credential Manager), never in a plain-text file.
- **"Open in VLC"** as a one-click fallback for anything that still won't play
  in-app.

---

## Install

Download the latest installer from the
[**Releases**](https://github.com/YouLikeJazzzzzz/Tuner/releases/latest) page:

- **Windows** — `.exe` (NSIS) or `.msi` installer.
- **macOS** — a `.dmg` (Apple Silicon / arm64).

Once installed, Tuner keeps itself up to date: it checks for new releases and
offers to download and install them in-app, so this is usually a one-time
download.

> **Unreleased builds.** Every push to `main` also builds both apps on GitHub
> Actions. To try the newest commit before it's released, open the **Actions**
> tab, select the latest **Build desktop apps** run, and download the
> **Tuner-Windows** / **Tuner-macOS** artifacts at the bottom.

### macOS first launch

The app is not notarized with an Apple Developer certificate, so macOS
quarantines it. After moving **Tuner** into *Applications*, run both commands
once in Terminal:

```bash
xattr -cr /Applications/Tuner.app
```

```bash
codesign --force --deep --sign - /Applications/Tuner.app
```

The first removes the download quarantine; the second re-signs the app bundle
ad-hoc, which also signs the bundled `ffmpeg` so Apple Silicon will run it. Then
open Tuner normally.

> The prebuilt `.dmg` targets Apple Silicon. On an Intel Mac,
> [build from source](#build-from-source).

### Windows first launch

SmartScreen may show "Windows protected your PC". Click **More info → Run
anyway**. (The app is unsigned; this is expected for self-distributed builds.)

---

## Usage

1. Launch Tuner. On first run you'll see the sign-in screen.
2. Enter your **Server URL** (`http://host:port`, or just `host:port`), your
   **Username** and **Password** — the Xtream Codes details from your provider.
   Leave **Remember me** checked to be signed back in automatically next time.
3. The left sidebar switches between **Live TV**, **Movies**, **Series** and
   **Favorites**. **Appearance**, **Account** and **Settings** sit in the top-right
   of the top bar, always visible. **Sign out** is at the bottom of Settings.

**Keyboard shortcuts (in the player):**

| Key | Action |
| --- | --- |
| `Space` | Pause / play (movies and episodes) |
| `←` / `→` | Skip back / forward 10 seconds (movies and episodes) |
| `Esc` | Close the browse drawer if open, otherwise the player (or details panel) |
| `f` | Toggle fullscreen |
| `L` | Open / close the in-player browse drawer (channels or episodes) |
| `C` | Subtitles menu (movies and episodes) |
| `PageUp` / `PageDown` | Previous / next live channel |

**Multiple servers.** Add extra Xtream accounts under **Settings → Sources**.
Tuner merges every source's libraries; a source chip in the top bar shows which
is active, and search and Home span them all.

The **Account** screen shows your subscription status, expiry date, and
connection limits as reported by the provider.

---

## Controller navigation

Tuner can be driven entirely with a game controller, so it works from the couch
or on a handheld. It uses the browser Gamepad API that both webviews expose, so
**Xbox** controllers, **PlayStation DualSense** controllers and the **Xbox Ally
X's** built-in pads all work — anything that reports as a standard gamepad. A
controller connected at launch is picked up automatically (a short "Controller
connected" message confirms it); otherwise press any button once.

**In menus** the left stick or D-pad moves an orange focus cursor between
everything on screen — the sidebar, posters, rows, tabs, menus and settings:

| Input | Action |
| --- | --- |
| Left stick / D-pad | Move the focus cursor |
| **A** / **✕** (Cross) | Select — activate the focused item (or open the search box for typing) |
| **B** / **◯** (Circle) | Back — close a dialog or drawer, or step up a level |

**In the player** the buttons map to the same transport as the keyboard:

| Input | Action |
| --- | --- |
| **A** / **✕** | Pause / play |
| D-pad ← → or triggers (**LT** / **RT**) | Skip 10 seconds back / forward |
| **X** / **▢** | Toggle fullscreen |
| **Y** / **△**, or **LB** | Open the in-player browse drawer |
| **B** / **◯** | Close the player |

Button names use the Xbox layout; on a DualSense, Cross confirms and Circle goes
back (the standard Western layout). The mouse and keyboard keep working at the
same time.

---

## Appearance

Open **Appearance** in the sidebar to restyle the whole app.

- **30 built-in themes**, light and dark — Ember, Midnight, Nord, Dracula,
  Tokyo Night, Catppuccin (Mocha/Macchiato), Rosé Pine, Gruvbox, Solarized
  (dark/light), One Dark, Monokai, Synthwave, Cyberpunk, Matrix, Vaporwave,
  Gold Luxe, high-contrast and more. Click a swatch to apply it instantly.
- **Custom themes** — **Import** a theme from a `.json` file or by pasting JSON,
  **Export** the current theme to your clipboard to share, and delete your own
  imports. A theme is just the nine color tokens:

  ```json
  {
    "name": "My Theme",
    "scheme": "dark",
    "vars": {
      "bg": "#0f121a",
      "panel": "#161a25",
      "panel2": "#1d2230",
      "line": "#262c3c",
      "text": "#e8eaf0",
      "muted": "#8a91a5",
      "accent": "#ff7a45",
      "accentText": "#1a0d06",
      "error": "#ff6b6b"
    }
  }
  ```

  `scheme` is `"dark"` or `"light"`. You can import a single object or an array
  of them; missing tokens fall back to the active theme.
- **Background** — ten built-in backgrounds to choose from, one of which is set
  on a fresh install, or set your own photo instead. The sidebar and panels turn
  to frosted glass over it, with **Dim** and **Blur** sliders to keep text
  readable. "Remove photo" drops back to the chosen built-in; a **None** tile
  turns the background off. Your own image is downscaled on import and stored
  locally.

All choices persist between launches and are applied before the first paint.

---

## Build from source

Requires [Rust](https://rustup.rs) (stable) and [Node.js](https://nodejs.org)
20 or newer. On Linux you'll also need Tauri's system dependencies
(`webkit2gtk-4.1`, `gtk-3`, etc. — see the Tauri docs).

```bash
npm install
npm run tauri dev     # run with hot reload
npm run tauri build   # produce installers in src-tauri/target/release/bundle
```

For local builds, Tuner uses an `ffmpeg` found on your `PATH` (or at
`$TUNER_FFMPEG`); in CI, a static `ffmpeg` is downloaded per platform and
bundled into the app. Without ffmpeg available, playback of unsupported formats
falls back to "Open in VLC".

---

## How it works

Tuner's UI runs in the system webview; a small Rust backend handles everything
the webview can't do directly.

### The local relay

Providers don't send CORS headers and usually serve plain `http`, so the webview
can't fetch streams or artwork itself. On startup the backend opens a relay on
`127.0.0.1` on a random port, guarded by a random per-launch token. Every stream
and image the UI loads goes through it. The relay adds CORS headers, forwards
HTTP `Range` requests (for seeking), and rewrites HLS playlists so their
segments are fetched back through the relay too.

### Playback

- **Live channels** play as HLS (`.m3u8`) via [hls.js](https://github.com/video-dev/hls.js),
  falling back to MPEG-TS (`.ts`) via [mpegts.js](https://github.com/xqq/mpegts.js)
  if HLS fails.
- **Movies and episodes** play directly in the webview when the format allows;
  otherwise they are transcoded (below).

### Transcoding

When a movie or episode is in a format the webview can't decode (MKV container,
AC3/DTS audio, HEVC video), Tuner transcodes it on the fly with the bundled
`ffmpeg` and serves it as **HLS** — an `.m3u8` playlist plus MPEG-TS segments in
a local temp directory — played through hls.js, the same engine live TV uses.
(This is deliberate: the macOS webview won't play a streamed MP4 from a pipe,
but it plays HLS reliably.)

ffmpeg reads the stream *through the local relay*, so it inherits the correct
user-agent, redirect handling and TLS. Playback then escalates automatically:

1. **Direct** — let the webview decode it.
2. **Audio transcode** — copy the video untouched, re-encode only the audio to
   AAC. Cheap, no video-quality loss; fixes the common MKV + AC3 case.
3. **Full transcode** — re-encode the video to H.264 as well. Heavier on CPU;
   used only when the video codec itself is unsupported (e.g. HEVC on Windows).
4. **Open in VLC** — the final fallback.

A stall watchdog handles the case where the webview silently hangs on an
unsupported file instead of reporting an error, and the backend waits for the
first HLS segment to exist before handing the playlist to the player so it never
times out on a slow remote source. While transcoding, seeking restarts ffmpeg at
the chosen position (a brief resync) and uses Tuner's own seek bar. If playback
fails outright, the error panel surfaces ffmpeg's own output for diagnosis.

### Credentials

The server URL and username are written to the app config directory; the
password is stored in the OS keychain. On launch Tuner restores the saved
session automatically.

---

## Subtitles & audio tracks

For movies and episodes, the player's top bar has **Audio** and **Subtitles**
menus (the `C` key opens subtitles). They list the tracks embedded in the file
itself:

- **Audio** lists the languages and dubs in the file; pick one and playback
  switches to it. While a file plays directly, opening this menu reads the file's
  header over a short second connection.
- **Subtitles** lists the file's text subtitle tracks (bitmap subtitles like
  PGS/VOBSUB can't be shown). Choose one to overlay it, or **Off** to hide it.

Both work through the converter: when you pick an alternate audio track or turn
on subtitles, Tuner runs the stream through its bundled `ffmpeg`, which maps the
chosen audio and extracts the subtitle to WebVTT in the same pass — a single
connection to your provider, no second stream. If a title has no embedded text
subtitles, the menu says so. Tuner does not download external subtitle files.

## Aspect ratio & resolution

**Aspect** in the player's top bar sets how the picture fits the screen, for
movies, episodes and live TV. Tuner remembers the choice.

- **Original** shows the whole picture, with black bars if the shapes differ.
- **Fill** goes halfway: smaller bars, with a little trimmed off the edges.
- **Cover** removes the bars by cropping the edges.
- **Stretch to screen** removes the bars without cropping, by distorting.

**Quality** offers 4K, 1440p, 1080p, 720p, 480p and 120p. Providers send a movie
or episode in one resolution, so Tuner makes the lower ones on your computer.
That means it doesn't reduce how much is downloaded, and resolutions above the
video's own are disabled. The choice carries over to the next episode and resets
when you close the player. Live channels show **Quality** only when the channel
itself offers several resolutions; there, a lower one does download less.

## Project layout

| Area | File |
| --- | --- |
| Tauri commands: login/session, Xtream API proxy, stream URLs, ffmpeg resolution + diagnostics, open in VLC | `src-tauri/src/lib.rs` |
| Local relay: byte proxy (CORS + Range), HLS playlist rewriting, ffmpeg HLS transcode with audio-track selection + WebVTT subtitle muxing, track probing (`hlsstart`/`hlsstop`/`probe`/`tracks`/segment serving) | `src-tauri/src/proxy.rs` |
| Saved sources — config file + per-source passwords in the OS keychain | `src-tauri/src/store.rs` |
| UI, navigation, player, in-player browse, transcode fallback, Appearance, Settings | `src/main.ts` |
| 30 built-in themes and the design-token definitions | `src/themes.ts` |
| Markup and styles | `index.html`, `src/styles.css` |
| Cross-platform build + ffmpeg bundling | `.github/workflows/build.yml` |

---

## Configuration

| Variable | Purpose |
| --- | --- |
| `TUNER_FFMPEG` | Absolute path to an `ffmpeg` binary to use instead of the bundled/`PATH` one. |

---

## Troubleshooting

- **"Tuner is damaged and can't be opened" (macOS).** Gatekeeper quarantine. Run
  the two commands in [macOS first launch](#macos-first-launch).
- **macOS asks for Keychain access on first sign-in.** Expected — Tuner is
  storing your password securely. Choose **Always Allow**.
- **A movie won't play / "This video couldn't be played in the app".** The error
  panel lists whether ffmpeg was found, the paths tried, and ffmpeg's last
  output. If ffmpeg wasn't found, confirm you ran the macOS `codesign` step
  (it signs the bundled ffmpeg) or that an `ffmpeg` is on your `PATH` for local
  builds. HEVC content needs the heavier full transcode and more CPU.
- **Intel Mac.** The prebuilt `.dmg` is Apple Silicon only; build from source.

---

## Privacy & security

- Tuner has no analytics or telemetry.
- Your password lives in the OS keychain, not in any file Tuner writes.
- The local relay binds to `127.0.0.1` only and rejects any request without the
  random token minted for that launch, so other local software can't use it.
- Your credentials are sent only to the provider server you enter.

---

## License

**Source-available — all rights reserved.** You may download, run, and read the
Software for your own personal use. You may **not** copy, redistribute, modify,
reimplement/"remake," sell, or present it as your own without written
permission. See [`LICENSE`](LICENSE).

Third-party components retain their own licenses: Tauri (MIT/Apache-2.0),
hls.js (Apache-2.0), mpegts.js (Apache-2.0), and ffmpeg (LGPL/GPL depending on
the build).
