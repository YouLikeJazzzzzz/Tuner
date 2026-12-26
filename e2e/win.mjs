// Drives the real Tuner.exe on Windows against a fake Xtream provider.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { spawn, execSync, execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
const [exe, label, ff] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const notes = []; const note = (s) => { console.log(s); notes.push(s); };
const M = path.resolve("media"); fs.mkdirSync(M, { recursive: true });
const V = ["-f","lavfi","-i","testsrc=duration=90:size=640x360:rate=24","-f","lavfi","-i","sine=frequency=440:duration=90"];
const srt = path.join(M, "s.srt");
fs.writeFileSync(srt, Array.from({ length: 44 }, (_, i) => { const t = (s) => `00:0${Math.floor(s/60)}:${String(s%60).padStart(2,"0")},000`; return `${i+1}\n${t(i*2)} --> ${t(i*2+2)}\nLine ${i}\n`; }).join("\n"));
const mk = (n, a) => { execFileSync(ff, ["-loglevel","error","-y",...a, path.join(M, n)], { stdio: "inherit" }); };
const x264 = ["-c:v","libx264","-preset","ultrafast","-g","48","-pix_fmt","yuv420p"];
mk("1.mp4", [...V, ...x264, "-c:a","aac","-movflags","+faststart"]);
mk("2.mkv", [...V, "-i", srt, "-map","0:v","-map","1:a","-map","2:s", ...x264, "-c:a","ac3","-c:s","srt","-metadata:s:s:0","language=eng"]);
mk("3.mkv", [...V, "-i", srt, "-map","0:v","-map","1:a","-map","2:s", "-c:v","libx265","-preset","ultrafast","-x265-params","log-level=error","-c:a","eac3","-c:s","srt","-metadata:s:s:0","language=eng"]);
const movies = [["1","mp4","A mp4 h264"],["2","mkv","B mkv h264 ac3 subs"],["3","mkv","C mkv hevc eac3 subs"],["4","mkv","D dead link"],["5","mkv","E slow mkv subs"]];
http.createServer((q, r) => {
  const u = new URL(q.url, "http://x"); const js = (o) => { r.setHeader("content-type","application/json"); r.end(JSON.stringify(o)); };
  if (u.pathname === "/player_api.php") {
    const a = u.searchParams.get("action");
    if (!a) return js({ user_info: { auth: 1, status: "Active", username: "u", allowed_output_formats: ["m3u8","ts"] }, server_info: {} });
    if (a === "get_vod_streams") return js(movies.map(([id, e, n]) => ({ stream_id: id, name: n, container_extension: e, category_id: "1" })));
    if (a === "get_vod_info") { const m = movies.find((x) => x[0] === u.searchParams.get("vod_id")); return js({ info: { name: m[2], duration_secs: 90 }, movie_data: { container_extension: m[1] } }); }
    return js([]);
  }
  const slow = path.basename(u.pathname) === "5.mkv"; const f = path.join(M, slow ? "2.mkv" : path.basename(u.pathname));
  if (!u.pathname.startsWith("/movie/") || !fs.existsSync(f)) { r.statusCode = 404; return r.end("nope"); }
  const size = fs.statSync(f).size; const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? "");
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : size - 1;
  if (s >= size) { r.statusCode = 416; return r.end(); }
  r.writeHead(m ? 206 : 200, { "accept-ranges": "bytes", "content-length": e - s + 1, "content-type": f.endsWith("mp4") ? "video/mp4" : "video/x-matroska", ...(m ? { "content-range": `bytes ${s}-${e}/${size}` } : {}) });
  const st = fs.createReadStream(f, { start: s, end: e, highWaterMark: 16384 });
  if (!slow) return st.pipe(r).on("error", () => {});
  (async () => { const bps = (size / 90) * 3; for await (const c of st) { if (r.destroyed) break; r.write(c); await sleep((c.length / bps) * 1000); } r.end(); })().catch(() => {});
}).listen(18080, "127.0.0.1");

