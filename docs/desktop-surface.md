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
| `check.path_exists` | `path` (only `$WIN_HOME` expands), `timeout_s?` | `exists`, `waited_s` |
| `check.document_url` | `contains`, `timeout_s?` | `matches`, `url`: the page address a WebView app (Tauri, Electron, WebView2) exposes in its accessibility tree |
| `wait` | `seconds` | |

A target is a role and an exact accessible name, the same pair a screen reader announces. The runtime resolves it fresh
in the live accessibility tree and clicks it inside one driver call, so no element handle has to survive between calls.

## Why a postcondition outside the GUI

A click on a desktop app can report success while nothing happened: a dialog intercepted it, another window held the
foreground, or the captured picture was stale. A desktop action proves its effect with a check that does not go through
the screen (a folder appears, a process starts, a file grows). The field notes below are the investigation procedure for
clicks whose effect could not be confirmed.

## Exit codes

0 the postcondition held · 1 a step failed · 3 the postcondition failed · 4 no postcondition declared, so the effect is unverified.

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

A desktop click can be sent and still do nothing. Before sending more input after an unconfirmed click, answer these,
and write each answer in the attempt log. Each rules out a different cause.

1. **Is the capture fresh?** Screen captures can freeze. Find something that must change (a clock, a timer, a progress
   bar) or compare two captures a few seconds apart. If the picture is the same while time moved, it is stale; draw no
   conclusion from it.
2. **Did the world change, measured outside the GUI?** A folder appearing, a process starting, a file growing, the app's
   page address (`check.document_url`). One such check beats many captures.
3. **Which window was really in front?** A foreground click can be refused because another window holds the foreground,
   often an always-on-top overlay. Name that window (`list_windows`) before retrying; if it keeps the foreground, say so
   instead of retrying.
4. **Which coordinate space?** Screenshot pixels and native desktop pixels differ, and the scale can change between
   captures of the same window. Convert from the current capture, or click by `{role, name}`.
5. **Accessibility route or pixel route?** On Windows a `{role, name}` click is a UI Automation Invoke. Some embedded
   browser apps expose a button but ignore Invoke; if the world did not change (check 2), try a foreground pixel click at
   the converted coordinate, not another Invoke.

Stop after two rounds that change nothing, report what each check found, and hand the click to the user with the exact
button name.

### Notes

- From WSL, a Windows program started with `Start-Process` or `explorer.exe` can land in a non-interactive session,
  invisible to the user and to captures; an interactive scheduled task (`schtasks /IT`) starts it on the desktop.
- Embedded browser apps (the Epic Games Launcher is a Tauri/WebView2 app) build their accessibility tree only after the
  page loads; an empty tree right after launch means wait, not failure.
- Sign-ins, account linking and license acceptance belong to the user.
