import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check as checkUpdate, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import Hls from "hls.js";
import mpegts from "mpegts.js";
import { BUILTIN_THEMES, TOKEN_VARS, type Theme } from "./themes";
import {
  mpvActive,
  mpvCurrentTime,
  mpvDuration,
  mpvOn,
  mpvPaused,
  mpvPlay,
  mpvSeekAbs,
  mpvSeekRel,
  mpvSetMuted,
  mpvSetSpeed,
  mpvSetVolume,
  mpvStop,
  mpvTogglePause,
  mpvSetAudio,
  mpvSetSub,
  mpvTracks,
  mpvLiftSubs,
  mpvSetVideoArea,
  mpvBuffering,
  mpvSetAspect,
  mpvSetResolution,
} from "./mpv";

// ---------- Types ----------

type Kind = "live" | "movie" | "series";
type View = "home" | Kind | "favs" | "appearance" | "settings" | "account";
type Json = Record<string, any>;

interface LoginResult {
  id: string;
  name: string;
  server: string;
  username: string;
  info: Json;
}

interface SourceInfo {
  id: string;
  name: string;
  server: string;
  username: string;
}

/** A playable or openable item, normalised across the three Xtream list types. */
interface Item {
  kind: Kind;
  id: string; // stream_id, or series_id for series
  name: string;
  icon: string;
  ext: string; // container extension for movies
  num?: string;
  sub?: string;
  categoryId?: string;
  adult?: boolean;
  source?: string; // which signed-in source this came from
}

// Signed-in sources; [0] is the primary. Populated after login/restore.
let sources: SourceInfo[] = [];
function multiSource(): boolean {
  return sources.length > 1;
}
async function loadSources() {
  sources = await invoke<SourceInfo[]>("list_sources").catch(() => []);
}

// ---------- Helpers ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

let proxyBase = "";
let transcodeReady = false;
const proxied = (url: string) => `${proxyBase}/p?u=${encodeURIComponent(url)}`;
const img = (url: unknown) => {
  const u = String(url ?? "").trim();
  return /^https?:\/\//i.test(u) ? proxied(u) : "";
};

function xtream<T = any>(action: string, params?: Record<string, string>, source?: string): Promise<T> {
  return invoke<T>("xtream", { action, params: params ?? null, source: source ?? null });
}

/** Fetches a list action from one source and tags each item with that source. */
function fetchList(action: string, kind: Kind, params: Record<string, string> | undefined, source: string): Promise<Item[]> {
  return xtream<any[]>(action, params, source)
    .then((r) => asArray(r).map((x) => toItem(kind, x, source)))
    .catch(() => []);
}

/** Fetches a list action from every signed-in source and merges the results. */
async function fetchAll(action: string, kind: Kind, params?: Record<string, string>): Promise<Item[]> {
  const res = await Promise.all(sources.map((s) => fetchList(action, kind, params, s.id)));
  return res.flat();
}

function asArray(v: unknown): any[] {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return Object.values(v);
  return [];
}

function b64(s: unknown): string {
  try {
    const bin = atob(String(s ?? ""));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return String(s ?? "");
  }
}

const hhmm = (unixSecs: number) =>
  new Date(unixSecs * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function toItem(kind: Kind, r: Json, source?: string): Item {
  const adult = String(r.is_adult ?? "") === "1" || r.is_adult === true;
  const categoryId = r.category_id != null ? String(r.category_id) : undefined;
  if (kind === "series") {
    return {
      kind,
      id: String(r.series_id),
      name: r.name ?? "",
      icon: r.cover ?? "",
      ext: "",
      categoryId,
      adult,
      source,
      sub: [String(r.releaseDate ?? r.release_date ?? "").slice(0, 4), r.rating ? `★ ${r.rating}` : ""].filter(Boolean).join(" · "),
    };
  }
  return {
    kind,
    id: String(r.stream_id),
    name: r.name ?? "",
    icon: r.stream_icon ?? "",
    ext: r.container_extension ?? "mp4",
    num: r.num != null ? String(r.num) : undefined,
    categoryId,
    adult,
    source,
    sub: kind === "movie" && r.rating ? `★ ${r.rating}` : undefined,
  };
}

// ---------- Adult-content filter ----------

// Adult/porn content is filtered out unconditionally — there is no toggle. Two
// matchers, because the right strictness differs by where we look:
//  - Category names are curated by the provider ("XXX", "Adult 18+", "SEX"), so
//    a broad match there is safe and catches whole porn sections.
//  - Individual titles must stay strict: a mainstream film can be named
//    "Sex Education" or "American Pie", so we only flag unmistakable porn
//    markers in a title and never generic words like "sex", "nude" or "adult".
const ADULT_CAT_RE = /(^|[^a-z])(xxx|porn|p0rn|adult|adults|18\+|\+18|18 ?plus|nsfw|hardcore|eroti|sex|naked|nude|playboy|brazzers|onlyfans|hentai|camgirl|fetish|jav)([^a-z]|$)/i;
const ADULT_TITLE_RE = /(^|[^a-z])(xxx|porn|p0rn|hardcore|brazzers|onlyfans|playboy|hentai|camgirl|bangbros|naughtyamerica|blacked|milf|creampie)([^a-z]|$)/i;
// Category keys ("source:kind:category_id") known to be adult.
const adultCats = new Set<string>();
let adultCatsReady = false;

function markAdultCategories(kind: Kind, cats: any[], source: string) {
  for (const c of cats) {
    if (ADULT_CAT_RE.test(String(c.category_name ?? ""))) adultCats.add(`${source}:${kind}:${c.category_id}`);
  }
}

/** Loads category lists for every source once, so adult filtering works on Home. */
async function ensureAdultCategories() {
  if (adultCatsReady) return;
  adultCatsReady = true;
  const jobs: [Kind, string][] = [
    ["live", "get_live_categories"],
    ["movie", "get_vod_categories"],
    ["series", "get_series_categories"],
  ];
  await Promise.all(
    sources.flatMap((s) =>
      jobs.map(([kind, action]) =>
        xtream(action, undefined, s.id).then((r) => markAdultCategories(kind, asArray(r), s.id)).catch(() => {}),
      ),
    ),
  );
}

function isAdult(item: Item): boolean {
  if (item.adult) return true;
  if (item.categoryId && adultCats.has(`${item.source ?? "primary"}:${item.kind}:${item.categoryId}`)) return true;
  return ADULT_TITLE_RE.test(item.name);
}

/** Porn is always removed; there is no setting to bring it back. */
function dropAdult(list: Item[]): Item[] {
  return list.filter((i) => !isAdult(i));
}

// ---------- Local state (favorites, resume points) ----------

const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable: ignore */
    }
  },
};

// ---------- Settings ----------

type RailKey = "continue" | "liveFavs" | "recentLive" | "favs" | "newMovies" | "newSeries";

interface Settings {
  startView: "home" | "live" | "movie" | "series";
  autoplayNext: boolean;
  rememberVolume: boolean;
  forceTranscode: boolean;
  rails: Record<RailKey, boolean>;
  density: "comfortable" | "compact";
  reduceMotion: boolean;
  launchSound: boolean;
  useMpv: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  startView: "home",
  autoplayNext: true,
  rememberVolume: true,
  forceTranscode: false,
  rails: { continue: true, liveFavs: true, recentLive: true, favs: true, newMovies: true, newSeries: true },
  density: "comfortable",
  reduceMotion: false,
  launchSound: true,
  useMpv: false,
};

function settings(): Settings {
  const s = store.get<Partial<Settings>>("settings", {});
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    rails: { ...DEFAULT_SETTINGS.rails, ...(s.rails ?? {}) },
  };
}
function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  store.set("settings", { ...settings(), [key]: value });
  applyDensity();
}
function applyDensity() {
  const s = settings();
  document.documentElement.dataset.density = s.density;
  document.documentElement.dataset.motion = s.reduceMotion ? "reduce" : "full";
}

// ---------- Toast + update check ----------

let toastTimer = 0;
function toast(msg: string) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add("hidden"), 3500);
}

let appVersion = "0.0.0";
let pendingUpdate: Update | null = null;

async function checkForUpdates(manual = false) {
  try {
    const update = await checkUpdate();
    if (update) {
      pendingUpdate = update;
      $("update-text").textContent = `Update available — v${update.version} (you have v${appVersion})`;
      $("update-get").textContent = "Update & restart";
      $("update-banner").classList.remove("hidden");
    } else if (manual) {
      toast(`You're on the latest version (v${appVersion}).`);
    }
  } catch {
    if (manual) toast("Couldn't check for updates right now.");
  }
}

/** Downloads and installs the pending update, then relaunches. */
async function installUpdate() {
  if (!pendingUpdate) return;
  const btn = $<HTMLButtonElement>("update-get");
  btn.disabled = true;
  let total = 0;
  let got = 0;
  try {
    await pendingUpdate.downloadAndInstall((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        got += ev.data.chunkLength;
        const pct = total ? Math.round((got / total) * 100) : 0;
        $("update-text").textContent = `Downloading update… ${pct}%`;
      } else if (ev.event === "Finished") {
        $("update-text").textContent = "Installing… the app will restart.";
      }
    });
    await relaunch();
  } catch (e) {
    $("update-text").textContent = `Update failed: ${esc(String(e))}`;
    btn.disabled = false;
  }
}

$("update-get").addEventListener("click", installUpdate);
$("update-dismiss").addEventListener("click", () => $("update-banner").classList.add("hidden"));

// ---------- Appearance: themes & background ----------

const REQUIRED_TOKENS = Object.keys(TOKEN_VARS) as (keyof typeof TOKEN_VARS)[];

function customThemes(): Theme[] {
  return store.get<Theme[]>("customThemes", []);
}
function allThemes(): Theme[] {
  return [...BUILTIN_THEMES, ...customThemes()];
}
function currentThemeId(): string {
  return store.get<string>("themeId", "ember");
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  for (const k of REQUIRED_TOKENS) root.style.setProperty(TOKEN_VARS[k], theme.vars[k]);
  root.style.colorScheme = theme.scheme;
  store.set("themeId", theme.id);
}

function applySavedTheme() {
  const theme = allThemes().find((x) => x.id === currentThemeId()) ?? BUILTIN_THEMES[0];
  applyTheme(theme);
}

/** Validates and normalizes an imported theme object. */
function normalizeTheme(obj: any, fallback: Theme): Theme | null {
  if (!obj || typeof obj !== "object") return null;
  const src = obj.vars && typeof obj.vars === "object" ? obj.vars : obj;
  const vars: any = {};
  for (const k of REQUIRED_TOKENS) {
    const v = src[k];
    vars[k] = typeof v === "string" && v.trim() ? v.trim() : fallback.vars[k];
  }
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 40) : "Imported theme";
  const scheme = obj.scheme === "light" ? "light" : "dark";
  const id = "custom-" + Math.random().toString(36).slice(2, 9);
  return { id, name, scheme, vars };
}

function addCustomTheme(theme: Theme) {
  const list = customThemes();
  list.push(theme);
  store.set("customThemes", list);
}
function deleteCustomTheme(id: string) {
  store.set("customThemes", customThemes().filter((x) => x.id !== id));
  if (currentThemeId() === id) applyTheme(BUILTIN_THEMES[0]);
}

// Background image lives in IndexedDB (too big for localStorage); its dim/blur
// settings live in localStorage.
const BG_DB = "tuner-media";
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(BG_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("bg");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(key: string, val: Blob | null) {
  const db = await idb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction("bg", "readwrite");
    const store = tx.objectStore("bg");
    if (val) store.put(val, key);
    else store.delete(key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
async function idbGet(key: string): Promise<Blob | null> {
  const db = await idb();
  return new Promise((res) => {
    const tx = db.transaction("bg", "readonly");
    const req = tx.objectStore("bg").get(key);
    req.onsuccess = () => res((req.result as Blob) ?? null);
    req.onerror = () => res(null);
  });
}

let bgObjectUrl = "";
function bgDim(): number {
  return store.get<number>("bgDim", 55);
}
function bgBlur(): number {
  return store.get<number>("bgBlur", 4);
}

// Built-in backgrounds so you don't have to supply your own. These are
// resolution-independent gradient meshes (tiny, no licensing, crisp at any
// size). The first one is equipped on a fresh install; "Remove" sets the
// selection to "none".
const BG_PRESETS: { id: string; name: string; css: string }[] = [
  {
    id: "aurora",
    name: "Aurora",
    css: "radial-gradient(1200px 820px at 18% 12%, rgba(56,189,248,.5), transparent 60%), radial-gradient(1100px 760px at 82% 20%, rgba(168,85,247,.45), transparent 58%), radial-gradient(1000px 900px at 60% 100%, rgba(34,197,94,.28), transparent 62%), linear-gradient(160deg, #0a1020 0%, #0a0a16 60%, #05060c 100%)",
  },
  {
    id: "ember",
    name: "Ember",
    css: "radial-gradient(1100px 760px at 15% 10%, rgba(255,122,47,.5), transparent 58%), radial-gradient(1200px 820px at 85% 30%, rgba(239,68,68,.42), transparent 60%), radial-gradient(900px 700px at 70% 100%, rgba(250,204,21,.22), transparent 60%), linear-gradient(160deg, #1a0d08 0%, #120a0c 60%, #06040a 100%)",
  },
  {
    id: "nebula",
    name: "Nebula",
    css: "radial-gradient(1100px 820px at 20% 15%, rgba(99,102,241,.5), transparent 60%), radial-gradient(1200px 780px at 80% 25%, rgba(217,70,239,.42), transparent 58%), radial-gradient(1000px 860px at 55% 100%, rgba(236,72,153,.26), transparent 62%), linear-gradient(160deg, #0c0a1e 0%, #0a0818 60%, #050410 100%)",
  },
  {
    id: "ocean",
    name: "Deep Ocean",
    css: "radial-gradient(1200px 820px at 18% 14%, rgba(14,165,233,.46), transparent 60%), radial-gradient(1100px 760px at 82% 28%, rgba(13,148,136,.4), transparent 58%), radial-gradient(1000px 900px at 60% 100%, rgba(59,130,246,.24), transparent 62%), linear-gradient(160deg, #06121f 0%, #05101a 60%, #03070e 100%)",
  },
  {
    id: "plum",
    name: "Plum",
    css: "radial-gradient(1100px 780px at 16% 12%, rgba(168,85,247,.5), transparent 58%), radial-gradient(1200px 820px at 84% 26%, rgba(236,72,153,.4), transparent 60%), radial-gradient(900px 760px at 65% 100%, rgba(124,58,237,.26), transparent 62%), linear-gradient(160deg, #150a1c 0%, #110818 60%, #07040c 100%)",
  },
  {
    id: "forest",
    name: "Forest",
    css: "radial-gradient(1150px 800px at 18% 14%, rgba(34,197,94,.44), transparent 60%), radial-gradient(1100px 760px at 82% 26%, rgba(16,185,129,.4), transparent 58%), radial-gradient(1000px 880px at 58% 100%, rgba(132,204,22,.22), transparent 62%), linear-gradient(160deg, #06160f 0%, #06120d 60%, #030a07 100%)",
  },
  {
    id: "sunset",
    name: "Sunset",
    css: "radial-gradient(1150px 800px at 16% 12%, rgba(251,146,60,.5), transparent 58%), radial-gradient(1200px 820px at 84% 24%, rgba(236,72,153,.42), transparent 60%), radial-gradient(1000px 860px at 60% 100%, rgba(129,140,248,.26), transparent 62%), linear-gradient(160deg, #1a0e14 0%, #140a12 60%, #07040a 100%)",
  },
  {
    id: "slate",
    name: "Slate",
    css: "radial-gradient(1200px 840px at 20% 14%, rgba(100,116,139,.4), transparent 60%), radial-gradient(1100px 780px at 80% 28%, rgba(71,85,105,.42), transparent 58%), radial-gradient(1000px 900px at 60% 100%, rgba(148,163,184,.18), transparent 62%), linear-gradient(160deg, #0d1117 0%, #0b0e14 60%, #05070b 100%)",
  },
  {
    id: "gold",
    name: "Amber",
    css: "radial-gradient(1150px 800px at 16% 12%, rgba(245,158,11,.44), transparent 58%), radial-gradient(1200px 820px at 84% 26%, rgba(180,83,9,.42), transparent 60%), radial-gradient(900px 760px at 65% 100%, rgba(250,204,21,.22), transparent 62%), linear-gradient(160deg, #17110a 0%, #120d08 60%, #070505 100%)",
  },
  {
    id: "mono",
    name: "Graphite",
    css: "radial-gradient(1200px 860px at 22% 14%, rgba(63,63,70,.55), transparent 62%), radial-gradient(1100px 780px at 80% 30%, rgba(39,39,42,.6), transparent 58%), linear-gradient(160deg, #15151a 0%, #101014 60%, #050507 100%)",
  },
];
const DEFAULT_BG_PRESET = "aurora";
function bgPreset(): string {
  return store.get<string>("bgPreset", DEFAULT_BG_PRESET);
}
function setBgVars() {
  document.documentElement.style.setProperty("--bg-dim", `${bgDim()}%`);
  document.documentElement.style.setProperty("--bg-blur", `${bgBlur()}px`);
}

async function applyBackground() {
  setBgVars();
  const blob = await idbGet("bg").catch(() => null);
  if (bgObjectUrl) URL.revokeObjectURL(bgObjectUrl);
  bgObjectUrl = "";
  // An uploaded image always wins; otherwise fall back to the chosen preset.
  if (blob) {
    bgObjectUrl = URL.createObjectURL(blob);
    $("bg-layer").style.backgroundImage = `url("${bgObjectUrl}")`;
    document.body.classList.add("has-bg");
    return;
  }
  const preset = BG_PRESETS.find((p) => p.id === bgPreset());
  if (preset) {
    $("bg-layer").style.backgroundImage = preset.css;
    document.body.classList.add("has-bg");
  } else {
    $("bg-layer").style.backgroundImage = "";
    document.body.classList.remove("has-bg");
  }
}

/** Downscales a picked image to a sensible size so it stays small and fast. */
function processImage(file: File): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      URL.revokeObjectURL(url);
      const max = 2560;
      let { width, height } = im;
      if (width > max || height > max) {
        const s = max / Math.max(width, height);
        width = Math.round(width * s);
        height = Math.round(height * s);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no canvas"));
      ctx.drawImage(im, 0, 0, width, height);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), "image/jpeg", 0.85);
    };
    im.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("not an image"));
    };
    im.src = url;
  });
}

