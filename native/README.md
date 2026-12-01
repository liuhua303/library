# Selection capture bridge

`addon.cpp` exposes the four C Node-API methods used by the main process. Each
request snapshots the foreground application/window synchronously, then runs
capture asynchronously. Requests share one capture mutex: a superseded request
finishes its conditional clipboard restoration before another copy transaction
can start. Cancellation discards text but does not skip restoration.

`windows.cpp` uses a dedicated COM MTA thread and UI Automation's selected ranges,
not the control's complete value. It rejects secure controls, this process and
higher-integrity/inaccessible targets. Only the focused element and at most ten
ancestors are considered. The Windows 8+ automation class supplies 700 ms
connection/transaction timeouts; a monotonic budget also bounds traversal between
calls. These are provider timeouts, not a guarantee that every native call can
be forcibly interrupted.

The Windows copy fallback first inventories and materializes all clipboard
formats. It supports text/locale, DIB, file-path lists and the explicitly listed
registered byte formats in `clipboard-policy.h`. GDI/private, live OLE and unknown
formats reject the entire fallback before any clipboard write. All restoration
allocations are prepared first. A random Unicode marker plus private nonce format
and clipboard sequence proves that an old clipboard cannot become selected text.
Only a new generation owned by the captured target process is accepted. Original
formats are restored under one `OpenClipboard` lock only while the generation is
still owned by this transaction; newer external contents are preserved.

`clipboardRestored` is absent when untouched or when preserving a newer external
clipboard, true after successful restoration, and false after a required restore
fails. Text is always passed as UTF-16, including Japanese and surrogate pairs.
No text, snapshots or API credentials are written to diagnostics or disk.

Build on the target OS/architecture with Node 24, Python, node-gyp and MSVC 2022
plus Windows SDK, or Xcode command-line tools on macOS arm64:

```text
node scripts/build-native.mjs --test
```

The script targets the installed Electron version and copies only
`selection.node` to `app/native/`. Package that directory with explicit
`asarUnpack`; sign the macOS module with the application. Windows modules use a
static CRT so this module does not add a separate Visual C++ runtime installer.
`GYP_MSVS_OVERRIDE_PATH` takes precedence over vswhere/normal node-gyp discovery.

The optional checks compile/run pure policy fixtures, load the actual module in
Electron's Node mode, and exercise the identical N-API scheduling code linked to
`fixture-platform.cpp`. That fixture never reads OS selections or clipboards and
is not copied to application resources. It does not establish real application
compatibility. Real browser/Word/PDF providers, clipboard restoration, held keys,
focus changes, macOS permissions/signing and delivered packages require separate
target-platform integration checks.

`node scripts/native-selection-live-smoke.mjs` additionally checks real Windows
UIA through the production module in a separate Electron process. It creates
only self-authored Win32 EDIT text and a static Edge page in an independent
temporary browser profile. English/Japanese paragraphs, non-BMP text and a
collapsed caret are compared with the actual controlled selection. Both
`APP_TEST_MODE=1` and `SELECTION_ACCESSIBILITY_ONLY=1` disable native Copy fallback
for these test hosts, so a missing provider or denied foreground activation
fails safely without accessing the system clipboard. Non-Windows runs explicitly
skip and do not count as passed. The results do not establish Word, PDF, macOS,
arbitrary web-page, or clipboard-fallback compatibility.

`--browser-only` selects just the private Edge case. If normal OS foreground
activation is denied, `--interactive-browser` waits for the controller to
activate and select text in that one returned test window, then signal the file
printed by the script. It never forces foreground access through another app.
Chromium UIA returns one newline between paragraphs where DOM Selection returns
two; the test records both raw strings and compares each paragraph verbatim.
