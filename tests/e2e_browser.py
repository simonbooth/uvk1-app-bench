#!/usr/bin/env python3
"""End-to-end checks of the bench in a real browser (Playwright + Chromium).

  pip install playwright && playwright install chromium
  python3 tests/e2e_browser.py --html dist/radio-emulator-v15.html [--chrome PATH]
        [--elf FIRMWARE.elf] [--user-app SOME.app] [--sms SMSforfun.app]

Prints PASS / FAIL per check and exits 1 on any failure. Two pages of one
browser context are two radios (two tabs) on one air.
"""
import argparse, asyncio, os, re, sys, base64
from playwright.async_api import async_playwright

ap = argparse.ArgumentParser()
ap.add_argument("--html", required=True)
ap.add_argument("--chrome", default=None)
ap.add_argument("--elf", default=None)
ap.add_argument("--user-app", default=None)
ap.add_argument("--sms", default=None)
A = ap.parse_args()
URL = "file://" + os.path.abspath(A.html)
HERE = os.path.dirname(os.path.abspath(__file__))
results = []
def check(name, ok, info=""):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (f"  ({info})" if info else ""))

async def key(pg, k, hold=120, after=250):
    await pg.keyboard.down(k); await pg.wait_for_timeout(hold); await pg.keyboard.up(k); await pg.wait_for_timeout(after)
async def run_app(pg, name):
    slot = await pg.evaluate(f"(bench.env.flash.findByName({name!r}) || {{}}).slot")
    await pg.click("#tabs [data-tab=apps]"); await pg.click(f"#apps button[data-run='{slot}']"); await pg.bring_to_front()
    return slot

