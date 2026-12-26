#!/usr/bin/env python3
# Firmware image for the web emulator: the Fusion ELF's load segments, the
# firmware assets, the symbols the host needs and the app_api field list.
import argparse, base64, json, os, re, sys
from elftools.elf.elffile import ELFFile   # pip install pyelftools
ap = argparse.ArgumentParser(description="Make web/firmware.js from a firmware build.")
ap.add_argument("--repo", required=True, help="the firmware checkout, built (build/Fusion/f4hwn.fusion.elf)")
ap.add_argument("--preset", default="Fusion")
args = ap.parse_args()
ELF = os.path.join(args.repo, "build", args.preset, f"f4hwn.{args.preset.lower()}.elf")
API_H = os.path.join(args.repo, "App", "apps", "app_api.h")

def api_fields():
    src = open(API_H).read()
    body = src[src.index("typedef struct app_api {"):src.index("} app_api_t;")]
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    body = re.sub(r"//[^\n]*", "", body)
    body = body.split("{", 1)[1]
    out = []
    for decl in body.split(";"):
        decl = " ".join(decl.split())
        if not decl:
            continue
        m = re.search(r"\(\s*\*\s*(\w+)\s*\)", decl)
        out.append([m.group(1), 1] if m else [re.findall(r"\w+", decl)[-1], 0])
    assert [n for n, _ in out[:3]] == ["abi_major", "api_level", "api_size"]
    return out[3:]

with open(ELF, "rb") as f:
    elf = ELFFile(f)
    # [run address, bytes, load address]: .data runs in RAM but is stored in flash after the code (the
    # whole-system emulator loads it where a programmer writes it; the reset handler copies it)
    segs = [(s["p_vaddr"], s.data(), s["p_paddr"]) for s in elf.iter_segments() if s["p_type"] == "PT_LOAD" and s["p_filesz"]]
    vec = elf.get_section_by_name(".isr_vector")
    note = elf.get_section_by_name(".note.gnu.build-id")   # Fusion's asset zone carries the same ID
    build_id = note.data()[16:32].hex() if note else ""
    syms = list(elf.get_section_by_name(".symtab").iter_symbols())
    sym = {s.name: s["st_value"] for s in syms}
    # function symbols for the profiler and fault reports: [address, size, name]
    funcs = sorted({(s["st_value"] & ~1, s["st_size"], s.name) for s in syms
                    if s["st_info"]["type"] == "STT_FUNC" and s["st_size"] and s.name})
    fwa = elf.get_section_by_name(".fw_assets")
    fwa_addr, fwa_data = (fwa["sh_addr"], fwa.data()) if fwa else (0x90000000, b"")
want = ["app_api", "__mb_workspace_start", "_estack", "FW_ASSETS_Read", "FW_ASSETS_ReadStr",
        "gBatteryDisplayLevel", "gBatteryVoltageAverage", "gSetting_battery_text"]
out = dict(
    segments=[[a, base64.b64encode(d).decode(), p] for a, d, p in segs if a >> 28 != 9],
    vtor=vec["sh_addr"] if vec else 0x08002800,
    buildId=build_id,
    fwa_addr=fwa_addr, fwa=base64.b64encode(fwa_data).decode(),
    sym={k: sym[k] for k in want if k in sym},
    fields=api_fields(),
    funcs=[[a, n, nm] for a, n, nm in funcs],
)
js = "// F4HWN Fusion firmware image (Apache-2.0, github.com/armel/uv-k1-k5v3-firmware-custom)\n" \
     "globalThis.FW = " + json.dumps(out, separators=(",", ":")) + ";\n"
open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "firmware.js"), "w").write(js)
print("functions", len(funcs)); print("segments", [(hex(a), len(d), hex(p)) for a, d, p in segs], "fwa", len(fwa_data), "fields", len(out["fields"]))
print(out["sym"])
