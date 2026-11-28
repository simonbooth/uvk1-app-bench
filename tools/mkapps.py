#!/usr/bin/env python3
"""Bundle the overlay apps of an F4HWN firmware checkout into web/apps.js.

  python3 tools/mkapps.py --repo ~/uv-k1-k5v3-firmware-custom [--build]

--build runs each App/apps/<app>/build.sh first (needs arm-none-eabi-gcc).
Only the firmware repository's apps go in; your own apps stay apart (install
them in the bench, or watch their build folder from the Dev tab).
"""
import argparse, base64, glob, json, os, subprocess, sys

ap = argparse.ArgumentParser()
ap.add_argument("--repo", required=True, help="the firmware checkout")
ap.add_argument("--build", action="store_true", help="build every app first")
ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "apps.js"))
a = ap.parse_args()
apps_dir = os.path.join(a.repo, "App", "apps")
out = []
for d in sorted(glob.glob(os.path.join(apps_dir, "*", "build.sh"))):
    d = os.path.dirname(d)
    if a.build:
        r = subprocess.run(["bash", "build.sh"], cwd=d, capture_output=True, text=True)
        if r.returncode:
            print("build failed:", os.path.basename(d), file=sys.stderr)
            continue
    for f in sorted(glob.glob(os.path.join(d, "*.app"))):
        b = open(f, "rb").read()
        name = b[20:36].split(b"\0")[0].decode()
        ver = b[36:52].split(b"\0")[0].decode()
        out.append(dict(name=name, ver=ver, data=base64.b64encode(b).decode()))
out.sort(key=lambda x: x["name"].lower())
open(a.out, "w").write("// Bundled apps: the overlay apps of the F4HWN firmware repository (Apache-2.0),\n"
                       "// github.com/armel/uv-k1-k5v3-firmware-custom. Made by tools/mkapps.py.\n"
                       "globalThis.BUNDLED_APPS = " + json.dumps(out) + ";\n")
print(len(out), "apps ->", a.out)