let accountKey = "";
const favKey = () => `favs:${accountKey}`;
const favId = (i: Item) => `${i.source ?? "primary"}:${i.kind}:${i.id}`;
function favorites(): Item[] {
  return store.get<Item[]>(favKey(), []);
}
function isFav(i: Item) {
  return favorites().some((f) => favId(f) === favId(i));
}
function toggleFav(i: Item) {
  const list = favorites();
  const idx = list.findIndex((f) => favId(f) === favId(i));
  if (idx >= 0) list.splice(idx, 1);
  else list.unshift({ kind: i.kind, id: i.id, name: i.name, icon: i.icon, ext: i.ext, sub: i.sub, source: i.source });
  store.set(favKey(), list);
}

const posKey = (kind: Kind, id: string, source?: string) => `pos:${accountKey}:${source ?? "primary"}:${kind}:${id}`;

// Watch history powers the "Continue Watching" row on Home.
interface HistItem {
  kind: Kind;
  id: string;
  name: string;
  icon: string;
  ext: string;
  source?: string;
  durationSecs: number;
  position: number;
  updatedAt: number;
}
const histKey = () => `hist:${accountKey}`;
function history(): HistItem[] {
  return store.get<HistItem[]>(histKey(), []);
}
function recordHistory(item: Item, durationSecs: number, position: number) {
  if (!accountKey || position < 15) return;
  const list = history().filter((h) => !(h.kind === item.kind && h.id === item.id && (h.source ?? "") === (item.source ?? "")));
  list.unshift({
    kind: item.kind, id: item.id, name: item.name, icon: item.icon, ext: item.ext, source: item.source,
    durationSecs, position: Math.floor(position), updatedAt: Date.now(),
  });
  store.set(histKey(), list.slice(0, 40));
}
/** Items still in progress (not finished), newest first. */
function continueWatching(): HistItem[] {
  return history().filter((h) => h.position >= 20 && (!h.durationSecs || h.position < h.durationSecs * 0.95));
}

// ---------- App state ----------

let session: LoginResult | null = null;
let view: View = "home";
let categoryId = ""; // "" = all
let items: Item[] = [];
let shown = 0;
const PAGE = 240;
const cache = new Map<string, Item[]>();

// ---------- Login ----------

// ---------- Launch splash + sound ----------
// The splash is in the HTML so it paints on the very first frame — the window is
// never blank while the backend restores the session (reading the OS keychain
// and doing a network check), which is what made macOS feel slow to open next to
// Windows. It stays up until that work finishes, or a brief minimum, whichever is
// longer, then fades to reveal whatever's ready underneath.
let splashStart = 0;
function startSplash() {
  splashStart = performance.now();
  $("splash").addEventListener("click", () => finishSplash(), { once: true });
  playLaunchSound();
}
function finishSplash() {
  const el = $("splash");
  if (el.classList.contains("hiding")) return;
  const minMs = settings().reduceMotion ? 450 : 1050;
  const wait = Math.max(0, minMs - (performance.now() - splashStart));
  window.setTimeout(() => {
    el.classList.add("hiding");
    window.setTimeout(() => el.classList.add("hidden"), 450);
  }, wait);
}

/** Plays the bundled launch sound. Desktop webviews may keep audio suspended
 *  until a user gesture; if so this is a silent no-op rather than a delayed
 *  surprise later. */
function playLaunchSound() {
  if (!settings().launchSound) return;
  try {
    const a = new Audio("/startup.mp3");
    a.volume = 0.85;
    void a.play().catch(() => {});
  } catch {
    /* audio unavailable — ignore */
  }
}

async function startup() {
  applyDensity();
  startSplash();
  appVersion = (await getVersion().catch(() => "")) || "0.0.0";
  proxyBase = await invoke<string>("proxy_base");
  transcodeReady = await invoke<boolean>("transcode_ready").catch(() => false);
  try {
    const restored = await invoke<LoginResult | null>("restore_session");
    if (restored) {
      await enterApp(restored);
      return finishSplash();
    }
  } catch (e) {
    $("login-error").textContent = String(e);
  }
  const saved = await invoke<[string, string] | null>("saved_login").catch(() => null);
  if (saved) {
    $<HTMLInputElement>("f-server").value = saved[0];
    $<HTMLInputElement>("f-user").value = saved[1];
  }
  showLogin();
  finishSplash();
}

function showLogin() {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $<HTMLButtonElement>("login-btn");
  btn.disabled = true;
  btn.textContent = "Signing in…";
  $("login-error").textContent = "";
  try {
    const res = await invoke<LoginResult>("login", {
      server: $<HTMLInputElement>("f-server").value,
      username: $<HTMLInputElement>("f-user").value,
      password: $<HTMLInputElement>("f-pass").value,
      remember: $<HTMLInputElement>("f-remember").checked,
    });
    $<HTMLInputElement>("f-pass").value = "";
    enterApp(res);
  } catch (e) {
    $("login-error").textContent = String(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "Sign in";
  }
});

async function signOut() {
  await invoke("logout");
  session = null;
  sources = [];
  cache.clear();
  adultCats.clear();
  adultCatsReady = false;
  showLogin();
}

async function enterApp(res: LoginResult) {
  session = res;
  accountKey = `${res.username}@${res.server}`;
  await loadSources();
  updateSourceChip();
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  setView(settings().startView);
  // Check for a newer release once signed in.
  checkForUpdates(false);
}

function updateSourceChip() {
  if (multiSource()) {
    $("src-name").textContent = `${sources.length} sources`;
    $("src-sub").textContent = sources.map((s) => s.name).join(", ");
  } else {
    const s = sources[0];
    $("src-name").textContent = s ? s.name : "Tuner";
    $("src-sub").textContent = s ? `Xtream · ${s.username}` : "";
  }
}

// ---------- Navigation ----------

document.querySelectorAll<HTMLButtonElement>(".nav[data-view], .top-nav[data-view]").forEach((b) =>
  b.addEventListener("click", () => setView(b.dataset.view as View)),
);

const TITLES: Record<View, string> = {
  home: "Home",
  live: "Live TV",
  movie: "Movies",
  series: "Series",
  favs: "Favorites",
  appearance: "Appearance",
  settings: "Settings",
  account: "Account",
};

async function setView(v: View) {
  view = v;
  categoryId = "";
  if (v !== "movie" && v !== "series" && v !== "live") $<HTMLInputElement>("search").value = "";
  document.querySelectorAll(".nav[data-view], .top-nav[data-view]").forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.view === v));
  stopHeroRotation();

  const isHome = v === "home";
  $("home").classList.toggle("hidden", !isHome);
  $("browse").classList.toggle("hidden", isHome);
  if (isHome) return renderHome();

  $("view-title").textContent = TITLES[v];
  if (v === "appearance") return renderAppearance();
  if (v === "settings") return renderSettings();
  if (v === "account") return renderAccount();
  if (v === "favs") {
    $("cats").innerHTML = "";
    items = favorites();
    return renderList();
  }
  await loadCategories(v);
  await loadItems();
}

async function loadCategories(kind: Kind) {
  const cats = $("cats");
  // With more than one source, category ids collide across servers, so we show
  // a single merged list rather than per-source categories.
  if (multiSource()) {
    cats.innerHTML = "";
    return;
  }
  const source = sources[0]?.id;
  const action = { live: "get_live_categories", movie: "get_vod_categories", series: "get_series_categories" }[kind];
  cats.innerHTML = `<div class="status">Loading…</div>`;
  try {
    const list = asArray(await xtream(action, undefined, source));
    if (source) markAdultCategories(kind, list, source);
    if (view !== kind) return;
    const visible = list.filter((c) => !ADULT_CAT_RE.test(String(c.category_name ?? "")));
    cats.innerHTML =
      `<button class="cat active" data-id="">All</button>` +
      visible.map((c) => `<button class="cat" data-id="${esc(c.category_id)}" title="${esc(c.category_name)}">${esc(c.category_name)}</button>`).join("");
  } catch (e) {
    cats.innerHTML = `<div class="error">${esc(e)}</div>`;
  }
}

$("cats").addEventListener("click", (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>(".cat");
  if (!b) return;
  document.querySelectorAll(".cat").forEach((c) => c.classList.toggle("active", c === b));
  categoryId = b.dataset.id ?? "";
  loadItems();
});

async function loadItems() {
  const kind = view as Kind;
  const single = !multiSource();
  const cat = single ? categoryId : "";
  const key = single ? `${kind}:${cat}` : `${kind}:all`;
  const action = { live: "get_live_streams", movie: "get_vod_streams", series: "get_series" }[kind];
  setStatus("Loading…");
  $("list").innerHTML = "";
  try {
    let list = cache.get(key);
    if (!list) {
      list = single
        ? await fetchList(action, kind, cat ? { category_id: cat } : undefined, sources[0]?.id ?? "primary")
        : await fetchAll(action, kind);
      cache.set(key, list);
    }
    if (view !== kind) return;
    items = list;
    renderList();
  } catch (e) {
    setStatus(String(e), true);
  }
}

function setStatus(msg: string, isError = false) {
  const s = $("status");
  s.textContent = msg;
  s.classList.toggle("error", isError);
}

// ---------- Rendering ----------

function filtered(): Item[] {
  const base = dropAdult(items);
  const q = $<HTMLInputElement>("search").value.trim().toLowerCase();
  return q ? base.filter((i) => i.name.toLowerCase().includes(q)) : base;
}

let searchTimer = 0;
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    // From Home (or Appearance/Account), searching jumps into Movies.
    if (view !== "movie" && view !== "series" && view !== "live") {
      if ($<HTMLInputElement>("search").value.trim()) setView("movie");
      return;
    }
    renderList();
  }, 180);
});

function renderList() {
  shown = 0;
  $("list").innerHTML = "";
  const list = filtered();
  setStatus(list.length ? `${list.length.toLocaleString()} ${list.length === 1 ? "item" : "items"}` : view === "favs" ? "Nothing saved yet. Use ☆ to add favorites." : "Nothing here.");
  appendPage();
}

function appendPage() {
  const list = filtered();
  const next = list.slice(shown, shown + PAGE);
  const host = $("list");
  const live = next.filter((i) => i.kind === "live");
  const posters = next.filter((i) => i.kind !== "live");

  if (live.length) {
    let rows = host.querySelector(".rows");
    if (!rows) host.insertAdjacentHTML("afterbegin", `<div class="rows"></div>`), (rows = host.querySelector(".rows")!);
    rows.insertAdjacentHTML(
      "beforeend",
      live
        .map((i) => {
          const src = img(i.icon);
          return `<div class="row" data-key="${esc(favId(i))}" role="button" tabindex="0">
            <span class="num">${esc(i.num ?? "")}</span>
            ${src ? `<img loading="lazy" src="${src}" alt="">` : `<span class="ph"></span>`}
            <span class="name">${esc(i.name)}</span>
            <button class="fav ${isFav(i) ? "on" : ""}" title="Favorite">${isFav(i) ? "★" : "☆"}</button>
          </div>`;
        })
        .join(""),
    );
  }
  if (posters.length) {
    let grid = host.querySelector(".grid");
    if (!grid) host.insertAdjacentHTML("beforeend", `<div class="grid"></div>`), (grid = host.querySelector(".grid")!);
    grid.insertAdjacentHTML(
      "beforeend",
      posters
        .map((i) => {
          const src = img(i.icon);
          return `<div class="card" data-key="${esc(favId(i))}" role="button" tabindex="0">
            ${src ? `<img class="poster" loading="lazy" src="${src}" alt="">` : `<div class="poster"></div>`}
            <button class="fav ${isFav(i) ? "on" : ""}" title="Favorite">${isFav(i) ? "★" : "☆"}</button>
            <div class="title">${esc(i.name)}</div>
            ${i.sub ? `<div class="sub">${esc(i.sub)}</div>` : ""}
          </div>`;
        })
        .join(""),
    );
  }
  shown += next.length;
  $("more").classList.toggle("hidden", shown >= list.length);
}

$("more").addEventListener("click", appendPage);

// Broken images: hide them rather than show the broken-image icon.
document.addEventListener("error", (ev) => {
  const t = ev.target as HTMLElement;
  if (t instanceof HTMLImageElement) t.style.visibility = "hidden";
}, true);

$("list").addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement;
  const el = target.closest<HTMLElement>("[data-key]");
  if (!el) return;
  const item = filtered().find((i) => favId(i) === el.dataset.key);
  if (!item) return;
  if (target.closest(".fav")) {
    toggleFav(item);
    const btn = target.closest(".fav")!;
    btn.classList.toggle("on", isFav(item));
    btn.textContent = isFav(item) ? "★" : "☆";
    if (view === "favs") {
      items = favorites();
      renderList();
    }
    return;
  }
  open(item);
});

$("list").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") (ev.target as HTMLElement).click();
});

function open(item: Item) {
  if (item.kind === "live") return playLive(item);
  if (item.kind === "movie") return showMovie(item);
  return showSeries(item);
}

// ---------- Home ----------

let heroTimer = 0;
let heroItems: Item[] = [];
let heroIndex = 0;
const backdropCache = new Map<string, string>();
// Registry of cards currently on the Home screen, keyed by a per-card id.
let homeRegistry: Record<string, { item: Item; resume?: number; dur?: number }> = {};

function stopHeroRotation() {
  clearInterval(heroTimer);
  heroTimer = 0;
}

/** Best wide image for the hero: backdrop if we can fetch one, else the poster. */
async function heroBackdrop(item: Item): Promise<string> {
  const key = `${item.kind}:${item.id}`;
  if (backdropCache.has(key)) return backdropCache.get(key)!;
  let url = item.icon;
  try {
    if (item.kind === "movie") {
      const res = await xtream<Json>("get_vod_info", { vod_id: item.id }, item.source);
      const info = res?.info ?? {};
      url = asArray(info.backdrop_path)[0] || info.movie_image || info.cover_big || item.icon;
    } else if (item.kind === "series") {
      const res = await xtream<Json>("get_series_info", { series_id: item.id }, item.source);
      const info = res?.info ?? {};
      url = asArray(info.backdrop_path)[0] || info.cover || item.icon;
    }
  } catch {
    /* fall back to poster */
  }
  backdropCache.set(key, url);
  return url;
}

function heroMeta(item: Item): string[] {
  const chips: string[] = [];
  const sub = item.sub ?? "";
  const starMatch = sub.match(/★\s*([\d.]+)/);
  if (starMatch) chips.push(`★ ${starMatch[1]}`);
  const year = sub.match(/\b(19|20)\d{2}\b/);
  if (year) chips.push(year[0]);
  chips.push(item.kind === "series" ? "Series" : "Movie");
  return chips;
}

