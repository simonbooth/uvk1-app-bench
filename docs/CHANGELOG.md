# Changelog

**v29**: apps come from the catalogs UV Studio shows. A new radio holds no apps (up to v28 all of the
firmware repository's apps were installed at the first start). **Apps -> Add an app** has two lists:
**Official** - the firmware's own apps for v7.0.0, read from the firmware repository's
`archive/apps/v7.0.0/` on GitHub (the copies built into the page offline) - and **Community** - the apps of
armel/fusion-community's `apps.json`, with version, date, author, description and a source link; the
official apps with UV Studio's description, category, author and manual link (web/catinfo.js, made by
tools/mkcatinfo.py); every app's screen behind a picture button (hover: a large picture; click: under the row); a download
button after Install that saves the app as a `.app` file; a file is checked against the catalog's SHA-256. Install, Update (an older version in the
radio is replaced), Installed, or "needs newer firmware" for an app whose API level the bench's firmware
does not have; a search box; the lists kept for offline use. The page shows its version and a link to
the repository at the bottom left. The top bar: the picture button before the
GIF button, and a divider after the sound button (installing the bench and help stand apart).

**v28**: saved files carry the date and time in their names: `KChat-2026-11-27_15-42-07.png`, the
same for the GIF and `received-434.50000MHz-2026-11-27_15-42-07.wav` (local time; before, every picture
of an app had the same name). The GIF button's tip says what it always did: it records until you press it
again, also across leaving and opening apps, and saves itself after 2 minutes (or 3000 frames).

**v27**: the top bar. The screen's two buttons - record a GIF, save a picture - stand first and together,
a thin divider, then the radio's: speed (1x 10x 60x), pause, power, sound; help (?) is last. Up to v26 the
record button sat among the radio's and the camera after the help. On a phone's width (480 px and under)
the bar is two rows with smaller buttons: up to v26 the buttons ran 25-85 px past the window's right edge
there. Nothing else changed: the keys (R, Ctrl+S, P, ?) are the same.

**v26**: an app now starts where the firmware starts it on a radio, not on an empty stack. The firmware
has used 792 bytes of its stack when it calls an app opened from the Apps menu (664 at the power-on
resume): frames of `main`, the key handlers, `APP_MenuOpen`, `APP_LaunchOverlay`, read off the firmware
build. Up to v25 the bench started apps at the very top, so "stack free" was 0.7-0.8 KiB too rosy: KChat
3.0-3.3 showed 476 bytes free here and ran over the firmware's RAM on radios (from the Apps menu it
overwrote `gAssetsDelta`: the firmware lost its fonts and icons until a restart). Now such an app stops
with "stack overflow into the firmware RAM". `env.stackDepth` sets another depth (0: the old empty
stack; 664: the resume); `Radio.stackFree()` gives the least stack left; an app that ends with under 240
bytes left gets a line in the log (the firmware's interrupts, up to 176 bytes with USB busy, and the
firmware functions the bench stands in for are not counted). The System tab says so beside "Stack free".

**v25**: FSK noise drawn on the time axis by each radio's own generator (seeded by its callsign):
the false syncs come at the same moments whatever the app's code does between them (they came
from draws at every check before). `timing: 'fixed'` charges no time for asset reads either, so
time moves only in the app's waits: the same behaviour gives the same times, whatever the code's
size (golden runs). Used by the apps' tests (KChat's golden runs, the relay tests).

**v24**: the speaker amplifier settles 60 ms after the audio path is switched on: a tone played sooner
is heard only from then on (play_tone switches it on and plays at once, so its short tones are not heard,
as on the radio; logged).

**v23**: two FSK frames at once, neither 10 dB stronger: the receiver stays on the one it found first and
reads it garbled; the later one's words no longer reach the FIFO too (that showed as FIFO overflows that a
real radio would not have).

