<img width="3200" height="1800" alt="Tuner v1.3.6 — Windows playback, back on track." src="https://raw.githubusercontent.com/YouLikeJazzzzzz/Tuner/v1.3.6/.github/release-banners/v1.3.6.png" />

**Windows playback is back on track.** On Windows, some videos opened a command window and then sat on "Preparing stream" forever. Clicking Subtitles did the same thing. This patch fixes both.

### What changed
- **Converted videos start again on Windows.** When a video can't play directly, Tuner converts it on the fly. Since v1.3.2, one file the player needs was being saved to the wrong folder on Windows, so the video never started.
- **Subtitles work again on Windows.** Turning on subtitles uses the same converter, so it was stuck for the same reason. The subtitle menu now waits for the track list, and lines show up on time.
- **Converted videos start at the beginning.** On Windows they could skip ahead by several seconds.
- **No more command windows.** The converter now runs hidden in the background.
- **No more endless loading.** If a video really can't be played, Tuner now says so and suggests VLC instead of loading forever.

### Notes
- This is a Windows fix. Playback on macOS is unchanged.
- macOS builds are Apple Silicon only.
- If a video still won't start on Windows, tell us which one and what the message says.

---
Download the installer for your platform below. The app auto-updates to future releases.
