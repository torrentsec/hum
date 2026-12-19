#!/usr/bin/env node
// Stop hook: typecheck the workspace packages changed on this branch
// (uncommitted, or committed since origin/main) and their dependents. Silent
// when clean. On failure the first time, exit 2 so Claude keeps going and fixes
// it; if it still fails when Claude stops again, report without blocking.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const GROUPS = ['apps', 'workers', 'services', 'packages'];

/** @type {{ stop_hook_active?: boolean }} */
let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  // no input is fine
}
if (!existsSync(join(root, 'node_modules'))) process.exit(0);

/** @param {string[]} args */
function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

/**
 * Uncommitted files plus everything committed on this branch since it left
 * origin/main, so work that was committed per CLAUDE.md is still checked.
 * @returns {string[]}
 */
function changedFiles() {
  const status = git(['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).split(' -> ').pop() ?? '');
  const base = git(['merge-base', 'HEAD', 'origin/main']).trim();
  const branch = base ? git(['diff', '--name-only', `${base}...HEAD`]).split('\n') : [];
  return [...new Set([...status, ...branch].filter(Boolean))];
}

/** Map of workspace dir -> { name, deps } */
function workspace() {
  /** @type {Map<string, { name: string, deps: string[] }>} */
  const pkgs = new Map();
  for (const group of GROUPS) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir)) {
      const pj = join(groupDir, entry, 'package.json');
      if (!existsSync(pj)) continue;
      /** @type {{ name: string, dependencies?: Record<string,string>, devDependencies?: Record<string,string> }} */
      const p = JSON.parse(readFileSync(pj, 'utf8'));
      const deps = Object.keys({ ...p.dependencies, ...p.devDependencies });
      pkgs.set(`${group}/${entry}`, { name: p.name, deps });
    }
  }
  return pkgs;
}

const files = changedFiles().filter((f) => /\.(?:m?[jt]sx?|json|jsonc|ya?ml)$/.test(f));
if (files.length === 0) process.exit(0);

const pkgs = workspace();
/** @type {Set<string>} */
const targets = new Set();
let checkRoot = false;
// Shared config changes can break any package: check everything.
const ROOT_CONFIG = /^(?:tsconfig\.base\.json|tsconfig\.json|package\.json|pnpm-workspace\.yaml)$/;
for (const f of files) {
  const [group, name] = f.split('/');
  const dir = `${group}/${name}`;
  if (ROOT_CONFIG.test(f)) {
    checkRoot = true;
    for (const d of pkgs.keys()) targets.add(d);
  } else if (group && GROUPS.includes(group) && pkgs.has(dir)) targets.add(dir);
  else if (/^(?:tools\/|\.claude\/hooks\/|[^/]+\.[cm]?[jt]s$)/.test(f)) checkRoot = true;
}
// Add dependents transitively (packages/engine -> workers/live -> ...).
for (let grew = true; grew;) {
  grew = false;
  for (const dir of [...targets]) {
    const name = pkgs.get(dir)?.name;
    for (const [other, meta] of pkgs) {
      if (name && !targets.has(other) && meta.deps.includes(name)) {
        targets.add(other);
        grew = true;
      }
    }
  }
}

/** @type {string[]} */
const failures = [];
const run = (/** @type {string} */ label, /** @type {string[]} */ args) => {
  const res = spawnSync('pnpm', args, { cwd: root, encoding: 'utf8' });
  if (res.error) {
    failures.push(`── ${label} ──\ncould not run pnpm: ${res.error.message}`);
  } else if (res.status !== 0) {
    const out = `${res.stdout}${res.stderr}`.trim().split('\n').slice(0, 40).join('\n');
    failures.push(`── ${label} ──\n${out}`);
  }
};
if (checkRoot) run('root (tools, hooks, configs)', ['-s', 'exec', 'tsc', '-p', 'tsconfig.json']);
for (const dir of targets) run(dir, ['-s', '--filter', `./${dir}`, 'typecheck']);

if (failures.length > 0) {
  process.stderr.write(`Typecheck failed:\n${failures.join('\n')}\n`);
  process.exit(input.stop_hook_active ? 1 : 2);
}
