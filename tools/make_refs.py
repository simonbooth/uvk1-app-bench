"""Reference screens from the repository's app_screenshot.py (Unicorn), for tests/test_compat.js.

  python3 tools/make_refs.py --repo FIRMWARE_CHECKOUT [--out tests/refs] < app list (or no stdin: every scenario)

Needs the firmware built (build/Fusion) and each app built (App/apps/<app>/*.app), pip unicorn pyelftools.
The scenario RNG is replaced by a small LCG that test_compat.js reproduces."""
import sys, os, json, glob, struct, argparse, signal
ap = argparse.ArgumentParser()
ap.add_argument("--repo", required=True)
ap.add_argument("--timeout", type=int, default=240, help="seconds per app (the tool can hang on an app; FlashMap is slow)")
ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tests", "refs"))
A = ap.parse_args()
os.makedirs(A.out, exist_ok=True)
sys.argv=[sys.argv[0]]
import importlib.util
spec=importlib.util.spec_from_file_location("sh", os.path.join(A.repo, "App", "apps", "app_screenshot.py")); sh=importlib.util.module_from_spec(spec); spec.loader.exec_module(sh)
class FakeRng:
    def __init__(s): s.st=12345
    def u(s):
        s.st=(s.st*1103515245+12345)&0x7fffffff; return s.st/2147483648.0
    def gauss(s,mu,sg): return mu+sg*(s.u()*2-1)*1.7
    def randint(s,a,b): return a+int(s.u()*(b-a+1))
def rssi_spec(f):
    if f is None: return None
    if f is sh.band_rssi: return {"t":"band"}
    if f is sh.fox_rssi: return {"t":"fox"}
    if f is sh.sonde_rssi: return {"t":"steady","dbm":-84,"sg":1.5}
    if getattr(f,"end",None) is not None and f is sh.CW_TEXT:
        cl=dict(zip(f.__code__.co_freevars,[c.cell_contents for c in f.__closure__]))
        return {"t":"cw","spans":cl["spans"]}
    cl=dict(zip(f.__code__.co_freevars,[c.cell_contents for c in (f.__closure__ or [])]))
    if "start_ms" in cl: return {"t":"burst",**cl}
    if "dbm" in cl: return {"t":"steady","dbm":cl["dbm"],"sg":1.2}
    raise Exception("unknown rssi "+str(f))
out={}
names=sys.stdin.read().split() if not sys.stdin.isatty() else []
if not names: names=[os.path.basename(os.path.dirname(p)) for p in sorted(glob.glob(os.path.join(A.repo,"App","apps","*","build.sh")))]
for app in names:
    d=os.path.join(A.repo,"App","apps",app)
    if not glob.glob(d+"/*.app"): print(app,"not built"); continue
    sc=dict(sh.SCENARIOS.get(app, dict(shots=[("1s",1000),("3s",3000)])))
    bad=[k for k in sc if k not in ("shots","keys","card","cfg","audio","audio_at","squelch","freq","rssi","handoff","handoff_from","channels","lists","usb_host")]
    if bad or len(sc.get("cfg",b""))>16: print(app,"skip",bad); continue
    def _alarm(*_): raise TimeoutError()
    signal.signal(signal.SIGALRM, _alarm); signal.alarm(A.timeout)
    try:
        e=sh.Emu(d, sh.FIRMWARE, sc); e.rng=FakeRng(); e.run()
    except TimeoutError:
        print(app, "timed out after", A.timeout, "s: no reference"); continue
    finally:
        signal.alarm(0)
    shots=[]
    for label,t,rows in e.taken:
        open(os.path.join(A.out, f"{app}_{label}.bin"),"wb").write(sh.lcd_pages(rows)); shots.append([label,t])
    r = dict(shots=shots, keys=[list(k) for k in sc.get("keys",[])], cfg=list(sc.get("cfg", e.proxy or b"")), app=glob.glob(d+"/*.app")[0],
             freq=sc.get("freq",14450000), audio_at=sc.get("audio_at",500.0), squelch=sc.get("squelch"),
             rssi=rssi_spec(sc.get("rssi")), usb=bool(sc.get("usb_host")),
             handoff=list(sc["handoff"]) if "handoff" in sc else None, hfrom=sc.get("handoff_from",""),
             channels=sc.get("channels",[]), lists=sc.get("lists",[]))
    if e.fs:
        r["audio"]=[int(x) for x in e.audio]; r["fs"]=e.fs; r["bursts"]=e.bursts
    out[app]=r
    print(app, "ok", len(shots), "returned" if e.returned else "", flush=True)
    json.dump(out,open(os.path.join(A.out, "apps_ref.json"),"w"))   # after each app: progress is kept
