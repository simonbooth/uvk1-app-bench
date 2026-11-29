# UV-K1 app bench - user guide

How to use the emulator: by hand in a browser, and from scripts. ([Български](USER-GUIDE.bg.md))
What the bench is and how well it models the radio: [README](../README.md). How it is built:
[ARCHITECTURE](ARCHITECTURE.md). Its own tests: [TESTING](TESTING.md).

**Contents:** 1. Opening it · 2. The screen and the keys · 3. The tabs · 4. Apps: install, run,
remove · 5. Several radios on one air · 6. Testing the KChat suite by hand · 7. Developing an app
· 8. Scripts: radios without a browser · 9. Tips and limits

## 1. Opening it

- Online: https://dobrishinov.github.io/uvk1-app-bench/ (it can be installed as an app and then works offline). Or open
  `dist/radio-emulator-v29.html` in **Chrome or Edge** (Firefox and Safari should work, not
  tested; watching folders and the serial bridge need Chrome or Edge). One file, everything inside
  (the F4HWN v7.0.0 firmware, the firmware repository's apps, test signals); it works offline.
- Or serve `web/` (`python3 -m http.server` in it, or GitHub Pages) and install it from the top
  bar: its own window, offline.
- The radio boots as a UV-K1 / UV-K5 V3 with F4HWN; the bench draws a simple main screen (the
  firmware's own menus are not emulated).

## 2. The screen and the keys

| Radio key | Keyboard | Mouse |
|---|---|---|
| `0`-`9` | digits | the keypad |
| `MENU` | Enter | |
| `EXIT` | Esc | |
| `UP` / `DOWN` | arrows | |
| `*` | S | |
| `F` (#) | F | |
| `PTT` | Space | |
| side keys | `[` `]` | |

**Top bar:** record a GIF (R) and save a picture of the screen (Ctrl+S), then, after a divider, speed
1x / 10x / 60x, pause (P), power off / on, sound, and help (?) last. A GIF records until you press the
button again (also while you leave and open apps), at most 2 minutes: then it is saved by itself. Saved
files carry the app's name and the date and time, as `KChat-2026-11-27_15-42-07.gif`. G / O / X change the screen colours (UV Studio grey, orange, olive).

## 3. The tabs

| Tab | What you do there |
|---|---|
| **Apps** | The apps in the radio's flash (a new radio holds none): run, save as `.app`, remove, install (button or drop a file). **Add an app**: the catalogs UV Studio shows - **Official** (the firmware's own apps for v7.0.0, read from GitHub, the built-in copies offline) and **Community** (armel/fusion-community: version, date, author, description, screen; SHA-256 checked) - with Install / Update, a download button for the `.app` file, and "needs newer firmware" for apps the bench's firmware cannot run. Load, save or erase the whole flash |
| **Air** | A waterfall around the tuned frequency (click to tune); stations to receive (APRS, AIS, POCSAG, ACARS, ATIS, DSC, EPIRB, CW, DTMF, tones, a carrier, an audio file, the microphone) with level, CTCSS/DCS and modulation; the radios in other tabs; broadcast FM; a WAV recording of what the receiver hears |
| **Radio** | The model, backlight, screen saver, **FSK noise** (false syncs), **callsign** (the boot message), **battery**, resume at power-on; screen colours, pixel grid; speaker; **the VFO** (frequency, offset, FM/AM/USB, **wide/narrow**, CTCSS/DCS, power, TX allowed); memory channels, scan lists |
| **Sensors** | The MCU temperature sensor (room temperature, self-heating, noise) and a GPS position |
| **Dev** | Watch a build folder (installs and restarts each new build); a USB serial terminal (text, hex, KISS); a profiler; an app's header and saved settings; a hex view of the flash |
| **System** | Faults (function names, call chain, registers), the log, the 101 app services (what each does, how often the app calls it), the firmware (load your own build's ELF) |

## 4. Apps: install, run, remove

1. **Apps** tab → **Install** (or drop the `.app` on the page). The bench checks the file as the
   firmware's loader does (header, size, API level) and shows the same messages.
2. Select it → **Run**. EXIT in the app returns to the main screen.
3. **Save** writes the installed app back to a file; **Remove** deletes it; **Save flash** keeps
   the whole flash image (apps and their saved settings) for later.
4. An app's saved settings (its 16-byte config) live in the flash: they survive a power-off of the
   bench radio, like on the real radio.

## 5. Several radios on one air

- **Every browser tab is a radio of its own** (Radio 1, 2, ...). Open the page in several tabs;
  they share one air through the browser.
- Two FSK frames at once on one frequency spoil each other unless one is 10 dB stronger; a radio is
  deaf while it transmits - as on the air.
- **Keep the radios' tabs visible** - side by side in separate windows, not stacked: browsers slow
  down hidden tabs to about once a second, and a slowed radio answers late or misses frames.
- Each radio: its own **callsign** (Radio tab), the **same VFO frequency and bandwidth**.
- Who hears whom cannot be limited in the browser (every tab hears every tab). Nets where some
  stations do not hear others (a relay between two groups) are tested with scripts (section 8).

## 6. Testing the KChat suite by hand

**Two to six chatting radios**

1. Open 3-6 tabs (windows side by side). In each: Radio tab → a different callsign (LZ1AA,
   LZ2BB, ...); the same VFO frequency (434.500) and bandwidth.
2. Apps tab → **Add an app** → Community → KChat → Install (or install `KChat.app` from a file) → Run, in each.
3. Write on one (digit keys, Enter sends), watch the others: the message, the tones, the LEDs, the
   sender's check. Try GROUP DELIVERY ALL / ONE / OFF in the settings (Enter on an empty line).
4. Radio tab → FSK noise: watch NEVER ENDED in the statistics and that messages still arrive.
5. Change one radio's bandwidth: the others show `WRONG BW`.

**KLink:** install `KLink.app` in one more tab, Enter = PING ALL. With 6 chatting radios the first
PING finds only part (answers collide) - press it again: the rest appear (see the manual, 4.2).

**KRelay:** install `KRelay.app` in one more tab. In the browser every radio hears the relay *and*
the others, so you see the copies (`R`, `VIA`) and the longer waits, but not "two groups that
cannot hear each other" - for that use the scripts.

**A first start without a callsign:** Radio tab → callsign blank → run the app: it asks for one;
EXIT closes it.

## 7. Developing an app

1. **Dev** tab → **Watch folder**: choose your app's build folder. Each new `.app` written there is
   installed and restarted at once.
2. **System** → firmware: load your firmware build's ELF to name the firmware's functions; with
   your app's ELF next to it, faults and the profiler name your functions.
3. **Faults** stop the app and show where (function, call chain, registers). The bench is stricter
   than the radio on purpose: unaligned accesses, writes to flash, the stack growing into the
   firmware's RAM stop the app instead of damaging memory quietly.
4. **Profiler**: where the time goes; **Services**: which firmware services the app calls and how
   often; **Saved settings**: the app's config as it is in the flash.
5. Speed **10x / 60x** to see minutes in seconds (timers, AUTO PING, battery sampling).

## 8. Scripts: radios without a browser

`web/` runs in Node.js too. The KChat suite's tests use a small harness, `tests/net.js` in each app
(copy it for your own app):

```js
const { makeNet } = require('./net.js');              // WEB=<bench>/web if it is not found
const net = makeNet(['KChat.app', 'KChat.app', 'KRelay.app'], ['LZ1AA', 'LZ2BB', 'LZ0RL'], {
  seed: 1,                                             // every random choice repeats exactly
  hears: (from, to) => from === 'LZ0RL' || to === 'LZ0RL',   // who hears whom (here: only via the relay)
  timing: 'fixed',                                     // time moves only in the app's waits (golden runs)
});
const [A, B, R] = net.radios;
net.all(1500);                                         // run every radio 1.5 s
net.key(A, '4'); net.all(1100); net.key(A, 'MENU');    // type and send
net.all(12000);
A.lcd;          // the screen: 8 pages x 128 bytes (as the display RAM)
A.logs;         // what happened: "sent", "received", collisions ...
A.mem.read(0x20001274, 4);   // the app's RAM (state)
A.mode;         // 'app' while the app runs, 'menu' after it quit
A.error;        // a fault, if any
```

- `net.key(radio, key, ms)` presses a key (names: '0'-'9', 'MENU', 'EXIT', 'UP', 'DOWN', 'F', 'STAR',
  'PTT', 'SIDE1', 'SIDE2'); `net.all(ms)` runs every radio on one time base.
- `radio.env.fskNoise = n` adds false syncs; `radio.setBattery(volts)`; `radio.mode = 'off'` takes a
  radio off the air; `radio.launch(0)` starts the first app again.
- A blank boot callsign is `' '` (an empty one becomes F4HWN).
- Screens to pictures: the suite's `tools/doc/capture.js` and `annotate.py`.

## 9. Tips and limits

- The bench's RF levels, noise and collisions are models; timings of the firmware's own services
  are approximate. Real radios decide.
- Not emulated: the firmware's menus and main screen, the screen saver's animations, the BK4819's
  CTCSS/DTMF detector registers, the K-plug port, K5Viewer, F + shortcut launching.
- Background tabs are slowed by the browser: keep radios visible, or use scripts.
- A hung app stops only itself; the bench reports it.

## The stack (v26)

An app runs on the firmware's stack, and the firmware has already used part of it when the app starts:
792 bytes when you open the app from the Apps menu, 664 when it comes back by itself after a power-on.
The bench starts every app that far down (v25 and earlier started on an empty stack and showed 0.7-0.8
KiB too much). **System → Stack free** is therefore what a radio has, less two things the bench does not
count: the firmware's interrupts (up to 176 bytes while USB is busy) and the firmware functions the bench
stands in for (up to about 64 bytes). Keep **240 bytes or more**. An app that goes under the firmware's
RAM stops here with "stack overflow into the firmware RAM"; on a radio it would silently overwrite the
firmware's variables (the first ones: a K5Viewer buffer, then `gAssetsDelta`, where the firmware finds its
fonts and icons - a screen of squares until a restart).

## The catalogs (v29)

A new radio holds no apps. **Apps → Add an app** lists what UV Studio lists:

- **Official:** the firmware's own apps for F4HWN v7.0.0 (the firmware the bench runs), read from the
  firmware repository's `archive/apps/v7.0.0/` on GitHub, with UV Studio's description, category,
  author and manual link for each. Offline, the list read last time, or the copies built into the page.
- **Community:** the apps their authors share through armel/fusion-community (`apps.json`): version,
  date, author, description, a picture of the screen, a link to the source. A downloaded file is checked
  against the catalog's SHA-256 before it is installed. Community apps are not reviewed by F4HWN.

The picture button on a row shows the app's screen: hover over it for a large picture, or click it to
keep the picture open under the row (on a phone, tap). The download button after Install saves the app
as a `.app` file (to put it on a radio with UV Studio, or to keep it).

Each row says **Install**, **Update** (an older version is in the radio: it is replaced) or **Installed**
(install it again), or **needs newer firmware** when the app asks for an app API the bench's firmware
does not have. **Refresh** reads the catalog again; GitHub keeps it in a cache for about 5 minutes, and
lets a browser list the official folder 60 times an hour. The lists are kept in this browser for offline
use.
