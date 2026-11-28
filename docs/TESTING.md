# Testing

Run everything from the `emulator/` folder. Node 18 or newer; the browser test
needs Python with Playwright and Chromium.

## Quick set (no firmware checkout needed)

| Command | Checks | Expected |
|---|---|---|
| `node tests/test_all.js` | every bundled app for 12 s of radio time with key presses | `problems: none` |
| `node tests/test_air.js aprsrx aprs 6` | APRS RX decodes the APRS preset | the screen shows the stations |
| `node tests/test_link.js` | APRS TX in one radio, APRS RX in another | RX shows the packet |
| `node tests/test_beam.js` | Beam sends the VFO from radio A, B saves it (FSK modem) | `B channels: [{... "R2 TEST" ...}]` |
| `node tests/test_fsk_collision.js` | two Beam packets at once: equal levels spoil both, 12 dB stronger wins | `A`, `nothing`, `nothing`, `A` |
| `node tests/test_tone.js` | squelch with CTCSS/DCS, modulation, narrow/wide | open/closed as labelled |
| `node tests/test_serial.js` | KISS TNC sends decoded APRS frames on USB as KISS | `KISS frames` > 0, calls and text |
| `node tests/test_sms.js SMSforfun.app` | SMS for fun (github.com/tazepic/SMS-for-fun) both ways with ACK | both screens show the message and `OK` |
| `node tests/test_sms_timing.js SMSforfun.app` | the same with one radio lagging or in bursts | `slow` fails (as expected), `realtime` and `bursts` get `BA` |
| `python3 tests/e2e_browser.py --html dist/radio-emulator-v28.html [--chrome PATH] [--elf F.elf] [--user-app X.app] [--sms SMSforfun.app]` | the page end to end: boot, launch, EXIT, power cycle and resume, a crash, remove, install/export, ELF, colours, GIF, KISS view, WAV, profiler, folder watcher, two radios with separate flash, Beam and SMS between tabs, no page errors | `N passed, 0 failed` |

## Against the repository's own tool (needs a built firmware checkout)

`tests/test_compat.js` compares the bench with `App/apps/app_screenshot.py`
(Unicorn, the reference) scenario by scenario, byte for byte on the screen:

```sh
pip install unicorn pyelftools
python3 tools/make_refs.py --repo FW                 # writes tests/refs/ (about 5 MB)
node tests/test_compat.js                            # all scenarios
node tests/test_compat.js aprsrx                     # one app
```

Expected: `diff ...:0` for every scenario except FlashMap (the repository tool
stubs SPI reads; the bench runs them, so its FlashMap screens show real data)
and Beam (the tool's beam_draw draws nothing). A config proxy (APRS Edit, CW
Mem Edit) reads its target's block: make_refs.py stores that block and the test
installs the target app from the same checkout, as the tool does. make_refs.py
stops an app after `--timeout` seconds (240 by default) and saves after each app.
make_refs.py replaces the tool's random generator with a small LCG that the
test reproduces, so both sides see the same "random" inputs.

## The CPU

```sh
N=20000 python3 tools/fuzz_gen.py       # tests/cpu_cases.json (large: about 85 MB for 20000)
node tests/test_cpu_fuzz.js             # cases ... mismatches 0 faults 0
```

Each case is one random Thumb instruction with random registers, flags and
memory, run in Unicorn; the test runs it in `cpu.js` and compares registers,
flags, memory and PC.

## Static checks

```sh
npm i eslint@9 globals
npx eslint web/*.js                     # 0 errors (catch-variable warnings only)
```

## By hand, in the browser

Worth looking at after UI changes: the phone layout (390 px wide: bottom tab
bar, the radio on top), hover hints on every control, the screen colours with
the backlight on and off, sound on (Beacon, ToneCall, BroadcastFM), two radios
side by side (APRS TX/RX, Beam, an SMS app with acknowledgements).

## Last results (v15)

test_all: 52 apps, no problems. test_compat: 48 of 50 scenarios identical
(FlashMap and Beam explained above). CPU fuzz: 19,373 cases (and a fresh 2,916), no
mismatch. e2e_browser: 22 of 22 with Thermo as the user app and SMS for fun, also with
the CPU loaded by three busy processes.
ESLint: no errors.
