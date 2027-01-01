# Moments Lite — project state

A small, reliable Windows replacement for the SteelSeries GG "Moments" clip recorder and editor:
no bloat, no launcher/update breakage, a richer editor, and a size-targeted exporter (e.g. for Discord).

## Layout
- `crates/ml-core` — probe + export (ffmpeg wrapper: target size, trim, 16:9 crop, speed, loudness, NVENC).
- `crates/ml-cli` — `ml` command line over ml-core.
- `crates/ml-recorder` — background recorder (separate process, tray icon, global hotkey).
- `src-tauri` + `ui/` — Tauri v2 app; plain HTML/CSS/JS, no bundler. Fonts are bundled in `ui/fonts`.
- `build-installer.ps1` — builds recorder + app + NSIS installer (`target/release/bundle/nsis`).

## Recorder (always-on)
- ffmpeg `ddagrab` + a GPU encoder (NVENC, else AMF, else QuickSync, else x264) → rolling 2-second MPEG-TS segments in `%LOCALAPPDATA%\BufferData\buffer`.
- Audio is captured by the recorder itself via WASAPI (Game and Chat as loopback of playback endpoints, Mic as
  capture), fed to ffmpeg at real-time rate (zeros while silent/unplugged) so streams never desync or stall.
- Save (hotkey / tray / UI) joins the last N seconds byte-wise (`concat:` protocol) and remuxes to MP4 with three
  audio tracks tagged `Game`/`Chat`/`Mic` — the same layout as SteelSeries clips. File name `Game__YYYY-MM-DD__HH-MM-SS.mp4`
  (game = executable name of the foreground window, or `Desktop`; map names in `recorder.json: game_names`).
- Reliability: supervisor restarts ffmpeg with back-off; audio sources reconnect every 2 s; single-instance mutex;
  ffmpeg lives in a kill-on-close job object; tray icon is green (all live) / amber (a source is down) / red (stopped).
  A source that only waits for its chat app (not running) or for a kind of device the PC does not have (no mic at all)
  is down but not a fault (`Sink::fault`, status `fault: false`): no amber pill or tray, no health popup. A chosen device
  that is gone or a failed capture is a fault. Source statuses are codes (`wait_device:<name>`, `wait_app:<stem>`,
  `wait_game`, `no_device`, `error:<details>`) that the UI translates. The wizard splits Discord out of the game track
  only when `%LOCALAPPDATA%\Discord` exists (`discord_installed`).
- Config: `%APPDATA%\Buffer\recorder.json` (UI: Settings → Recording). fps, width, bitrate, buffer length,
  monitor, hotkey, devices, audio offset (ms). Control: `ml-recorder status|save|reload|quit` on 127.0.0.1:47821.
- Recording off (`recorder.json: recording_on`, the Turn off button) stops only screen and microphone capture; the process stays,
  because it also hosts EQ, sound, RGB, fans, shortcuts and tray. A manual long recording still works while it is off.
  Only `quit` (tray "Quit Buffer") ends everything; never use it to stop recording.
- Autostart: HKCU Run key (`ml-recorder install-autostart`), done by the installer and by Settings.

## UI (design handoff "Moments Lite")
Library (virtualised grid, lazy thumbnails, categories/games/favourites, bulk bar, details panel),
Editor (preview with per-track gain, waveforms, trim, 16:9 crop, speed, loudness, export panel, drag-out),
Exports (history, drag-out), Settings (Nagrywanie, WyglÄ…d, OgĂłlne, Eksport, SkrĂłty, Zaawansowane).
Favourites/exports/settings persist in `%APPDATA%\Buffer\app-state.json`.
- First-run wizard (`wizard()` in `ui/js/recording.js`, also Settings → "Kreator konfiguracji"): 4 steps, no UAC.
  Start shows what was detected as values (encoder, the 3 sources, main monitor, other programs' clip folders from
  `detect_clip_folders`); Sound = the 3 tracks with live meters; Picture = 3 profiles (recommended marked), "keep last",
  clip size, the rest under "Customize", its button starts recording; Shortcut = press the save shortcut, the clip the
  recorder really saved (`status.last_saved`) appears with "Open". "Skip, use detected" jumps to Shortcut. Every step
  change saves the recorder config and, while unfinished, `settings.wizStep`: a closed window resumes there.
- Sidebar: a right click hides EQ / Sound Switcher / RGB / Fans / FPS (`settings.navHidden`; Library and Settings stay) and
  shows hidden ones again, as does Settings → General → Sidebar. A module never opened has a lime dot
  (`settings.navSeen`; installs from before it start with all seen).
- Fans / RGB gates propose taking over: FanControl config found -> "Import from FanControl" (enable + import dialog,
  which offers to close FanControl); a lighting app running -> "Close {name} and enable".

## Distribution
- `build-installer.ps1` fetches a checksum-verified static ffmpeg (vendor/, not committed), builds the recorder and app,
  and produces a ~18 MB NSIS installer (about 7.5 MB of it the fan / FPS helper): per-user, no questions asked, ffmpeg + recorder inside, app opens its first-run
  wizard when done. Custom template: `src-tauri/windows/installer.nsi` (forced passive mode + auto-launch).
- ffmpeg is our own trimmed build of FFmpeg 9.0.2 (~18 MB; `scripts/build-ffmpeg-min.sh`, MSYS2), published as the
  `ffmpeg-9.0.2-min-1` release and pinned by SHA-256 in `scripts/fetch-ffmpeg.ps1`. `fetch-ffmpeg.ps1 -Essentials` falls
  back to the full gyan.dev build (100 MB). A needed component missing from the trimmed build shows up as a runtime
  "decoder/encoder/filter not found": add it to the script, rebuild, bump the release tag and the pinned hash.
- The installer writes `ffmpeg.exe` itself (`src-tauri/windows/hooks.nsh`, hash marker `ffmpeg.id`): an update skips the
  write when the installed copy is the same build. `build-installer.ps1` generates `ffmpeg.nsh` (hash + path).
- Publish: `scripts/release.ps1 -Local` (build here, ~3 min, thin LTO, tests first) or `scripts/release.ps1` (tag; GitHub
  Actions builds it, ~10 min, full LTO). Only the CI path can be Authenticode-signed (SignPath).
- ffmpeg is GPL; `FFMPEG-LICENSE.txt` is shipped next to it.

## Encoders, bindings, long recording
- Encoder "auto": each candidate is probed with the recorder's real arguments (`encoder_usable`); a failing GPU encoder
  falls back to libx264 for the rest of the run (`Shared.encoder_override`, survives settings reloads). x264 is capped
  at 1080p30. Every encoder gets `-force_key_frames` so segments stay 2.0 s. AMF/QSV were NOT run on real hardware
  (only `ffmpeg -h encoder=` option names were checked); NVENC and x264 were.
- Bindings (`hotkey`, `marker_hotkey`, `record_hotkey`) are comma-separated: keyboard combo (RegisterHotKey, re-registered
  live on `reload`; a combo another program holds gives `hotkey_ok: false` in `status`, shown as "Shortcut taken" in the
  wizard and Settings), `Mouse3/4/5` with optional modifiers, `Pad:View+RB` chords (>= 2 buttons, XInput only). `input.rs` polls
  mouse/pad on its own thread (no hooks) and posts WM_HOTKEY to the tray thread; applied live. Pad path untested (no pad).
- Long recording (`longrec.rs`, Alt+R / tray / Settings button / `record-start|record-stop`): finished segments are
  appended to `<game>__<stamp>.rec.ts` next to the clips, remuxed to MP4 on stop (3 named tracks, no faststart).
  Restarts/reloads are held back until it ends; `game_only` idle is overridden; stops itself below 2 GB free;
  orphaned `.rec.ts` files are recovered at recorder start.

## Audio sources
Each of Game/Chat/Mic has a primary and an optional secondary device (id + name). Rules live in `pick.rs` (unit-tested):
primary, else secondary, else wait. A configured-but-missing device never silently becomes the Windows default and
settings are never rewritten by plug/unplug; the primary wins again as soon as it returns.

## Live EQ (Sonar-like, on top of Equalizer APO)
- Equalizer APO (free, GPL, not bundled) does all DSP inside the Windows audio engine: no added latency, works with
  Buffer closed. Optional (not in the first-run wizard): the EQ page installs the pinned
  `EqualizerAPO-x64-1.4.2.exe` (SHA-256 checked, UAC) — `src-tauri/src/eq.rs`.
