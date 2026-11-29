# UV-K1 app bench

[![Tests](https://github.com/dobrishinov/uvk1-app-bench/actions/workflows/tests.yml/badge.svg)](https://github.com/dobrishinov/uvk1-app-bench/actions/workflows/tests.yml)

A browser emulator for **F4HWN overlay apps** on the Quansheng **UV-K1 / UV-K5 V3**
(PY32F071). It runs the real app binaries (`.app`) on the real firmware image
(F4HWN v7.0.0, Fusion edition, App API level 4): the app's Thumb code and the
firmware's own drawing, font and arithmetic code run in a Cortex-M0+
interpreter; the radio around them (BK4819, flash, keys, sensors, USB, the air)
is modelled. No install, no server: open one HTML file.

**Try it online: [dobrishinov.github.io/uvk1-app-bench](https://dobrishinov.github.io/uvk1-app-bench/)** (installable, works offline after the first visit).

- **Open it:** online (above), or download `dist/radio-emulator-v29.html` and open it in Chrome or Edge (tested;
  Firefox and Safari should work but are not tested; watching folders and the
  serial bridge need Chrome or Edge). Everything (firmware, the firmware repository's apps, test signals) is
  inside it, and it works offline.
- **Develop with it:** the Dev tab watches your app's build folder, installs
  and restarts each new build, and names your functions in faults and in the
  profiler.
- **Several radios:** every tab is a radio of its own (Radio 1, 2, ...) on one
  shared air, so apps that talk radio to radio (APRS, Beam, SMS apps) can be
  tested end to end, collisions included: two FSK packets at once on one
  frequency spoil each other unless one is 10 dB stronger, and a radio is deaf
  while it transmits.

- **The stack as on a radio:** an app starts where the firmware starts it (792 bytes of the stack already
  used, as from the Apps menu), and one that runs over the firmware's RAM stops with a fault instead of
  silently spoiling it, as it would on a radio (since v26).

**How to use it - the user guide:** [English](docs/USER-GUIDE.md) · [Български](docs/USER-GUIDE.bg.md)
(opening it, every tab, several radios on one air, testing apps by hand, developing, scripts).
Used to build and test the [KChat suite](https://github.com/dobrishinov/uvk1-kchat-suite) (KChat,
KLink, KRelay) and [Thermo](https://github.com/dobrishinov/uvk1-thermo).

## What it does

| Tab | What is there |
|---|---|
| Apps | The apps in the radio's flash (a new radio holds none): run, save as `.app`, remove, install (button or drop a file). **Add an app**: the catalogs UV Studio shows - **Official** (the firmware's own apps for v7.0.0, read from GitHub, with UV Studio's descriptions; the built-in copies offline) and **Community** (armel/fusion-community: version, date, author, description, screen; SHA-256 checked) - with Install / Update, a download button for the `.app` file, and "needs newer firmware" for apps the bench's firmware cannot run. Load, save or erase the whole flash |
| Air | A waterfall around the tuned frequency (click to tune), stations to receive (APRS, AIS, POCSAG, ACARS, ATIS, DSC, EPIRB from the repository's decoder test models; CW, DTMF, tone, carrier, an audio file, the microphone) with level, CTCSS/DCS and modulation, the radios in other tabs, broadcast FM stations, a WAV recording of what the receiver hears. |
| Radio | Model (keys, nav_dir), backlight timeout, the firmware's screen saver (SetSav: OFF, LOGO, LOGO+, MATRIX), FSK noise (false syncs), callsign, battery, resume at power-on; screen colours (UV Studio's grey and orange, olive), pixel grid, inverted, smooth screen changes; speaker; the VFO (frequencies, offset, reverse, FM/AM/USB, wide/narrow, CTCSS/DCS on RX and TX, power, TX allowed); memory channels and scan lists. |
| Sensors | The MCU temperature sensor (room temperature, the radio's self-heating, noise, start as if on for N minutes) and a GPS position. |
| Dev | Watch a build folder, a USB serial terminal (text, hex, KISS decoded as AX.25, a bridge to a real serial port), a profiler, an app's header and saved settings, a hex view of the flash. |
| System | Faults (function names, call chain, registers), the log, the 101 app services (what each does, how the bench provides it, how often the app calls it), the firmware (load your own build's ELF), install as an app. |

Top bar: speed 1x/10x/60x, pause (P), power off/on, sound, record a GIF (R),
help (?), screenshot (Ctrl+S). Keys: digits, arrows, Enter = MENU, Esc = EXIT,
S = *, F, Space = PTT, [ ] side keys, G/O/X screen colour.

## What is modelled, and how well

Exact (checked against the repository's `app_screenshot.py`, Unicorn): the
CPU (19,373 random Thumb instructions, 0 mismatches), the loader's checks and
messages, every service the firmware runs itself (drawing, fonts, numbers,
battery icon), the screens of 48 of the repository's 50 screenshot scenarios
byte for byte. The two others differ where the repository tool simplifies:
FlashMap (the tool stubs SPI reads; the bench runs them) and Beam (the tool's
beam_draw draws nothing; the bench draws Beam's screen).

Modelled from the firmware sources (app_overlay.c, bk4819.c, ...):
the config proxy, hand-off, resume journal (logged at most every 2 s), saved
screen, screen saver, memory channels, VFO staging, TX power, GPS; the BK4819
registers apps use (frequency, RSSI, squelch, tones, TX mute, the FSK modem
with its FIFO and interrupts); the external flash PY25Q16 over SPI2; the USB
CDC port as apps see it.

Approximate: RF levels and noise, AGC, squelch thresholds, audio quality,
battery levels, timing of the firmware's own services, the temperature sensor.

Not emulated: the firmware's own main screen, menus and settings (the bench
draws a simple main screen), the screen saver's logo and matrix animations
(with SetSav on, the bench dims the app's last screen and says so), the BK4819's own CTCSS/DTMF detector registers
(the tone squelch is modelled above them), the K-plug serial port, K5Viewer,
launching apps from the main screen with F + shortcut, interrupts and the
watchdog (an app that hangs stops only itself, and the bench reports it).

Stricter than the radio on purpose: unaligned accesses, writes to flash or
system memory, the stack growing into the firmware's RAM and undefined
instructions stop the app with a fault where the radio would often go on
with damaged memory.

## Layout

```
web/      the bench as separate files (index.html, style.css, *.js, sw.js, manifest, icons)
dist/     the single-file build: radio-emulator-vNN.html
tools/    mkfw.py (firmware image), mkapps.py (bundled apps), mkcatinfo.py (official app cards), mkpresets.py (test signals),
          bundle.py (web/ -> one HTML), make_refs.py (reference screens), fuzz_gen.py (CPU cases)
tests/    node and browser tests (see docs/TESTING.md)
docs/     USER-GUIDE.md (+ .bg.md), ARCHITECTURE.md, TESTING.md, HANDOFF.md, CHANGELOG.md
```

## Rebuilding from a firmware checkout

```sh
git clone https://github.com/armel/uv-k1-k5v3-firmware-custom fw
cd fw && cmake --preset Fusion && cmake --build --preset Fusion   # build/Fusion/f4hwn.fusion.elf
./compile-app.sh all                                                # App/apps/*/*.app
cd -
pip install pyelftools
python3 tools/mkfw.py --repo fw         # web/firmware.js
python3 tools/mkapps.py --repo fw       # web/apps.js
python3 tools/mkpresets.py --repo fw    # web/presets.js (from the repository's app_screenshot.py test models)
python3 tools/bundle.py dist/radio-emulator-v29.html
```

The bench was built and checked with firmware commit `11035b83` (18 Nov 2026,
F4HWN v7.0.0), arm-none-eabi-gcc 13.2, Node 22, Unicorn 2.1.4.

## Installing it as an app

Serve `web/` over http or https (GitHub Pages, or `python3 -m http.server`
in it), open it and use the install button in the top bar or the browser's
menu: its own window, offline. The single HTML file opened from disk works the
same but browsers do not install pages opened from disk.

## Credits and licence

The firmware image and the bundled apps are F4HWN's
(github.com/armel/uv-k1-k5v3-firmware-custom, Apache-2.0); the decoder test
signals are the repository's test models; the screen colour sets are from
armel's UV Studio (Apache-2.0). The bench's own code (web/*.js except the
generated firmware.js, apps.js and presets.js; tools/; tests/) is Apache-2.0: see LICENSE and
NOTICE.
