#!/usr/bin/env node
// Stop hook: typecheck only the workspace packages with uncommitted changes
// (plus the packages that depend on them). Silent when clean. On failure the
// first time, exit 2 so Claude keeps going and fixes it; if it still fails
// when Claude stops again, report without blocking to avoid a loop.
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

/** @returns {string[]} */
function changedFiles() {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: root,
      encoding: 'utf8',
    });
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(3).split(' -> ').pop() ?? '');
  } catch {
    return [];
  }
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

const files = changedFiles().filter((f) => /\.(?:m?[jt]sx?|json|jsonc)$/.test(f));
if (files.length === 0) process.exit(0);

const pkgs = workspace();
/** @type {Set<string>} */
const targets = new Set();
let checkRoot = false;
for (const f of files) {
  const [group, name] = f.split('/');
  const dir = `${group}/${name}`;
  if (group && GROUPS.includes(group) && pkgs.has(dir)) targets.add(dir);
  else if (/^(?:tools\/|\.claude\/hooks\/|[^/]+\.[cm]?[jt]s$)/.test(f)) checkRoot = true;
}
// Add dependents (e.g. a change in packages/engine also checks workers/live).
for (const dir of [...targets]) {
  const name = pkgs.get(dir)?.name;
  for (const [other, meta] of pkgs) if (name && meta.deps.includes(name)) targets.add(other);
}

/** @type {string[]} */
const failures = [];
const run = (/** @type {string} */ label, /** @type {string[]} */ args) => {
  const res = spawnSync('pnpm', args, { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) {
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