**v22**: at an app's launch REG_43 holds the VFO's filter, as RADIO_SetupRegisters leaves it on a
radio (it was 0 until the app's first transmission).

**v21**: tx_set_params and tx_end write the VFO's filter into REG_43 as the firmware does
(25 kHz on a wide VFO, 12.5 kHz on a narrow one). An FSK frame sent with a wider filter than the
receiver's (a 25 kHz deviation into a 12.5 kHz filter) comes through distorted most of the time
(70 %): KChat 1.2 sent with the VFO's filter and received narrow, and lost most ACKs and PONGs on
the radios.

**v20**: the FSK RX FIFO holds 8 words: an app that reads it too late loses words and the frame
(logged as an overflow). asset_read takes time as an SPI flash read does (about 2 us a byte), so
apps that copy code or data from their assets around a frame are timed more truly.

**v19**: FSK noise (Radio tab, off by default): now and then a false sync on an armed FSK
receiver - a sync interrupt, a few garbage words and no end, as noise does on a real radio, never
while a real frame holds the sync. Apps that receive FSK must re-arm on their own (KChat 1.0 let
a pending ACK wait for such a frame forever).

**v18**: the BK4819's FSK CRC flag (REG_0B bit 4) as on real radios: with the modem's CRC on,
it reports an error on every frame but the 72-byte Aircopy one, good or not (KChat 0.1-0.96
received nothing on real radios because of it; GMessenger ignores the flag for the same
reason).

**v17**: FSK collisions: two packets on the air at once on one frequency spoil
each other (CRC error) unless one is 10 dB stronger (FM capture); a radio is
deaf while it transmits; the level heard follows the TX power. rand32 is mixed
at each launch as the firmware does (RSSI noise, SysTick phase, 10 ms counter),
so two radios no longer draw the same "random" reply delays.
`tests/test_fsk_collision.js`.

**v16**: the firmware's screen saver setting (SetSav: OFF, LOGO, LOGO+,
MATRIX), OFF by default as on a new radio. Before, an app with the
screen-saver flag always paused its drawing when the backlight went off, as
if the saver were on; now it keeps drawing unless the saver is set, and the
status line says when the radio would show its saver.

**v15** (audit and workspace split): the user's own apps (Thermo, TS Cal)
leave the bundle, which now holds only the firmware repository's 52 apps
(tools/mkapps.py); tools take the firmware checkout as an argument; tests run
from the new layout; e2e browser test (tests/e2e_browser.py); documentation.
Audit fixes: the USB port flushes at the app's first serial call and on a lap
(APP_SERIAL_LOST) as app_overlay.c does; tx_state checks in the firmware's
order, with the VFO's TX lock (new checkbox); make_refs.py serves a config
proxy's block and has a per-app timeout (48 of 50 scenarios identical).

**v14**: one wall clock for all tabs (performance.timeOrigin + now): FSK
acknowledgements no longer arrive seconds late in one direction.

**v13**: the frame loop catches up 1 s (visible) / 3 s (hidden tab); warnings
when a radio runs behind real time, or another runs at another speed or is
paused.

**v12**: the radio transmits on the BK4819's frequency registers
(tx_set_params loads the TX frequency, apps may retune, tx_end restores RX):
SMS for fun works between tabs. KISS view of the serial terminal.

**v11**: every tab a radio of its own (own flash and settings); USB serial
port (terminal, DTR, Web Serial bridge); speaker colouring, squelch tail,
FM/AM noise; installable PWA (manifest, service worker, icons).

**v10**: full VFO (app_beam_channel_t: modulation, bandwidth, CTCSS/DCS, reverse,
...) with tone squelch and filter width; offsets of the channel struct fixed;
BK4819 FSK modem and Beam between tabs; smooth screen changes as an option
(off).

**v9**: screen colours grey / orange / olive (olive unlit = UV Studio's olive);
regrouped Radio and Air tabs; help dialog (?); hover hints everywhere; pixel
grid only where it can show.

**v8**: no screen animation; Dev tab; folding cards; profiler and fault fixes.

**v7**: build-folder watcher, ELF symbols in faults, profiler, GIF, app
inspector and hex view, waterfall, WAV recording; steeper receiver skirts.

**v6**: UV Studio screen colours, LCD response option.

**v5**: clock starts at 0 at every power-on; service catalogue with live call
counts; UI consistency fixes.

**v4**: UI redesign (top bar, five tabs, phone layout, hints, scrollbars).

**v3**: audit fixes (stack arguments of host calls, loader checks and wording,
cfg size, hand-off rules, TX mute, memory protection, beam_draw, ...).

**v2**: overlay loader port, BK4819 model, external flash over SPI2, ELF
loading, virtual air with the repository's decoder test models, speaker,
two-tab link.

**v1**: Thumb interpreter and the services ported from app_screenshot.py.
