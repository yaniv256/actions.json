#!/usr/bin/env node
// Pins the @actions-json/bridge npm wrapper to a published binary release.
//
// The wrapper's own `version` and the binary release it downloads
// (`bridgeBinaryVersion`) are independent. A wrapper version bump must never
// imply a binary release exists. This script is the only supported way to move
// the pin: it refuses unless every platform tarball, SHA256SUMS.txt, and the
// signed release manifest are downloadable from extension-v<version>, and every
// tarball is listed in that release's SHA256SUMS.txt.
//
// Usage: node scripts/pin-npm-bridge-binary.mjs <version> [--check]
//   --check  verify only; do not edit package.json
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgPath = path.join(root, 'adapters/npm-bridge/package.json');
const platform = require(path.join(root, 'adapters/npm-bridge/lib/platform.js'));

const [version, flag] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: pin-npm-bridge-binary.mjs <x.y.z> [--check]');
  process.exit(2);
}

const slugs = [...new Set(Object.values(platform.SUPPORTED))];
const urls = [
  ...slugs.map((s) => platform.downloadUrl(version, s)),
  platform.checksumsUrl(version),
  platform.manifestUrl(version),
  platform.signatureUrl(version),
];
const missing = [];
for (const url of urls) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
  if (res.status !== 200) missing.push(`${res.status} ${url}`);
}
if (missing.length) {
  console.error(`release extension-v${version} is incomplete:\n${missing.join('\n')}`);
  process.exit(1);
}
const sums = await (await fetch(platform.checksumsUrl(version), { redirect: 'follow' })).text();
const unlisted = slugs.map((s) => platform.assetFileName(version, s))
  .filter((f) => !new RegExp(`^[0-9a-f]{64}\\s+\\*?${f.replace(/\./g, '\\.')}$`, 'm').test(sums));
if (unlisted.length) {
  console.error(`SHA256SUMS.txt of extension-v${version} does not list: ${unlisted.join(', ')}`);
  process.exit(1);
}

if (flag === '--check') {
  console.log(`extension-v${version} is a complete binary release`);
} else {
  const text = fs.readFileSync(pkgPath, 'utf8');
  const next = text.replace(/("bridgeBinaryVersion":\s*")[^"]*(")/, `$1${version}$2`);
  if (next === text && !text.includes(`"bridgeBinaryVersion": "${version}"`)) {
    console.error('bridgeBinaryVersion field not found in adapters/npm-bridge/package.json');
    process.exit(1);
  }
  fs.writeFileSync(pkgPath, next);
  console.log(`pinned @actions-json/bridge bridgeBinaryVersion to ${version}`);
}
