# Architecture

The bench is plain browser JavaScript, no framework and no build step: each
file in `web/` is a script that puts one object on `globalThis`, so the same
files run in the page and under Node (the tests `require` them).

## Files

| File | Object | Role |
|---|---|---|
| `cpu.js` | `ThumbCPU` | Cortex-M0+ (ARMv6-M Thumb) interpreter: registers, flags, a cycle count, memory with read/write hooks and protection. |
| `emu.js` | `RadioEmu` (`Radio`, `KEYS`, `FIELDS`, ...) | The radio: loads the firmware image, builds the app API table, runs apps, serves the 101 services (stubs), the loader's rules, the BK4819 model, the FSK modem, the host screens (main screen, Apps menu). |
| `flash.js` | `ExtFlash` (`Flash`, `parseApp`) | The external flash PY25Q16 (2 MiB): app slots (header, settings, assets, code), checks, CRCs, the resume journal, config proxy, memories; SPI2 command model for apps that read it. |
| `elf.js` | `FirmwareElf` | ELF reading: a firmware build as the image to run (`parseElf`), function symbols (`elfInfo`, `symbolize`) for faults and the profiler. |
| `air.js` | `VirtualAir` | The air: stations (presets, CW, DTMF, tones, carriers, audio files, the microphone), RSSI and audio at a frequency, the receiver filter and modulation, other tabs over `BroadcastChannel` (TX state and FSK packets), the shared wall clock `wallNow()`. |
| `audio.js` | `Speaker` | WebAudio: tones, received audio, the speaker colouring (300 Hz-3.4 kHz, peak, soft clip), squelch tail, broadcast FM. |
| `tones.js` | `RadioTones` | CTCSS and DCS tables as the firmware numbers them (code type + index). |
| `serial.js` | `UsbSerial` | The USB CDC port as apps see it: 256-byte ring, LOST/ENUM events, DTR, the page's terminal, a Web Serial bridge. |
| `services.js` | `SERVICE_INFO` | What each service does and how the bench provides it (System tab). |
| `extras.js` | `BenchExtras` | GIF encoder, WAV writer, waterfall, build-folder watcher. |
| `firmware.js` | `FW` | The firmware image (made by `tools/mkfw.py`): segments, the API table address, function symbols. |
| `apps.js` | `BUNDLED_APPS` | The firmware repository's apps (made by `tools/mkapps.py`): the official catalog offline. |
| `catinfo.js` | `OFFICIAL_INFO` | The official apps' descriptions, categories, manuals, authors and screens, from UV Studio (made by `tools/mkcatinfo.py`). |
| `presets.js` | `AIR_PRESETS` | Decoder test signals (made by `tools/mkpresets.py`). |
| `ui.js` | (the page) | Everything on screen: tabs, the LCD, keys, settings, storage, the frame loop. |
| `sw.js`, `manifest.json`, icons | | Installing as an app (only when served over http/https). |

## How an app runs

1. `Radio` loads the firmware segments into memory (internal flash at
   0x08000000 read-only, RAM 16 KiB at 0x20000000, the firmware's data and
   .bss), sets up the stack and the API table: every function pointer points
   either at the firmware's own code (`REAL` set in emu.js: drawing, fonts,
   number formatting, division, battery icon) or at a stub address
   (0x20009000 + 4 x index, host memory above the radio's 16 KiB of RAM)
   that the run loop catches. The table itself is at 0x20008000, scratch
   memory for the host's own calls at 0x2000B000.
2. `launch(slot)` applies the Apps menu's checks in the firmware's order and
   wording, copies the code into the overlay (0x20000280, 4 KiB), zeroes it
   past the code, and calls the entry with the API table address in r0.
3. `run(untilT, budget)` steps the CPU. Time `T` (ms since power-on) advances
   by cycles (48 MHz) while the app computes and by the stubs (delay_ms, the
   blits, ...) like the firmware's own timing; `ticks_ms` reports `T`.
4. A stub (`onStub`) reads its arguments from r0-r3 and the stack, does the
   work on the model and returns in r0 (and r1 for 64-bit results).
5. When the app returns, `finish()` applies what the loader does after an app:
   commits staged settings, VFO staging, memory selection, Beam saves,
   hand-off to the next app, the saved screen.

Faults (`CpuFault`): undefined instructions, unaligned access, writes to
read-only memory, the stack below the firmware's RAM end (an app starts 792 bytes under the
stack's top, as the firmware calls it from the Apps menu: `ENTRY_DEPTH` in emu.js, v26). `faultInfo()` gives
the registers and a guessed call chain; the page names functions with the
firmware's symbols and, when loaded, the app's ELF.

## Services, four kinds

- **Firmware**: the firmware's code runs (17 functions).
- **Data**: pointers into the firmware's data (frame buffer, status line, FM
  channels, system strings, battery voltage).
- **Emulated**: the bench provides it (keys, time, BK4819 registers, TX, FM,
  settings, hand-off, memories, VFO, serial, GPS, ...).
- **No effect / Not here**: accepted with nothing to show (AGC, AF mode), or
  not available (the K-plug port).
The System tab lists them with live call counts (`radio.uses`).

## BK4819

