#!/usr/bin/env python3
"""Desktop runtime prototype for actions.json: run a declared action whose targets are the OS accessibility layer
(Windows UIA through cua-driver), not the DOM.

usage: run.py <map.json> <action name> [--dry]
Requires Python 3.9+, WSL, and cua-driver's session daemon running on the Windows side.

A desktop map is an ordinary actions.json map with  "surface": {"kind": "desktop", "app": "<exe>", "window_title": "..."}.
Workflow steps use these primitives (everything a step learns is in steps.<id>.output, as in the DOM runtime):
  desktop.window     {app?, title_contains?}            -> {pid, window_id, title}
  desktop.snapshot   {}                                 -> {snapshot_id, capture_id, element_count}
  desktop.click      {target:{role, name}, route?}      -> {element, route, verdict}
                     route "invoke" (UIA, background, default) | "foreground" (pixel SendInput at the element centre)
  check.path_exists  {path, timeout_s?}                 -> {exists, waited_s}   (a postcondition OUTSIDE the GUI; $WIN_HOME expands)
  check.document_url {contains, timeout_s?}             -> {matches, url}   (the app's web document address, WebView apps)
  wait               {seconds}
Every step is appended to an attempt log (~/.local/state/actions-json/desktop/<app>-<date>.log, or $AJ_DESKTOP_LOG):
a click whose effect is not proven by a check is a question, not a success (docs/desktop-surface.md).
Runs from WSL against the Windows desktop through cua-driver (https://github.com/trycua/cua) and its session daemon.
Only {role, name} targets and documented primitives: no scripts in the map.
"""
import json, os, re, subprocess, sys, time, datetime

def _win_home():
    # The Windows user's profile as a WSL path (C:\\Users\\<name> -> /mnt/c/Users/<name>); override with WIN_HOME.
    if os.environ.get('WIN_HOME'): return os.environ['WIN_HOME']
    try:
        w = subprocess.run(['/mnt/c/Windows/System32/cmd.exe', '/c', 'echo %USERPROFILE%'], cwd='/mnt/c', capture_output=True, text=True, timeout=10).stdout.strip()
        return subprocess.run(['wslpath', '-u', w], capture_output=True, text=True).stdout.strip()
    except Exception:
        return ''


WIN_HOME = _win_home()
if WIN_HOME: os.environ.setdefault('WIN_HOME', WIN_HOME)
EXE = os.environ.get('CUA_DRIVER_EXE', f'{WIN_HOME}/AppData/Local/Programs/Cua/cua-driver/bin/cua-driver.exe')
WINCWD = os.environ.get('CUA_WINCWD', WIN_HOME)   # .exe calls need a Windows cwd the default user can enter


def driver(tool, args):
    r = subprocess.run([EXE, 'call', tool, json.dumps(args)], cwd=WINCWD, capture_output=True, text=True, timeout=60)
    out = r.stdout.replace('\r', '')
    try:
        d = json.loads(out)
    except Exception:
        raise RuntimeError(f'{tool}: {(r.stderr or out).strip()[-300:]}')
    if r.returncode != 0 or d.get('isError'):
        raise RuntimeError(f'{tool}: {json.dumps(d)[:300]}')
    return d.get('structuredContent', d)


ROW = re.compile(r'\[(\d+)\]\s+(\w+)(?:\s+"([^"]*)")?')


def parse_tree(md):
    return [{'row': int(m.group(1)), 'role': m.group(2), 'name': m.group(3) or ''} for m in ROW.finditer(md)]