async function setHero(i: number) {
  if (!heroItems.length) return;
  heroIndex = (i + heroItems.length) % heroItems.length;
  const item = heroItems[heroIndex];
  const inner = document.getElementById("hero-inner");
  const bg = document.getElementById("hero-bg");
  const dots = document.getElementById("hero-dots");
  if (!inner || !bg || !dots) return;

  const chips = heroMeta(item);
  const starChip = chips.find((c) => c.startsWith("★"));
  const rest = chips.filter((c) => !c.startsWith("★"));
  inner.innerHTML = `
    <div class="hero-kicker">${esc((item.kind === "series" ? "Series" : "Movie"))} · Featured</div>
    <h1 class="hero-title">${esc(item.name)}</h1>
    <div class="hero-chips">
      ${starChip ? `<span class="chip star">${esc(starChip)}</span>` : ""}
      ${rest.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}
    </div>
    <div class="hero-plot" id="hero-plot"></div>
    <div class="hero-actions">
      <button class="hero-btn play" id="hero-play">▶ Play</button>
      <button class="hero-btn info" id="hero-info">Details</button>
    </div>`;
  dots.innerHTML = heroItems.map((_, j) => `<button class="${j === heroIndex ? "on" : ""}" data-dot="${j}"></button>`).join("");
  dots.querySelectorAll<HTMLButtonElement>("[data-dot]").forEach((d) =>
    d.addEventListener("click", () => {
      stopHeroRotation();
      setHero(Number(d.dataset.dot));
    }),
  );
  document.getElementById("hero-play")?.addEventListener("click", () => open(item));
  document.getElementById("hero-info")?.addEventListener("click", () => open(item));

  // Backdrop (async) + plot.
  const url = await heroBackdrop(item);
  if (view === "home" && heroItems[heroIndex] === item) {
    bg.style.backgroundImage = url ? `url("${proxied(url)}")` : "";
  }
}

function homeCard(item: Item, opts: { wide?: boolean; resume?: number; dur?: number; live?: boolean; epg?: string } = {}): string {
  const id = `h${Object.keys(homeRegistry).length}`;
  homeRegistry[id] = { item, resume: opts.resume, dur: opts.dur };
  const src = img(item.icon);
  const playOv = `<span class="play-ov"><svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>`;
  if (opts.live) {
    return `<button class="hcard wide live" data-card="${id}">
      <div class="thumb">
        <span class="live-badge">LIVE</span>
        ${src ? `<img class="logo" loading="lazy" src="${src}" alt="">` : `<div class="logo"></div>`}
        ${playOv}
      </div>
      <div class="cap">${esc(item.name)}</div>
      <div class="sub">${esc(opts.epg ?? "")}</div>
    </button>`;
  }
  const pct = opts.resume && opts.dur ? Math.min(100, (opts.resume / opts.dur) * 100) : 0;
  return `<button class="hcard ${opts.wide ? "wide" : ""}" data-card="${id}">
    <div class="thumb">
      ${src ? `<img class="poster" loading="lazy" src="${src}" alt="">` : `<div class="poster"></div>`}
      ${pct ? `<div class="pbar"><span style="width:${pct.toFixed(0)}%"></span></div>` : ""}
      ${playOv}
    </div>
    <div class="cap">${esc(item.name)}</div>
    ${item.sub ? `<div class="sub">${esc(item.sub)}</div>` : ""}
  </button>`;
}

function homeRow(title: string, cardsHtml: string, count: number, seeAll?: View): string {
  if (!count) return "";
  return `<section class="hrow">
    <div class="hrow-head">
      <h3>${esc(title)}<span class="count">${count}</span></h3>
      ${seeAll ? `<button class="see-all" data-seeall="${seeAll}">See all ›</button>` : ""}
    </div>
    <div class="hrow-wrap">
      <button class="row-arrow left" data-scroll="-1" aria-label="Scroll left">‹</button>
      <div class="hrow-track">${cardsHtml}</div>
      <button class="row-arrow right" data-scroll="1" aria-label="Scroll right">›</button>
    </div>
  </section>`;
}

async function renderHome() {
  homeRegistry = {};
  const host = $("home");
  host.innerHTML = `<div class="hero"><div class="hero-bg" id="hero-bg"></div><div class="hero-inner" id="hero-inner"></div><div class="hero-dots" id="hero-dots"></div></div><div id="home-rows"><div class="home-empty">Loading…</div></div>`;

  // Fetch the building blocks from every source in parallel.
  const [movies, series, liveAll] = await Promise.all([
    fetchAll("get_vod_streams", "movie"),
    fetchAll("get_series", "series"),
    fetchAll("get_live_streams", "live"),
    ensureAdultCategories(),
  ]);
  if (view !== "home") return;

  const recentMovies = dropAdult([...movies].reverse()).slice(0, 24);
  const recentSeries = dropAdult([...series].reverse()).slice(0, 24);
  const recentLive = dropAdult([...liveAll].sort((a, b) => Number(b.id) - Number(a.id))).slice(0, 24);

  const favs = favorites();
  const favVod = dropAdult(favs.filter((f) => f.kind !== "live"));
  const favLive = dropAdult(favs.filter((f) => f.kind === "live"));
  const cont = continueWatching().filter((h) => {
    const it: Item = { kind: h.kind, id: h.id, name: h.name, icon: h.icon, ext: h.ext, source: h.source };
    return !isAdult(it);
  });
  const contItems: Item[] = cont.map((h) => ({ kind: h.kind, id: h.id, name: h.name, icon: h.icon, ext: h.ext, source: h.source }));

  // Hero: favorites first, else newest movies.
  heroItems = (favVod.length ? favVod : recentMovies).slice(0, 6);
  if (!heroItems.length) heroItems = recentSeries.slice(0, 6);

  const rails = settings().rails;
  const rowsHtml =
    (rails.continue ? homeRow("Continue Watching", cont.map((h, i) => homeCard(contItems[i], { wide: true, resume: h.position, dur: h.durationSecs })).join(""), cont.length) : "") +
    (rails.liveFavs ? homeRow("Live now on your favorites", favLive.map((it) => homeCard(it, { live: true, epg: "Live" })).join(""), favLive.length, "live") : "") +
    (rails.recentLive ? homeRow("Recently added channels", recentLive.map((it) => homeCard(it, { live: true, epg: "" })).join(""), recentLive.length, "live") : "") +
    (rails.favs ? homeRow("Your favorites", favVod.map((it) => homeCard(it)).join(""), favVod.length, "favs") : "") +
    (rails.newMovies ? homeRow("New movies", recentMovies.map((it) => homeCard(it)).join(""), recentMovies.length, "movie") : "") +
    (rails.newSeries ? homeRow("New series", recentSeries.map((it) => homeCard(it)).join(""), recentSeries.length, "series") : "");

  $("home-rows").innerHTML = rowsHtml || `<div class="home-empty">Nothing to show yet. Browse Movies or Live TV from the sidebar, and add favorites to fill your home screen.</div>`;

  if (heroItems.length) {
    setHero(0);
    if (!settings().reduceMotion) heroTimer = window.setInterval(() => setHero(heroIndex + 1), 9000);
  }

  // Fill live-favorite captions with now-playing from the EPG (best effort).
  favLive.slice(0, 12).forEach(async (it) => {
    try {
      const res = await xtream<Json>("get_short_epg", { stream_id: it.id, limit: "1" }, it.source);
      const now = asArray(res?.epg_listings)[0];
      if (!now) return;
      const title = b64(now.title);
      // Update the matching card's sub.
      $("home").querySelectorAll<HTMLElement>("[data-card]").forEach((el) => {
        const reg = homeRegistry[el.dataset.card!];
        if (reg && reg.item.kind === "live" && reg.item.id === it.id) {
          const sub = el.querySelector(".sub");
          if (sub) sub.textContent = title;
        }
      });
    } catch {
      /* ignore */
    }
  });
}

// Clicks anywhere on the Home screen.
$("home").addEventListener("click", (ev) => {
  const card = (ev.target as HTMLElement).closest<HTMLElement>("[data-card]");
  if (card) {
    const reg = homeRegistry[card.dataset.card!];
    if (!reg) return;
    if (reg.resume && reg.item.kind !== "live") {
      playVod(reg.item, reg.item.name, reg.resume, reg.dur ?? 0);
    } else {
      open(reg.item);
    }
    return;
  }
  const arrow = (ev.target as HTMLElement).closest<HTMLElement>("[data-scroll]");
  if (arrow) {
    const track = arrow.parentElement?.querySelector<HTMLElement>(".hrow-track");
    if (track) track.scrollBy({ left: Number(arrow.dataset.scroll) * track.clientWidth * 0.85, behavior: "smooth" });
    return;
  }
  const seeAll = (ev.target as HTMLElement).closest<HTMLElement>("[data-seeall]");
  if (seeAll) setView(seeAll.dataset.seeall as View);
});

// ---------- Settings ----------

function toggleRow(id: string, title: string, sub: string, on: boolean): string {
  return `<label class="switch-row">
    <span><span class="switch-title">${esc(title)}</span><span class="switch-sub">${esc(sub)}</span></span>
    <span class="switch ${on ? "on" : ""}" data-toggle="${id}"><span class="knob"></span></span>
  </label>`;
}

const RAIL_LABELS: [RailKey, string][] = [
  ["continue", "Continue Watching"],
  ["liveFavs", "Live now on your favorites"],
  ["recentLive", "Recently added channels"],
  ["favs", "Your favorites"],
  ["newMovies", "New movies"],
  ["newSeries", "New series"],
];

function renderSettings() {
  $("cats").innerHTML = "";
  $("more").classList.add("hidden");
  setStatus("");
  const s = settings();

  const sourceRows = sources
    .map(
      (src, i) => `<div class="field-row">
        <span><span class="switch-title">${esc(src.name)}${i === 0 ? " (primary)" : ""}</span><span class="switch-sub">${esc(src.server.replace(/^https?:\/\//, ""))} · ${esc(src.username)}</span></span>
        ${i === 0 ? "" : `<button class="app-btn" data-rmsource="${esc(src.id)}">Remove</button>`}
      </span></div>`,
    )
    .join("");

  $("list").innerHTML = `
    <div class="appearance settings-page">
      <h3>Sources</h3>
      <p class="app-hint">Tuner merges content from every signed-in source. Add another Xtream account to pull from multiple servers at once.</p>
      ${sourceRows}
      <div class="add-source">
        <input class="sel src-in" id="as-name" placeholder="Label (optional)" />
        <input class="sel src-in" id="as-server" placeholder="http://server:port" />
        <input class="sel src-in" id="as-user" placeholder="Username" />
        <input class="sel src-in" id="as-pass" type="password" placeholder="Password" />
        <button class="app-btn primary" id="as-add">Add source</button>
      </div>
      <p class="app-hint" id="as-msg"></p>

      <h3>Startup</h3>
      <label class="field-row">
        <span><span class="switch-title">Open on</span><span class="switch-sub">Which screen Tuner shows when it launches.</span></span>
        <select class="sel" data-set="startView">
          ${(["home", "live", "movie", "series"] as const).map((v) => `<option value="${v}" ${s.startView === v ? "selected" : ""}>${TITLES[v]}</option>`).join("")}
        </select>
      </label>
      ${toggleRow("launchSound", "Launch sound", "Play a short chime when Tuner opens.", s.launchSound)}

      <h3>Playback</h3>
      ${toggleRow("autoplayNext", "Autoplay next episode", "Continue to the next episode automatically.", s.autoplayNext)}
      ${toggleRow("rememberVolume", "Remember volume", "Keep the same volume between sessions.", s.rememberVolume)}
      ${toggleRow("forceTranscode", "Always convert video", "Skip direct play and always use the converter. Slower to start, but most consistent.", s.forceTranscode)}
      ${toggleRow("useMpv", "Native player (beta)", "macOS only. Plays MKV/HEVC/AC3 directly with a bundled engine instead of converting. Experimental — turn off if a video won't start.", s.useMpv)}

      <h3>Home rails</h3>
      <p class="app-hint">Choose which rows appear on the Home screen.</p>
      ${RAIL_LABELS.map(([k, label]) => toggleRow(`rail:${k}`, label, "", s.rails[k])).join("")}

      <h3>Interface</h3>
      <label class="field-row">
        <span><span class="switch-title">Density</span><span class="switch-sub">Spacing of lists and rows.</span></span>
        <select class="sel" data-set="density">
          <option value="comfortable" ${s.density === "comfortable" ? "selected" : ""}>Comfortable</option>
          <option value="compact" ${s.density === "compact" ? "selected" : ""}>Compact</option>
        </select>
      </label>
      ${toggleRow("reduceMotion", "Reduce motion", "Turn off the hero auto-rotate and hover animations.", s.reduceMotion)}

      <h3>Updates</h3>
      <div class="field-row">
        <span><span class="switch-title">Version ${esc(appVersion)}</span><span class="switch-sub">Tuner checks for a newer release on launch.</span></span>
        <button class="app-btn primary" id="set-check-update">Check now</button>
      </div>

      <h3>Data</h3>
      <div class="app-row">
        <button class="app-btn" id="set-clear-history">Clear watch history</button>
        <button class="app-btn" id="set-clear-favs">Clear favorites</button>
        <button class="app-btn" id="set-signout">Sign out</button>
      </div>
      <p class="app-hint" id="set-msg"></p>
    </div>`;

  // Toggles.
  $("list").querySelectorAll<HTMLElement>("[data-toggle]").forEach((el) =>
    el.addEventListener("click", () => {
      const key = el.dataset.toggle!;
      if (key.startsWith("rail:")) {
        const rk = key.slice(5) as RailKey;
        setSetting("rails", { ...settings().rails, [rk]: !settings().rails[rk] });
      } else {
        const k = key as keyof Settings;
        setSetting(k, !(settings() as any)[k]);
      }
      el.classList.toggle("on");
    }),
  );
  // Selects.
  $("list").querySelectorAll<HTMLSelectElement>("[data-set]").forEach((el) =>
    el.addEventListener("change", () => setSetting(el.dataset.set as keyof Settings, el.value as any)),
  );

  $("set-check-update").addEventListener("click", () => checkForUpdates(true));
  const smsg = (t: string) => ($("set-msg").textContent = t);
  $("set-clear-history").addEventListener("click", () => {
    store.set(histKey(), []);
    smsg("Watch history cleared.");
  });
  $("set-clear-favs").addEventListener("click", () => {
    store.set(favKey(), []);
    smsg("Favorites cleared.");
  });
  $("set-signout").addEventListener("click", () => void signOut());

  // Sources: add / remove.
  const asMsg = (t: string, bad = false) => {
    const el = $("as-msg");
    el.textContent = t;
    el.style.color = bad ? "var(--error)" : "var(--muted)";
  };
  $("list").querySelectorAll<HTMLElement>("[data-rmsource]").forEach((el) =>
    el.addEventListener("click", async () => {
      try {
        await invoke("remove_source", { id: el.dataset.rmsource });
        await refreshSources();
        renderSettings();
      } catch (e) {
        asMsg(String(e), true);
      }
    }),
  );
  $("as-add").addEventListener("click", async () => {
    const server = $<HTMLInputElement>("as-server").value.trim();
    const user = $<HTMLInputElement>("as-user").value.trim();
    const pass = $<HTMLInputElement>("as-pass").value;
    if (!server || !user) return asMsg("Enter at least a server and username.", true);
    const btn = $<HTMLButtonElement>("as-add");
    btn.disabled = true;
    asMsg("Checking…");
    try {
      await invoke("add_source", { name: $<HTMLInputElement>("as-name").value.trim(), server, username: user, password: pass });
      await refreshSources();
      renderSettings();
    } catch (e) {
      btn.disabled = false;
      asMsg(String(e), true);
    }
  });
}

/** Reloads the source list and refreshes anything that depends on it. */
async function refreshSources() {
  await loadSources();
  cache.clear();
  adultCats.clear();
  adultCatsReady = false;
  updateSourceChip();
}

// ---------- Account ----------