- `crates/ml-eq`: model (7 bands Ă— 7 shapes, per-output System EQ + one Mic EQ, AutoEQ headphone stage, user and
  per-game presets), `buffer.txt` writer, RBJ curve maths (mirrored in `ui/js/eq.js`), registry detection.
- The **recorder is the only writer** of `%APPDATA%\Buffer\eq.json` and `<APO>\config\buffer.txt`
  (control commands `eq-get|eq-set|eq-bypass|eq-solo|eq-preset|eq-status|eq-outputs|eq-output|eq-listen`).
  The app goes through `recorder_cmd`; uninstall runs `buffer-recorder eq-unhook`.
- Measured on a real install (2026-10-16): APO's config folder is writable by Users (no elevation after install);
  the audio engine can NOT read an include under the user profile (so buffer.txt lives in APO's folder); APO
  hot-reloads an edited include in < 1 s; `Device: {endpoint guid}` scopes lines; all 7 generated filter lines work.
  Hooking in replaces APO's stock config (it only adds -6 dB) with `Include: buffer.txt`, otherwise appends the line.
- One `Device:` section per output, so the EQ follows the Windows default output by itself. Output switch
  binding `output_hotkey` + tray "Output" submenu use the undocumented IPolicyConfig (`endpoints.rs`, like
  EarTrumpet); same interface turns "Listen to this device" on for the mic (verified: on/off round-trip).
- Game presets: while a game in `game_presets` is in front its preset is an in-memory overlay (`ml_eq::Live`,
  like solo) on the output in use, never saved; it moves with the output when the default changes
  (`eq::follow_output`, every 2 s and right after a switch from Buffer).
- The EQ page (`ui/js/eq.js`) always says what is heard: a "now" bar (device Â· preset or `game → preset` Â· headphone
  correction). While a game preset plays, `eq-get` returns its bands (`game_bands`); the graph draws those, locks the
  dots, faders and preset chips, and shows my own EQ as a faint dashed line; "Edit my EQ" unlocks it (`viewOwn`, UI only).
- The games card lists games that have a preset, the one in front and the last five from `eq.json: recent_games`
  (recorder-owned, most recent first, capped at 30). Library clips can't seed it: their names (e.g. `Counter-Strike-2`)
  don't map back to the exe stem the recorder matches on, so a game never seen in front is added by picking its .exe
  (`App.api.pickFile` -> `eq-game-add <stem>`). The card for headphone profiles is called "AutoEQ" (headphones and
  earphones only: the AutoEq database has no speakers).
- Games are listed automatically: the recorder stores every game it sees in front in `eq.json: seen_games` (stem ->
  name); each row has one choice (my EQ / a preset). The recorder owns that list (`eq-set` ignores the page's copy;
  `eq-game-add|-forget <stem>` change it). Choosing a preset for the running game applies at once (`refresh_game`).
  The built-in preset id `gaming` is shown as "Footsteps" ("Kroki") so it isn't mistaken for the per-game presets.
  Debug builds have `eq-testgame <stem>|off` to fake a game in front.
- The tray's audio items are refreshed in tray-icon's event handler on the right click, before the menu opens
  (thread-local `AUDIO` in tray.rs); nothing polls devices in the background.
- **Seamless APO setup (2026-10-16):** one click, one UAC prompt, no wizard pages, no device picker, no reboot.
  APO's NSIS installer has no switch to skip `DeviceSelector /i` (and that program only knows `/u`), so
  `eq_install_apo` / `eq_attach_apo` (`src-tauri/src/eq.rs`) run ONE elevated PowerShell passed inline via
  `-EncodedCommand` (`crates/ml-eq/src/apo_setup.ps1`, filled in by `ml_eq::apo::setup_script`; no file written):
  re-hash the pinned installer, run it with `/S`, kill the picker the moment it starts, `regsvr32` if needed, apply
  the registry ops, restart `audiosrv` (the engine reloads FxProperties; no reboot). Any failure undoes every write
  of that run (undo log) and, if the run installed APO, runs its `Uninstall.exe` (the picker is killed after 12 s: it
  lingers) and deletes `HKLMSOFTWAREEqualizerAPO`. The attach step is a port of `DeviceAPOInfo::install()`
  (GPL source, mirror/equalizerapo) in `crates/ml-eq/src/apo/setup.rs`: pure `plan_device` -> ops, same `Child APOs`
  records, so APO's own uninstaller restores each device. Targets: all active playback devices + the Mic EQ device (else the
  default mic). The "Not active on this device" chip calls `eq_attach_apo` (replaces `eq_open_device_selector`).
  Command line limit: ops use `%M`/`%C` prefix aliases, error if > ~30k chars. `restart_pending` now compares with
  the start of audiodg.exe (not Windows boot). Tests: `cargo test -p ml-eq`; real machine (UAC, restarts audio, PC
  without APO): `cargo test -p buffer apo_ -- --ignored --nocapture --test-threads=1`; `... -p ml-eq -- --ignored attached_here`
  checks the plan against what the real picker wrote on this PC (identical for 3 outputs + 1 mic).
- `apo::status().restart_pending`: APO's install folder or an attached device's FxProperties key is newer than
  the last boot — shown as "Restart may be needed" (a hint; never seen true here, the user had rebooted).
- **Clips and the EQ:** endpoint loopback and mic capture are post-APO, so Game/Chat (device sources) and Mic are
  recorded WITH the EQ; per-app sources (`@app:`) are pre-APO and stay clean (measured).
- **Attached is not heard (2026-10-17):** some drivers never run APO (measured: Focusrite USB Audio 4.124 on the dev PC; the
  Realtek output next to it obeys). The EQ page's "Test EQ" chip (`probeEq` in `ui/js/eq.js`, `eq_probe_level` in
  `src-tauri/src/eq.rs`) plays a -40 dBFS 1 kHz tone on the output, reads it back from the loopback (post-APO) with and
  without a band-pass solo at 8 kHz, and calls the EQ heard when the tone drops by 10 dB or more. Manual, because it makes
  a sound and mutes the output for ~4 s. Real machine: `cargo test -p buffer probe_default -- --ignored --nocapture`.
- Spectrum: the app opens its own WASAPI loopback/capture only while the EQ page is open (own radix-2 FFT, 160
  log bins as raw bytes over a `tauri::ipc::Channel`, ~30 fps).

## What counts as a game
- `tray.rs` detection: the front program is fullscreen, or on `extra_games`. `Config::ignored` says never: `ignore_apps` (Settings > Recording > "Never record", or the tray's
  "Never record <game>"), `NEVER_GAMES`, and engine editors (Godot, Unity, Unreal; their exe name carries the version) unless added as a game. Both lists hold exe stems or whole folders.
  A running game that gets ignored ends at once. The tray writes the file itself, so the page takes `ignore_apps` from disk before every save.