async def main():
    async with async_playwright() as p:
        kw = dict(args=["--autoplay-policy=no-user-gesture-required"])
        if A.chrome: kw["executable_path"] = A.chrome
        b = await p.chromium.launch(**kw)
        ctx = await b.new_context(viewport=dict(width=1366, height=900), accept_downloads=True)
        errs = []
        pg = await ctx.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.wait_for_timeout(2500)

        n = await pg.evaluate("bench.env.flash.apps().length")
        check("boot: a new radio holds no apps", n == 0, f"{n} apps")
        await pg.wait_for_timeout(4000)                       # the official catalog: GitHub, or the list built in
        rows = await pg.locator("#catalog li:not(.empty)").count()
        check("catalog: the official apps listed", rows >= 50, (await pg.inner_text("#catNote"))[:90] + f" - {rows} apps")
        await pg.fill("#catSearch", "SystemInfo"); await pg.wait_for_timeout(200)
        await pg.locator("#catalog li button[data-cat-i]").first.click(); await pg.wait_for_timeout(1500)
        await pg.fill("#catSearch", "")
        check("catalog: install an official app", await pg.evaluate("!!bench.env.flash.findByName('SystemInfo')"))
        async with pg.expect_download() as d: await pg.locator("#catalog button[data-dl-i]").first.click()
        dl = await d.value
        check("catalog: download an app as a .app file", open(await dl.path(), "rb").read(4) == b"FAP1" and dl.suggested_filename.endswith(".app"), dl.suggested_filename)
        await pg.locator("#catalog .shotbtn").first.hover(); await pg.wait_for_timeout(300)
        check("catalog: an app's screen on hover", await pg.evaluate("!document.getElementById('catPreview').hidden"))
        await pg.mouse.move(5, 300)
        for nm in ("AF Spectro", "KISS TNC", "Beacon", "Beam"): await pg.evaluate(f"bench.addBuiltIn({nm!r})")
        await pg.click("#catTabs button[data-cat=community]"); await pg.wait_for_timeout(5000)
        crow = await pg.locator("#catalog li").count()
        note = await pg.inner_text("#catNote")
        if "Offline" in note: print("SKIP catalog: community (offline)")
        else:
            await pg.fill("#catSearch", "Thermo"); await pg.wait_for_timeout(200)
            await pg.locator("#catalog li button[data-cat-i]").first.click(); await pg.wait_for_timeout(4000)
            await pg.fill("#catSearch", "")
            check("catalog: the community apps listed and one installed (SHA-256 checked)", crow >= 5 and await pg.evaluate("!!bench.env.flash.findByName('Thermo')"), f"{crow} apps")
        await pg.click("#catTabs button[data-cat=official]")
        check("boot: main screen", "Main screen" in await pg.inner_text("#under"))
        check("radio number", (await pg.inner_text("#radioNo")) == "Radio 1")
        check("the version and the repository at the bottom left", "v29" in await pg.inner_text("#verTag") and "github.com/dobrishinov/uvk1-app-bench" in await pg.get_attribute("#verTag", "href"))

        await run_app(pg, "SystemInfo"); await pg.wait_for_timeout(1500)
        check("launch an app", "SystemInfo running" in await pg.inner_text("#under"))
        await key(pg, "Escape", after=600)
        check("EXIT returns to the Apps menu", "Apps menu" in await pg.inner_text("#under"))

        await run_app(pg, "AF Spectro"); await pg.wait_for_timeout(1200)
        await pg.click("#power"); await pg.wait_for_timeout(2000)
        u = await pg.inner_text("#under")
        check("power off/on resumes the app, clock from 0", "AF Spectro running" in u and "radio on for 0:0" in u, u)

        # a crashing app: the fault is caught and named
        await pg.set_input_files("#file", os.path.join(HERE, "fixtures", "crash.app")); await pg.wait_for_timeout(400)
        slot = await run_app(pg, "Crash test"); await pg.wait_for_timeout(800)
        check("a crash stops the app with a fault", "UDF" in await pg.inner_text("#status"))
        await pg.click("#tabs [data-tab=apps]"); await pg.click(f"#apps button[data-del='{slot}']"); await pg.wait_for_timeout(300)
        check("remove an app", await pg.evaluate("bench.env.flash.findByName('Crash test') === null"))

        if A.user_app:
            await pg.set_input_files("#file", A.user_app); await pg.wait_for_timeout(500)
            name = await pg.evaluate("bench.env.flash.apps().slice(-1)[0].name")
            slot = await pg.evaluate(f"bench.env.flash.findByName({name!r}).slot")
            async with pg.expect_download() as d: await pg.click(f"#apps button[data-save='{slot}']")
            dl = await d.value
            check("install and export a user app, byte-identical", open(await dl.path(), "rb").read() == open(A.user_app, "rb").read(), name)

        if A.elf:
            await pg.click("#tabs [data-tab=system]")
            await pg.set_input_files("#elfIn", A.elf); await pg.wait_for_timeout(1500)
            check("load a firmware ELF", "level 4" in await pg.inner_text("#fwInfo"))
            await pg.click("#elfReset"); await pg.wait_for_timeout(800)

        # screen colours, instant
        await pg.keyboard.press("o"); await pg.wait_for_timeout(60)
        check("screen colour key O", await pg.evaluate("document.querySelector('#swatches [data-color=o]').getAttribute('aria-checked')") == "true")
        await pg.keyboard.press("g")

        # GIF
        await pg.keyboard.press("r"); await pg.wait_for_timeout(1200)
        async with pg.expect_download() as d: await pg.keyboard.press("r")
        dl = await d.value
        check("GIF recording, the date in its name", open(await dl.path(), "rb").read(6) == b"GIF89a" and re.search(r"-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.gif$", dl.suggested_filename) is not None, dl.suggested_filename)

        # serial: KISS TNC on APRS, KISS view decodes AX.25
        await run_app(pg, "KISS TNC"); await pg.wait_for_timeout(9000)
        await pg.click("#tabs [data-tab=dev]"); await pg.click("#serMode"); await pg.click("#serMode"); await pg.wait_for_timeout(300)
        t = await pg.inner_text("#serOut")
        check("USB serial: KISS frames decoded", ">APZK5" in t, t.split("\n")[0][:60])
        await pg.evaluate("bench.radio.exitApp()")

        # WAV of the receiver
        await pg.click("#tabs [data-tab=air]"); await pg.click("#recRx"); await pg.wait_for_timeout(1500)
        async with pg.expect_download() as d: await pg.click("#recRx")
        dl = await d.value
        check("WAV recording", open(await dl.path(), "rb").read(4) == b"RIFF", dl.suggested_filename)

        # profiler
        await run_app(pg, "SystemInfo"); await pg.click("#tabs [data-tab=dev]"); await pg.click("#profBtn")
        prof = ""
        for _ in range(20):                       # wait for samples; a loaded machine collects them slower
            await pg.wait_for_timeout(500); prof = await pg.inner_text("#prof")
            if "%" in prof and ("firmware" in prof or "app" in prof): break
        check("profiler collects named samples", "%" in prof and ("firmware" in prof or "app" in prof), prof.split("\n")[0][:50])
        await pg.click("#profBtn"); await pg.evaluate("bench.radio.exitApp()")

        # build-folder watcher with a mocked folder
        if A.user_app:
            data = base64.b64encode(open(A.user_app, "rb").read()).decode()
            await pg.evaluate("""(d) => { const bin = Uint8Array.from(atob(d), c => c.charCodeAt(0));
              window.__f = new File([bin], 'Watched.app', { lastModified: 1000 });
              window.showDirectoryPicker = async () => ({ name: 'build', async *entries() { yield ['Watched.app', { kind: 'file', getFile: async () => window.__f }]; } }); }""", data)
            await pg.click("#watchDir"); await pg.wait_for_timeout(2500)
            check("watch a build folder: installed and started", "running" in await pg.inner_text("#under"), await pg.inner_text("#devNote"))
            await pg.click("#watchStop"); await pg.evaluate("bench.radio.app && bench.radio.exitApp()")

        # two radios on one air
        pg2 = await ctx.new_page(); pg2.on("pageerror", lambda e: errs.append(str(e)))
        await pg2.goto(URL); await pg2.wait_for_timeout(2500)
        check("a second tab is Radio 2", (await pg2.inner_text("#radioNo")) == "Radio 2")
        for nm in ("Beacon", "Beam"): await pg2.evaluate(f"bench.addBuiltIn({nm!r})")
        await pg2.evaluate("bench.env.flash.remove(bench.env.flash.findByName('Beacon').slot)"); await pg2.wait_for_timeout(1200)
        check("each radio has its own flash", await pg.evaluate("!!bench.env.flash.findByName('Beacon')") and not await pg2.evaluate("!!bench.env.flash.findByName('Beacon')"))

        # Beam: Radio 1 sends its VFO, Radio 2 saves it
        await pg.evaluate("Object.assign(bench.env.vfo, { rx: 14550000, txOffset: -60000, name: 'E2E', txCodeType: 1, txCode: 8 })")
        await run_app(pg2, "Beam"); await pg2.wait_for_timeout(800); await key(pg2, "ArrowUp"); await key(pg2, "Enter", after=600)
        await run_app(pg, "Beam"); await pg.wait_for_timeout(800); await key(pg, "Enter", after=2500)
        await pg2.bring_to_front(); await key(pg2, "Escape", after=800)
        check("Beam between two radios (FSK)", await pg2.evaluate("bench.env.channels.some(c => c.name === 'E2E' && c.ch && c.ch.txCodeType === 1)"))

        if A.sms:
            for q, call in ((pg, "LZ1AAA"), (pg2, "LZ2BBB")):
                await q.set_input_files("#file", A.sms); await q.wait_for_timeout(300)
                await q.evaluate(f"bench.env.callsign = {call!r}")
                await run_app(q, "SMS for fun"); await q.wait_for_timeout(600)
                for k in ["1", "4", "5", "*", "5", "Enter"]: await key(q, k)
            for snd in (pg, pg2):
                await snd.bring_to_front(); await key(snd, "2", after=1400)
                n0 = (await snd.inner_text("#log")).count("sent on")
                await key(snd, "Enter", after=6000)
                sends = (await snd.inner_text("#log")).count("sent on") - n0
                check(f"SMS for fun from Radio {1 if snd is pg else 2}: acknowledged at the first send", sends == 1, f"{sends} send(s)")

        check("no page errors", not errs, "; ".join(errs[:3]))
        await b.close()
    print(f"{results.count(True)} passed, {results.count(False)} failed")
    sys.exit(0 if all(results) else 1)

asyncio.run(main())
