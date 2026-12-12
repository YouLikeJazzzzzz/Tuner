Release builds on macOS put a self-contained libmpv (and its dependencies) here
via `scripts/bundle-libmpv-macos.sh`; it is bundled into
`Tuner.app/Contents/Resources/lib`. Nothing here is committed except this file,
which also keeps the `lib/**/*` resource glob valid on Windows.
