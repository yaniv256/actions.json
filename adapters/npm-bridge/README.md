# @actions-json/bridge

Run the [actions.json](https://yaniv256.github.io/actions.json/) MCP bridge with
`npx` — no Rust toolchain, no setup. On first run it downloads the prebuilt
`actions-json-mcp` binary for your platform, bundles the primitive dictionary
(so you don't pass `--actions`), and creates a storage workspace at
`~/.actions-json/storage` (so you don't pass `--storage-root`).

## Usage

```bash
npx @actions-json/bridge mcp
```

Register it with a coding agent — Claude Code:

```bash
claude mcp add actions-json -- npx -y @actions-json/bridge mcp
```

Codex:

```bash
codex mcp add actions-json -- npx -y @actions-json/bridge mcp
```

Overrides (the defaults are skipped when you pass your own):

- `--storage-root <dir>` — use a different storage workspace. Or set
  `ACTIONS_JSON_STORAGE`.
- `--actions <file>` — use a custom primitive dictionary instead of the bundled
  one.

All arguments after the binary pass straight through to `actions-json-mcp`. See
[Getting Started](https://yaniv256.github.io/actions.json/getting-started.html).

## Platforms

Prebuilt binaries are published for **linux-x64**, **macos-x64**,
**macos-arm64**, and **win-x64**. On any other platform/arch the wrapper prints
build-from-source instructions (clone the repo and
`cargo build --release --manifest-path mcp/actions-json-mcp/Cargo.toml`).

## How it works

The package ships no binary. On first invocation it downloads
`actions-json-<version>-<platform>.tar.gz` from the matching
`extension-v<version>` GitHub release, extracts the binary into a local cache
(`.bin/<version>-<slug>/`), and execs it. Subsequent runs reuse the cached
binary.

`<version>` here is the **binary pin** `bridgeBinaryVersion` in `package.json`,
not the wrapper's own `version`. The two move independently: bumping the
wrapper (e.g. for a dictionary update) never implies a binary release exists.
Only move the pin with `node scripts/pin-npm-bridge-binary.mjs <version>`,
which refuses unless `extension-v<version>` has all four platform tarballs,
`SHA256SUMS.txt` listing each of them, and the signed release manifest.
`scripts/release-binaries.sh` runs it automatically after publishing a stable
release; commit the resulting `package.json` change before the next npm publish.
