#!/usr/bin/env node
/**
 * Build the release archives exactly as CI does (.github/workflows/release.yml and ci.yml):
 *
 *   node scripts/package-release.mjs [--out dist/release] [--skip-client-build]
 *
 * Produces in --out:
 *   manifold-<version>.tar.gz   (Linux, macOS)
 *   manifold-<version>.zip      (Windows)
 *   SHA256SUMS                  (sha256sum format: "<hash>  <file>")
 * Each archive holds one folder, manifold-<version>/, that needs only Node.js 20.19+ to run:
 *   server/ (with production node_modules), client/dist/, bin/, service/, manifold.env.example,
 *   INSTALL.txt, LICENSE, CHANGELOG.md, VERSION.
 *
 * Requirements: Node.js, npm (production dependencies are installed with `npm ci --omit=dev` from
 * server/package-lock.json), GNU tar and zip (both on Linux CI runners). The client is built with
 * `npm run build` in client/ unless --skip-client-build (then client/dist must exist).
 * The production dependency tree has no install scripts and no native addons (checked below:
 * the build fails if a .node binary or a binding.gyp appears), so one archive serves every OS and CPU.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const OUT = path.resolve(opt('--out', path.join(ROOT, 'dist', 'release')));
const SKIP_CLIENT = args.includes('--skip-client-build');

const log = (m) => console.log(`[package] ${m}`);
const fail = (m) => {
  console.error(`[package] ERROR: ${m}`);
  process.exit(1);
};
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, npm_config_update_notifier: 'false' } });
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// ---- version: every package.json must agree ----------------------------------------------------
const version = readJson(path.join(ROOT, 'package.json')).version;
for (const p of ['server', 'client', 'mcp']) {
  const v = readJson(path.join(ROOT, p, 'package.json')).version;
  if (v !== version) fail(`${p}/package.json is ${v}, package.json is ${version}: bump them together (docs/RELEASING.md)`);
}
const composeTag = /image:\s*ghcr\.io\/[^/]+\/manifold:(\S+)/.exec(fs.readFileSync(path.join(ROOT, 'service', 'docker', 'compose.yml'), 'utf8'));
if (!composeTag || composeTag[1] !== version) fail(`service/docker/compose.yml pins image tag ${composeTag?.[1]}, expected ${version}`);
const name = `manifold-${version}`;
log(`Manifold ${version} -> ${OUT}`);

// ---- client ------------------------------------------------------------------------------------
if (!SKIP_CLIENT) {
  if (!fs.existsSync(path.join(ROOT, 'client', 'node_modules'))) run('npm', ['ci', '--no-audit', '--no-fund'], path.join(ROOT, 'client'));
  run('npm', ['run', 'build'], path.join(ROOT, 'client'));
}
if (!fs.existsSync(path.join(ROOT, 'client', 'dist', 'index.html'))) fail('client/dist/index.html is missing: build the client (or drop --skip-client-build)');

// ---- staging folder ------------------------------------------------------------------------------
fs.mkdirSync(OUT, { recursive: true });
const stage = path.join(OUT, name);
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage);

const copy = (from, to, filter) => fs.cpSync(path.join(ROOT, from), path.join(stage, to ?? from), { recursive: true, filter, dereference: false });

// server: runtime code only (no tests, no data, no local .env, no lint config).
const serverKeep = new Set(['index.js', 'package.json', 'package-lock.json', 'routes', 'services', 'drivers', 'tools']);
fs.mkdirSync(path.join(stage, 'server'));
for (const entry of fs.readdirSync(path.join(ROOT, 'server'))) {
  if (!serverKeep.has(entry)) continue;
  copy(`server/${entry}`, undefined, (src) => !src.includes(`${path.sep}node_modules`));
}
// tools/simulators.js runs the test doubles from server/test/support, which the release leaves out.
fs.rmSync(path.join(stage, 'server', 'tools', 'simulators.js'), { force: true });

log('installing production dependencies (npm ci --omit=dev)');
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], path.join(stage, 'server'));

// No native code: one archive must run on every OS and CPU.
const natives = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.node') || e.name === 'binding.gyp') natives.push(path.relative(stage, p));
  }
})(path.join(stage, 'server', 'node_modules'));
if (natives.length) fail(`native code in the production dependencies (the archive would be tied to one OS/CPU): ${natives.join(', ')}`);

copy('client/dist');
copy('bin');
copy('service', undefined, (src) => path.basename(src) !== '.env'); // never a local .env with a real token
copy('manifold.env.example');
copy('LICENSE');
copy('CHANGELOG.md');
fs.copyFileSync(path.join(ROOT, 'service', 'INSTALL.txt'), path.join(stage, 'INSTALL.txt'));
fs.writeFileSync(path.join(stage, 'VERSION'), `${version}\n`);

// Line endings: Windows scripts CRLF, everything else as in the repository (LF).
(function crlf(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) crlf(p);
    else if (/\.(cmd|ps1)$/i.test(e.name)) fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/\r?\n/g, '\r\n'));
  }
})(stage);
for (const exe of ['bin/manifold', 'service/linux/install.sh', 'service/macos/install.sh']) fs.chmodSync(path.join(stage, exe), 0o755);

// ---- archives ------------------------------------------------------------------------------------
const tarFile = `${name}.tar.gz`;
const zipFile = `${name}.zip`;
for (const f of [tarFile, zipFile, 'SHA256SUMS']) fs.rmSync(path.join(OUT, f), { force: true });
// Reproducible-ish: sorted names, root owner, one timestamp (the commit time when SOURCE_DATE_EPOCH is set).
const mtime = process.env.SOURCE_DATE_EPOCH ? `@${process.env.SOURCE_DATE_EPOCH}` : new Date().toISOString();
run('tar', ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', `--mtime=${mtime}`, '-czf', tarFile, name], OUT);
run('zip', ['-q', '-r', '-X', zipFile, name], OUT);

const sums = [tarFile, zipFile].map((f) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, f))).digest('hex')}  ${f}`);
fs.writeFileSync(path.join(OUT, 'SHA256SUMS'), `${sums.join('\n')}\n`);

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const du = (dir) => {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? du(p) : fs.lstatSync(p).size;
  }
  return total;
};
log(`unpacked ${mb(du(stage))} (server/node_modules ${mb(du(path.join(stage, 'server', 'node_modules')))}, client/dist ${mb(du(path.join(stage, 'client', 'dist')))})`);
for (const f of [tarFile, zipFile]) log(`${f}  ${mb(fs.statSync(path.join(OUT, f)).size)}`);
log(`SHA256SUMS:\n${sums.join('\n')}`);
fs.rmSync(stage, { recursive: true, force: true });