function renderAccount() {
  $("cats").innerHTML = "";
  $("more").classList.add("hidden");
  setStatus("");
  const u = session?.info.user_info ?? {};
  const s = session?.info.server_info ?? {};
  const exp = Number(u.exp_date);
  const rows: [string, string][] = [
    ["Server", session?.server ?? ""],
    ["Username", u.username ?? session?.username ?? ""],
    ["Status", u.status ?? ""],
    ["Expires", exp ? new Date(exp * 1000).toLocaleDateString() : "Never"],
    ["Connections", `${u.active_cons ?? "?"} of ${u.max_connections ?? "?"}`],
    ["Trial", String(u.is_trial) === "1" ? "Yes" : "No"],
    ["Stream formats", asArray(u.allowed_output_formats).join(", ")],
    ["Server time zone", s.timezone ?? ""],
  ];
  $("list").innerHTML = `<div class="kv">${rows.map(([k, v]) => `<div>${esc(k)}</div><div>${esc(v)}</div>`).join("")}</div>`;
}

// ---------- Appearance view ----------

function swatchHtml(theme: Theme, active: boolean, custom: boolean): string {
  const v = theme.vars;
  return `<button class="swatch ${active ? "active" : ""} ${custom ? "custom" : ""}" data-theme="${esc(theme.id)}" title="${esc(theme.name)}">
    ${custom ? `<span class="del" data-del="${esc(theme.id)}" title="Delete">✕</span>` : ""}
    <div class="preview" style="background:${esc(v.bg)}">
      <div class="bar" style="background:${esc(v.accent)}"></div>
      <div class="dots">
        <span class="dot" style="background:${esc(v.panel)}"></span>
        <span class="dot" style="background:${esc(v.text)}"></span>
        <span class="dot" style="background:${esc(v.accent)}"></span>
        <span class="dot" style="background:${esc(v.error)}"></span>
      </div>
    </div>
    <div class="label"><span>${esc(theme.name)}</span>${active ? `<span class="check">✓</span>` : ""}</div>
  </button>`;
}

function renderAppearance() {
  $("cats").innerHTML = "";
  $("more").classList.add("hidden");
  setStatus("");
  const active = currentThemeId();
  const custom = customThemes();
  const builtinHtml = BUILTIN_THEMES.map((t) => swatchHtml(t, t.id === active, false)).join("");
  const customHtml = custom.map((t) => swatchHtml(t, t.id === active, true)).join("");

  $("list").innerHTML = `
    <div class="appearance">
      <h3>Theme</h3>
      <div class="theme-grid" id="builtin-grid">${builtinHtml}</div>

      <h3>Your themes</h3>
      <div class="theme-grid" id="custom-grid">${customHtml || `<p class="app-hint">None yet. Import a theme or export one of the built-ins to start from.</p>`}</div>
      <div class="app-row">
        <button class="app-btn primary" id="imp-file">Import theme…</button>
        <button class="app-btn" id="imp-paste-toggle">Paste JSON</button>
        <button class="app-btn" id="exp-theme">Export current</button>
        <input type="file" id="imp-input" accept="application/json,.json" hidden />
      </div>
      <textarea class="app-paste hidden" id="imp-paste" placeholder='Paste theme JSON here, e.g. {"name":"My theme","scheme":"dark","vars":{"bg":"#101014", ...}}'></textarea>
      <div class="app-row hidden" id="imp-paste-row"><button class="app-btn primary" id="imp-paste-add">Add theme</button></div>
      <p class="app-hint" id="app-msg"></p>

      <h3>Background</h3>
      <p class="app-hint">Pick a built-in background, or set your own photo. Panels turn to frosted glass over it.</p>
      <div class="theme-grid" id="bg-presets">
        <button class="swatch bg-swatch ${!bgObjectUrl && bgPreset() === "none" ? "active" : ""}" data-preset="none">
          <span class="preview" style="background: var(--panel-2)"></span>
          <span class="label">None${!bgObjectUrl && bgPreset() === "none" ? '<span class="check">✓</span>' : ""}</span>
        </button>
        ${BG_PRESETS.map((p) => {
          const on = !bgObjectUrl && bgPreset() === p.id;
          return `<button class="swatch bg-swatch ${on ? "active" : ""}" data-preset="${p.id}">
            <span class="preview" style="background: ${p.css}; background-size: cover;"></span>
            <span class="label">${p.name}${on ? '<span class="check">✓</span>' : ""}</span>
          </button>`;
        }).join("")}
      </div>
      <div class="app-row">
        <button class="app-btn primary" id="bg-file">Choose image…</button>
        <button class="app-btn" id="bg-remove">Remove photo</button>
        <input type="file" id="bg-input" accept="image/*" hidden />
      </div>
      <div class="bg-thumb ${document.body.classList.contains("has-bg") ? "show" : ""}" id="bg-thumb"></div>
      <div class="bg-controls">
        <label for="bg-dim-range">Dim</label>
        <input type="range" id="bg-dim-range" min="0" max="85" value="${bgDim()}" />
        <label for="bg-blur-range">Blur</label>
        <input type="range" id="bg-blur-range" min="0" max="24" value="${bgBlur()}" />
      </div>
    </div>`;

  const msg = (text: string, bad = false) => {
    const el = $("app-msg");
    el.textContent = text;
    el.style.color = bad ? "var(--error)" : "var(--muted)";
  };

  // Theme selection + delete.
  $("list").querySelectorAll<HTMLElement>("[data-theme]").forEach((el) =>
    el.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest(".del")) return;
      const theme = allThemes().find((x) => x.id === el.dataset.theme);
      if (theme) {
        applyTheme(theme);
        renderAppearance();
      }
    }),
  );
  $("list").querySelectorAll<HTMLElement>("[data-del]").forEach((el) =>
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      deleteCustomTheme(el.dataset.del!);
      renderAppearance();
    }),
  );

  // Import a theme from a file.
  const importFrom = (text: string) => {
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      return msg("That isn't valid JSON.", true);
    }
    const base = allThemes().find((x) => x.id === currentThemeId()) ?? BUILTIN_THEMES[0];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    let added = 0;
    let last: Theme | null = null;
    for (const obj of list) {
      const theme = normalizeTheme(obj, base);
      if (theme) {
        addCustomTheme(theme);
        last = theme;
        added++;
      }
    }
    if (added && last) {
      applyTheme(last);
      renderAppearance();
    } else {
      msg("No usable theme found in that file.", true);
    }
  };

  $("imp-file").addEventListener("click", () => $("imp-input").click());
  $<HTMLInputElement>("imp-input").addEventListener("change", (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (file) file.text().then(importFrom);
  });
  $("imp-paste-toggle").addEventListener("click", () => {
    $("imp-paste").classList.toggle("hidden");
    $("imp-paste-row").classList.toggle("hidden");
  });
  $("imp-paste-add").addEventListener("click", () => {
    const text = $<HTMLTextAreaElement>("imp-paste").value.trim();
    if (text) importFrom(text);
  });
  $("exp-theme").addEventListener("click", async () => {
    const theme = allThemes().find((x) => x.id === currentThemeId()) ?? BUILTIN_THEMES[0];
    const json = JSON.stringify({ name: theme.name, scheme: theme.scheme, vars: theme.vars }, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      msg("Current theme copied to clipboard as JSON.");
    } catch {
      $<HTMLTextAreaElement>("imp-paste").value = json;
      $("imp-paste").classList.remove("hidden");
      msg("Here's the theme JSON — copy it to share.");
    }
  });

  // Built-in background presets. Picking one clears any uploaded photo so the
  // preset is what shows.
  $("list").querySelectorAll<HTMLElement>("[data-preset]").forEach((el) =>
    el.addEventListener("click", async () => {
      await idbPut("bg", null);
      store.set("bgPreset", el.dataset.preset!);
      await applyBackground();
      renderAppearance();
    }),
  );

  // Background image.
  $("bg-file").addEventListener("click", () => $("bg-input").click());
  $<HTMLInputElement>("bg-input").addEventListener("change", async (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const blob = await processImage(file);
      await idbPut("bg", blob);
      await applyBackground();
      renderAppearance();
    } catch {
      msg("Couldn't use that image.", true);
    }
  });
  $("bg-remove").addEventListener("click", async () => {
    await idbPut("bg", null);
    await applyBackground();
    renderAppearance();
  });
  $<HTMLInputElement>("bg-dim-range").addEventListener("input", (ev) => {
    store.set("bgDim", Number((ev.target as HTMLInputElement).value));
    setBgVars();
  });
  $<HTMLInputElement>("bg-blur-range").addEventListener("input", (ev) => {
    store.set("bgBlur", Number((ev.target as HTMLInputElement).value));
    setBgVars();
  });

  // Fill the thumbnail from the current background, if any.
  if (bgObjectUrl) {
    const thumb = $("bg-thumb");
    thumb.style.backgroundImage = `url("${bgObjectUrl}")`;
    thumb.classList.add("show");
  }
}

// ---------- Details: movies ----------

function openDetails(html: string) {
  $("details-body").innerHTML = html;
  $("details").classList.remove("hidden");
}
const closeDetails = () => $("details").classList.add("hidden");

async function showMovie(item: Item) {
  openDetails(`<div class="status">Loading…</div>`);
  let info: Json = {};
  let data: Json = {};
  try {
    const res = await xtream<Json>("get_vod_info", { vod_id: item.id }, item.source);
    info = res?.info && !Array.isArray(res.info) ? res.info : {};
    data = res?.movie_data ?? {};
  } catch {
    /* fall back to list data */
  }
  const ext = data.container_extension || item.ext;
  const poster = img(info.movie_image || info.cover_big || item.icon);
  const year = String(info.releasedate ?? info.release_date ?? "").slice(0, 4);
  const meta = [year, info.duration, info.genre, info.rating ? `★ ${info.rating}` : ""].filter(Boolean).join(" · ");
  const saved = store.get<number>(posKey("movie", item.id, item.source), 0);
  openDetails(`
    <div class="d-head">
      ${poster ? `<img src="${poster}" alt="">` : ""}
      <div>
        <h3>${esc(info.name || item.name)}</h3>
        <div class="d-meta">${esc(meta)}</div>
        <div class="d-plot">${esc(info.plot || info.description || "")}</div>
        ${info.director ? `<p class="muted">Director: ${esc(info.director)}</p>` : ""}
        ${info.cast ? `<p class="muted">Cast: ${esc(info.cast)}</p>` : ""}
        <button class="primary" id="d-play">${saved ? `Resume from ${fmtDur(saved)}` : "Play"}</button>
        ${saved ? `<button class="primary" id="d-restart" style="background:var(--panel-2);color:var(--text)">Start over</button>` : ""}
      </div>
    </div>`);
  const movie: Item = { ...item, ext };
  const dur = durSecs(info.duration_secs, info.duration);
  $("d-play").addEventListener("click", () => playVod(movie, item.name, saved, dur));
  $("d-restart")?.addEventListener("click", () => playVod(movie, item.name, 0, dur));
}

/** Duration in seconds from an Xtream `duration_secs` number or `HH:MM:SS` string. */
function durSecs(secs: unknown, hhmmss: unknown): number {
  const n = Number(secs);
  if (isFinite(n) && n > 0) return n;
  const parts = String(hhmmss ?? "").split(":").map(Number);
  if (parts.length === 3 && parts.every((p) => isFinite(p))) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2 && parts.every((p) => isFinite(p))) return parts[0] * 60 + parts[1];
  return 0;
}

const fmtDur = (secs: number) => {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};

// ---------- In-player browse drawer (L / left edge) ----------
// Lets you switch channels or episodes without leaving the fullscreen player.
type BrowseCtx =
  | { kind: "live" }
  | {
      kind: "series";
      info: Json;
      bySeason: Map<string, Json[]>;
      seasons: string[];
      source?: string;
      seriesName: string;
      season: string;
    };
let browseCtx: BrowseCtx | null = null;
let browseOpen = false;

// ---------- Details: series ----------

async function showSeries(item: Item) {
  openDetails(`<div class="status">Loading…</div>`);
  let res: Json;
  try {
    res = await xtream<Json>("get_series_info", { series_id: item.id }, item.source);
  } catch (e) {
    return openDetails(`<p class="error">${esc(e)}</p>`);
  }
  const info: Json = res?.info ?? {};
  // `episodes` is either { "1": [...], "2": [...] } or an array of arrays.
  const bySeason = new Map<string, Json[]>();
  const rawEps = res?.episodes ?? {};
  if (Array.isArray(rawEps)) {
    rawEps.flat().forEach((e: Json) => {
      const s = String(e.season ?? 1);
      bySeason.set(s, [...(bySeason.get(s) ?? []), e]);
    });
  } else {
    Object.entries(rawEps).forEach(([s, eps]) => bySeason.set(String(s), asArray(eps)));
  }
  const seasons = [...bySeason.keys()].sort((a, b) => Number(a) - Number(b));
  const poster = img(info.cover || item.icon);
  const meta = [String(info.releaseDate ?? "").slice(0, 4), info.genre, info.rating ? `★ ${info.rating}` : ""].filter(Boolean).join(" · ");

  openDetails(`
    <div class="d-head">
      ${poster ? `<img src="${poster}" alt="">` : ""}
      <div>
        <h3>${esc(info.name || item.name)}</h3>
        <div class="d-meta">${esc(meta)}</div>
        <div class="d-plot">${esc(info.plot || "")}</div>
        ${info.cast ? `<p class="muted">Cast: ${esc(info.cast)}</p>` : ""}
      </div>
    </div>
    <div class="seasons">${seasons.map((s, i) => `<button data-season="${esc(s)}" class="${i === 0 ? "active" : ""}">Season ${esc(s)}</button>`).join("")}</div>
    <div id="eps"></div>`);

  const renderSeason = (s: string) => {
    const eps = (bySeason.get(s) ?? []).slice().sort((a, b) => Number(a.episode_num) - Number(b.episode_num));
    $("eps").innerHTML = eps.length
      ? eps
          .map((e) => {
            const saved = store.get<number>(posKey("series", String(e.id), item.source), 0);
            const dur = e.info?.duration ?? "";
            return `<button class="ep" data-ep="${esc(e.id)}">
              <span class="ep-n">${esc(e.episode_num)}</span>
              <span class="ep-t">${esc(e.title)}<div class="ep-d">${esc(dur)}${saved ? ` <span class="progress">· resume ${fmtDur(saved)}</span>` : ""}</div></span>
            </button>`;
          })
          .join("")
      : `<p class="muted">No episodes.</p>`;
    // Build a queue for this season so "autoplay next episode" can advance.
    const queue: QueueEntry[] = eps.map((e) => ({
      item: { kind: "series", id: String(e.id), name: e.title, icon: "", ext: e.container_extension || "mp4", source: item.source },
      title: `${info.name || item.name} · S${s}E${e.episode_num}`,
      dur: durSecs(e.info?.duration_secs, e.info?.duration),
    }));
    $("eps").querySelectorAll<HTMLButtonElement>(".ep").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = eps.findIndex((x) => String(x.id) === b.dataset.ep);
        if (idx < 0) return;
        browseCtx = { kind: "series", info, bySeason, seasons, source: item.source, seriesName: info.name || item.name, season: s };
        playFromQueue(queue, idx);
      }),
    );
  };
  $("details-body").querySelectorAll<HTMLButtonElement>(".seasons button").forEach((b) =>
    b.addEventListener("click", () => {
      $("details-body").querySelectorAll(".seasons button").forEach((x) => x.classList.toggle("active", x === b));
      renderSeason(b.dataset.season!);
    }),
  );
  if (seasons.length) renderSeason(seasons[0]);
  else $("eps").innerHTML = `<p class="muted">No episodes listed.</p>`;
}

// ---------- Player ----------

const video = $<HTMLVideoElement>("video");
let hls: Hls | null = null;
let ts: mpegts.Player | null = null;
let currentUpstream = "";
let liveIndex = -1; // position in the channel list, for PageUp/PageDown zapping
let liveList: Item[] = [];
let resumeKey = "";
let epgTimer = 0;

/** Tears down the media element and any hls/ts engine, without touching state. */
function stopMediaOnly() {
  mediaSwitching = true;
  hls?.destroy();
  hls = null;
  if (ts) {
    try {
      ts.pause();
      ts.unload();
      ts.detachMediaElement();
      ts.destroy();
    } catch {
      /* already torn down */
    }
    ts = null;
  }
  video.removeAttribute("src");
  video.load();
}