const cwd = path.resolve("workdir"); fs.mkdirSync(cwd, { recursive: true });
if (process.env.RO) execSync(`icacls "${cwd}" /deny "Everyone:(WD,AD)"`);
const app = spawn(exe, [], { cwd, env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9222 --autoplay-policy=no-user-gesture-required" }, stdio: "ignore" });
let exitInfo = "running"; app.on("exit", (c, s) => { exitInfo = `exited ${c} ${s}`; }); app.on("error", (e) => { exitInfo = `spawn ${e.message}`; });
let b, last = ""; for (let i = 0; i < 30 && !b; i++) { await sleep(1000); b = await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 8000 }).catch((e) => { last = e.message; return null; }); }
if (!b) {
  let ps = ""; try { ps = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ? { $_.Name -match 'tuner|webview2|ffmpeg' } | % { $_.Name + ' :: ' + $_.CommandLine }; Get-NetTCPConnection -State Listen | ? LocalPort -eq 9222 | Out-String; Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' | select pv | Out-String; Get-WinEvent -LogName Application -MaxEvents 8 | % { $_.Message.Substring(0,[Math]::Min(300,$_.Message.Length)) }"]).toString(); } catch (e) { ps = e.message; }
  console.log(`no CDP: ${exitInfo}\n${last.slice(0, 600)}\n${ps.slice(0, 2300)}`); process.exit(1);
}
let page; for (let i = 0; i < 20 && !page; i++) { page = b.contexts()[0]?.pages()[0]; await sleep(500); }
await page.waitForSelector("#login:not(.hidden)", { timeout: 30000 });
await sleep(2000);
await page.evaluate(() => { document.getElementById("f-server").value = "http://127.0.0.1:18080"; document.getElementById("f-user").value = "u"; document.getElementById("f-pass").value = "p"; document.getElementById("f-remember").checked = false; document.getElementById("login-form").requestSubmit(); });
await page.waitForSelector("#home [data-card]", { state: "attached", timeout: 30000 });

const state = () => page.evaluate(() => { const v = document.getElementById("video"); const vis = (i) => !document.getElementById(i).classList.contains("hidden");
  return { t: +v.currentTime.toFixed(1), w: v.videoWidth, load: vis("p-loading"), err: vis("p-error") ? document.getElementById("p-error").innerText.slice(0, 700) : "", cue: [...v.textTracks].flatMap((t) => [...(t.activeCues ?? [])].map((c) => c.text)).join("|") }; });
const consoles = () => { try { return execSync(`powershell -NoProfile -Command "@(Get-CimInstance Win32_Process -Filter \\"Name='conhost.exe'\\" | ? { (Get-CimInstance Win32_Process -Filter ('ProcessId='+$_.ParentProcessId)).Name -eq 'ffmpeg.exe' }).Count; (Get-Process ffmpeg -ea 0).MainWindowHandle -join ','"`).toString().trim().replace(/\s+/g, "/"); } catch { return "?"; } };
async function run(name, id, { force = false, subs = false, secs = 50 } = {}) {
  await page.evaluate((f) => localStorage.setItem("settings", JSON.stringify({ forceTranscode: f, launchSound: false })), force);
  await page.evaluate((n) => { [...document.querySelectorAll("#home [data-card]")].find((c) => c.innerText.includes(n)).click(); }, movies.find((m) => m[0] === id)[2]);
  await page.waitForSelector("#d-play"); await page.evaluate(() => (document.getElementById("d-restart") ?? document.getElementById("d-play")).click());
  let picked = false, clicked = false, con = "", log = [], end; const t0 = Date.now();
  while (Date.now() - t0 < secs * 1000) {
    await sleep(1000); end = await state(); const el = Math.round((Date.now() - t0) / 1000);
    log.push(`${el}s:t${end.t}${end.load ? "L" : ""}${end.err ? "E" : ""}`);
    if (subs && !clicked && end.t > 3) { clicked = true; page.evaluate(() => document.getElementById("btn-subs").click()); setTimeout(() => { con = consoles(); }, 700); }
    if (subs && clicked && !picked) picked = await page.evaluate(() => { const o = document.querySelector('#sub-menu:not(.hidden) [data-sub]:not([data-sub="off"])'); o?.click(); return !!o; });
    if (force && el === 3) con = consoles();
    const ok = !end.load && !end.err && end.t > 5 && end.w > 0;
    if (ok && (!subs || (picked && end.cue))) break;
    if (end.err && el > 5) break;
  }
  const ok = !end.load && !end.err && end.t > 5 && end.w > 0 && (!subs || !!end.cue);
  const menu = await page.evaluate(() => document.getElementById("sub-menu").innerText.replace(/\s+/g, " "));
  const stuck = end.load && !end.err;
  note(`${label} | ${name}: ${ok ? "PLAYS" : stuck ? "STUCK ON PREPARING" : end.err ? "ERROR SHOWN" : "NOT PLAYING"} w=${end.w} cue="${end.cue}" picked=${picked} menu="${menu}" console(conhost/hwnd)=${con} [${log.filter((_, i) => i < 4 || i % 4 === 0 || i === log.length - 1).join(" ")}] ${end.err.replace(/\s+/g, " ")}`);
  await page.evaluate(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }); await sleep(1500);
  await page.evaluate(() => document.getElementById("details").classList.add("hidden"));
}
try {
  await run("mp4 direct", "1");
  await run("mkv ac3 direct", "2");
  await run("mkv subtitles click", "2", { subs: true, secs: 60 });
  await run("slow mkv subtitles click", "5", { subs: true, secs: 60 });
  await run("mp4 always-convert", "1", { force: true });
  await run("mkv hevc eac3", "3", { secs: 80 });
  const pic = () => page.evaluate(() => { const v = document.getElementById("video"), c = getComputedStyle(v); return `${v.videoWidth}x${v.videoHeight} t=${v.currentTime.toFixed(1)} fit=${c.objectFit} pad=${c.paddingLeft}/${c.paddingTop} err=${!document.getElementById("p-error").classList.contains("hidden")}`; });
  const pick = async (btn, sel) => page.evaluate(([b, s]) => { document.getElementById(b).click(); const o = document.querySelector(s); const t = document.getElementById(b.replace("btn-", "") + "-menu").innerText.replace(/\s+/g, " "); o?.click(); return `${!!o && !o.disabled} [${t}]`; }, [btn, sel]);
  for (const id of ["1", "3"]) {
    await page.evaluate((n) => { [...document.querySelectorAll("#home [data-card]")].find((c) => c.innerText.includes(n)).click(); }, movies.find((m) => m[0] === id)[2]);
    await page.waitForSelector("#d-play"); await page.evaluate(() => (document.getElementById("d-restart") ?? document.getElementById("d-play")).click());
    await sleep(12000); note(`${label} | quality ${id} before: ${await pic()}`);
    for (const r of ["120", ""]) { const m = await pick("btn-quality", `[data-res="${r}"]`); await sleep(12000); note(`${label} | quality ${id} -> ${r || "original"}: ${await pic()} ${m}`); }
    for (const x of ["fill", "cover", "stretch", "fit"]) { const m = await pick("btn-aspect", `[data-aspect=${x}]`); await sleep(400); note(`${label} | aspect ${x}: ${await pic()} ${m.slice(0, 5)}`); }
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))); await sleep(1500);
    await page.evaluate(() => document.getElementById("details").classList.add("hidden"));
  }
  await run("dead link", "4", { secs: 60 });
} catch (e) { note(`${label} | harness: ${e.message}`); }
note(`${label} | stray init.mp4 in working folder: ${fs.existsSync(path.join(cwd, "init.mp4"))}`);
fs.writeFileSync("result.txt", notes.join("\n"));
app.kill(); process.exit(0);
