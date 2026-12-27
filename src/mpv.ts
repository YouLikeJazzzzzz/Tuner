// Native playback via libmpv (macOS). mpv demuxes and decodes MKV/HEVC/AC3
// itself (hardware-accelerated through VideoToolbox), so the formats WKWebView
// can't open don't need the ffmpeg -> HLS transcode.
//
// The Rust side (src-tauri/src/native_player.rs) renders mpv's frames into an
// OpenGL layer inside the Tuner window, *behind* the transparent webview. The
// player overlay turns transparent while mpv is active so the video shows
// through, with the HTML controls floating on top. (mpv's own window embedding
// doesn't work on macOS, which is why earlier builds opened a separate window.)
//
// This module is UI-agnostic: it talks only to the backend and tracks playback
// state, calling hooks so the player chrome (seek bar, play button) can mirror
// it. It is EXPERIMENTAL and gated behind a setting; the ffmpeg pipeline stays
// the default and the fallback.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface MpvTrack {
  id: number;
  kind: "audio" | "sub" | "video" | string;
  lang: string;
  codec: string;
  title: string;
  selected: boolean;
  w: number; // video tracks: the original picture size
  h: number;
}

let active = false; // mpv is the current player (video should show through)
let listening = false;

let curTime = 0;
let curDur = 0;
let paused = false;
let buffering = false;
let onUpdate: (() => void) | null = null;
let onEnded: (() => void) | null = null;
let onError: ((msg: string) => void) | null = null;
let onLoaded: (() => void) | null = null;

export const mpvActive = () => active;
export const mpvCurrentTime = () => curTime;
export const mpvDuration = () => curDur;
export const mpvPaused = () => paused;
export const mpvBuffering = () => buffering;

/** Register hooks for playback state changes (refresh the UI), end of title
 *  (autoplay-next), a file that failed to open (fall back), and a file that
 *  finished loading (tracks are known). */
export function mpvOn(hooks: {
  update: () => void;
  ended: () => void;
  error: (msg: string) => void;
  loaded: () => void;
}) {
  onUpdate = hooks.update;
  onEnded = hooks.ended;
  onError = hooks.error;
  onLoaded = hooks.loaded;
}

async function ensureListening(): Promise<void> {
  if (listening) return;
  listening = true;
  await listen<{ name: string; data: unknown }>("native-mpv", ({ payload }) => {
    if (!active) return;
    const { name, data } = payload;
    switch (name) {
      case "time-pos":
        if (typeof data === "number") curTime = data;
        break;
      case "duration":
        if (typeof data === "number") curDur = data;
        break;
      case "pause":
        paused = !!data;
        break;
      case "paused-for-cache":
        buffering = !!data;
        break;
      case "eof-reached":
        if (data) onEnded?.();
        break;
      case "file-loaded":
        onLoaded?.();
        break;
      case "error":
        onError?.(String(data ?? "playback failed"));
        return;
    }
    onUpdate?.();
  });
}

/** Begin native playback of a stream URL (already proxied through the relay).
 *  Returns false if mpv couldn't be started (libmpv missing, not macOS), so
 *  the caller can fall back to the ffmpeg path. */
export async function mpvPlay(url: string, startAt = 0, volume = 1, speed = 1): Promise<boolean> {
  try {
    await ensureListening();
    active = true;
    curTime = startAt;
    curDur = 0;
    paused = false;
    buffering = false;
    await invoke("native_mpv_play", {
      url,
      start: Math.max(0, startAt),
      volume: Math.min(1, Math.max(0, volume)),
      speed,
    });
    return true;
  } catch (e) {
    console.warn("[mpv] native player unavailable:", e);
    active = false;
    return false;
  }
}

export async function mpvStop(): Promise<void> {
  const was = active;
  active = false;
  if (!was) return;
  await invoke("native_mpv_stop").catch(() => {});
}

const set = (name: string, value: string | number | boolean) =>
  active
    ? invoke("native_mpv_set", { name, value: typeof value === "boolean" ? (value ? "yes" : "no") : String(value) }).catch(() => {})
    : Promise.resolve();

const cmd = (...args: (string | number)[]) =>
  active ? invoke("native_mpv_command", { args: args.map(String) }).catch(() => {}) : Promise.resolve();

export const mpvTogglePause = () => set("pause", !paused);
export const mpvSetPaused = (p: boolean) => set("pause", p);
export const mpvSeekAbs = (sec: number) => cmd("seek", Math.max(0, Math.floor(sec)), "absolute");
export const mpvSeekRel = (delta: number) => cmd("seek", Math.floor(delta), "relative");
export const mpvSetVolume = (v: number) => set("volume", Math.round(Math.min(1, Math.max(0, v)) * 100));
export const mpvSetMuted = (m: boolean) => set("mute", m);
export const mpvSetSpeed = (r: number) => set("speed", r);
/** Selects an audio track by mpv id. */
export const mpvSetAudio = (id: number) => set("aid", id);
/** Selects a subtitle track by mpv id, or turns subtitles off. */
export const mpvSetSub = (id: number | null) => set("sid", id == null ? "no" : id);

export async function mpvTracks(): Promise<MpvTrack[]> {
  if (!active) return [];
  return invoke<MpvTrack[]>("native_mpv_tracks").catch(() => []);
}

/** How the picture fills the video area: whole, halfway to filled, filled, or
 *  stretched out of shape. */
export function mpvSetAspect(mode: "fit" | "fill" | "cover" | "stretch") {
  void set("keepaspect", mode !== "stretch");
  void set("panscan", mode === "cover" ? 1 : mode === "fill" ? 0.5 : 0);
}

let resolution: number | null = null; // what mpv is currently set to

/** Caps the picture at a resolution (its 16:9 frame), or null for the original.
 *  The scaler works on ordinary memory frames, so hardware decoding has to copy
 *  them back while it's on. Returns false if mpv refused. */
export async function mpvSetResolution(height: number | null): Promise<boolean> {
  if (!active) return false;
  if (height === resolution) return true;
  const put = (name: string, value: string) => invoke("native_mpv_set", { name, value });
  try {
    if (height == null) {
      await put("vf", "");
      await put("hwdec", "auto-safe");
    } else {
      const w = Math.round((height * 16) / 9);
      await put("hwdec", "auto-copy-safe");
      await put("vf", `lavfi=[scale=w='min(${w},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2]`);
    }
    resolution = height;
    return true;
  } catch (e) {
    console.warn("[mpv] resolution change failed:", e);
    await put("vf", "").catch(() => {});
    await put("hwdec", "auto-safe").catch(() => {});
    resolution = null;
    return false;
  }
}

/** Fits the picture to a rectangle of the window (the player's video area),
 *  given as fractions of the window size, so the HTML chrome doesn't cover it. */
export function mpvSetVideoArea(left: number, top: number, right: number, bottom: number) {
  const r = (v: number) => Math.min(0.9, Math.max(0, v)).toFixed(4);
  void set("video-margin-ratio-left", r(left));
  void set("video-margin-ratio-top", r(top));
  void set("video-margin-ratio-right", r(right));
  void set("video-margin-ratio-bottom", r(bottom));
}

let subsLifted = false;

/** Moves subtitles up while the control strip covers the bottom of the picture. */
export function mpvLiftSubs(up: boolean) {
  if (up === subsLifted) return;
  subsLifted = up;
  void set("sub-pos", up ? 90 : 100);
}