function stopPlayback() {
  if (mpvActive()) void mpvStop();
  mpvMuted = false;
  setMpvLayout(false);
  stopMediaOnly();
  clearInterval(epgTimer);
  clearTimeout(vodWatchdog);
  vodWatchdog = 0;
  escalating = false;
  transcodeRun++;
  // Tell the backend to kill any ffmpeg HLS session so it stops transcoding.
  if (proxyBase) converterStopped = fetch(`${proxyBase}/hlsstop`).catch(() => {});
  resumeKey = "";
  currentUpstream = "";
  vod = null;
  clearSubs();
  audioTracks = [];
  subTracks = [];
  tracksFor = "";
  directTracksFor = "";
  closeTrackMenus();
  updateTrackButtons();
  $("tbar").classList.add("hidden");
  hideLoading();
}

/** Shows native controls for direct/live playback, or the custom strip (with a
 *  working seek bar) while transcoding. */
// WebKit's built-in <video> controls (live TV / direct play) hide on their own
// schedule, which left their volume and fullscreen buttons up after Tuner's
// chrome had faded. Track them so the idle timer hides them too.
let nativeCtl = false;
function setNativeControls(native: boolean) {
  nativeCtl = native;
  video.controls = native;
  $("tbar").classList.toggle("hidden", native);
  if (!native) updateTbar();
}

function openPlayer(title: string) {
  closeDetails();
  $("p-title").textContent = title;
  $("p-epg").textContent = "";
  hideError();
  nativeCtl = true;
  video.controls = true;
  $("tbar").classList.add("hidden");
  $("player").classList.remove("hidden");
  closeBrowse();
  updateBrowseAffordance();
  showControls();
  if (settings().rememberVolume) {
    const v = store.get<number>("volume", 1);
    video.volume = Math.min(1, Math.max(0, v));
  }
}

// Persist volume for "remember volume".
video.addEventListener("volumechange", () => {
  if (settings().rememberVolume) store.set("volume", video.volume);
});

function closePlayer() {
  saveResume();
  stopPlayback();
  quality = null; // the resolution choice lasts for one viewing, not forever
  if (windowFs) void toggleWindowFullscreen();
  closeBrowse();
  stopControlsIdle();
  browseCtx = null;
  $("player").classList.add("hidden");
}

// ---------- In-player browse drawer ----------

// Window-level fullscreen, used while the native player is up: WebKit's HTML
// element fullscreen moves the webview into a separate fullscreen window, which
// would leave mpv's picture (drawn in the main window) behind.
let windowFs = false;
async function toggleWindowFullscreen(): Promise<void> {
  windowFs = await invoke<boolean>("toggle_window_fullscreen").catch(() => windowFs);
}
function playerFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
    return;
  }
  if (mpvActive() || windowFs) {
    void toggleWindowFullscreen();
    return;
  }
  $("player").requestFullscreen().catch(() => {});
}

// ---------- Auto-hiding controls ----------
// The overlay controls fade out after a few idle seconds and come back on any
// mouse movement — but never while paused, or while a menu or the browse drawer
// is open (you're interacting with them).
let idleTimer = 0;

function controlsPinned(): boolean {
  return (
    (mpvActive() ? mpvPaused() : video.paused) ||
    browseOpen ||
    MENUS.some((id) => !$(id).classList.contains("hidden"))
  );
}

function showControls() {
  $("player").classList.remove("idle");
  if (mpvActive()) mpvLiftSubs(true);
  if (nativeCtl && !video.controls) video.controls = true;
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    if (!$("player").classList.contains("hidden") && !controlsPinned()) {
      $("player").classList.add("idle");
      if (mpvActive()) mpvLiftSubs(false);
      if (nativeCtl) video.controls = false;
    }
  }, 3000);
}

function stopControlsIdle() {
  clearTimeout(idleTimer);
  idleTimer = 0;
  $("player").classList.remove("idle");
  if (nativeCtl) video.controls = true;
}

$("player").addEventListener("mousemove", showControls);
video.addEventListener("pause", showControls);
video.addEventListener("play", showControls);
$("p-full").addEventListener("click", playerFullscreen);
// Some players/webviews fullscreen the bare <video>, which hides our overlay
// (and its Audio/Subtitles buttons). Redirect that to the whole player.
for (const ev of ["fullscreenchange", "webkitfullscreenchange"]) {
  document.addEventListener(ev, () => {
    const fsEl = document.fullscreenElement || (document as any).webkitFullscreenElement;
    if (fsEl === video) {
      const back = () => $("player").requestFullscreen().catch(() => {});
      document.exitFullscreen().then(back).catch(back);
    }
    showControls();
  });
}

function browseAvailable(): boolean {
  if (!browseCtx) return false;
  if (browseCtx.kind === "live") return liveList.length > 1;
  return browseCtx.seasons.length > 0;
}

function updateBrowseAffordance() {
  $("player").classList.toggle("has-browse", browseAvailable());
}

function openBrowse() {
  if (!browseAvailable()) return;
  browseOpen = true;
  $("p-browse").classList.remove("hidden");
  $("player").classList.add("browsing");
  const s = $<HTMLInputElement>("pb-search");
  s.value = "";
  renderBrowse("");
  setTimeout(() => s.focus(), 30);
}

function closeBrowse() {
  browseOpen = false;
  $("p-browse").classList.add("hidden");
  $("player").classList.remove("browsing");
}

function toggleBrowse() {
  browseOpen ? closeBrowse() : openBrowse();
}

function sortedEps(eps: Json[]): Json[] {
  return eps.slice().sort((a, b) => Number(a.episode_num) - Number(b.episode_num));
}

function renderBrowse(q: string) {
  if (!browseCtx) return;
  const needle = q.trim().toLowerCase();
  const body = $("pb-body");

  if (browseCtx.kind === "live") {
    $("pb-title").textContent = "Channels";
    $("pb-tabs").innerHTML = "";
    const cur = liveList[liveIndex];
    const rows = liveList.filter((c) => !needle || c.name.toLowerCase().includes(needle) || (c.num ?? "").includes(needle));
    body.innerHTML = rows.length
      ? rows
          .map((c) => {
            const active = cur && c.id === cur.id && c.source === cur.source;
            const ic = img(c.icon);
            return `<button class="pb-row${active ? " active" : ""}" data-live="${esc(c.id)}" data-src="${esc(c.source ?? "")}">
              <span class="pb-ic">${ic ? `<img src="${ic}" alt="" loading="lazy">` : esc(c.num ?? "")}</span>
              <span class="pb-name"><b>${esc(c.name)}</b></span></button>`;
          })
          .join("")
      : `<p class="pb-empty">No channels match.</p>`;
    body.querySelectorAll<HTMLButtonElement>(".pb-row").forEach((b) =>
      b.addEventListener("click", () => {
        const next = liveList.find((c) => c.id === b.dataset.live && (c.source ?? "") === b.dataset.src);
        if (next) {
          closeBrowse();
          playLive(next);
        }
      }),
    );
    return;
  }

  // Series: season tabs + episode list with artwork and progress.
  const ctx = browseCtx;
  $("pb-title").textContent = ctx.seriesName;
  $("pb-tabs").innerHTML = ctx.seasons
    .map((s) => `<button class="pb-tab${s === ctx.season ? " active" : ""}" data-season="${esc(s)}">S${esc(s)}</button>`)
    .join("");
  $("pb-tabs")
    .querySelectorAll<HTMLButtonElement>(".pb-tab")
    .forEach((b) =>
      b.addEventListener("click", () => {
        ctx.season = b.dataset.season!;
        renderBrowse($<HTMLInputElement>("pb-search").value);
      }),
    );

  const all = sortedEps(ctx.bySeason.get(ctx.season) ?? []);
  const eps = all.filter(
    (e) => !needle || String(e.title).toLowerCase().includes(needle) || String(e.episode_num).includes(needle),
  );
  const curId = vod?.item.id;
  body.innerHTML = eps.length
    ? eps
        .map((e) => {
          const saved = store.get<number>(posKey("series", String(e.id), ctx.source), 0);
          const dur = durSecs(e.info?.duration_secs, e.info?.duration);
          const pct = dur && saved ? Math.min(100, Math.round((saved / dur) * 100)) : 0;
          const art = img(e.info?.movie_image || e.info?.cover_big || ctx.info.cover);
          const active = String(e.id) === curId;
          return `<button class="pb-row ep${active ? " active" : ""}" data-ep="${esc(e.id)}">
            <span class="pb-art">${art ? `<img src="${art}" alt="" loading="lazy">` : ""}${active ? `<span class="pb-now">▶</span>` : ""}</span>
            <span class="pb-name"><b>${esc(e.episode_num)}. ${esc(e.title)}</b>
              <span class="pb-sub">${esc(e.info?.duration ?? "")}${saved ? " · resume" : ""}</span>
              ${pct ? `<span class="pb-bar"><i style="width:${pct}%"></i></span>` : ""}</span></button>`;
        })
        .join("")
    : `<p class="pb-empty">No episodes.</p>`;

  const queue: QueueEntry[] = all.map((e) => ({
    item: { kind: "series" as Kind, id: String(e.id), name: e.title, icon: "", ext: e.container_extension || "mp4", source: ctx.source },
    title: `${ctx.seriesName} · S${ctx.season}E${e.episode_num}`,
    dur: durSecs(e.info?.duration_secs, e.info?.duration),
  }));
  body.querySelectorAll<HTMLButtonElement>(".pb-row.ep").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = all.findIndex((x) => String(x.id) === b.dataset.ep);
      if (idx < 0) return;
      closeBrowse();
      playFromQueue(queue, idx);
    }),
  );
}

function showError(msg: string) {
  hideLoading();
  const el = $("p-error");
  el.innerHTML = `${esc(msg)}<br><br><span class="muted">Try “Open in VLC” at the top right.</span>`;
  el.classList.remove("hidden");
}
const hideError = () => $("p-error").classList.add("hidden");
const showLoading = () => $("p-loading").classList.remove("hidden");
const hideLoading = () => $("p-loading").classList.add("hidden");

let mediaSwitching = false;

video.addEventListener("error", () => {
  if (mediaSwitching) return; // error from tearing down the previous source
  if (hls || ts) return; // those report their own errors
  if (!currentUpstream) return;
  if (vod) return vodPlaybackFailed(); // escalate: direct -> transcode -> VLC
  showError("This video's format isn't supported by the built-in player.");
});
video.addEventListener("playing", () => {
  hideError();
  hideLoading();
});

$("p-external").addEventListener("click", async () => {
  if (!currentUpstream) return;
  try {
    await invoke("open_external", { url: currentUpstream });
    closePlayer();
  } catch (e) {
    showError(String(e));
  }
});

$("btn-audio").addEventListener("click", (e) => {
  e.stopPropagation();
  void openAudioMenu();
});
$("btn-subs").addEventListener("click", (e) => {
  e.stopPropagation();
  void openSubMenu();
});
$("btn-speed").addEventListener("click", (e) => {
  e.stopPropagation();
  openSpeedMenu();
});
$("btn-quality").addEventListener("click", (e) => {
  e.stopPropagation();
  openQualityMenu();
});
$("btn-aspect").addEventListener("click", (e) => {
  e.stopPropagation();
  openAspectMenu();
});
// Click elsewhere closes the track menus.
document.addEventListener("click", (e) => {
  if (!(e.target as HTMLElement)?.closest(".p-menu")) closeTrackMenus();
});

function liveFormats(): string[] {
  return asArray(session?.info.user_info?.allowed_output_formats).map(String);
}

async function playLive(item: Item) {
  liveList = filtered().filter((i) => i.kind === "live");
  liveIndex = liveList.findIndex((i) => i.id === item.id && i.source === item.source);
  browseCtx = { kind: "live" };
  openPlayer(item.name);
  stopPlayback();
  video.playbackRate = 1; // speed control is for movies/episodes only

  const formats = liveFormats();
  const canHls = formats.length === 0 || formats.includes("m3u8");
  const canTs = formats.length === 0 || formats.includes("ts");
  const hlsUrl = await invoke<string>("stream_url", { kind: "live", id: item.id, ext: "m3u8", source: item.source });
  const tsUrl = await invoke<string>("stream_url", { kind: "live", id: item.id, ext: "ts", source: item.source });

  const startTs = () => {
    currentUpstream = tsUrl;
    if (!mpegts.getFeatureList().mseLivePlayback) return showError("Live MPEG-TS playback isn't supported here.");
    ts = mpegts.createPlayer({ type: "mpegts", isLive: true, url: proxied(tsUrl) }, { enableStashBuffer: true, liveBufferLatencyChasing: false });
    ts.on(mpegts.Events.ERROR, (_t: string, detail: string) => showError(`Stream error: ${detail}`));
    ts.attachMediaElement(video);
    ts.load();
    Promise.resolve(ts.play()).catch(() => {});
  };

  if (canHls && Hls.isSupported()) {
    currentUpstream = hlsUrl;
    hls = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 30 });
    let fellBack = false;
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      if (!fellBack && canTs) {
        fellBack = true;
        hls?.destroy();
        hls = null;
        updateTrackButtons();
        startTs();
      } else {
        showError(`Couldn't play this channel (${data.details}).`);
      }
    });
    hls.on(Hls.Events.MANIFEST_PARSED, updateTrackButtons); // resolutions are known now
    hls.loadSource(proxied(hlsUrl));
    hls.attachMedia(video);
    video.play().catch(() => {});
  } else if (canHls && video.canPlayType("application/vnd.apple.mpegurl")) {
    currentUpstream = hlsUrl;
    video.src = proxied(hlsUrl);
    video.play().catch(() => {});
  } else {
    startTs();
  }

  loadEpg(item.id, item.source);
  epgTimer = window.setInterval(() => loadEpg(item.id, item.source), 120_000);
}

async function loadEpg(streamId: string, source?: string) {
  try {
    const res = await xtream<Json>("get_short_epg", { stream_id: streamId, limit: "2" }, source);
    const list = asArray(res?.epg_listings);
    const parts = list.slice(0, 2).map((p, i) => {
      const start = Number(p.start_timestamp);
      const end = Number(p.stop_timestamp);
      const time = start ? ` ${hhmm(start)}${end ? `–${hhmm(end)}` : ""}` : "";
      return `${i === 0 ? "Now" : "Next"}: ${b64(p.title)}${time}`;
    });
    $("p-epg").textContent = parts.join("   ·   ");
  } catch {
    $("p-epg").textContent = "";
  }
}

/** Active video-on-demand playback. `offset` is the absolute second the current
 *  media source starts at (0 for direct play; the seek point when transcoding). */
interface Vod {
  item: Item;
  upstream: string;
  durationSecs: number;
  startAt: number;
  stage: "direct" | "audio" | "full";
  offset: number;
  audioIdx: number | null; // chosen audio track (0:a:N), null = ffmpeg default
  subIdx: number | null; // chosen subtitle track (0:s:N), null = off
  needsFull?: boolean; // copying the video failed, so it has to be re-encoded
}
let vod: Vod | null = null;

// Track menus (audio / subtitles), discovered by probing the transcode.
interface Track { i: number; lang: string; title?: string; codec: string; text?: boolean; on?: boolean }
let audioTracks: Track[] = [];
let subTracks: Track[] = [];
let directTracksFor = ""; // the upstream audioTracks was read for during direct play
let tracksFor = ""; // the upstream the current track lists were probed for
let vodWatchdog = 0;
let escalating = false;
let transcodeRun = 0; // bumped per conversion and on stop, so stale ones bow out
let converterStopped: Promise<unknown> = Promise.resolve(); // the last stop request
let lastHlsError = "";

/** The webview often stalls on an unsupported movie without firing an `error`
 *  (black screen, no progress), so we also time out: if playback hasn't advanced
 *  past the first second within `ms`, move to the next playback method. */
function armWatchdog(ms: number) {
  clearTimeout(vodWatchdog);
  vodWatchdog = window.setTimeout(() => {
    if (vod && video.currentTime < 0.6) vodPlaybackFailed();
  }, ms);
}

// Tauri uses WKWebView (WebKit) on macOS and WebView2 (Chromium) on Windows.
// Chromium decodes MKV and more directly; WebKit can't, so on WebKit we skip the
// doomed direct attempt for those containers and transcode immediately.
const IS_WEBKIT = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|CriOS/.test(navigator.userAgent);
const WEBKIT_CANT_PLAY = new Set(["mkv", "avi", "ts", "flv", "wmv", "webm", "ogv", "ogg", "m2ts", "mpg", "mpeg", "divx", "vob", "3gp"]);
function mustTranscode(ext: string): boolean {
  return IS_WEBKIT && WEBKIT_CANT_PLAY.has(ext.toLowerCase().replace(/^\./, ""));
}

