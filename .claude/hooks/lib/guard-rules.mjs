// Pure rules for the PreToolUse(Bash) guard (.claude/hooks/guard-bash.mjs).
// Blocks commands that could leak secrets, deploy to production, rewrite or
// bypass remote history, or add AI attribution. Best effort: the Read/Edit deny
// rules in .claude/settings.json and .gitignore are the other two layers.
// Tested by tools/test/guard-bash.test.ts.
import { existsSync, readFileSync, statSync } from 'node:fs';

// Start of a simple command: line start, a separator, a subshell or substitution.
const START = String.raw`(?:^|[;&|(\n\x60]|\$\()\s*`;
// Prefixes that still run the next word as a command.
const PREFIX = String.raw`(?:(?:sudo|exec|command|nohup|time|xargs|npx|pnpm\s+(?:-\S+\s+)*exec|pnpm\s+dlx|docker\s+compose\s+(?:-\S+\s+)*(?:exec|run)\s+(?:-\S+\s+)*\S+)\s+)*`;
// A variable name ending in a secret-ish word ($GIT_AUTHOR_NAME is fine).
const SECRET_NAME = String.raw`[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH)(?![A-Za-z0-9_])`;

/** @type {Array<[RegExp, string]>} */
const RULES = [
  // --- Dumping the environment ---------------------------------------------
  // env/printenv as a command word, unless it is the `env VAR=x cmd` form.
  [
    new RegExp(
      String.raw`${START}${PREFIX}(?:\S*\/)?(?:printenv\b|env\b(?!\s+(?:-\S+\s+)*[A-Za-z_]\w*=\S*\s+\S))`,
    ),
    'prints environment variables',
  ],
  [
    new RegExp(String.raw`${START}(?:export|declare|typeset)\s*(?:$|[;&|>)\n])`),
    'prints variables',
  ],
  [/\bexport\s+-p\b/, 'prints exported variables'],
  [/\bdeclare\s+-[a-zA-Z]*[px]/, 'prints exported variables'],
  [/\btypeset\s+-[a-zA-Z]*x/, 'prints exported variables'],
  [/\bcompgen\s+-[ev]\b/, 'lists variables'],
  [
    new RegExp(String.raw`${START}set\s*(?:$|[;&|>)\n])`),
    'prints every shell variable (bare `set`)',
  ],
  [/\/proc\/[^/\s]+\/environ\b/, 'reads a process environment'],
  [/\bjq\b[^;&|\n]*(?:\$ENV\b|(?<![.\w$])env\b)/, 'prints the environment through jq'],
  [
    /\bdocker\s+compose\b[^;&|\n]*\bconfig\b(?![^;&|\n]*--(?:services|volumes|profiles|images)\b)/,
    'prints resolved env_file values',
  ],
  [/\bprocess\s*\[\s*['"\x60]env['"\x60]/, 'dumps process.env'],
  // --- Touching secret values ---------------------------------------------
  [new RegExp(String.raw`\$\{?${SECRET_NAME}`), 'expands a secret-named variable'],
  [
    new RegExp(String.raw`\bprocess\.env\s*(?:\.|\[\s*['"\x60])${SECRET_NAME}`),
    'reads a secret-named variable',
  ],
  [
    new RegExp(String.raw`\bos\.(?:environ(?:\.get\(|\[)|getenv\()\s*['"]${SECRET_NAME}`),
    'reads a secret-named variable',
  ],
  // --- Reading many files at once (would include gitignored secret files) ---
  [
    /(?<!\bgit\s+)\b[ef]?grep\b[^;&|\n]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*\b|--recursive\b|--dereference-recursive\b)/,
    'greps recursively, which reads gitignored secret files (use `rg` or `git grep`)',
  ],
  [
    /\brg\b[^;&|\n]*(?:\s-[a-zA-Z]*uu|--no-ignore[^;&|\n]*--hidden|--hidden[^;&|\n]*--no-ignore)/,
    'searches ignored hidden files',
  ],
  [/\bgit\s+grep\b[^;&|\n]*--(?:no-index|no-exclude-standard)\b/, 'searches ignored files'],
  [
    /\bfind\b[^;&|\n]*\s-(?:exec|execdir|ok|okdir)\b/,
    'runs a command on every found file (use `rg`)',
  ],
  // --- Production deploys, secret management, pushes: see checkWrangler/checkGitPush
  // --- Staging ignored files ----------------------------------------------
  [
    /\bgit\s+add\b[^;&|\n]*\s(?:--force\b|-[a-zA-Z]*f[a-zA-Z]*\b)/,
    'force-adds ignored files (could stage a secret file)',
  ],
  // --- Attribution -------------------------------------------------------
  [/co-authored-by:/i, 'adds an AI co-author trailer (attribution is off in this repo)'],
  [
    /generated with \[?claude/i,
    'adds a "Generated with Claude" line (attribution is off in this repo)',
  ],
];

// Dumps that are fine inside a search: `rg "process.env" src`.
const SEARCH_CMD = /^\s*(?:rg|grep|git\s+grep)\b/;
/** @type {Array<[RegExp, string]>} */
const DUMPS = [
  [/\bprocess\.env\b(?!\s*\.\s*\w|\s*\[)/, 'dumps process.env'],
  [/\bos\.environ\b(?!\s*(?:\[|\.get\b))/, 'dumps os.environ'],
];

// Secret files and globs that could expand to one. Each token is checked so that
// `.dev.vars.example` / `.env.example` stay readable.
const SECRET_TOKEN =
  /(?:^|[\s'"=:/(<\x60])(\.dev\.v[\w.*?[\]-]*|\.env(?:rc|[.-][\w.*?-]*|[*?][\w.*?-]*)?(?!\w)|\.npmrc|\.\*(?=$|[\s;&|)'"])|\.[\w-][\w.-]*[*?][\w.*?-]*|[\w.*-]*secret[\w.*-]*\.(?:json|ya?ml|toml|txt|env|ini|conf)|[\w.-]+\.pem|id_(?:rsa|ed25519)\b)/gi;
const EXAMPLE = /\.example$/i;
// Listing or existence checks on a secret path are fine, also with `&& echo …`.
// Never with a newline, backticks or $( ): those could hide a second command.
const EXISTENCE_ONLY =
  /^\s*(?:ls|stat|test\s+-[efs]|\[\s+-[efs]|find\b)[^;&|<>\n\x60$]*(?:\s(?:&&|\|\|)\s*echo\s[\w\s'".:-]*)*$/;

/** @param {string} command */
function touchesSecretFile(command) {
  for (const m of command.matchAll(SECRET_TOKEN)) {
    const token = m[1] ?? '';
    if (!EXAMPLE.test(token)) return true;
  }
  return false;
}

/**
 * Wrangler subcommands are found after skipping flags and `wrangler@version`.
 * @param {string} command
 * @returns {string | null}
 */
function checkWrangler(command) {
  for (const m of command.matchAll(/\bwrangler(?:@[\w.^~-]+)?\b([^;&|\n]*)/g)) {
    const tokens = (m[1] ?? '').trim().split(/\s+/).filter(Boolean);
    const flags = tokens.filter((t) => t.startsWith('-'));
    // Drop flags and the values of flags that take one.
    const pos = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i] ?? '';
      if (t.startsWith('-')) {
        if (/^(?:-c|--config|-e|--env|--cwd|--name|--branch|--outdir)$/.test(t)) i++;
        continue;
      }
      pos.push(t);
    }
    const [a, b] = pos;
    const dry = flags.includes('--dry-run');
    if (a === 'deploy' && !dry)
      return 'deploys to production (only `wrangler deploy --dry-run` is allowed)';
    if ((a === 'versions' || a === 'triggers') && b === 'deploy') return 'promotes to production';
    if (a === 'rollback') return 'changes production';
    if (a === 'delete') return 'deletes a deployed Worker';
    const s = pos.indexOf('secret');
    if (s >= 0 && /^(?:put|bulk|delete)$/.test(pos[s + 1] ?? '')) {
      return 'writes a Worker secret (Daniel sets secrets, not Claude)';
    }
    if (a === 'pages' && b === 'deploy') {
      const bi = tokens.findIndex((t) => t === '--branch' || t.startsWith('--branch='));
      const branch =
        bi < 0 ? '' : tokens[bi]?.includes('=') ? tokens[bi]?.split('=')[1] : tokens[bi + 1];
      if (!branch || /^(?:main|production)$/.test(branch)) {
        return 'deploys Pages to production (pass --branch <preview-branch>)';
      }
    }
  }
  return null;
}

/**
 * `git [-C dir] [-c k=v] push …`: no force, mirror, deletes, or pushes to main.
 * @param {string} command
 * @returns {string | null}
 */
function checkGitPush(command) {
  for (const m of command.matchAll(/\bgit((?:\s+-[Cc]\s+\S+|\s+--\S+)*)\s+push\b([^;&|\n]*)/g)) {
    const tokens = (m[2] ?? '').trim().split(/\s+/).filter(Boolean);
    for (const t of tokens) {
      if (/^--(?:force|force-with-lease|force-if-includes|mirror|delete|prune)\b/.test(t)) {
        return 'force-pushes, mirrors or deletes remote refs';
      }
      if (/^-[a-zA-Z]*[fd][a-zA-Z]*$/.test(t)) return 'force-pushes or deletes remote refs';
      if (t.startsWith('+') || t.startsWith(':')) return 'force-pushes or deletes remote refs';
      if (!t.startsWith('-') && /(?:^|:)(?:refs\/heads\/)?(?:main|master)$/.test(t)) {
        return 'pushes to main (Daniel merges PRs)';
      }
    }
  }
  return null;
}

/**
 * Commit and PR messages passed as files are scanned for attribution lines.
 * @param {string} command
 * @returns {string | null}
 */
function checkMessageFiles(command) {
  const re = /(?:\s-F\s*|\s--file[= ]|\s--body-file[= ])\s*(['"]?)([^\s'";&|]+)\1/g;
  for (const m of command.matchAll(re)) {
    const path = m[2] ?? '';
    if (path === '-' || !existsSync(path) || statSync(path).size > 256 * 1024) continue;
    const text = readFileSync(path, 'utf8');
    if (/co-authored-by:/i.test(text) || /generated with \[?claude/i.test(text)) {
      return 'uses a message file with an AI attribution line (attribution is off in this repo)';
    }
  }
  return null;
}

/**
 * @param {string} command
 * @returns {string | null} reason the command is blocked, or null to allow it
 */
export function checkCommand(command) {
  for (const [re, reason] of RULES) {
    if (re.test(command)) return reason;
  }
  if (!SEARCH_CMD.test(command)) {
    for (const [re, reason] of DUMPS) {
      if (re.test(command)) return reason;
    }
  }
  const other = checkWrangler(command) ?? checkGitPush(command) ?? checkMessageFiles(command);
  if (other) return other;
  if (touchesSecretFile(command) && !EXISTENCE_ONLY.test(command)) {
    return 'touches a secret file or a dotfile glob (.dev.vars*, .env*, *secret*, keys)';
  }
  return null;
}
