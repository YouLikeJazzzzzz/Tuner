#!/usr/bin/env bash
# Bundles a self-contained libmpv (+ its non-system dependencies) into
# src-tauri/lib for the macOS native player. Best-effort: on any failure it
# warns and exits 0, and the app falls back to the ffmpeg transcode path.
set -x
cd "$(dirname "$0")/.."
mkdir -p src-tauri/lib

brew install mpv dylibbundler || { echo "::warning::brew install mpv failed; native player will not be bundled"; exit 0; }

MPVLIB="$(brew --prefix mpv 2>/dev/null)/lib/libmpv.2.dylib"
[ -f "$MPVLIB" ] || MPVLIB="$(find "$(brew --prefix)/lib" "$(brew --prefix mpv 2>/dev/null)/lib" -name 'libmpv*.dylib' 2>/dev/null | head -1)"
if [ ! -f "$MPVLIB" ]; then echo "::warning::libmpv not found after brew install; skipping"; exit 0; fi
cp -L "$MPVLIB" src-tauri/lib/libmpv.dylib
chmod u+w src-tauri/lib/libmpv.dylib

# Collect libmpv's own dependencies next to it, rewritten to @loader_path.
dylibbundler -of -b -x src-tauri/lib/libmpv.dylib -d src-tauri/lib -p "@loader_path/" || echo "::warning::dylibbundler had issues"
install_name_tool -id "@loader_path/libmpv.dylib" src-tauri/lib/libmpv.dylib || true

# Drop duplicate rpaths: current dyld refuses a dylib with a duplicate
# LC_RPATH (this silently disabled the native player in v1.3.3).
rpaths() { otool -l "$1" | awk '/cmd LC_RPATH/{getline; getline; print $2}'; }
for f in src-tauri/lib/*.dylib; do
  for rp in $(rpaths "$f" | sort | uniq -d); do
    while [ "$(rpaths "$f" | grep -cxF "$rp")" -gt 1 ]; do
      install_name_tool -delete_rpath "$rp" "$f"
    done
  done
done

# Nothing may still point into Homebrew, or the app breaks on Macs without it.
for f in src-tauri/lib/*.dylib; do
  if otool -L "$f" | tail -n +2 | grep -E "/opt/homebrew|/usr/local/(opt|Cellar|lib)"; then
    echo "::warning::$f still links to Homebrew paths"
  fi
done

# Re-sign ad-hoc (install_name_tool invalidates signatures).
for f in src-tauri/lib/*.dylib; do codesign --force --sign - "$f" || true; done
echo "Bundled libs:"; ls -la src-tauri/lib

# Smoke test: the bundled libmpv must load, initialize, and expose the render API.
python3 - src-tauri/lib/libmpv.dylib <<'PY' || echo "::warning::bundled libmpv failed the smoke test; native player will fall back to ffmpeg"
import ctypes, sys
m = ctypes.CDLL(sys.argv[1])
m.mpv_create.restype = ctypes.c_void_p
h = m.mpv_create()
assert h, "mpv_create failed"
m.mpv_set_option_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
m.mpv_set_option_string(h, b"vo", b"libmpv")
m.mpv_initialize.argtypes = [ctypes.c_void_p]
assert m.mpv_initialize(h) >= 0, "mpv_initialize failed"
assert hasattr(m, "mpv_render_context_create"), "no render API"
print("libmpv loads, initializes, and has the render API")
PY
exit 0