// Episode queue, for "autoplay next episode".
interface QueueEntry { item: Item; title: string; dur: number; }
let playQueue: QueueEntry[] = [];
let playQueueIdx = -1;

function playFromQueue(queue: QueueEntry[], idx: number) {
  playQueue = queue;
  playQueueIdx = idx;
  const e = queue[idx];
  playVod(e.item, e.title, store.get<number>(posKey(e.item.kind, e.item.id, e.item.source), 0), e.dur);
}

function playVod(item: Item, title: string, startAt: number, durationSecs = 0) {
  // A single (non-queued) play clears any episode queue.
  if (!playQueue.length || playQueue[playQueueIdx]?.item.id !== item.id) {
    playQueue = [];
    playQueueIdx = -1;
  }
  if (item.kind === "movie") browseCtx = null;
  if (item.kind !== "series") quality = null; // episodes keep it, so autoplay-next does too
  openPlayer(title);
  stopPlayback();
  resumeKey = posKey(item.kind, item.id, item.source);
  invoke<string>("stream_url", { kind: item.kind, id: item.id, ext: item.ext, source: item.source }).then((url) => {
    currentUpstream = url;
    vod = { item, upstream: url, durationSecs, startAt, stage: "direct", offset: 0, audioIdx: null, subIdx: null };
    updateTrackButtons(); // show the Subtitles button for movies/episodes
    // Native engine (mpv) path: no transcode, plays the file as-is. Only on the
    // macOS/WebKit webview, which is the platform that can't demux MKV itself;
    // Windows (Chromium) already direct-plays, so the toggle is a no-op there.
    if (settings().useMpv && IS_WEBKIT) {
      void startMpv(url, startAt);
      return;
    }
    // Skip straight to transcoding when the webview can't play this container,
    // instead of waiting for a direct attempt that will only stall.
    if (transcodeReady && (quality != null || settings().forceTranscode || mustTranscode(item.ext))) {
      void startTranscode("audio", startAt);
      return;
    }
    // Otherwise try the webview's own decoder first; escalate on error or stall.
    setNativeControls(true);
    video.src = proxied(url);
    if (startAt > 0) video.addEventListener("loadedmetadata", () => (video.currentTime = startAt), { once: true });
    video.play().catch(() => {});
    armWatchdog(IS_WEBKIT ? 3500 : 6000);
  });
}

/** Native-engine playback via libmpv. mpv demuxes/decodes the file itself and
 *  renders behind the transparent webview; we show the custom control strip and
 *  drive it from mpv's reported state. Falls back to the ffmpeg/direct pipeline
 *  if mpv can't start (wrapper not bundled, or platform unsupported). */
async function startMpv(url: string, startAt: number): Promise<void> {
  if (!vod) return;
  hideError();
  showLoading();
  setMpvLayout(true);
  setNativeControls(false); // show the custom tbar (seek / play / volume)
  const vol = settings().rememberVolume ? store.get<number>("volume", 1) : video.volume;
  $<HTMLInputElement>("t-vol").value = String(vol);
  $("t-mute").textContent = vol === 0 ? "🔇" : "🔊";
  audioTracks = [];
  subTracks = [];
  tracksFor = "";
  updateTrackButtons();
  const ok = await mpvPlay(proxied(url), startAt, Math.min(1, Math.max(0, vol)), playbackSpeed());
  if (!vod || vod.upstream !== url) return; // superseded while awaiting
  if (!ok) return mpvFallback(startAt);
  syncMpvVideoArea();
  applyAspect();
  void mpvSetResolution(quality);
  $("speed-label").textContent = speedText(playbackSpeed());
}

/** Makes every webview layer transparent (html too: its background paints the
 *  whole canvas) so mpv's picture, drawn behind the webview, shows through. */
function setMpvLayout(on: boolean) {
  document.documentElement.classList.toggle("mpv-playing", on);
  document.body.classList.toggle("mpv-playing", on);
}

/** mpv couldn't start or couldn't open this file: drop the overlay and play it
 *  through the normal pipeline (transcode or the webview's own decoder). */
function mpvFallback(startAt: number) {
  if (!vod) return;
  void mpvStop();
  setMpvLayout(false);
  // mpv numbers tracks from 1 and the converter from 0, so its picks don't carry over.
  vod.audioIdx = null;
  vod.subIdx = null;
  audioTracks = [];
  subTracks = [];
  tracksFor = "";
  const url = vod.upstream;
  if (transcodeReady && (quality != null || settings().forceTranscode || mustTranscode(vod.item.ext))) {
    void startTranscode("audio", startAt);
  } else {
    setNativeControls(true);
    video.src = proxied(url);
    if (startAt > 0) video.addEventListener("loadedmetadata", () => (video.currentTime = startAt), { once: true });
    video.play().catch(() => {});
    armWatchdog(IS_WEBKIT ? 3500 : 6000);
  }
}

/** Keeps mpv's picture in the player's video area, which is the whole window:
 *  the title bar and control strip float over it. */
function syncMpvVideoArea() {
  if (!mpvActive()) return;
  const r = video.getBoundingClientRect();
  const W = window.innerWidth || 1;
  const H = window.innerHeight || 1;
  mpvSetVideoArea(r.left / W, r.top / H, (W - r.right) / W, (H - r.bottom) / H);
}
window.addEventListener("resize", () => syncMpvVideoArea());

/** Loads mpv's own track list into the Audio / Subtitles menus. */
async function loadMpvTracks() {
  const list = await mpvTracks();
  if (!mpvActive() || !vod) return;
<<<<<<< HEAD
  audioTracks = list.filter((t) => t.kind === "audio").map((t) => ({ i: t.id, lang: t.lang, codec: t.codec }));
  subTracks = list.filter((t) => t.kind === "sub").map((t) => ({ i: t.id, lang: t.lang, codec: t.codec, text: true }));
=======
  audioTracks = list.filter((t) => t.kind === "audio").map((t) => ({ i: t.id, lang: t.lang, title: t.title, codec: t.codec }));
  subTracks = list.filter((t) => t.kind === "sub").map((t) => ({ i: t.id, lang: t.lang, title: t.title, codec: t.codec, text: true }));
>>>>>>> fix/audio-tracks-and-overlay
  const v = list.find((t) => t.kind === "video" && t.selected);
  if (v) setSourceSize(vod.upstream, v.w, v.h);
  const a = list.find((t) => t.kind === "audio" && t.selected);
  const sub = list.find((t) => t.kind === "sub" && t.selected);
  vod.audioIdx = a ? a.id : null;
  vod.subIdx = sub ? sub.id : null;
  tracksFor = vod.upstream;
  updateTrackButtons();
}

// Mirror mpv's playback state into the control strip, and handle end-of-file
// (resume reset + autoplay-next), matching the <video> "ended" behaviour.
let mpvLastSave = 0;
let mpvWasPaused = false;
mpvOn({
  update: () => {
    if (!mpvActive()) return;
    updateTbar();
    if (mpvBuffering()) showLoading();
    else if (mpvCurrentTime() > 0 || mpvPaused()) hideLoading();
    // Keep the controls up while paused, like the <video> path does.
    if (mpvPaused() !== mpvWasPaused) {
      mpvWasPaused = mpvPaused();
      showControls();
    }
    if (Date.now() - mpvLastSave > 5000) {
      mpvLastSave = Date.now();
      saveResume();
    }
  },
  ended: () => {
    if (!mpvActive() || !vod) return;
    if (resumeKey) store.set(resumeKey, 0);
    const dur = mpvDuration() || vod.durationSecs;
    if (vod.item && dur) recordHistory(vod.item, dur, dur);
    if (settings().autoplayNext && playQueueIdx >= 0 && playQueueIdx + 1 < playQueue.length) {
      playFromQueue(playQueue, playQueueIdx + 1);
    }
  },
  error: (msg) => {
    if (!mpvActive() || !vod) return;
    console.warn("[mpv] playback error, falling back:", msg);
    lastHlsError = `native player: ${msg}`;
    mpvFallback(currentVodTime() || vod.startAt);
  },
  loaded: () => {
    syncMpvVideoArea();
    void loadMpvTracks();
  },
});

/** Steps to the next playback method: direct -> audio transcode -> full -> give up. */
function vodPlaybackFailed(): void {
  if (!vod || escalating) return;
  const resumeAt = currentVodTime() || vod.startAt;
  if (vod.stage === "direct" && transcodeReady) {
    void startTranscode("audio", resumeAt);
    return;
  }
  if (vod.stage === "full" && quality != null) {
    // The chosen resolution couldn't be made; go back to the original picture.
    quality = null;
    updateTrackButtons();
    toast("Couldn't change the resolution. Playing the original.");
    void startTranscode(vod.needsFull ? "full" : "audio", resumeAt);
    return;
  }
  if (vod.stage === "audio" && transcodeReady) {
    vod.needsFull = true;
    void startTranscode("full", vod.offset || resumeAt);
    return;
  }
  clearTimeout(vodWatchdog);
  if (!IS_WEBKIT) stopMediaOnly(); // stop hls.js retrying behind the error
  showError("This video couldn't be played in the app.");
  // Surface a full diagnostic (ffmpeg found? paths? log? player error?).
  invoke<string>("diagnostics")
    .then((d) => {
      const extra = lastHlsError ? `\n--- player ---\n${lastHlsError}` : "";
      $("p-error").insertAdjacentHTML(
        "beforeend",
        `<br><br><span class="muted" style="font-size:11px;white-space:pre-wrap;text-align:left;display:block">${esc(d + extra)}</span>`,
      );
    })
    .catch(() => {});
}

/** Plays the stream through ffmpeg as HLS (works in WKWebView, unlike a piped
 *  MP4), starting at `atSeconds`. */
async function startTranscode(mode: "audio" | "full", atSeconds: number): Promise<void> {
  if (!vod) return;
  if (quality != null) mode = "full"; // resizing the picture means re-encoding it
  const run = ++transcodeRun;
  const upstream = vod.upstream;
  vod.stage = mode;
  vod.offset = Math.max(0, Math.floor(atSeconds));
  escalating = true; // cleared on loadstart of the new source
  hideError();
  showLoading();
  stopMediaOnly();
  setNativeControls(false);
  updateTbar();

  // Ask the backend to start the ffmpeg HLS session. It only returns once the
  // playlist and first segment exist, so the player won't 404 and give up.
  // A stop still on its way (from the previous title) would end the new session.
  await converterStopped;
  if (!vod || run !== transcodeRun) return;
  let playlist: string;
  let sessionId: string;
  try {
    let q = `u=${encodeURIComponent(upstream)}&mode=${mode}&start=${vod.offset}`;
    if (vod.audioIdx != null) q += `&audio=${vod.audioIdx}`;
    if (vod.subIdx != null) q += `&sub=${vod.subIdx}`;
    if (quality != null) q += `&height=${quality}`;
    const res = await fetch(`${proxyBase}/hlsstart?${q}`);
    if (!res.ok) {
      lastHlsError = (await res.text().catch(() => "")).slice(0, 400);
      throw new Error(`hlsstart ${res.status}`);
    }
    sessionId = (await res.text()).trim();
    playlist = `${proxyBase}/hls/${sessionId}/index.m3u8`;
  } catch {
    if (run !== transcodeRun) return; // superseded while awaiting
    if (!IS_WEBKIT || quality != null) {
      // No new source will load, so clear this here; otherwise the call below
      // is ignored and "Preparing stream…" stays up forever.
      escalating = false;
    }
    return vodPlaybackFailed();
  }
  if (!vod || run !== transcodeRun) return; // superseded while awaiting

  // Subtitles: poll the growing WebVTT sidecar; otherwise clear any track.
  if (vod.subIdx != null) startSubPolling(sessionId);
  else clearSubs();
  // Learn the audio/subtitle tracks of this source from ffmpeg's own log.
  void probeTracks(upstream);

  // On WebKit (Safari / WKWebView) play the HLS natively: it hands fMP4 to
  // AVFoundation, which hardware-decodes HEVC and H.264 via VideoToolbox. hls.js
  // (used on Windows/Chromium) goes through MSE, which won't decode HEVC — so
  // routing WebKit to the native element is what makes the copied HEVC actually
  // play instead of escalating to a full re-encode.
  if (!IS_WEBKIT && Hls.isSupported()) {
    // startPosition: the growing playlist looks like a live stream to hls.js, so
    // without it a fast conversion starts at the newest part, not the beginning.
    hls = new Hls({ startPosition: 0, manifestLoadingMaxRetry: 8, levelLoadingMaxRetry: 8, fragLoadingMaxRetry: 8 });
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (data.fatal) {
        lastHlsError = `${data.type}/${data.details}`;
        vodPlaybackFailed();
      }
    });
    hls.loadSource(playlist);
    hls.attachMedia(video);
    video.play().catch(() => {});
  } else {
    // Native HLS (Safari/WKWebView, and the fallback everywhere): plays fMP4
    // directly with hardware decode.
    video.src = playlist;
    video.play().catch(() => {});
  }
  // The manifest is ready now; if frames still don't come, escalate.
  armWatchdog(12000);
}

/** Absolute position in the movie, accounting for the transcode offset. */
function currentVodTime(): number {
  if (!vod) return 0;
  if (mpvActive()) return mpvCurrentTime();
  const base = vod.stage === "direct" ? 0 : vod.offset;
  return base + (isFinite(video.currentTime) ? video.currentTime : 0);
}

/** Space-bar play/pause for movies and shows. */
function togglePlay() {
  if (mpvActive()) {
    void mpvTogglePause();
    return;
  }
  if (video.paused) video.play().catch(() => {});
  else video.pause();
}

/** Arrow-key ±10s skip. Native seek when playing directly; otherwise restart
 *  the transcode at the new point (ffmpeg -ss), same as the seek bar. */
function seekRelative(delta: number) {
  if (!vod) return;
  if (mpvActive()) {
    void mpvSeekRel(delta);
    return;
  }
  const dur = vod.durationSecs || (isFinite(video.duration) ? video.duration : 0);
  let target = currentVodTime() + delta;
  if (target < 0) target = 0;
  if (dur && target > dur - 1) target = Math.max(0, dur - 1);
  if (vod.stage === "direct") {
    video.currentTime = target;
  } else {
    startTranscode(vod.stage, target);
  }
}

// ---------- Audio tracks & subtitles ----------

/** Reads the current transcode's track list from ffmpeg's log (no extra
 *  provider connection). Only valid while transcoding. */
async function probeTracks(forUpstream: string) {
  try {
    const r = await fetch(`${proxyBase}/probe`, { cache: "no-store" });
    const j = await r.json();
    if (vod?.upstream !== forUpstream) return; // another title started meanwhile
    audioTracks = Array.isArray(j.audio) ? j.audio : [];
    subTracks = (Array.isArray(j.subs) ? j.subs : []).filter((s: Track) => s.text);
    tracksFor = forUpstream;
<<<<<<< HEAD
=======
    // ffmpeg chose the track itself; hold on to it, so turning on subtitles or
    // changing the resolution doesn't change the language.
    if (vod.audioIdx == null) vod.audioIdx = audioTracks.find((t) => t.on)?.i ?? null;
>>>>>>> fix/audio-tracks-and-overlay
    if (j.video) setSourceSize(forUpstream, Number(j.video.w), Number(j.video.h));
  } catch {
    if (vod?.upstream !== forUpstream) return;
    audioTracks = [];
    subTracks = [];
  }
  updateTrackButtons();
}

/** Reads the audio tracks of a file that's playing directly. Returns whether
 *  that worked. */
async function readDirectTracks(forUpstream: string): Promise<boolean> {
  try {
    const r = await fetch(`${proxyBase}/tracks?u=${encodeURIComponent(forUpstream)}`, { cache: "no-store" });
    if (!r.ok) return false;
    const j = await r.json();
    if (!Array.isArray(j.audio)) return false;
    if (vod?.upstream !== forUpstream || vod.stage !== "direct") return true; // moved on meanwhile
    audioTracks = j.audio;
    // Not `tracksFor`: subtitles still need the converter, which sets it.
    directTracksFor = forUpstream;
    return true;
  } catch {
    return false;
  }
}

function trackLabel(t: Track, fallback: string): string {
  const lang = t.lang && t.lang.toLowerCase() !== "und" ? LANG_NAMES[t.lang.toLowerCase()] ?? t.lang.toUpperCase() : "";
  // The track's own name tells apart two dubs in one language.
  const title = t.title && t.title.toLowerCase() !== lang.toLowerCase() ? t.title : "";
  const name = [lang, title].filter(Boolean).join(" · ") || fallback;
  return t.codec ? `${name} · ${t.codec.toUpperCase()}` : name;
}

