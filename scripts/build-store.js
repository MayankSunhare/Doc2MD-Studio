#!/usr/bin/env node
/*
 * Builds the Microsoft Store package (.appx) for Doc2MD Studio.
 *
 * electron-builder downloads the Windows SDK packaging tools into a cache folder
 * named "win-codesign@<version>". Windows cannot load makeappx.exe's side-by-side
 * DLL manifests from a path containing "@" ("side-by-side configuration is
 * incorrect"), so this script copies the kit to build/windows-kits and points
 * electron-builder at it with ELECTRON_BUILDER_WINDOWS_KITS_PATH.
 *
 * Usage: node scripts/build-store.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOLSET = '1.1.0';
const LOCAL_KIT = path.join(ROOT, 'build', 'windows-kits');
const CACHE = process.env.ELECTRON_BUILDER_CACHE
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron-builder', 'Cache');

function builder(extraEnv = {}) {
  const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  const r = spawnSync(process.execPath, [cli, '--win', 'appx', `-c.toolsets.winCodeSign=${TOOLSET}`], {
    cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...extraEnv },
  });
  return r.status === 0;
}

function findCachedKit() {
  const dir = path.join(CACHE, `win-codesign@${TOOLSET}`);
  if (!fs.existsSync(dir)) return null;
  const kit = fs.readdirSync(dir)
    .filter((n) => n.startsWith('windows-kits-bundle-') && fs.statSync(path.join(dir, n)).isDirectory())
    .map((n) => path.join(dir, n))
    .find((p) => fs.existsSync(path.join(p, 'x64', 'makeappx.exe')));
  return kit || null;
}

function prepareLocalKit() {
  const x64 = path.join(LOCAL_KIT, 'x64');
  if (fs.existsSync(path.join(x64, 'makeappx.exe'))) return x64;

  let cached = findCachedKit();
  if (!cached) {
    console.log('Downloading the Windows packaging tools (first run only)…');
    builder(); // downloads the kit; packing may fail on the "@" path, which is fine here
    cached = findCachedKit();
  }
  if (!cached) throw new Error(`Windows packaging tools not found in ${CACHE}`);

  fs.rmSync(LOCAL_KIT, { recursive: true, force: true });
  fs.cpSync(cached, LOCAL_KIT, { recursive: true });
  // electron-builder also reads default tile images from <kit>/appxAssets
  fs.cpSync(path.join(LOCAL_KIT, 'appxAssets'), path.join(x64, 'appxAssets'), { recursive: true });
  return x64;
}

const kit = prepareLocalKit();
console.log(`Using Windows packaging tools from ${kit}`);
if (!builder({ ELECTRON_BUILDER_WINDOWS_KITS_PATH: kit })) process.exit(1);
console.log('\nStore package written to dist/. Upload the .appx in Partner Center.');