## RGB page (OpenRGB, opt-in)
- Dark Project Midnight 87 (`342D:E40F`, `crates/ml-rgb/src/darkproject.rs`, protocol in `docs-rgb-keyboard.md`): a "Keyboard"
  chip in the RGB header (shown only when the keyboard is found; off by default; `rgb-keyboard on|off`, `rgb.json: keyboard`).
  The page shows it as a device (index 1000, `stored: true`) and the recorder writes its Simple look as a solid colour,
  at most once per 2 s (every write rewrites the keyboard's stored profile). Before the first write the profile is saved in
  `rgb.json: kb_backup`; Give back (`rgb-unlook`), RGB off, leaving Simple mode and clean exit write it back (a crash is healed at the next
  tick). Advanced scenes do not drive it. Compiled and unit-tested only; the recorder-side sync has not run against the keyboard.
- The always-on recorder hosts RGB (`crates/ml-recorder/src/rgb.rs`): when `%APPDATA%\Buffer\rgb.json` says `enabled` it starts
  OpenRGB, connects with `crates/ml-rgb` (SDK protocol 5, never linked: GPL) and shows the saved scene, so lights persist after the
  window closes and come up with the recorder's autostart. Simple mode / paused = one frame, playing Advanced = a stream at the
  scene's fps (default 30, cap 60) with no per-frame allocation; a dropped socket is retried with back-off. Devices it took over go
  back to their earlier mode on `rgb-disable` and on clean recorder exit (mode names are kept in rgb.json, so a crash is covered too).
  A server that already answers on :6742 is reused and never stopped.
- Scene = `RGB-SCENE.md` (`ml-rgb/src/scene.rs`; the effect maths is `ml-rgb/src/engine.rs`, a port of the page's JS engine with golden
  samples from node). Control commands: `rgb-status|rgb-scene-get|rgb-scene-set|rgb-look|rgb-devices|rgb-enable|rgb-disable|rgb-set`;
  Tauri `rgb_*` commands in `src-tauri/src/rgb.rs` are pass-throughs.
- Install (`ml-rgb/src/install.rs`, also `buffer-recorder rgb-install` / `rgb-uninstall`): OpenRGB sees the board and RAM only when
  elevated, so one UAC prompt does everything all-or-nothing: re-verify the pinned zip (held open read-only), unpack into
  `%ProgramFiles%\Buffer\OpenRGB` (admin-only write), register the on-demand task "Buffer OpenRGB" (highest privileges), install
  PawnIO 2.2.0 only if its service is missing (hash + Authenticode checked; never uninstalled). The elevated script is passed
  inline (`-EncodedCommand`), never as a file. The recorder starts/stops the server with `schtasks /Run` and `/End` (no prompt).
- Page `ui/js/rgb.js`. **Simple (30.12.2026)** asks "How should your PC look?": seven looks (`LOOKS`, plain patches of the devices' own looks, so the recorder stores nothing new)
  and "Lights off"; colour/brightness/speed of everything below; "Change one device" is a fold (`App.P.rgb.one`) with the old per-device panel. The lit card is read from
  what most devices show (`lookNow`). Cards are painted in place, never rebuilt. A look overwrites lights set by hand, so those are kept first (`App.P.rgb.mine`, "My earlier
  lights"; `hand` = changed by hand since), and one Undo message goes back to before the first look tried.
  "Lights off" = `rgb.json: dark` (`rgb-dark on|off`, shortcut `rgb_hotkey`): everything dark like the lock rule, no look forgotten; changing a device or loading a profile ends it.
  A board's light connector starts at 0 LEDs in OpenRGB, so strips stay dark: Simple offers to set it to min(120, max). Tested with a mocked device only (the dev board has none).
  Calibration, rescan, giving all lights back and turning RGB off are in the ⋯ menu. Advanced (3D placement, synced effects)
  lives in `ui/js/rgb-adv.js` (effect engine: `rgb-fx.js`, device types, presets and case templates: `rgb-places.js`, both pure) against the same scene.
- **Advanced, same skeleton as Fans > Panel (30.12.2026):** flat device rows (`.ra-dr`, name + place + live strip) | one toolbar over one framed stage | one level of cards. Each column scrolls by itself.
  The legend is the tooltip of "?" by the play line; "Lights go out when" is on Simple only. Shared parts (chips, `App.ui.saved`, slider handle): `DESIGN.md` "One part, one look".
- **Advanced layout C (2026-10-16):** device list (grouped by type, live strip, Arrange) | stage (3D/2D, 2D inset of the other plane) |
  inspector (Effect / Device) + scene settings (speed, brightness, fps). The selected layer is drawn as its shape in space ("field":
  wave = planes of its peaks, radial = sphere, scan = slab and trail, noise = sampled volume) with a draggable direction arrow; the
  origin can follow a device. Case templates (mid-tower, Mini-ITX, dual chamber, open frame, none) plus desk places give slots; a
  dragged device snaps into a free slot that fits and takes its shape (`pts`). Per device: LED 0 / order (rewrites `pts`), Blink
  (`rgb-blink`), layers that act on it (`layers[].skip`), own brightness, delay; the recorder applies them per device
  (`DevPlan.layers/gain/delay`), the page preview does the same.
- **Advanced, round 2 (2026-10-17):** moving is by Blender-style handles only (arrows X red / Y green / Z blue, a ring for the desk
  plane; a click on a device only selects it; the old body-drag intersected the floor plane and ran off at flat camera angles).
  F / double-click / a button centres on the selection; "Fit" frames the lit space. The 3D camera was rotated 180° before (right
  and up vectors had the wrong sign; fixed in `setupCam`). The case is an object (list row "Case"): template change asks first and
  arranges what lost its place (leftovers stand in a row beside it), it can be moved and turned 90° and carries its slots and the
  devices in them. One device can sit in several places (`parts`): the MSI B450 board is ONE LED in OpenRGB (zone "MSI Zone",
  1 LED), so fans and the CPU cooler on its header always show one shared colour; per-fan effects need a separate ARGB controller.
  Devices hidden on the Simple page are hidden here too (same `rgb_hide`). Simple outlines (fan frames, keyboard plate, card,
  stick, headset band). Colour calibration (`rgb-calib.js`, RGB header "Colour calibration"): per device r/g/b percent in
  `rgb.json: calib`, applied in the recorder's `take_over` in every mode; while the panel is open `rgb-test` lights every shown
  device in one test colour. It cannot fix a colour drifting along one long chain.
- **Round 3 (2026-10-17):** the device list groups by place (what stands in the case is indented under the case row, the rest
  "On the desk"); the case can be flipped (mirror, `caseFlip`); slots carry an outline (card, sticks, I/O) so a GPU reads as a
  card even with one LED; every template has a "Board I/O" slot. Sliders snap to round steps (15°, 5 %, 50 ms, 0.25×; Shift =
  fine), the open layer folds by clicking its header again. Share codes (`ui/js/share.js`): "BUF-FX1." / "BUF-EQ1." +
  base64url(deflate-raw(JSON)); the RGB effect menu and the EQ header ("⇄") copy or paste them, pasted ones are cleaned to known
  ranges and become "Mine" / a user preset.
- **Advanced, controls and effects (2026-10-17):** the stage: the left button picks and moves (a drag on empty space does nothing, a click on empty space lets go),
  the middle button orbits (Shift: pans) and never picks, the right button pans, the wheel zooms; the browser's auto-scroll on the middle button is off. A pick in the
  device list centres the camera (distance kept). A click picks a device by its LED dot or by the model drawn for it (card body, keyboard plate, stick), the smallest
  wins: a board spread over the whole case (dots everywhere) used to swallow every click. A card dragged out of a place only snaps into places of the same kind (the
  horizontal card does not flip upright; the Place chips do that). Scan sweeps over the driven devices (`Scene::fit` sets `Layer::ext`, never saved; `fitScan` and
  `scanHead` in `rgb-fx.js` are the same maths): from just before the first device until the tail has left the last, at 48 cm/s at 1x (24 mirrored). A scan, radial,
  sparkle or audio layer picks its colour by strength: the left stop is the end of the trail, the right one the head (a black last stop makes the head invisible with
  Add). No negative layer speed in the UI (old ones are turned: speed positive, direction + 180 degrees); a device's delay can be negative (-500..1000 ms) to run ahead
  of a device that reacts slowly.
- **Simple + Advanced merged (2026-10-17):** one scene, two views (RGB-SCENE.md "One scene, two views"): per device own look >
  effect > given back (`free`), `mode` is only the open view. Simple has a "Scene" effect choice (device follows the effect) and
  "scene" tags; Advanced has "Colour from: Effect / Own colour / Given back" in the inspector and previews looks with a port of
  `Look::at`. Migration (`Scene::migrate`, flag `merged`) kept exactly what was lit in the scene and both profiles (checked by
  comparing driven sets before/after). A deadlock in the first cut (`rgb-scene-set` held the state lock inside its `match` while
  `edit()` locked again) froze the recorder; fixed by copying the scene first.
- **UX pass (2026-10-17):** both views re-read the scene on a view switch / page entry (the Simple view used to show stale looks);
  "All devices" knows the effect (Scene choice, tag, one click puts every device back on it); when no online device plays the
  effect a bar above it says so ("All on the effect"); list rows show the drive state as a dot (lime / own colour / hollow), not
  long tags; removing a device or layer, Arrange and a case change have "Undo" in the toast (`App.toast(msg, kind, {label, run})`);
  dragging the selected device's body moves it (same solve as the ring); mid widths keep stage + inspector side by side; offline
  hidden devices stay hidden (`rgb-status: hidden`). The debug recorder's autostart goes through `conhost.exe --headless`.
- Measured on the dev PC: without admin OpenRGB sees the PNY RTX 3090 and the Arctis 5; the MSI B450 board and RAM need the elevated
  task. The Dark Project keyboard (eVision, `320F:706E`) has no OpenRGB controller.
- Tests: `cargo test -p ml-rgb` (engine, scene, protocol); ignored, hardware: `cargo test -p ml-recorder rgb_hosting -- --ignored --nocapture`
  (lists devices, drives the headset briefly, checks restore; needs the task installed or a server running) and
  `cargo test -p ml-rgb install_and_uninstall -- --ignored` (UAC click, changes the machine).

- **Simple page features (2026-10-16):** colour wheel + hex (HSV model: no saturation is white), effects Static / Breathing / Rainbow /
  Wave rendered by the recorder (no positions needed), optional second colour (breathing, wave, device effects) and direction,
  the device's OWN OpenRGB modes (`Look.native`; the recorder edits the mode bytes with `proto::edit_mode` and sends UPDATE_MODE,
  throttled 0.6 s, 2 s for modes with the AUTOMATIC_SAVE flag), zone length for resizable zones (`rgb-zone`, remembered in
  `rgb.json: zones` and re-applied at connect), profiles (`profiles`, `active_profile`) with per-game binding (`game_profiles`,
  uses the EQ game detection `eq_game_stem`; the profile is an overlay, never saved over the scene), automation (`ml_rgb::power`:
  lock via LogonUI.exe, idle via GetLastInputInfo, schedule; lights out = every device black, the keyboard too), resume after
  sleep (a loop gap > 25 s restarts the server), conflict status (`away.rs` process list: SignalRGB, iCUE, Armoury Crate, G HUB,
  Razer, NZXT CAM, MSI Center, SteelSeries GG ...), "Missing something?" opens a pre-filled GitHub issue (`open_issue_page`).
- Device facts measured on the dev PC: the 4 RAM sticks have 9 own modes and ALL of them have the AUTOMATIC_SAVE flag (every
  change is written to the stick's memory, so a native effect there survives boot and every update wears flash: do not run tests
  that apply native modes to RAM); the GPU has Breathing / Spectrum Cycle / Strobe (no save); headset, board and keyboard have
  Direct only. No zone is resizable on this PC (zone length is covered by a mocked browser test only).
- Before Buffer starts: devices show their own saved mode (RAM: its last saved mode). The recorder autostarts at login and the
  devices are under control about 5 s after it starts. After the window closes nothing changes; if the recorder quits,
  the devices go back to the mode they had.
## Design language
`DESIGN.md` (repo root) describes the look every UI follows, native windows included: lime "now" / faded "trail",
scan bars, the animated logo, the tokens. Read it before adding a screen.

## Audio tray icon and mixer (EarTrumpet style)
- The recorder shows a second tray icon for sound (`audio_tray`, on by default; the SoundSwitcher page). Both icons
  are always created in the same order (recorder first) and the audio one is only hidden when switched off, so
  Windows keeps the user's pinning. Its right-click menu holds the audio items (output, EQ, preset, hear my mic);
  with the icon off those items go back into the recorder's menu (muda allows one item in several menus).
- Left click opens `flyout.rs`: a layered Win32 window in the app's style (DESIGN.md: cards, scan bars, animated logo;
  slides and fades in). Each playback device (default first, lime dot) has a master scan bar and its apps
  (`mixer.rs`: IAudioSessionManager2 sessions grouped by exe path, system sounds first; `windows` 0.62.2, the
  version wasapi already uses). Click the device name = make it the default; click the speaker/icon = mute;
  drag or wheel = volume. It reads Core Audio only while open (~30 fps, list every 1 s) and closes on focus loss / Esc.
- Wheel over the tray icon: Windows sends no wheel messages to notification icons, so while the pointer is on the
  icon (tray-icon Enter/Leave) a Raw Input sink (`RIDEV_INPUTSINK`, no hook) is registered; 5 % per notch on the
  default output. EarTrumpet, if still running, reacts to the same wheel. While the icon is on, its picture and
  tooltip re-read the default output's volume every 2 s (one endpoint, no session enumeration).
- `win::pump_messages` reports only thread timers (`hwnd == null`): window timers (the flyout, tray-icon's hover
  tracking) belong to their windows and used to be taken for the 500 ms tick.
- Output shortcut: `output_cycle` (endpoint ids, the "Shortcut" chip on each SoundSwitcher card) limits the cycle; empty = all
  outputs minus a separate chat device. A chosen device that is unplugged is skipped, never replaced. Playing on a
  device outside the cycle, the shortcut goes to the cycle's first one (even a cycle of one); with nowhere to go it
  shows "Nothing to switch to" instead of doing nothing.
- Replaced output ids (`heal.rs`): Windows can give a device a new endpoint id without an unplug (KB5127936 did it to
  "Arctis 5 Game" on 03.11.2026, its Chat half kept its id). The recorder remembers every output's name in
  `outputs-seen.json` and, every 5 s, moves a referenced id that is gone (cycle, hidden, EQ channel) to the ONE output
  with that name never seen before; the move is remembered, so a stale copy the app writes back is fixed again. EQ
  then needs APO attached to the new id (the EQ page's attach chip, one UAC).
- Icon rail marks from `status.nav` (recorder, cached 5 s): `warn` = amber dot (EQ: APO not on the output that plays;
  SoundSwitcher: the switch shortcut has nowhere to go), `off` = greyed (EQ without APO, RGB without OpenRGB, Fans
  without the helper). The reason is the item's tooltip; the lime "new" dot gives way to the amber one.
- Device order (flyout and page): default output, the chat (communications) device, devices with apps, the rest;
  by name inside each group.
- App page SoundSwitcher (`ui/js/sound.js`, rail label "Sound\nSwitcher"): the same mixer through `mix-get|mix-set|mix-default|mix-icon`
  (recorder control, polled every 120 ms only while the page is open), the cycle chips, the switch-output shortcut,
  and the tray-icon toggle. Hiding Windows' own volume icon is not possible on Windows 11: the HideSCAVolume
  policy is ignored (tried 2026-10-16 with an Explorer restart), so that option was removed again.
- Loopback recorders (Buffer itself, SignalRGB, OBS) have a session on the output whose meter is the whole device
  mix; nothing in the session identifiers tells them apart (measured), so `Dev::app_peak` hides a meter that
  equals the device's exactly while the device volume is below 100 %.
- Shortcuts accept named keys (PgUp/PgDn, Home/End, Ins/Del, arrows, Space, Num0-9, ...); the settings field
  records `KeyboardEvent.code`, `win::parse_hotkey` reads the same names.
- `reload` restarts the capture only when a capture setting changed (`control::needs_restart`); shortcuts, mixer
  and popup options, language and theme apply live.
- Debug builds: `mix-flyout` (control) opens the flyout for screenshots.
- `tray::check_output` (every 500 ms tick and right after our own switches) notices a default-output change made
  anywhere (shortcut, flyout, app, Windows, plugging a headset): the EQ follows, `output_popup` (on) names the new
  device, `keep_volume` (off) gives it the old device's volume (`Dev::set_level`, mute untouched). The shortcut no
  longer pops up on its own; this one popup covers every source.
- `mic_hotkey` cycles the default microphone (every role, communications included) with a "Microphone switched"
  popup. `hidden_outputs`: left out of the flyout, the tray menu and the cycle (the default always shows); the page
  folds them under the list ("N hidden", Show).
- Shortcut keys also take media keys (VolUp/VolDown/VolMute, MediaNext/Prev/Play/Stop): a keyboard key remapped to
  "volume down" (the user's PgDn) sends VK_VOLUME_DOWN, so the binding is Ctrl+VolDown, as EarTrumpet took it.
- Flyout layout: centred animated logo + name on top, device cards, a full-width "Open SoundSwitcher" button at
  the bottom. It runs `buffer.exe --view=snd`; the app reads `--view=` at start (`startup_view`) and a second
  launch forwards it to the running window (single-instance → `open-view` event).
- SoundSwitcher page layout: device cards on the left (the picked one has a lime-tinted border), the picked
  device's apps on the right; the tray-icon switch sits top right where the EQ page has its on/off switch.

## Fans page (LibreHardwareMonitor helper, opt-in)
- Plan, decisions and what was measured: `FANS-SPEC.md`. Crates: `ml-fans` (model, curve engine, discover, pair, import, client, install),
  `crates/ml-recorder/src/fans.rs` (hosting), `src-tauri/src/fans.rs` (pass-through), UI `ui/js/fans.js` (Simple + data + live loop)
  and `ui/js/fans-adv.js` (Advanced: Curves | Wiring | Case). The helper is `helpers/fans` (C#, LibreHardwareMonitorLib 0.9.6),
  built by `scripts/build-fans-helper.ps1` into `helpers/fans/dist/buffer-fans.zip` (7.5 MB).
- The recorder owns the loop (1 s): reads the helper over `\\.\pipe\buffer-fans`, `Engine::step`, sends changed speeds. Setup = `%APPDATA%\Buffer\fans.json`
  (`setup` + named `profiles`); control commands `fans-status|enable|disable|setup-set|preset|mic|tune-start|tune-beat|tune-skip|tune-stop|detect|probe-start|profile|import-find|import`.
- Safety lives in the HELPER: heartbeat watchdog (10 s of silence -> every control Buffer touched goes to the fail-safe speed, default 100 %),
  `quit` and normal exit call `SetDefault()`. Never stop it with `schtasks /End` or a kill: LHM keeps the board's original registers only in
  that process (`ml_fans::install::stop` asks for `quit` first). The recorder only ever stops it that way.
- Conflicts per device: FanControl & co pause every control, the NVIDIA app only the GPU ones; MSI Afterburner too, but only while its software fan curve is on (`SwAutoFanControl=1` in its `MSIAfterburner.cfg`; merely running is no conflict) (`away::fan_conflicts`).
- **Modes (2026-12-30):** Quiet / Normal / Performance (`ml-fans/src/preset.rs`). A mode = a noise budget (4 / 8 / 12 dB(A) over all fans at 30 %) split between the
  groups gpu / case (front, rear) / top / cpu by how much each cools; a group's warm-zone speed is the fastest that fits its part; above it every curve climbs to 100 %.
  The noise per speed comes from `setup.tuned` (microphone tuning), else from the dev PC's measurement with careful caps. Normal on the dev PC = the hand-tuned
  setup of 27.12.2026 (a unit test holds it there). Curves have ids `preset:<group>` and are made again by the recorder (`St::refresh_preset`) whenever a setup is saved while
  `setup.preset` is set; what drove the fans before is in `setup.own` and comes back with `fans-preset own` (the 4th button). The page detaches a mode when the user
  edits its curves or a fan's drive (`detach` in `fans.js`): it becomes the own setup, with undo. Pumps (by name or place) stay with the BIOS. Shortcut `fans_hotkey`.
- **Microphone tuning (2026-12-30):** `crates/ml-recorder/src/fans/tune.rs` (run, on the fans worker thread), `mic.rs` (raw WASAPI stream, A-weighting, 8 levels a second, no
  sound is kept), `ui/js/fans-tune.js` (guided wizard; the load runs there: web workers + WebGL, so it ends with the window; `fans-tune-beat` keeps the run alive).
  Phases noise (~3 min) → soak → cool → check (Normal under load). Debug builds: `BUFFER_TUNE_FAST=1` in the recorder's environment shortens it to ~3 min; its numbers
  mean nothing, it only tests the flow.
- Simple (`fans.js`) = the mode question, shortcut, three heat tiles, the tuning card. Everything done rarely is in the "⋯" menu (Detect, Assign, Import, codes, Turn off).
- Advanced = Panel (fans and where they are) | Curves (one curve and its settings) | Wiring (what follows what, Mix sensors). Each has ONE job: something that belongs
  to another view is a link to it, never a second editor (they used to edit the same things three times). Panel (`fans-adv.js viewPanel`): CPU and GPU
  temperature, fail-safe speed, control cards (mini side view of the case with the control's fans lit, curve /
  Auto / Manual select, live % and rpm; click picks in place, drag reorders `setup.controls`), under them name, hide and Placement | Last minutes of the picked one, on the right the stage. On Placement a click on a place adds it to the control or takes it away.
- Stage (`ui/js/fans-stage.js`): the RGB page's case (`App.RGBAdv.geom`: `slotsOf(tpl, caseState)`, `caseXf`; templates mid, full, matx, itx, sff, dual,
  open), read from `rgb_scene_get` and never written (`rgb-scene-set` replaces the whole scene; the case is changed in RGB, "Case in RGB" opens it with the
  case picked: `App.RGBAdv.openCase()`). Places: the template's rings + `cpu2` (push-pull behind the heatsink) + `gpuf1..3` on the card + extra places shown
  only while placing (`bottom1..3`, `rear2`, `side1..2`). One control = a GROUP of fans: `fans.json` `layout` is control -> comma-separated place ids (old
  `rear`/`gpu1`/`gpu2` map to `rear1`/`gpuf1`/`gpuf2`); a place belongs to one control. `setup.flow` = place -> "in" | "out" (front/bottom default in,
  rear/top/rad out; CPU cooler and card fans move air inside, the pump none). RGB devices standing in a place show as a ring in their look's colour.
- Airflow simulation (`ui/js/fans-cfd.js`, WebGL2, real units): incompressible flow on a staggered grid (1.5 to 0.45 cm cells), fans as pressure curves, SOR projection,
  buoyancy. Heat is moved by finite volumes in 32-bit textures: a MacCormack step made heat out of nothing at fins, and half floats lost nearly half of it. "Auto" times a few
  steps and picks the level; over 45 ms a step on the medium grid (or no WebGL2 float targets) the stage uses `fans-air.js`. It runs only while the stage is drawn, 1/5 of real speed.
  Checked 30.12.2026: air in = air out (dual chamber within 9 %), about 97 % of the watts go into the air and leave with it; six case templates, all cooler types.
  The room is simulated 9 cm around the case, 22 cm on a side whose fans blow both ways (`room()`), or air turning round above them would be cut off. New streaks start in front of
  the intakes, half of them far around: that is how air from the side, or from an exhaust next door, is seen. Measured 31.12.2026 with two top intakes beside a top exhaust:
  over half of the nearer intake's air leaves again through the exhaust, inside the case; outside only about 5 % comes back in, because the exhaust blows a jet straight up.
  `sim.energy()` and `sim.field()` read the exact balance and the whole grid back (checks only). Not modelled: RAM, drives, cables, the power supply, radiation.
- First setup (`ui/js/fans-setup.js`): opens by itself right after the fans are turned on, and from a card on Simple while nothing is known. Case (only if none was ever
  picked: `scene.tpl` missing), cooler, how many fans the card has (NVIDIA lists two channels for many 3-fan cards), find, which is which, mode. "I don't know" is always
  possible; with water cooling an unknown fan stays with the motherboard, because it may be the pump. The case is one for both pages (`RGBAdv.pickCase` moves the lights along).
- Detect judges a fan by several readings (`pair::settled`): the dev board's Fan #6 reads 0 at random, which made two empty headers "answer" and hid the real one.
  A speed sensor belongs to one control (`pair::one_each`); a header counts as empty only if its sensor read 0 the whole time.
- Tuning without a microphone (`fans-tune-start none|quick`): the fans' rpm at 30-100 % gives their loudness (`ml-fans/loudness.rs`, sixth power of rpm, constants from the dev PC;
  within 0.6 dB of the microphone for case, top, CPU, up to 1.8 dB too loud for the card), then cooling under load. Quick = 5 min, half weight, no check; full = 15 min.
  A microphone result is never overwritten by an estimate (`Tuned.estimated`). Load: workers + OffscreenCanvas; draws of ~1 ms leave the card at 90 W, ~5 ms give 340 W.
- Profiles do not carry where the fans are (`preset::differs`): layout and flow belong to the PC.
- Curve types remember their own fields (`App.P.fans.kinds`), so Graph -> Linear -> Graph gives the points back. Wiring: drag a box onto another to connect.
- What the parts are made of: `buildSlots().parts` in `fans-stage.js` (fins = drag per axis: free along the plates, blocked across; solid = metal). The cooler type is the user's
  (`App.P.fans.cooler`: one, two, down, waterTop, waterFront); "auto" goes by placed fans (cpu2 = two towers, a guess; pump = water). Only placed card fans get a hole in the shroud.
  `partsSig()` rebuilds the model when any of that changes. No card is drawn when the PC reports none.
- Airflow estimate, the fallback (`ui/js/fans-air.js`, pure, no DOM; `node scripts/check-air.js` times it and checks it): velocity field on a 14³ grid around the case rebuilt
  every 0.15 s (intakes = sources, exhausts = sinks, only felt inside the case; a jet along each fan's axis with suction behind it; curl-noise turbulence
  scaled by the local speed), up to 2400 particles with a little inertia, wall bounces, leaks through gaps when over-pressured. Particles carry a
  temperature: they heat inside the CPU heatsink and graphics card volumes towards that part's temperature (faster the hotter it is), cool slowly
  elsewhere; exhaust outlet temperature = average of what leaves there. Intake air = the coolest board sensor (else 25 °C, marked "~"). ~0.6 ms per
  step for ~1600 particles; the stage draws at about 30 fps, buckets trails by colour (one stroke each), lowers the particle count when a frame takes
  over 9 ms, pauses when hidden, and honours reduced motion / animations off. An estimate, not CFD (the tooltip says so).
- Assign fans wizard (`ui/js/fans-wizard.js`): every visible control in turn is spun up with `fans_boost` (recorder `fans-boost <id> <pct> <secs>`: at
  most 15 s, renewed every 4 s by the page, ends by itself; replaces that control's curve in the worker loop; refused while another fan program runs)
  and the user clicks where a fan turns; nothing is saved before the last step. The Detect dialog uses the same stage (compact).
- Detect: first connect pairs controls with fans by LHM numbering; the probe (`fans-probe-start`, only on a click, audible) drives each board
  control to 100 % for 7 s and pairs it with the fan whose rpm rose (`ml_fans::pair`, needs +150 rpm and 2x the runner-up). A control that
  did not move anything while its fan reads 0 is hidden; one that answered is shown. A single 0 rpm reading never hides anything.
- Import: `ml_fans::import` reads FanControl's `userConfig.json`; schema and enum values were taken from FanControl.Library.dll metadata
  (`MixFunction { Max=0, Sum=1, Average=2, Min=3, Subtract=4 }` for curves, `SensorMixFunction { Average=0, Max=1, Min=2, Sum=3, Subtract=4 }`
  for Mix sensors). Ids differ from LHM's (`/lpc/nct6797d/control/1` -> `/lpc/nct6797d/0/control/1`; `NVApiWrapper/0-GA102-A/control/0` ->
  `/gpu-nvidia/0/control/1`). Calibration tables, time-average / file / offset sensors are not imported.
- Share code `BUF-FAN1.` carries curves and Mix sensors only (control ids are hardware); a pasted code is clamped and its sensors checked.
- Measured on the dev PC (NCT6797D + RTX 3090): see FANS-SPEC.md "Verified". Not verified: AMD/Intel GPUs, other boards, AIO coolers.

## Settings files
All of them go through `ml_core::store` (`load`, `save`, `write_atomic`): written to a temporary file and renamed; a bad entry costs that entry, and the unreadable
file stays as `<name>.broken.json`. Never `fs::write` a settings file or read one with `unwrap_or_default()`: the next save would wipe what the user had.
An "Undo" that puts a whole snapshot back must go away with the next change. Deleting something named (preset, profile) clears every reference to it.

## Monitors page (opt-in; 30.12.2026)
- **`crates/ml-monitors`**: talks DDC/CI over the video cable. Standard one-byte codes through Windows (dxva2, any GPU); makers' longer codes (`E2A035`) need raw
  access, so far only NVIDIA (`nvapi.rs`, matched to the monitor by its EDID; two identical EDIDs = none, never a guess). AMD (ADL) and Intel (IGCL) are written
  in the Python tool of the old monitor-vcp-codes repository but untested, so not here. A value takes ~50 ms, a list of codes 1-6 s (kept in `monitors.json`, per model).
- **No scanning**: only codes the monitor lists itself AND `data/db.json` names are offered. The database is `monitors-db/` (CC0; it was the
  repository monitor-vcp-codes, archived 30.12.2026): after a change run `node scripts/build-monitor-db.js`. Factory resets, read-only and packed codes are left out there; a test checks it.
- **Recorder** (`monitors.rs`, thread "monitors"; `mon-*` commands, each answers with the whole state): newest wish per setting wins, a value is read back 250 ms later
  (`refused` when the monitor kept its own, common in HDR). A picture mode has its own brightness and colours: all are read again after a switch. Another input goes back
  after 15 s unless kept. Shortcuts: brighter, darker, next mode, off.
- **From Windows** (`desktop.rs`): refresh rate (temporary until kept, then written to the registry; back after 15 s) and HDR (types 15/16 from Windows 11 24H2, else 9/10).
- **Disconnect** (`desktop::disconnect` / `connect`, SetDisplayConfig): Windows stops using the monitor; back after 15 s unless kept, only then saved for the next start. How all stood
  before is kept per device path (`places`), so it returns to its place, rotation and rate (checked on the Dell: `--example away`). `idle` = plugged in, not on the desktop.
- **Off** = 05 ("as its power button"), else 04. 04 is a sleep: the Dell U2312HM left the desktop, came back and woke by itself within seconds.
- **Untested settings**: the makers' codes say "untested" until somebody saw them work on that model; after the first use the row asks. Answers and names for
  unnamed modes stay in `monitors.json`. Sharing them is one full-window question; the service is online since 30.12.2026 (address in `monitors-db/service.txt`; empty = nobody is asked).
- **Sharing** (`services/monitor-reports`, a Cloudflare Worker; its README has the design and how to put it online): report -> totals -> `scripts/pull-monitor-reports.js`
  (weekly workflow; at least 2 reports on 2 days, known codes only) -> a person merges -> `docs/monitors.json` -> every copy with the section on fetches it weekly. A fetched list can
  only turn "untested" into "confirmed" (`db::learn`), never add a code.
- **Trials** (`St::try_out`): input, refresh rate and disconnect go back after 15 s, to what was before the FIRST try; a trial of something else ends the running one. With one monitor the page asks before it changes the input.
- **Page**: Advanced has the monitor's card on top, then the makers' groups (read when opened, `full`); values without a name are folded behind "+n". `refused.n` counts refusals, so each is told once. Linked brightness
  remembers the distance past 0 and 100 (`St.level`, the same in `monitors.js`).
- **Translations**: `mon.w.<name>` in the locales = ordinary words of the database (all that a Philips PHLC29F shows, about 40 % of all makers' names); a name without one is shown as it is. The popup of the mode shortcut
  still shows the database's English name.
- **Names**: a monitor (`titles`) and every value (`names`) can be renamed (✎ or right click). Only names for modes no list knows are ever shared (`helps`).
- Tested on: Philips 34M2C8600 and Dell U2312HM, RTX 3090, DisplayPort. Turn off was tried by the user and works. Not tested: AMD, Intel, USB-C, HDMI, docks, two identical monitors, HDR.

## FPS page (overlay, opt-in; 30.12.2026)
Live overlay only, on purpose: no reports, no recording of numbers.
- **Measuring** (`helpers/fans/Etw.cs`): nothing goes into the game. The elevated helper opens one real-time ETW session
  (`BufferFps`) with an event-id filter and counts the watched pid's presents: DXGI 42 (Present) / 55 (MPO), D3D9 1, and DxgKrnl 184
  (Present, keyword 0x8000000) for programs that send neither (Vulkan, OpenGL). Same events as PresentMon (its source was
  compared). DXGI_PRESENT_TEST is skipped, 32-bit programs write 4-byte pointers, the busiest swap chain is the game.
  Checked against programs with a known rate: D3D11 144, D3D9 60, OpenGL 100, 32-bit D3D11 90, Godot 75 on Vulkan / D3D12 /
  OpenGL: exact to 0.01 FPS, 0.1-0.3 s behind.
- **Helper 0.2.0**: second pipe `buffer-fans-fps` (`Fps.cs`), independent of the fans' pipe and watchdog. `leave` = quit unless the
  other side is connected; it also ends after 60 s without anyone and without a held fan. `version.txt` in the zip tells which
  version is installed (`install::has`); an older one is replaced from the page (`helper_install`: `fans-hold`, install, `fans-resume`).
- **Priority** (helper 0.3.3): Task Scheduler starts programs below normal (priority 7), so with the processor full the frames were read seconds late
  (older than 2 s = dashes) and the fans waited too. The helper raises itself to above normal, the task is registered with priority 4. The page offers
  the update to whoever has an older one (`HELPER_GOOD`); the overlay keeps working with it until then.
- **Recorder** (`fps.rs`, thread "fps"; `crates/ml-fps` = settings, statistics, sensor choice, client): asks for frames every 100 ms, draws
  the numbers every `every` ms (250-2000, 500 at first; Advanced). Sensors: once a second at most (the helper reads no faster). Shown over the detected game, over programs on the user's "never record" list (own game builds) and over
  any program the shortcut was pressed in (until it closes). Lets go of the helper 60 s after the last game. `fps.json`, `fps_hotkey`.
  While the (visible) mouse pointer is over it, it fades out completely (`Card::hover`, looked at every 40 ms); always on, no setting.
  1% low = rate of the slowest 1% of the last 30 s, red under half the FPS. The graph covers 10 / 30 / 90 s, as frame time (each step its
  slowest frame) or FPS (average, a hitch marks how low it fell). Works with recording off (`recording_on`), not with the recorder closed.
- **Presets** (`ml-fps/src/model.rs`): `presets: [{id, name, shape, lines}]`, `active` (0 = off). A line = `kind` + the numbers it shows + how it is drawn
  (numbers / meter / graph `of` load, temp, clock or power). `rate: false` = an FPS line without the frame rate itself; RAM and VRAM have percent, used, total; one number always stays (`sane()`). Buffer's own four have an empty name and are named by id in the user's language; `fps-set {"reset":true}`
  brings them back and keeps the user's. The shortcut passes over presets without lines. The shortcut goes through all of them. `sane()` tidies whatever comes in, so the page may send rough lines.
- **Calculated**: 0.1% low (90 s), stutters per minute (a frame over 1.8x the ones before it, runs count once),
  pacing (mean difference of neighbouring frames, 10 s), limit (GPU >= 94%, else busiest core >= 90%, else none; mean of 4 s, an estimate), FPS per watt
  (GPU + CPU package). NOT done: Gamers Nexus' animation error and GPU Busy (need PresentMon's display and queue tracking).
- **Throttling** (`Kind::Throttle`, helper 0.3.2, `helpers/fans/Heat.cs`): too hot right now, yes (GPU, CPU) or no; any reading of the last 4 s. NVIDIA: NVML's reasons 0x20 / 0x40; Intel: MSR 0x1B1 bit 0;
  Ryzen: Tctl at the limit in its power table. Other cards or an unknown table = "–", never "no". NOT tested on Intel, nor on a part that really throttles.
- **Peak** (`Field::Peak`, GPU and CPU lines): the highest temperature and power of this game as "66°/82°"; starts again with another game. Field names a file has and this version
  does not (the average, gone since loading screens made it useless) are left out, the line stays.
- **Recorder line** (`Kind::Rec`, `tray::brief`): the tray icon's state in a word (on, off, waiting, starting, saving, saved, problem, stopped, or REC with the time).
- **Names**: to the user, `buffer-recorder.exe` is "Buffer's background service" (it also runs with recording off); "recorder" / "recording" means only recording clips. Windows shows
  "Buffer background service" (`crates/ml-recorder/build.rs`). The file, its Run value and its folder keep their names: updates, the uninstaller and the helper look for them.
- **On the desktop too**: lines that need no frames (`Kind::of_game`), main screen, work area, twice a second; keeps the helper running all the time.
- **Page** (`ui/js/fps.js`): Simple = preset cards, position, size, desktop, clips; Advanced = chips (`App.ui.saved`) + line editor + background + how often the numbers change. Size is a percentage (50-300, up to 0.6.0 one of three letters; read as 85 / 100 / 135), `opacity` = the background, `text` = everything on it (10-100; drawn on its own sheet, then laid over). Graphs are lines; the bars were removed (cluttered). Preference `App.P.fps.level`.
- **Sensors**: GPU load = the larger of the driver's and Windows' number; VRAM includes what spilled into system memory (so it can pass the
  total). Power limit of the processor: `helpers/fans/CpuLimit.cs` asks LibreHardwareMonitor's non-public readers (Ryzen power table, checked against the
  measured package power; Intel MSR 0x610, NOT tested on hardware). Unknown = no percentage. 5800X3D: 142 W.
- Words in the overlay itself (Limit, Stutters, Pacing, Efficiency, none) are English in every language, like "1% low"; the page explains them translated.
- **Window** (`fps/card.rs`): click-through layered window, `WDA_EXCLUDEFROMCAPTURE` unless "Show it in clips" (checked with the
  recorder's own capture, gfxcapture: not one pixel of it). The page gets its pictures from the same code (`fps-picture`).
  Letters are drawn four times as large and averaged down; one test lays out every choice of numbers and 4000 mixed presets in both shapes and checks that nothing overlaps.
  Cost: about 2% of one core in a debug build with everything on.
- Limits: not above *exclusive* fullscreen; DLSS / FSR generated frames are counted as frames (Steam tells them apart from
  inside the game); a window over a borderless game can cost it the direct path to the screen (independent flip).

## OC page (opt-in; 31.12.2026; `tune` in the code)
Graphics card (voltage curve, clock cap, core and memory offset, power limit), processor (Curve Optimizer per core, PPT / TDC / EDC), memory (shown only).
- **Limits and memory, live** (helper 0.3.2, `RyzenTune.Watch`, in the answer to `read`): PPT / TDC / EDC now and allowed (Ryzen 3000 / 5000, APUs: sustained and peak power); timings
  from the memory controller's registers (ZenTimings' addresses, DDR4 and DDR5); Infinity Fabric and controller clock from the power table, believed only when the memory clock
  beside them matches the controller's. Intel and unknown layouts: nothing is shown. Checked on a 5800X3D (31.12.2026); no other processor yet.
- **Drives** (`tune/drives.rs`, command `tune-drives`): NVMe health log without rights (checked: Corsair MP600); SATA through the helper (`Smart.cs`, S.M.A.R.T., sleeping drives are
  left asleep; checked with 3 disks and an SSD). USB and storage spaces are not listed. A tab of their own. Read when the page opens and every 30 s.
- **Memory sticks** (helper 0.3.2, `helpers/fans/Ram.cs`, command `ram`, asked once when the Memory tab opens): maker of the chips and month of making, read from the sticks' SPD with
  RAMSPDToolkit under the lock OpenRGB uses too. Reading only. An older helper = the line stays away. Checked with 4 DDR4 sticks.
  **Never open and close a second LibreHardwareMonitor `Computer`**: `Close()` closes mutexes all of them share, and fans and tuning fail until the helper restarts.
- **Helper 0.3.1**: third pipe `buffer-fans-tune` (`helpers/fans/Tune.cs`), independent of the fans' pipe and watchdog. It checks every value itself, because any program of the
  user may open the pipe. `Nvidia.cs`: NVML for power, cap, memory and live values; NVAPI (undocumented calls) for the curve, 127 points on the RTX 3090, steps of 15 MHz.
  A curve that does not look like one = only the core offset. **Set the memory offset before the curve**: NVML then rewrites the whole table and wipes the points.
  NVML's memory offset counts transfers: +200 = +100 MHz of clock; the page shows the clock.
- `RyzenTune.cs`: see "Any hardware" below. The BIOS values are read once per Windows start, before anything is changed (`tune.json: bios`), and are what "stock" goes back to.
- **Recorder** (`tune.rs`, thread "tune", `tune-*` commands; `crates/ml-tune` = model and client). Something new is tried for 20 s and goes back unless kept; `trying` is saved first, so a
  freeze leaves stock behind. What was kept is set again at every start, but goes on hold (`held`) after Kernel-Power 41, a hung driver (Display 4101), another card or
  processor, a refusal, or when another program keeps changing it. Checked every 10 s. Turning it off or quitting Buffer gives everything back.
- **Tests**: the card (page, WebGL2 in a worker: the same pictures again and again, compared; stops at 100 °C) and the cores (`tune/check.rs`: each alone, then together).
- **Simple** (`ui/js/tune-auto.js`): Stock, Quiet (90 % of the clock stock holds under load), Cool (the same clock), Max (no cap, highest power limit, then the graphics memory). The search
  is a chain of trials (`tune-try` with `search`), 30 MHz a step, 7 s each; it stops at a wrong picture, a lost driver or 100 °C, goes 30 MHz below the last good step and checks that for 25 s. The memory is judged
  by speed: GDDR6X repeats failed transfers, so too much is slower and never wrong. `App.P.tune.search` is written before each step, so a freeze is known at the next start. Result = a profile with `made` (before, after).
  Measured on the RTX 3090 (search ended at +135 on purpose): Quiet 1575 MHz +105, 338 -> 245 W, 888 -> 762 mV, -12 % speed. Max was never run on hardware.
- **Why Advanced works the way it does** (guides and forums read 31.12.2026): guides type "+150", then Shift + drag beside the curve and pull the rest down, so all of that works here (`settle`; a test follows
  cgdirector.com step by step); settings are passed on as "850 mV at 1800 MHz" (`recipe`); nobody can tell whether it worked (the sentence under the curve, `verdict`); curves change by themselves (checked every 10 s).
- **No online settings**: the only open list found (iBlessi/gpu-undervolt-db, CC BY) has 9 entries, 3 with voltage and clock, none for a 3090. Sharing our own measured results would need a service like `services/monitor-reports`.
- Drawing the page must never make a draft (`d()` returns what is set): it froze old values once. Undo = one step per press of the mouse or a key.
- Memory timings cannot be changed from Windows on AM4. The voltage the BIOS reports is not shown: this board says 1.2 V whatever is set.
- Checked on the RTX 3090 and 5800X3D: set, go back, time out, the recorder killed in the middle of a trial. Not tested: other cards, other Ryzens, 16 cores, sleep, a real driver hang.
- Not done: voltage above stock on NVIDIA, a profile per game.

### OC page: how it looks and why (31.12.2026)
Compared with pictures of MSI Afterburner 4.6 and Ryzen Master 3. Where older text above disagrees, this holds.
- Files: `tune.js` (state, page, graphics card), `tune-view.js` (device cards = tabs, readings with 2 min of history, the estimate), `tune-more.js`
  (processor, memory), `tune-auto.js` (Simple, search).
- **Apply bar** at the bottom: what is not applied yet, undo/redo, Discard, Apply. After Apply the same place asks "Keep?" for 20 s.
- **Curve**: a point is only taken when the mouse is on it. What dragging does is a visible choice: "Undervolts" (default: up to that point, flat after it),
  "Moves everything", "One point". Dragging beside the curve picks a stretch (Shift too). Dragged values snap (stock, what is set now, the power limit, the cap, 100 MHz lines; sideways 25 mV; Alt = free). mV and MHz fields = the picked point. The clock cap and
  the power limit are lines in the graph and can be dragged.
- **Estimate**: watts = own + by · MHz · V², fitted to full loads measured on this card (searches, stability test: `App.P.tune.cal`). No measurement, no number.
  Seen: 254 W said, 275 W measured (RTX 3090, 1605 MHz / 768 mV), before that test itself was added to the fit.
- **Live**: `tune-live` four times a second (NVML and NVAPI each time; the processor's sensors about once a second). ~3 % of one core for the recorder, debug build.
- **Shortcut** `tune_hotkey`: stock, measured modes from calm to fast, own profiles, stock (`File::next`). Works with the helper asleep. Tried with a real F24 press.
- **Single keys** (Settings → Shortcuts, `App.P.oneKey`): only the field in the page asks for a modifier; the recorder registers whatever is saved.
- **Memory**: timings and speed cannot be set from Windows, and the RyzenSMU module does not let the memory controller's registers be read. The page has the
  speed test (`tune/bench.rs`; 42.6 GB/s read, 19.8 write, 92 ns on 4×8 GB DDR4-3200, optimised build; a debug build reads far too low), an error
  check, and `restart_to_bios` (`shutdown /r /fw`, never run here).
- **Curve Optimizer proof** (5800X3D, 6 threads busy, 0 and −30 in turn, three times): −30 = 7-8 W less, 4450 instead of about 4330 MHz at the top, 2 °C cooler.
  The core check found nothing at −30, the error check nothing in 1173 GB.
- **Building the dev window**: `cargo build -p buffer` puts the BUNDLED recorder over `target/debug/buffer-recorder.exe`: build `ml-recorder` after it.

### OC page: any hardware (31.12.2026)
The page and the recorder know no makers. The helper lists what a part can do as **knobs** (`Knob.cs`: key, lowest, own, highest, step, unit, now); sliders, limits,
"stock" and the search are made from that. Profiles keep wishes by key (`gpu.set`, `cpu.set`); on other hardware what it does not list is dropped. NVIDIA keeps its own path (curve).
- **Tried on real hardware: only the RTX 3090 and the 5800X3D.** Everything else is written from the sources named in each file and runs only against `ui-test/mock.js` (`M.hw`); such parts carry the chip "New here".
- **Pawn.cs**: our own access to PawnIO. The library's wrapper answers a REFUSED call with zeros, so a limit that was not taken looked as if it had been. All writes are read back.
- **Ryzen** (`RyzenTune.cs`, one row per generation): margins and PPT/TDC/EDC on 3000 (limits only), 5000, 7000, 9000; sustained/peak power on APUs, margins on some. 6 and 12 cores: the fuses say which places are
  empty, believed only if the count agrees with Windows. X3D: nothing above its own limits. A 7000/9000 does not tell its limits, only what it was made for: there "own" is that.
- **Intel** (`IntelTune.cs`): PL1/PL2, voltage offset (core and cache together), turbo steps. Needs the newer signed `modules/IntelMSR.bin` (the library's cannot write). Locked by the BIOS = not listed or refused.
  The registers as found go to `tune.json: first` and come back with each order, as the helper may have been restarted since.
- **AMD cards** (`Radeon.cs`, ADLX), **Intel cards** (`Arc.cs`, IGCL; asks once for Intel's waiver). Anything else, e.g. graphics inside the processor: readings only.
- **Any processor** (`tune/plan.rs`, no driver): highest clock and boost in the active Windows power plan. Unlike the rest it survives a restart: the plan's own values are saved in `tune.json: plan` before the
  first change and put back by the next start if need be. 5800X3D: 4000 -> 4000 MHz, 3500 -> 3500, below the base clock nothing while the plan's minimum state is 100 % (so the slider starts there). 91 -> 46 W at 3500.
- **Notebooks**: a profile for battery (`tune-battery`; picked by hand = counts until the plug changes); on battery the graphics card is only asked while the page is open, so it can sleep; firmware that resets limits is overruled, logged once.
- **Power limits proven** (5800X3D, 12 threads): PPT 60 / TDC 45 / EDC 65 = 62 W, 4133 MHz, 71 °C; own limits 87 W, 4400 MHz, 81 °C.
- **Search without a curve** (`lever` in `tune-auto.js`): AMD goes down in voltage, Intel up in clock offset; same rules, two steps back.
- **Curve editing**: "Undervolts" has two parts that move apart from each other, the rise and the flat top, and their corner for both. "Points" = handles (`handles`, `through`): click adds, drag moves, double-click / right-click / Delete
  removes, "Curve between" makes one bend of a picked stretch. Handles are not saved but found again from the curve.

## Reports from users (31.12.2026)
`trouble.rs` counts failures (recording, saving, tuning, fans, rgb, fps, eq; `trouble.json`). Three in a day: the window offers a report, once a week per kind. It is also under Settings, About. The text (versions, hardware, failures, end of the logs) has the user's name,
PC name, home folder, mail addresses and serial numbers taken out; the user reads and edits it, and "Open on GitHub" fills in an issue they submit themselves. Nothing is ever sent by Buffer.
"What works on this PC" (same place, `report hardware`) is the first block alone, for people without a problem: board, processor, card, limits, timings, sticks, drives, fan chips, missing overlay sensors,
lights, monitors, Equalizer APO. Each section writes its line in `hardware()`. When the memory clock's place in the power table is unknown, `memory` lists the candidates (`at`): that is what a new layout needs.

## Known hardware (`share.rs`, 31.12.2026)
`HARDWARE.md` lists what works on which part. Rows come from `works()` of tune, fans, fps and rgb, only from what was really asked this session. Asked once (bar, then the exact list), sent only
after a yes: new or changed rows, at most every 25 h, to `/v1/hardware` of `services/monitor-reports`. The service adds to totals per model and never keeps which parts came together.
Weekly workflow -> `scripts/pull-hardware-reports.js` (at least 2 reports on 2 days) -> a person merges. **The switch for everybody is `docs/hardware.json`** (`open`; copies look every 3 days):
closed = nobody is asked and nothing is sent. Open since 31.12.2026. After a change to the service: `schema.sql` and `wrangler deploy` (its README). No release is needed for either.

## Not verified by hand / known gaps
- The installer itself was built but not run end-to-end on a clean machine (no sandbox available here).
- Lip-sync of recorded clips (audio vs video) — durations match to ~5 ms and there is an `audio_offset_ms` knob.
- Tray menu, global hotkey, popup over a real game, drag-out to Discord were not exercised by hand.
- Popup cannot appear above exclusive-fullscreen games (borderless is fine); windowed games need "Dodatkowe gry".
- Not done: multi-cut/join, captions, import of SteelSeries-saved edits.

## Languages (i18n)
- UI text lives in `ui/js/locales/<code>.js` (en = master/fallback, pl, de, es, fr, uk, tr, ja, zh); `ui/js/i18n.js` provides
  `App.t(key, vars)` (`{name}` placeholders, plural objects via `Intl.PluralRules`). Call `App.t()` at draw time, never at script load:
  the language is known only after the saved state loads.
- English is the default (`settings.lang`). The OS language is only *suggested*: a link on wizard step 1 for new users, a one-time
  dismissible bar for returning users (`settings.langHint` = handled). Switching saves state and reloads the window.
- All catalogs except `pl` are AI-translated; Settings → App → Language shows a small "AI-translated" note for them (`ai: true`).
- Add a key to `en.js` first, then every locale; `node scripts/check-i18n.js` checks key/placeholder/plural parity.
- The recorder (tray menu, tooltip, popups, overlay) uses `crates/ml-recorder/src/lang.rs` (same 9 languages); the app writes `lang` into recorder.json on boot and on language switch.