class Run:
    def __init__(self, m, log):
        self.surface = m.get('surface', {}); self.win = None; self.snap = None; self.log = log

    def note(self, **kw):
        kw['t'] = datetime.datetime.now().isoformat(timespec='seconds')
        with open(self.log, 'a') as f: f.write(json.dumps(kw) + '\n')

    def p_window(self, a):
        app = a.get('app', self.surface.get('app', '')).lower(); tc = a.get('title_contains', self.surface.get('window_title', '')).lower()
        ws = driver('list_windows', {}).get('windows', [])
        m = [w for w in ws if app in w.get('app_name', '').lower() and tc in w.get('title', '').lower() and not w.get('off_screen')]
        if not m: raise RuntimeError(f'no window for app={app!r} title~{tc!r}')
        w = sorted(m, key=lambda w: -(w.get('z_index') or 0))[0]
        self.win = {'pid': w['pid'], 'window_id': w['window_id'], 'title': w.get('title')}
        return self.win

    def p_snapshot(self, a):
        if not self.win: self.p_window({})
        d = driver('get_window_state', {'pid': self.win['pid'], 'window_id': self.win['window_id']})
        self.snap = {'snapshot_id': d['snapshot_id'], 'capture_id': d.get('capture_id'), 'elements': parse_tree(d.get('tree_markdown', '')),
                     'bounds': d.get('window_bounds'), 'scale': d.get('frame_scale')}
        return {k: self.snap[k] for k in ('snapshot_id', 'capture_id')} | {'element_count': len(self.snap['elements'])}

    def p_click(self, a):
        # Each `cua-driver call` is its own MCP session, so element tokens from one call are stale in the next
        # (refusal stale_element_token, current_snapshots []). Find and click inside ONE call: run_script resolves
        # {role, name} fresh in the live tree (waits up to 3 s) and clicks it.
        tg = a['target']; route = a.get('route', 'invoke')
        if not self.win: self.p_window({})
        target = {'role': tg.get('role', '').lower(), 'name': tg['name']}
        opts = {} if route == 'invoke' else {'delivery_mode': 'foreground'}
        win = {'pid': self.win['pid'], 'windowId': self.win['window_id']}   # the window desktop.window picked, not the app's frontmost
        script = ("const app = await cua.getApp(%s); const r = await app.click(%s, %s); return r;"
                  % (json.dumps(win), json.dumps(target), json.dumps(opts)))
        v = driver('run_script', {'script': script, 'timeout_ms': 30000})
        return {'target': target, 'route': route, 'result': json.dumps(v)[:300]}

    def p_path(self, a):
        t0 = time.time(); lim = a.get('timeout_s', 0)
        while True:
            ok = os.path.exists(a['path'].replace('$WIN_HOME', WIN_HOME))   # only $WIN_HOME expands, never other variables
            if ok or time.time() - t0 >= lim: return {'exists': ok, 'waited_s': round(time.time() - t0, 1)}
            time.sleep(2)

    def p_document(self, a):
        # Read the app's web document address from the accessibility tree (WebView2/Tauri/Electron apps expose it as the
        # Document's value): a check of what page the app is on that does not depend on reading pixels.
        t0 = time.time(); lim = a.get('timeout_s', 5)
        while True:
            if not self.win: self.p_window({})
            d = driver('get_window_state', {'pid': self.win['pid'], 'window_id': self.win['window_id']})
            m = re.search(r'Document "[^"]*" \[value="([^"]*)"', d.get('tree_markdown', ''))
            url = m.group(1) if m else ''
            ok = a['contains'] in url
            if ok or time.time() - t0 >= lim: return {'matches': ok, 'url': url}
            time.sleep(0.5)

    def p_wait(self, a):
        time.sleep(float(a['seconds'])); return {'slept': a['seconds']}

    PRIMS = {'desktop.window': p_window, 'desktop.snapshot': p_snapshot, 'desktop.click': p_click,
             'check.path_exists': p_path, 'check.document_url': p_document, 'wait': p_wait}


def main():
    av = sys.argv[1:]
    if len(av) < 2: print(__doc__); sys.exit(2)
    dry = '--dry' in av; av = [x for x in av if x != '--dry']
    if not dry and not (WIN_HOME and os.path.exists(EXE)):
        sys.exit(f'cua-driver not found ({EXE!r}); run from WSL with cua-driver installed, or set WIN_HOME / CUA_DRIVER_EXE')
    m = json.load(open(av[0])); name = av[1]
    if m.get('surface', {}).get('kind') != 'desktop': sys.exit('not a desktop map (surface.kind != "desktop")')
    tool = next((t for t in m.get('tools', []) if t['name'] == name), None)
    if not tool: sys.exit(f'no action {name}; have: {[t["name"] for t in m.get("tools", [])]}')
    app = re.sub(r'\W+', '-', m['surface'].get('app', 'app')).strip('-')
    log = os.environ.get('AJ_DESKTOP_LOG', os.path.expanduser(f'~/.local/state/actions-json/desktop/{app}-{datetime.date.today()}.log'))
    os.makedirs(os.path.dirname(log), exist_ok=True)
    R = Run(m, log); out = {}
    for st in tool['workflow']['steps']:
        p = st['primitive']
        if p not in Run.PRIMS: sys.exit(f'unknown primitive {p}')
        if dry: print('would run', st['id'], p, json.dumps(st.get('args', {}))); continue
        try:
            o = Run.PRIMS[p](R, st.get('args', {})); out[st['id']] = o; R.note(action=name, step=st['id'], primitive=p, ok=True, output=o)
            print(st['id'], 'ok', json.dumps(o)[:200])
        except Exception as ex:
            R.note(action=name, step=st['id'], primitive=p, ok=False, error=str(ex)); print(st['id'], 'FAILED', ex); sys.exit(1)
    chk = tool.get('postcondition')
    if dry: return
    if not chk:
        # An action with no postcondition only proves the click was sent, not that it worked: exit 4, not success.
        R.note(action=name, step='postcondition', ok=None, note='none declared'); print('no postcondition: effect unverified'); sys.exit(4)
    if chk['primitive'] not in Run.PRIMS: sys.exit(f"unknown postcondition primitive {chk['primitive']}")
    try:
        o = Run.PRIMS[chk['primitive']](R, chk.get('args', {}))
    except Exception as ex:
        R.note(action=name, step='postcondition', ok=False, error=str(ex)); print('postcondition FAILED', ex); sys.exit(3)
    ok = all(v for k, v in o.items() if isinstance(v, bool)); R.note(action=name, step='postcondition', ok=ok, output=o)
    print('postcondition', json.dumps(o)); sys.exit(0 if ok else 3)


if __name__ == '__main__':
    main()