// A few common ISO-639 codes to friendly names; anything else shows the code.
const LANG_NAMES: Record<string, string> = {
  eng: "English", en: "English", spa: "Spanish", es: "Spanish", fre: "French", fra: "French", fr: "French",
  ger: "German", deu: "German", de: "German", ita: "Italian", it: "Italian", por: "Portuguese", pt: "Portuguese",
  rus: "Russian", ru: "Russian", jpn: "Japanese", ja: "Japanese", kor: "Korean", ko: "Korean", chi: "Chinese",
  zho: "Chinese", zh: "Chinese", ara: "Arabic", ar: "Arabic", hin: "Hindi", hi: "Hindi", dut: "Dutch", nld: "Dutch",
  pol: "Polish", pl: "Polish", tur: "Turkish", tr: "Turkish", swe: "Swedish", nor: "Norwegian", dan: "Danish", fin: "Finnish",
};

/** Shows the Audio and Subtitles buttons whenever a movie/episode is playing. The
 *  tracks aren't known during direct play, so the menus look them up on demand. */
function updateTrackButtons() {
  const isVod = !!vod;
  $("btn-subs").classList.toggle("hidden", !isVod);
  $("btn-audio").classList.toggle("hidden", !isVod);
  $("btn-subs").classList.toggle("on", !!vod && vod.subIdx != null);
  $("btn-speed").classList.toggle("hidden", !isVod);
  $("btn-speed").classList.toggle("on", isVod && playbackSpeed() !== 1);
  $("speed-label").textContent = speedText(playbackSpeed());
  $("btn-quality").classList.toggle("hidden", !(isVod || liveLevels().length > 1));
  $("btn-quality").classList.toggle("on", isVod ? quality != null : !!hls && !hls.autoLevelEnabled);
  $("quality-label").textContent = isVod && quality != null ? resName(quality) : "Quality";
}

const MENUS = ["audio-menu", "sub-menu", "speed-menu", "quality-menu", "aspect-menu"];
function closeTrackMenus() {
  for (const id of MENUS) $(id).classList.add("hidden");
}
/** Opens one player menu (closing the others), or closes it if it was open.
 *  Returns whether it's open now. */
function toggleMenu(id: string): boolean {
  const open = $(id).classList.contains("hidden");
  closeTrackMenus();
  $(id).classList.toggle("hidden", !open);
  return open;
}

function renderAudioMenu() {
  const menu = $("audio-menu");
  if (!audioTracks.length) {
    menu.innerHTML = `<div class="p-opt-empty">Couldn't read this title's languages.</div>`;
    return;
  }
  const first = mpvActive() ? 1 : 0; // mpv numbers its tracks from 1
  menu.innerHTML = audioTracks
    .map((t) => {
      const on = vod?.audioIdx === t.i || (vod?.audioIdx == null && t.i === 0);
      return `<button class="p-opt${on ? " on" : ""}" data-audio="${t.i}">${esc(trackLabel(t, `Track ${t.i - first + 1}`))}</button>`;
    })
    .join("") + (audioTracks.length === 1 ? `<div class="p-opt-empty">This title has one language.</div>` : "");
  menu.querySelectorAll<HTMLButtonElement>("[data-audio]").forEach((b) =>
    b.addEventListener("click", () => selectAudio(Number(b.dataset.audio))),
  );
}

function renderSubMenu() {
  const menu = $("sub-menu");
  if (!subTracks.length) {
    menu.innerHTML = `<div class="p-opt-empty">No subtitles in this title.</div>`;
    return;
  }
  const off = vod?.subIdx == null;
  menu.innerHTML =
    `<button class="p-opt${off ? " on" : ""}" data-sub="off">Off</button>` +
    subTracks
      .map((t) => {
        const on = vod?.subIdx === t.i;
        return `<button class="p-opt${on ? " on" : ""}" data-sub="${t.i}">${esc(trackLabel(t, `Track ${t.i + 1}`))}</button>`;
      })
      .join("");
  menu.querySelectorAll<HTMLButtonElement>("[data-sub]").forEach((b) =>
    b.addEventListener("click", () => selectSub(b.dataset.sub === "off" ? null : Number(b.dataset.sub))),
  );
}

function selectAudio(i: number) {
  if (!vod) return;
  closeTrackMenus();
  if (vod.audioIdx === i) return;
  vod.audioIdx = i;
  if (mpvActive()) {
    void mpvSetAudio(i); // mpv switches tracks in place
    return;
  }
  // Switching audio means re-running ffmpeg with a different -map, at the
  // current position (this also moves direct play into the converter).
  startTranscode(vod.stage === "direct" ? "audio" : vod.stage, currentVodTime() || vod.offset);
}

function selectSub(i: number | null) {
  if (!vod) return;
  closeTrackMenus();
  if (vod.subIdx === i) return;
  if (mpvActive()) {
    vod.subIdx = i;
    void mpvSetSub(i); // mpv renders subtitles itself, text or bitmap
    updateTrackButtons();
    return;
  }
  if (i == null) {
    // Turn subtitles off: just hide the track; no need to re-run ffmpeg.
    vod.subIdx = null;
    clearSubs();
    updateTrackButtons();
    return;
  }
  vod.subIdx = i;
  // Re-run ffmpeg so it muxes this subtitle to the WebVTT sidecar (and switch
  // out of direct play, which can't produce one).
  startTranscode(vod.stage === "direct" ? "audio" : vod.stage, currentVodTime() || vod.offset);
}

/** Opens the Subtitles menu. In direct play we first switch to the converter so
 *  the tracks can be read and rendered. */
async function openSubMenu() {
  const menu = $("sub-menu");
  if (!toggleMenu("sub-menu")) return;
  if (vod && mpvActive()) {
    if (tracksFor !== vod.upstream) await loadMpvTracks();
  } else if (vod && (vod.stage === "direct" || tracksFor !== vod.upstream)) {
    menu.innerHTML = `<div class="p-opt-empty">Loading subtitles…</div>`;
    if (vod.stage === "direct") {
      await startTranscode("audio", currentVodTime() || 0);
      // Windows: wait for the track list, or the menu says "No subtitles".
      if (!IS_WEBKIT && vod) await probeTracks(vod.upstream);
    } else await probeTracks(vod.upstream);
  }
  renderSubMenu();
}

<<<<<<< HEAD
function openAudioMenu() {
  if (toggleMenu("audio-menu")) renderAudioMenu();
=======
async function openAudioMenu() {
  if (!toggleMenu("audio-menu")) return;
  const v = vod;
  if (v && mpvActive()) {
    if (tracksFor !== v.upstream) await loadMpvTracks();
  } else if (v && tracksFor !== v.upstream && !(v.stage === "direct" && directTracksFor === v.upstream)) {
    $("audio-menu").innerHTML = `<div class="p-opt-empty">Loading languages…</div>`;
    if (v.stage !== "direct") await probeTracks(v.upstream);
    else if (!(await readDirectTracks(v.upstream)) && transcodeReady && vod === v && v.stage === "direct") {
      // Some providers refuse a second connection; the converter needs only one.
      await startTranscode("audio", currentVodTime() || 0);
      if (vod === v) await probeTracks(v.upstream);
    }
  }
  if (vod === v) renderAudioMenu();
>>>>>>> fix/audio-tracks-and-overlay
}

// ---------- Playback speed (movies & episodes) ----------
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
function playbackSpeed(): number {
  const r = store.get<number>("speed", 1);
  return SPEEDS.includes(r) ? r : 1;
}
function speedText(r: number): string {
  return `${r}×`;
}
function applySpeed() {
  if (mpvActive()) void mpvSetSpeed(playbackSpeed());
  else if (vod) video.playbackRate = playbackSpeed();
  $("speed-label").textContent = speedText(playbackSpeed());
}
function renderSpeedMenu() {
  const cur = playbackSpeed();
  $("speed-menu").innerHTML = SPEEDS.map(
    (r) => `<button class="p-opt${r === cur ? " on" : ""}" data-speed="${r}">${speedText(r)}${r === 1 ? " · Normal" : ""}</button>`,
  ).join("");
  $("speed-menu")
    .querySelectorAll<HTMLButtonElement>("[data-speed]")
    .forEach((b) => b.addEventListener("click", () => selectSpeed(Number(b.dataset.speed))));
}
function selectSpeed(r: number) {
  store.set("speed", r);
  applySpeed();
  closeTrackMenus();
}
function openSpeedMenu() {
  if (toggleMenu("speed-menu")) renderSpeedMenu();
}
function stepSpeed(dir: 1 | -1) {
  const i = SPEEDS.indexOf(playbackSpeed());
  const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i + dir))];
  selectSpeed(next);
  toast(`Speed ${speedText(next)}`);
}
// Apply the saved speed to each movie/episode once it loads; keep the label in
// sync if anything else changes the rate.
video.addEventListener("loadedmetadata", () => {
  if (vod) video.playbackRate = playbackSpeed();
});
video.addEventListener("ratechange", () => {
  if (vod) $("speed-label").textContent = speedText(video.playbackRate);
});

// ---------- Aspect ratio ----------
// How the picture is fitted to the player when their shapes differ. Applies to
// everything, live TV included, and is remembered.
type Aspect = "fit" | "fill" | "cover" | "stretch";
const ASPECTS: { id: Aspect; name: string; hint: string }[] = [
  { id: "fit", name: "Original", hint: "Whole picture, black bars if needed" },
  { id: "fill", name: "Fill", hint: "Smaller bars, trims the edges a little" },
  { id: "cover", name: "Cover", hint: "No bars, crops the edges" },
  { id: "stretch", name: "Stretch to screen", hint: "No bars, nothing cropped, distorts" },
];
function aspect(): Aspect {
  const a = store.get<string>("aspect", "fit");
  return ASPECTS.find((x) => x.id === a)?.id ?? "fit";
}
function applyAspect() {
  const a = aspect();
  $("btn-aspect").classList.toggle("on", a !== "fit");
  if (mpvActive()) void mpvSetAspect(a);
  video.style.objectFit = a === "stretch" ? "fill" : a === "fit" ? "contain" : "cover";
  // "Fill" is halfway between fitting and covering. Padding shrinks the area the
  // picture covers to that halfway size; scaling the element instead would
  // scale the webview's own playback controls along with it.
  let padX = 0;
  let padY = 0;
  const { videoWidth: vw, videoHeight: vh, offsetWidth: W, offsetHeight: H } = video;
  if (a === "fill" && !mpvActive() && vw && vh) {
    const fit = Math.min(W / vw, H / vh);
    const scale = (fit + Math.max(W / vw, H / vh)) / 2;
    padX = Math.max(0, (W - vw * scale) / 2);
    padY = Math.max(0, (H - vh * scale) / 2);
  }
  video.style.padding = `${padY}px ${padX}px`;
}
function openAspectMenu() {
  if (!toggleMenu("aspect-menu")) return;
  const menu = $("aspect-menu");
  menu.innerHTML = ASPECTS.map(
    (a) => `<button class="p-opt${a.id === aspect() ? " on" : ""}" data-aspect="${a.id}">${a.name}<small>${a.hint}</small></button>`,
  ).join("");
  menu.querySelectorAll<HTMLButtonElement>("[data-aspect]").forEach((b) =>
    b.addEventListener("click", () => {
      store.set("aspect", b.dataset.aspect);
      applyAspect();
      closeTrackMenus();
    }),
  );
}
video.addEventListener("resize", applyAspect); // the picture's own size changed
new ResizeObserver(applyAspect).observe(video, { box: "border-box" });

// ---------- Resolution ----------
// Providers send a movie or episode in one resolution, so a lower one is made on
// this computer: by the converter, or inside mpv when the native player is on.
// Going above the source adds no detail, so those choices are shown but disabled.
// Live channels only offer the resolutions the channel itself carries.
const RESOLUTIONS = [2160, 1440, 1080, 720, 480, 120];
let quality: number | null = null; // null = original
let source = { url: "", w: 0, h: 0 }; // the original picture's size

const resName = (r: number) => (r === 2160 ? "4K" : `${r}p`);

function setSourceSize(url: string, w: number, h: number) {
  if (!(w > 0 && h > 0)) return;
  source = { url, w, h };
  if (!$("quality-menu").classList.contains("hidden")) renderQualityMenu();
}
video.addEventListener("resize", () => {
  if (vod?.stage === "direct" && !mpvActive()) setSourceSize(vod.upstream, video.videoWidth, video.videoHeight);
});

/** Whether a picture is larger than resolution `r`. Widescreen films are short
 *  (1080p is often 1920x800), so compare against the whole 16:9 frame. The 2%
 *  absorbs encoder padding such as 1920x1088. */
const largerThan = (w: number, h: number, r: number) => h > r * 1.02 || w > ((r * 16) / 9) * 1.02;

function sizeName(w: number, h: number): string {
  const r = RESOLUTIONS.find((x) => !largerThan(w, h, x) && (h >= x * 0.95 || w >= ((x * 16) / 9) * 0.95));
  return r ? resName(r) : `${h}p`;
}

/** The live channel's own resolutions, as hls.js level indexes, highest first. */
function liveLevels(): { i: number; h: number }[] {
  if (vod || !hls) return [];
  const best = new Map<number, number>(); // height -> last (highest bitrate) level
  hls.levels.forEach((l, i) => l.height && best.set(l.height, i));
  return [...best].map(([h, i]) => ({ i, h })).sort((a, b) => b.h - a.h);
}

function renderQualityMenu() {
  const menu = $("quality-menu");
  if (!vod) {
    const auto = !hls || hls.autoLevelEnabled;
    menu.innerHTML =
      `<button class="p-opt${auto ? " on" : ""}" data-level="-1">Auto</button>` +
      liveLevels()
        .map((l) => `<button class="p-opt${!auto && hls?.loadLevel === l.i ? " on" : ""}" data-level="${l.i}">${resName(l.h)}</button>`)
        .join("");
    menu.querySelectorAll<HTMLButtonElement>("[data-level]").forEach((b) =>
      b.addEventListener("click", () => {
        if (hls) hls.nextLevel = Number(b.dataset.level);
        closeTrackMenus();
        updateTrackButtons();
      }),
    );
    return;
  }
  const known = source.url === vod.upstream;
  const canConvert = transcodeReady || mpvActive();
  menu.innerHTML =
    `<button class="p-opt${quality == null ? " on" : ""}" data-res="">Original${known ? ` · ${sizeName(source.w, source.h)}` : ""}</button>` +
    RESOLUTIONS.filter((r) => !known || resName(r) !== sizeName(source.w, source.h))
      .map((r) => {
        const why = !canConvert ? "Needs the converter" : known && !largerThan(source.w, source.h, r) ? "Higher than this video" : "";
        return `<button class="p-opt${quality === r ? " on" : ""}" data-res="${r}"${why ? " disabled" : ""}>${resName(r)}${why ? `<small>${why}</small>` : ""}</button>`;
      })
      .join("");
  menu.querySelectorAll<HTMLButtonElement>("[data-res]").forEach((b) =>
    b.addEventListener("click", () => void selectQuality(b.dataset.res ? Number(b.dataset.res) : null)),
  );
}
function openQualityMenu() {
  if (toggleMenu("quality-menu")) renderQualityMenu();
}

async function selectQuality(r: number | null) {
  closeTrackMenus();
  if (!vod || quality === r) return;
  quality = r;
  updateTrackButtons();
  if (mpvActive()) {
    if (await mpvSetResolution(r)) return; // changes in place
    quality = null;
    updateTrackButtons();
    toast("Couldn't change the resolution.");
    return;
  }
  // Same as switching audio: restart the converter where we are.
  void startTranscode(r == null && !vod.needsFull ? "audio" : "full", currentVodTime() || vod.offset);
}

// --- Subtitle rendering: poll the growing WebVTT sidecar and feed cues in ---

// A <video> can't have addTextTrack tracks removed, so we keep one and reuse it.
let subTrack: TextTrack | null = null;
let subAdded = 0;
let subTimer = 0;
let subSession = "";

function emptyTrack() {
  if (!subTrack) return;
  try {
    while (subTrack.cues && subTrack.cues.length) subTrack.removeCue(subTrack.cues[0]);
  } catch {
    /* ignore */
  }
}

function clearSubs() {
  clearInterval(subTimer);
  subTimer = 0;
  subSession = "";
  subAdded = 0;
  emptyTrack();
  if (subTrack) {
    try {
      subTrack.mode = "disabled";
    } catch {
      /* ignore */
    }
  }
}

