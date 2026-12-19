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
the screen (a folder appears, a process starts, a file grows). `skills/computer-use-field` is the investigation procedure
for clicks whose effect could not be confirmed.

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