`regs[128]` holds the registers. Reads of 0x67 (RSSI), 0x0C (squelch, interrupt
pending), 0x65/0x63 (noise, glitch) come from the air at the tuned frequency
(0x38/0x39). Writes of 0x70/0x71 (tones), 0x30, 0x50 (TX mute) change what is
heard and sent. `tuned()` is the frequency registers; `airFreq()` is where the
radio transmits: the registers while the PA is keyed (tx_set_params loads the
TX frequency into them, an app may retune, tx_end goes back to RX).

**FSK modem** (as BK4819_SendFSKData / BK4819_PrepareFSKReceive drive it):
REG_59 bit 15/14 clear the TX/RX FIFO, bit 11 sends, bit 12 enables RX, bit 13
scramble; REG_5F is the FIFO; REG_3F masks interrupts; writing REG_02 latches
the next interrupt, reading it returns the flags; REG_0C bit 0 says one is
pending; REG_0B bit 4 is the CRC error. A sent packet takes
`(preamble + sync + data + CRC) x 8 / baud` and goes to the other tabs; a
receiver tuned within half its filter width, with the same mode, length, sync
and CRC setting, gets sync, FIFO-almost-full (every REG_5E words) and
RX-finished interrupts at the right times. Beam tunes its fixed channel
434.500 MHz narrow (beam_prepare).

**REG_43 on both ends.** tx_set_params / tx_end set REG_43 for the VFO's bandwidth. A frame
sent with a wider REG_43 than the receiver's is spoilt 70 % of the time, as a too large
deviation into a narrow filter is on a real radio: apps that set the modem narrow must set it
again after tx_set_params.

**The modem's CRC flag.** With the CRC on (REG_5C bit 6), REG_0B bit 4 reports an error on
every frame whose length is not 72 bytes (REG_5D 0x47xx), as the BK4819 does: apps with
other frame lengths must check a CRC of their own.

**Collisions.** Each radio keeps the time windows of the packets it is
receiving. A packet that overlaps another on the same frequency spoils both
(random bits, CRC error flag) unless one is 10 dB stronger, which then wins
(FM capture). A radio that starts to transmit loses what it was receiving and
ignores packets that arrive while it transmits. The level of a packet follows
the sender's TX power (-80 + 4 dB per power step). rand32 is re-mixed at each
launch like app_rng_mix, so radios draw different random delays.

## The VFO

`env.vfo` is the whole `app_beam_channel_t` (44 bytes): rx, txOffset (signed),
reverse, modulation (0 FM, 1 AM, 2 USB), bandwidth (0 wide, 1 narrow),
rx/txCodeType (0 off, 1 CTCSS, 2 DCS, 3 DCS inverted) and codes, power, step,
scanlist, compander, scramble, txLock, busyLock, pttId, dtmfDecode, name.
`channelBytes()` / `parseChannel()` convert it. The receiver uses the filter
width (12.5 / 6.25 kHz), the squelch opens only for a station sending the RX
tone, a station on another modulation gives noise, `tx_state` refuses unless FM.

## The air and other tabs

`Air.signals` are stations with a frequency, level, bandwidth, tone and
modulation; `rssi(f, T)`, `squelch()`, `sample(f, T)` (12-bit audio, 2048 at
rest) and `onChannel()` answer for the radio. Other tabs: each tab posts its
TX state (`tx` messages: carrier, tone, frequency, power, CTCSS) and FSK packets
(`fsk`) on `BroadcastChannel('uvk1-bench-air')`; `hello` messages every 2 s carry the
radio number and speed.

**Time between tabs.** A message carries the sender's `T` and the wall time it
maps to; the receiver maps that wall time to its own `T` (+150 ms latency).
The wall clock must be common to all tabs: `performance.timeOrigin +
performance.now()` (`wallNow()`), never `performance.now()` alone (it starts at
each tab's opening; using it made acknowledgements arrive seconds late in one
direction).

**Keeping real time.** The frame loop advances the radio by the wall time
elapsed (x speed), catching up to 1 s at once in a visible tab and 3 s in a
hidden one (the browser gives background tabs few frames), with enough
instructions for that time. A worker ticks hidden tabs when
requestAnimationFrame stops. The status line warns when a radio runs behind or
another radio runs at another speed or is paused.

## Storage

Per radio (tab): settings in `localStorage['uvk1bench.settings']` (Radio 1) or
`...settings.rN`; the flash image in IndexedDB key `flash` or `flash-rN`. A
loaded firmware ELF is shared. A tab keeps its radio number in sessionStorage;
open radios refresh `uvk1bench.alive.N` every 2 s, a new tab takes the lowest
free number; `?radio=N` forces one.

## The page

`ui.js` is one IIFE: the LCD (an ImageData renderer with UV Studio's colour
sets, the backlight-off look, grid, inverted, optional smooth response), the
keyboard and the on-screen keys, the tabs (desktop: side tabs; phone: bottom
bar), the frame loop, the developer tools and every settings form. Hover hints
come from `data-tip`. `window.bench` exposes `radio`, `env`, `air`, `speaker`
for the tests.

## Building one file

`tools/bundle.py` inlines `style.css` and every script of `index.html` into one
HTML file (`dist/`). Only `apps.js`, `firmware.js` and `presets.js` are large
(data); the code and markup are about 280 KB.
