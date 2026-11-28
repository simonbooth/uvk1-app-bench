#!/usr/bin/env python3
# Audio presets for the web bench's virtual air, generated with the firmware
# repository's own test models (App/apps/*/test): ADC samples around the 2048
# bias, as af_capture_sample returns them on the radio.
import sys, os, json, base64, zlib, struct, array, argparse
ap = argparse.ArgumentParser(description="Make web/presets.js with the repository's decoder test models.")
ap.add_argument("--repo", required=True, help="the firmware checkout")
REPO = ap.parse_args().repo
sys.argv = [sys.argv[0]]
sys.path.insert(0, os.path.join(REPO, "App", "apps"))
import importlib.util
spec = importlib.util.spec_from_file_location("sh", os.path.join(REPO, "App", "apps", "app_screenshot.py"))
sh = importlib.util.module_from_spec(spec); spec.loader.exec_module(sh)
P = [
  ("aprs",   "APRS, three stations (AFSK 1200)",   sh.aprs_audio,   14480000, -88),
  ("ais",    "AIS, a ship (GMSK 9600)",            sh.ais_audio,    16197500, -91),
  ("pocsag", "POCSAG, two pages",                  sh.pocsag_audio, 43998750, -79),
  ("acars",  "ACARS, an airliner (MSK 2400)",      sh.acars_audio,  13152500, -94),
  ("atis",   "ATIS, two barges",                   sh.atis_audio,   15665000, -86),
  ("dsc",    "DSC, a distress call",               sh.dsc_audio,    15652500, -83),
  ("epirb",  "EPIRB 406, a beacon burst",          sh.epirb_audio,  40602500, -76),
]
out = []
for key, label, fn, freq, dbm in P:
    r = fn()
    adc, fs = r[0], r[1]
    a = array.array("h", [max(-32768, min(32767, int(v) - 2048)) for v in adc])
    raw = a.tobytes()
    comp = zlib.compress(raw, 9)[2:-4]      # raw deflate
    out.append(dict(key=key, label=label, freq=freq, dbm=dbm, fs=fs, n=len(a), data=base64.b64encode(comp).decode()))
    print(key, fs, len(a), "samples", len(raw), "->", len(comp))
open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "presets.js"), "w").write(
  "// Audio presets made with the F4HWN repository's decoder test models (Apache-2.0)\nglobalThis.AIR_PRESETS = " + json.dumps(out) + ";\n")
