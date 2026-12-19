#!/usr/bin/env node
// PostToolUse(Edit|Write|MultiEdit): prettier --write + eslint --fix on the one
// file that changed. Silent on success. If ESLint still reports errors it
// can't fix, exit 2 with a short summary so Claude fixes them next.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative } from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const bin = (/** @type {string} */ name) => join(root, 'node_modules', '.bin', name);

const PRETTIER_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.yaml',
  '.yml',
  '.css',
  '.html',
]);
const ESLINT_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SECRETISH = /(?:^|\/)(?:\.dev\.vars|\.env)|secret/i;

/** @type {{ tool_input?: { file_path?: unknown } }} */
let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}
const filePath = input.tool_input?.file_path;
if (typeof filePath !== 'string' || !existsSync(filePath)) process.exit(0);

const rel = relative(root, filePath);
if (
  rel.startsWith('..') ||
  isAbsolute(rel) ||
  rel.includes('node_modules') ||
  SECRETISH.test(rel)
) {
  process.exit(0);
}
const ext = extname(filePath);

// ESLint autofix first, then Prettier, so the file always ends up as CI's
// `format:check` expects. Lint errors are reported after formatting.
/** @type {string[]} */
let lintErrors = [];
if (ESLINT_EXT.has(ext) && existsSync(bin('eslint'))) {
  const res = spawnSync(
    bin('eslint'),
    ['--fix', '--quiet', '--no-warn-ignored', '--format', 'json', filePath],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status === 1) {
    /** @type {Array<{ messages: Array<{ line?: number, column?: number, message: string, ruleId: string | null }> }>} */
    let results;
    try {
      results = JSON.parse(res.stdout);
    } catch {
      results = [];
    }
    lintErrors = results.flatMap((r) =>
      r.messages.map(
        (m) => `${rel}:${m.line ?? 0}:${m.column ?? 0} ${m.message} [${m.ruleId ?? 'parse'}]`,
      ),
    );
  }
}

if (PRETTIER_EXT.has(ext) && existsSync(bin('prettier'))) {
  spawnSync(bin('prettier'), ['--write', '--log-level=silent', '--ignore-unknown', filePath], {
    cwd: root,
    stdio: 'ignore',
  });
}

if (lintErrors.length > 0) {
  const shown = lintErrors.slice(0, 15);
  if (lintErrors.length > 15) shown.push(`… ${lintErrors.length - 15} more`);
  process.stderr.write(`ESLint errors left after --fix:\n${shown.join('\n')}\n`);
  process.exit(2);
}
