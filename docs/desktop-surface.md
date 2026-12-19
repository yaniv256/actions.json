# Desktop surfaces (prototype)

An `actions.json` map usually describes a web page and its actions run against the DOM. A **desktop surface** uses the
same map shape for a native application: its targets are names in the operating system's accessibility layer (Windows
UI Automation), not CSS selectors.

```json
{
  "protocol": "actions.json",
  "version": 1,
  "surface": { "kind": "desktop", "app": "EpicGamesLauncher.exe", "window_title": "Epic Games Launcher" },
  "tools": [
    {
      "name": "launcher.unreal.install",
      "workflow": { "version": 1, "steps": [
        { "id": "win", "primitive": "desktop.window", "args": {} },
        { "id": "install", "primitive": "desktop.click",
          "args": { "target": { "role": "Button", "name": "Install Unreal Engine" } } }
      ] },
      "postcondition": { "primitive": "check.path_exists", "args": { "path": "$WIN_HOME/Epic Games", "timeout_s": 60 } }
    }
  ]
}
```

## Primitives

| primitive | args | output |
|---|---|---|
| `desktop.window` | `app?`, `title_contains?` (default: the surface) | `pid`, `window_id`, `title` |
| `desktop.snapshot` | none | `snapshot_id`, `capture_id`, `element_count` |
| `desktop.click` | `target: {role, name}`, `route?`: `invoke` (default, UIA, background) or `foreground` | the target and the driver's result |
| `check.path_exists` | `path` (`$WIN_HOME` expands), `timeout_s?` | `exists`, `waited_s` |
| `wait` | `seconds` | |

A target is a role and an exact accessible name, the same pair a screen reader announces. The runtime resolves it fresh
in the live accessibility tree and clicks it inside one driver call, so no element handle has to survive between calls.

## Why a postcondition outside the GUI

A click on a desktop app can report success while nothing happened: a dialog intercepted it, another window held the
foreground, or the captured picture was stale. A desktop action proves its effect with a check that does not go through
the screen (a folder appears, a process starts, a file grows). The field notes below are the investigation procedure for
clicks whose effect could not be confirmed.

## Running it

```bash
python3 tools/desktop/run.py examples/desktop/epic-launcher.actions.json launcher.develop.open
python3 tools/desktop/run.py <map> <action> --dry      # print the steps without acting
```

The runner works from WSL against the Windows desktop through [cua-driver](https://github.com/trycua/cua)'s session
daemon (`CUA_DRIVER_EXE` overrides the driver path). Every step is appended to an attempt log under
`~/.local/state/actions-json/desktop/`.

## Status

A prototype: Windows only, a Python runner outside the extension and the Rust executable, no input/output schemas yet.
Known gaps: a blocking dialog (for example a license agreement the user must accept) is reported as a failed
postcondition rather than named; the `foreground` route is passed to the driver but not yet proven on an app that needs it.

## Field notes: investigate a click you could not confirm

A computer-use skill teaches the action vocabulary and the escalation ladder. This one covers what to do when
the ladder doesn't settle it, on a Windows desktop driven from WSL. It exists because an agent spent most of an hour on the Epic Games launcher sending
clicks, re-capturing and climbing the ladder, without ever knowing which clicks landed.

### The rule: a click whose effect I can't see is a question, not a retry

After any `effect: unverifiable` or a failed rung, run these checks before sending more input, and write each result in
the attempt log (below). Each answers a different cause.

1. **Is the capture fresh?** Captures can freeze: on 2026-12-18 the launcher's own "Connected 38m 15s" timer stayed the
   same across five captures over minutes, so every "nothing changed" I read was a stale picture. Find something on screen
   that must change (a clock, a timer, a progress bar), or compare two captures' files a few seconds apart. Same picture
   while the world's clock moved = stale; trust no conclusion drawn from it.
2. **Did the world change, measured outside the GUI?** The install folder appearing (`ls "/mnt/c/Program Files/Epic
   Games"`), a process starting (`tasklist.exe`), a file growing, a log line. One such check beats ten captures.
3. **Which window was really in front?** `foreground_unavailable ... actual foreground HWND 0x...` means another window
   held the foreground. Name it before retrying (`list_windows`, or GetForegroundWindow through `powershell.exe`). On the desktop this was written on, the candidates are always-on-top overlays (`Meta Virtual Monitor`, `Virtual Desktop Monitor`, the `wv_1001`
   webview). A window that keeps taking the foreground defeats every foreground rung; say so instead of climbing again.
4. **Coordinates: which space?** `coordinate=` is in the LAST capture's screenshot pixels; element bounds are printed in
   native desktop pixels, and the scale changes between captures of the same window (2.22 then 4.59 on 2026-12-18).
   Convert from the current capture, or click by `element=`. A coordinate copied from the bounds text lands far off (it
   opened the account panel).
5. **Accessibility route vs pixel route.** `element=` on Windows is a UIA Invoke; a Chromium/CEF app (the Epic launcher)
   may expose the button yet ignore Invoke. If Invoke leaves the world unchanged (check 2), the next rung is a foreground
   pixel click at the converted coordinate, not another Invoke.

Stop after two rounds that change nothing in the world, report what each check found, and hand the one click to the user
with the exact button name.

### The attempt log

One line per input in `~/.local/state/actions-json/desktop/<app>-<date>.log` (the runner writes it): time, action, route (UIA invoke, background
pixel, foreground pixel), target, verdict, and the outside check. Patterns across lines (every Invoke unverifiable, every
foreground blocked by the same HWND) show what a single retry never does. When a failure repeats across sessions, run the
incident-investigation skill on the log.

### Known on the desktop this was written on

- Start a Windows program from WSL with an interactive scheduled task (`/IT`, see the computer-use skill); `Start-Process` and
  `explorer.exe` from WSL run it in Session 0, invisible to the user and to captures.
- Epic Games launcher (CEF): the element tree appears only after it finishes loading (the first captures had 0 elements).
  Sign-ins, account linking and license acceptance belong to the user.