function startSubPolling(sessionId: string) {
  clearInterval(subTimer);
  subTimer = 0;
  subAdded = 0;
  subSession = sessionId;
  if (!subTrack) subTrack = video.addTextTrack("subtitles", "Subtitles");
  emptyTrack();
  subTrack.mode = "showing";
  const poll = async () => {
    if (!vod || vod.subIdx == null || subSession !== sessionId || !subTrack) return;
    try {
      const r = await fetch(`${proxyBase}/hls/${sessionId}/sub.vtt`, { cache: "no-store" });
      if (!r.ok) return;
      const cues = parseVtt(await r.text());
      for (let i = subAdded; i < cues.length; i++) {
        try {
          subTrack.addCue(new VTTCue(cues[i].start, cues[i].end, cues[i].text));
        } catch {
          /* bad cue: skip */
        }
      }
      subAdded = cues.length;
    } catch {
      /* not ready yet */
    }
  };
  void poll();
  subTimer = window.setInterval(poll, 2500);
}

interface Cue { start: number; end: number; text: string }

function parseVtt(text: string): Cue[] {
  const out: Cue[] = [];
  for (const block of text.replace(/\r/g, "").split("\n\n")) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    const ti = lines.findIndex((l) => l.includes("-->"));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split("-->").map((s) => s.trim().split(/\s+/)[0]);
    const body = lines.slice(ti + 1).join("\n");
    if (!body) continue;
    const start = vttTime(a);
    const end = vttTime(b);
    if (isFinite(start) && isFinite(end) && end > start) out.push({ start, end, text: body });
  }
  return out;
}

/** "HH:MM:SS.mmm" or "MM:SS.mmm" to seconds. */
function vttTime(s: string): number {
  const parts = s.split(":");
  let secs = 0;
  for (const p of parts) secs = secs * 60 + parseFloat(p);
  return secs;
}

function saveResume() {
  if (!resumeKey) return;
  const t = currentVodTime();
  const dur =
    vod?.durationSecs || (mpvActive() ? mpvDuration() : isFinite(video.duration) ? video.duration : 0);
  if (vod?.item && t >= 15) recordHistory(vod.item, dur, t); // powers Continue Watching
  if (!dur) {
    if (t >= 30) store.set(resumeKey, Math.floor(t));
    return;
  }
  if (t < 30 || t > dur * 0.95) store.set(resumeKey, 0);
  else store.set(resumeKey, Math.floor(t));
}

let lastSave = 0;
video.addEventListener("timeupdate", () => {
  // Real playback progress: cancel the stall watchdog.
  if (vodWatchdog && video.currentTime > 0.6) {
    clearTimeout(vodWatchdog);
    vodWatchdog = 0;
  }
  if (video.currentTime > 0.6) hideLoading();
  if (Date.now() - lastSave > 5000) {
    lastSave = Date.now();
    saveResume();
  }
});
video.addEventListener("ended", () => {
  if (resumeKey) store.set(resumeKey, 0);
  // Mark finished so it drops out of Continue Watching.
  if (vod?.item && vod.durationSecs) recordHistory(vod.item, vod.durationSecs, vod.durationSecs);
  // Autoplay the next episode in the queue.
  if (settings().autoplayNext && playQueueIdx >= 0 && playQueueIdx + 1 < playQueue.length) {
    const next = playQueueIdx + 1;
    playFromQueue(playQueue, next);
  }
});

// ---------- Custom controls (transcode mode) ----------

let seeking = false;

function updateTbar() {
  if (!vod || $("tbar").classList.contains("hidden")) return;
  const cur = currentVodTime();
  // mpv knows its own duration; fall back to the catalogue value otherwise.
  const dur = mpvActive() ? mpvDuration() || vod.durationSecs : vod.durationSecs;
  $("t-cur").textContent = fmtDur(cur);
  $("t-dur").textContent = dur ? fmtDur(dur) : "live";
  const seek = $<HTMLInputElement>("t-seek");
  if (dur && !seeking) {
    seek.max = String(Math.floor(dur));
    seek.value = String(Math.floor(cur));
  }
  const paused = mpvActive() ? mpvPaused() : video.paused;
  $("t-play").textContent = paused ? "▶" : "⏸";
}

$("t-play").addEventListener("click", () => {
  if (mpvActive()) {
    void mpvTogglePause();
    return;
  }
  if (video.paused) video.play().catch(() => {});
  else video.pause();
});
video.addEventListener("play", updateTbar);
video.addEventListener("pause", updateTbar);
video.addEventListener("timeupdate", updateTbar);

$<HTMLInputElement>("t-seek").addEventListener("input", () => {
  seeking = true;
  if (vod) $("t-cur").textContent = fmtDur(Number($<HTMLInputElement>("t-seek").value));
});
$<HTMLInputElement>("t-seek").addEventListener("change", () => {
  seeking = false;
  if (!vod) return;
  const target = Number($<HTMLInputElement>("t-seek").value);
  if (mpvActive()) {
    void mpvSeekAbs(target); // mpv seeks in place, no restart needed
    return;
  }
  // Restart the transcode at the chosen point (ffmpeg -ss).
  startTranscode(vod.stage === "direct" ? "audio" : vod.stage, target);
});

let mpvMuted = false;
$("t-mute").addEventListener("click", () => {
  if (mpvActive()) {
    mpvMuted = !mpvMuted;
    void mpvSetMuted(mpvMuted);
    $("t-mute").textContent = mpvMuted ? "🔇" : "🔊";
    return;
  }
  video.muted = !video.muted;
  $("t-mute").textContent = video.muted ? "🔇" : "🔊";
  $<HTMLInputElement>("t-vol").value = String(video.muted ? 0 : video.volume);
});
$<HTMLInputElement>("t-vol").addEventListener("input", () => {
  const v = Number($<HTMLInputElement>("t-vol").value);
  if (mpvActive()) {
    mpvMuted = false;
    void mpvSetVolume(v);
    if (settings().rememberVolume) store.set("volume", v);
    $("t-mute").textContent = v === 0 ? "🔇" : "🔊";
    return;
  }
  video.muted = false;
  video.volume = v;
  $("t-mute").textContent = video.volume === 0 ? "🔇" : "🔊";
});
$("t-full").addEventListener("click", playerFullscreen);

// ---------- Overlay controls & keyboard ----------

document.querySelectorAll<HTMLButtonElement>("[data-close]").forEach((b) =>
  b.addEventListener("click", () => (b.dataset.close === "player" ? closePlayer() : closeDetails())),
);

// In-player browse drawer: open from the left edge, close button, live search.
$("p-edge").addEventListener("click", openBrowse);
$("pb-close").addEventListener("click", closeBrowse);
$<HTMLInputElement>("pb-search").addEventListener("input", () => renderBrowse($<HTMLInputElement>("pb-search").value));

document.addEventListener("keydown", (ev) => {
  const playerOpen = !$("player").classList.contains("hidden");
  const typing = ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement;
  if (ev.key === "Escape") {
    if (playerOpen && browseOpen) return closeBrowse(); // close the drawer, stay fullscreen
    if (document.fullscreenElement) return;
    if (windowFs) return void toggleWindowFullscreen(); // leave fullscreen first
    if (playerOpen) closePlayer();
    else closeDetails();
    return;
  }
  if (!playerOpen || typing) return;
  if (ev.key === "f") playerFullscreen();
  if (ev.key === "l" || ev.key === "L") {
    ev.preventDefault();
    toggleBrowse();
  }
  if ((ev.key === "c" || ev.key === "C") && vod) {
    ev.preventDefault();
    void openSubMenu();
  }
  // Movie/show transport: space pauses, arrows skip ±10s.
  if (vod) {
    if (ev.key === " " || ev.key === "Spacebar") {
      ev.preventDefault();
      togglePlay();
      showControls();
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      seekRelative(10);
      showControls();
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      seekRelative(-10);
      showControls();
    } else if (ev.key === "]") {
      ev.preventDefault();
      stepSpeed(1);
      showControls();
    } else if (ev.key === "[") {
      ev.preventDefault();
      stepSpeed(-1);
      showControls();
    }
  }
  // Channel zapping for live TV
  if (liveIndex >= 0 && (ev.key === "PageUp" || ev.key === "PageDown")) {
    ev.preventDefault();
    const step = ev.key === "PageUp" ? -1 : 1;
    const next = liveList[(liveIndex + step + liveList.length) % liveList.length];
    if (next) playLive(next);
  }
});

$("player").addEventListener("click", (ev) => {
  if (ev.target !== $("player")) return;
  // With the native player the (transparent) video area *is* the overlay, so a
  // click there means play/pause, not "click outside to close".
  if (mpvActive()) {
    void mpvTogglePause();
    showControls();
    return;
  }
  closePlayer();
});
$("details").addEventListener("click", (ev) => {
  if (ev.target === $("details")) closeDetails();
});

// Movies and episodes don't zap.
video.addEventListener("loadstart", () => {
  mediaSwitching = false;
  escalating = false; // the escalated source is now loading
  if (resumeKey) liveIndex = -1;
});

// ---------- Gamepad navigation (Xbox, PS5 DualSense, Xbox Ally X) ----------
// Drives the UI with a controller. Both webviews (WebView2 on Windows and the
// Ally X handheld, WKWebView on macOS) expose the standard Gamepad API, and the
// Ally X's built-in pads enumerate as ordinary XInput controllers — so one
// polling loop covers all three. In menus it moves a focus cursor between
// clickable elements by geometry; in the player it reuses the existing keyboard
// shortcuts so transport behaves identically to the keyboard.
(() => {
  const DPAD = { up: 12, down: 13, left: 14, right: 15 };
  const BTN = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9 };
  const DEAD = 0.5; // left-stick threshold for a directional step
  const FIRST_DELAY = 360; // ms a direction is held before it auto-repeats
  const REPEAT = 150;

  const FOCUSABLE = [
    "a[href]",
    "button:not([disabled])",
    'input:not([type="hidden"]):not([disabled])',
    "select",
    "textarea",
    '[role="button"]',
    '[tabindex]:not([tabindex="-1"])',
    "[data-view]",
    "[data-card]",
    "[data-id]",
    "[data-preset]",
    "[data-theme]",
    "[data-close]",
    "[data-scroll]",
  ].join(",");

  let current: HTMLElement | null = null;
  let running = false;
  let pads = 0;
  const pressed: boolean[] = []; // rising-edge state per button
  const nextStep: Record<string, number> = {}; // per-direction repeat clock

  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && s.pointerEvents !== "none";
  };

  const shown = (id: string): HTMLElement | null => {
    const e = document.getElementById(id);
    return e && !e.classList.contains("hidden") ? e : null;
  };
  const playerOpen = () => !!shown("player");
  const drawerOpen = () => !!shown("p-browse");

  // The surface the cursor is allowed to roam — innermost open overlay wins, so
  // it never lands on an element hidden behind the player or a dialog.
  const surface = (): HTMLElement =>
    shown("p-browse") || shown("details") || shown("login") || shown("app") || document.body;

  const candidates = (root: HTMLElement): HTMLElement[] =>
    Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(isVisible);

  function setFocus(el: HTMLElement | null) {
    if (current && current !== el) current.classList.remove("gp-focus");
    current = el;
    if (!el) return;
    el.classList.add("gp-focus");
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* non-focusable div cursor */
    }
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // Make sure there's a cursor on the active surface; returns the candidate list
  // and whether a cursor already existed (so the first press only reveals it).
  function ensureCursor(root: HTMLElement): { list: HTMLElement[]; had: boolean } {
    const list = candidates(root);
    const had = !!current && list.includes(current);
    if (!had) {
      const active = root.querySelector<HTMLElement>(".nav.active, .top-nav.active");
      setFocus(active && list.includes(active) ? active : list[0] ?? null);
    }
    return { list, had };
  }

  function move(dir: "up" | "down" | "left" | "right") {
    const { list, had } = ensureCursor(surface());
    if (!current || !had) return; // first nudge just shows the cursor
    const a = current.getBoundingClientRect();
    const ax = a.left + a.width / 2;
    const ay = a.top + a.height / 2;
    let best: HTMLElement | null = null;
    let bestScore = Infinity;
    for (const el of list) {
      if (el === current) continue;
      const b = el.getBoundingClientRect();
      const dx = b.left + b.width / 2 - ax;
      const dy = b.top + b.height / 2 - ay;
      let primary: number;
      let cross: number;
      if (dir === "left") {
        if (dx > -4) continue;
        primary = -dx;
        cross = Math.abs(dy);
      } else if (dir === "right") {
        if (dx < 4) continue;
        primary = dx;
        cross = Math.abs(dy);
      } else if (dir === "up") {
        if (dy > -4) continue;
        primary = -dy;
        cross = Math.abs(dx);
      } else {
        if (dy < 4) continue;
        primary = dy;
        cross = Math.abs(dx);
      }
      const score = primary + cross * 2.2; // bias toward the same row/column
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) setFocus(best);
  }

  function activate() {
    const { had } = ensureCursor(surface());
    if (!current || !had) return; // first press only reveals the cursor
    if (current instanceof HTMLInputElement || current instanceof HTMLTextAreaElement) {
      current.focus(); // brings up the on-screen keyboard on a handheld
      return;
    }
    current.click();
  }

  const key = (k: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

  function onDirection(dir: "up" | "down" | "left" | "right") {
    if (playerOpen() && !drawerOpen()) {
      if (dir === "left") key("ArrowLeft"); // seek -10s
      else if (dir === "right") key("ArrowRight"); // seek +10s
      else shown("player")?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); // reveal controls
      return;
    }
    move(dir);
  }

  function onButton(i: number) {
    // In the player (drawer closed) reuse the keyboard transport.
    if (playerOpen() && !drawerOpen()) {
      if (i === BTN.A || i === BTN.START) key(" "); // play / pause
      else if (i === BTN.B) key("Escape"); // close
      else if (i === BTN.X) key("f"); // fullscreen
      else if (i === BTN.Y || i === BTN.LB) key("l"); // browse drawer
      else if (i === BTN.LT) key("ArrowLeft");
      else if (i === BTN.RT) key("ArrowRight");
      return;
    }
    if (i === BTN.A) activate();
    else if (i === BTN.B) {
      const a = document.activeElement;
      if (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) a.blur();
      else key("Escape"); // close a dialog / drawer, or go up a level
    }
  }

  function pump(ts: number) {
    const list = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of list) {
      if (!pad) continue;
      const held: Record<"up" | "down" | "left" | "right", boolean> = {
        up: !!pad.buttons[DPAD.up]?.pressed || (pad.axes[1] ?? 0) < -DEAD,
        down: !!pad.buttons[DPAD.down]?.pressed || (pad.axes[1] ?? 0) > DEAD,
        left: !!pad.buttons[DPAD.left]?.pressed || (pad.axes[0] ?? 0) < -DEAD,
        right: !!pad.buttons[DPAD.right]?.pressed || (pad.axes[0] ?? 0) > DEAD,
      };
      (["up", "down", "left", "right"] as const).forEach((d) => {
        const slot = pad.index + ":" + d;
        if (!held[d]) {
          nextStep[slot] = 0;
          return;
        }
        if ((nextStep[slot] ?? 0) <= ts) {
          onDirection(d);
          nextStep[slot] = ts + (nextStep[slot] ? REPEAT : FIRST_DELAY);
        }
      });
      pad.buttons.forEach((b, i) => {
        if (i === DPAD.up || i === DPAD.down || i === DPAD.left || i === DPAD.right) return;
        const slot = pad.index * 32 + i;
        if (b.pressed && !pressed[slot]) onButton(i);
        pressed[slot] = b.pressed;
      });
    }
    if (running) requestAnimationFrame(pump);
  }

  function start() {
    if (running || !("getGamepads" in navigator)) return;
    running = true;
    requestAnimationFrame(pump);
  }

  window.addEventListener("gamepadconnected", () => {
    pads++;
    toast("Controller connected — use the stick or D-pad to navigate");
    start();
  });
  window.addEventListener("gamepaddisconnected", () => {
    pads = Math.max(0, pads - 1);
    if (!pads) {
      running = false;
      setFocus(null);
    }
  });
  // A pad already attached at launch (the Ally X's built-in controller) often
  // needs one input before the browser reports it; this catches the eager case.
  if (navigator.getGamepads && Array.from(navigator.getGamepads()).some(Boolean)) start();
})();

// Apply the saved look before anything shows, then boot.
applySavedTheme();
applyBackground();
startup();
