import os, sys
# python3 tools/bundle.py dist/radio-emulator-v14.html : web/ as one HTML file
WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web")
os.chdir(WEB)
out = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", sys.argv[1])) if not os.path.isabs(sys.argv[1]) else sys.argv[1]
html = open("index.html").read()
html = html.replace('<link rel="stylesheet" href="style.css">', "<style>\n" + open("style.css").read() + "</style>")
for js in ["firmware.js", "apps.js", "catinfo.js", "presets.js", "cpu.js", "elf.js", "flash.js", "py32.js", "k1board.js", "bk4819.js", "k1radio.js", "air.js", "audio.js", "tones.js", "serial.js", "services.js", "extras.js", "uv-kui.js", "ui.js"]:
    tag = f'<script src="{js}"></script>'
    assert tag in html, js
    html = html.replace(tag, "<script>\n" + open(js).read().replace("</script", "<\\/script") + "</script>")
open(out, "w").write(html)
print(len(html))
