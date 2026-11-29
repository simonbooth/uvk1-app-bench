#!/usr/bin/env python3
"""web/catinfo.js: what the official apps' cards show - category, description, manual, author, screen -
taken from UV Studio (Apache-2.0, Armel FAUVEAU), which keeps that presentation data in its own code.

  python3 tools/mkcatinfo.py <uvstudio folder>     (e.g. a clone of armel/armel.github.io, uvstudio/)
"""
import json, re, sys, os
src = sys.argv[1] if len(sys.argv) > 1 else 'uvstudio'
cat = open(os.path.join(src, 'js', 'app-catalog.js'), encoding='utf-8').read()
scr = open(os.path.join(src, 'js', 'app-screens.js'), encoding='utf-8').read()
def block(name):
    i = cat.index(f'const {name} = {{'); j = cat.index('\n  };', i)
    return cat[i:j]
S = r"'((?:[^'\\]|\\.)*)'"
unq = lambda s: s.replace("\\'", "'").replace('\\\\', '\\')
details = {m.group(1): (unq(m.group(2)), unq(m.group(3))) for m in re.finditer(r'(\w+):\s*\[\s*' + S + r'\s*,\s*' + S + r'\s*\]', block('APP_DETAILS'))}
manuals = {m.group(1): unq(m.group(2)) for m in re.finditer(r'(\w+):\s*' + S, block('APP_MANUALS'))}
authors = {m.group(1): unq(m.group(2)) for m in re.finditer(r'(\w+):\s*' + S, block('APP_AUTHORS'))}
screens = {m.group(1): m.group(2) for m in re.finditer(r"^\s+(\w+):\s*'([A-Za-z0-9+/=]+)'", scr, re.M)}
wiki = 'https://github.com/armel/uv-k1-k5v3-firmware-custom/wiki/'
out = {}
for k in sorted(set(details) | set(screens)):
    e = {}
    if k in details: e['cat'], e['desc'] = details[k]
    if k in manuals: e['manual'] = manuals[k] if manuals[k].startswith('https:') else wiki + manuals[k]
    if k in authors: e['author'] = authors[k]
    if k in screens: e['screen'] = screens[k]
    out[k] = e
here = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'web', 'catinfo.js')
with open(here, 'w', encoding='utf-8') as f:
    f.write('// The official apps\' cards: category, description, manual, author and screen (1024 bytes of LCD, base64),\n'
            '// from UV Studio (armel.github.io/uvstudio, Apache-2.0, Armel FAUVEAU). Made by tools/mkcatinfo.py.\n')
    f.write('globalThis.OFFICIAL_INFO = ' + json.dumps(out, separators=(',', ':')) + ';\n')
print(len(out), 'apps:', sum('desc' in e for e in out.values()), 'descriptions,', sum('screen' in e for e in out.values()), 'screens ->', os.path.relpath(here))
