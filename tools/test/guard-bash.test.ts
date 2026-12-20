import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkCommand } from '../../.claude/hooks/lib/guard-rules.mjs';

const blocked = (cmd: string) => {
  expect(checkCommand(cmd), cmd).not.toBeNull();
};
const allowed = (cmd: string) => {
  expect(checkCommand(cmd), cmd).toBeNull();
};

describe('guard-bash: environment dumps', () => {
  it.each([
    'env',
    'env | grep TFL',
    'env -u HOME',
    '/usr/bin/env',
    'cd x\nenv',
    'ls; printenv',
    'printenv',
    'printenv HOME',
    'export -p',
    'export',
    'declare',
    'declare -px',
    'set',
    'echo hi\nset',
    'cat /proc/self/environ',
    'cat /proc/$$/environ',
    'node -e "console.log(process.env)"',
    'node -p "process[\'env\']"',
    'python3 -c "import os; print(os.environ)"',
    'ls && env',
    'jq -n env',
    "jq -n '$ENV'",
    'pnpm exec env',
    'npx env',
    'docker compose config',
    'docker compose exec ingest env',
    'echo $(env)',
  ])('blocks %s', blocked);
  it.each([
    'env NODE_ENV=test pnpm test',
    'env -i PATH=/usr/bin node x.js',
    'set -euo pipefail',
    'node -e "console.log(process.env.NODE_ENV)"',
    'echo $HOME',
    'echo $GIT_AUTHOR_NAME',
    'rg -n "process.env" src',
    'git grep -n "os.environ" services',
    "jq '.environment' x.json",
    'docker compose config --services',
    'docker compose up -d',
  ])('allows %s', allowed);
});

describe('guard-bash: secret values and files', () => {
  it.each([
    'echo $TFL_APP_KEY',
    'curl "https://api.tfl.gov.uk/Line/Mode/tube?app_key=${TFL_APP_KEY}"',
    'echo $INGEST_TOKEN',
    'echo $NR_PASSWORD',
    'node -e "console.log(process.env.NR_PASSWORD)"',
    'python3 -c "import os; print(os.getenv(\'INGEST_TOKEN\'))"',
    'cat .dev.vars',
    'cat workers/live/.dev.vars',
    'cat workers/live/.dev.vars.staging',
    'cat workers/live/.dev.vars*',
    'head workers/live/.d*',
    'cat services/ingest/.env*',
    'cat .envrc',
    'cat .env-prod',
    'cat ~/.npmrc',
    'cat workers/live/.*',
    'source services/ingest/.env',
    'head -1 .env.production',
    'grep KEY services/ingest/.env',
    'cat config/nr-secret.json',
    'cp .dev.vars /tmp/x',
    'grep -rn TFL_APP_KEY .',
    'grep -R foo workers',
    'grep -n -r foo .',
    'egrep --recursive foo .',
    'rg -uu foo',
    'rg --hidden --no-ignore foo',
    'git grep --no-index foo',
    'find . -name "*.ts" -exec cat {} +',
    'ls workers/live/.dev.vars\ncat workers/live/.dev.vars',
    'ls $(cat workers/live/.dev.vars)',
    'ls `cat .env`',
    'test -f .env && cat .env',
    'git add -f workers/live',
    'git add --force .',
  ])('blocks %s', blocked);
  it.each([
    'cat workers/live/.dev.vars.example',
    'cat services/ingest/env.example',
    'ls -la workers/live/.dev.vars',
    'test -f services/ingest/.env',
    'test -f services/ingest/.env && echo present',
    '[ -f .dev.vars ] && echo yes || echo no',
    'find . -name ".env*"',
    'curl -sS "https://api.tfl.gov.uk/Line/Mode/tube/Status"',
    "jq '.[] | {key: .id}' fixtures/raw/x.json",
    'pnpm -F @hum/live types',
    'grep -n foo src/index.ts',
    'rg -n foo',
    'rg --hidden foo',
    'git grep -n foo',
    'git add -A',
    'git add .claude/hooks/lib/guard-rules.mjs',
    'ls fixtures/raw/*.json',
    "sed -i 's/^description: .*/x/' .claude/skills/tfl-api/SKILL.md",
    'grep -E "^name: .*$" SKILL.md',
  ])('allows %s', allowed);
});

describe('guard-bash: deploys, history, attribution', () => {
  it.each([
    'npx wrangler deploy',
    'npx wrangler@4 deploy',
    'pnpm exec wrangler -c wrangler.jsonc deploy',
    'pnpm exec wrangler deploy --env production',
    'npx wrangler versions deploy',
    'npx wrangler triggers deploy',
    'npx wrangler rollback',
    'npx wrangler secret put TFL_APP_KEY',
    'npx wrangler versions secret put TFL_APP_KEY',
    'npx wrangler preview secret put TFL_APP_KEY --name phase-2',
    'pnpm exec wrangler preview base-config secret bulk',
    'npx wrangler pages deploy dist',
    'npx wrangler pages deploy dist --branch main',
    'npx wrangler pages deploy dist --project-name hum',
    'npx wrangler pages deploy dist --project-name layered --branch main',
    'npx wrangler pages deploy dist --project-name=layered --branch phase-2',
    'cd workers/live && npx wrangler deploy',
    'npx wrangler deploy --name daniel-jieun-wedding',
    // Production only through the pinned commands, with nothing passed on to wrangler.
    'pnpm --filter @hum/live deploy:prod --name daniel-jieun-wedding',
    'pnpm --filter @hum/live deploy:prod -- --config other.jsonc',
    'pnpm --filter @hum/live run deploy:prod --env x',
    'pnpm -r deploy:prod',
    'pnpm --filter @hum/web publish:prod; pnpm --filter @hum/other deploy:prod',
    'cd workers/live && pnpm deploy:prod',
    'npm run deploy:prod --prefix workers/live',
    'pnpm --filter @hum/live deploy:prod > log --name x',
    'pnpm --filter @hum/live deploy:prod $(cat args)',
    // The Cloudflare API: this app's deployments only.
    'curl -X POST "https://api.cloudflare.com/client/v4/accounts/x/pages/projects/layered/deployments" -F a=b',
    'curl -sS -X DELETE https://api.cloudflare.com/client/v4/accounts/x/pages/projects/layered',
    'curl -X PATCH https://api.cloudflare.com/client/v4/accounts/x/pages/projects/hum -d "{}"',
    'curl -X POST https://api.cloudflare.com/client/v4/accounts/x/pages/projects/hum/domains --json "{}"',
    'curl -X PUT https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/queuetips -F m=@x',
    'curl -X DELETE https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/veylo',
    'curl -X PUT https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/hum-live/secrets --json "{}"',
    'git push --force origin main',
    'git push -f',
    'git -C . push --force',
    'git push --force-with-lease origin claude/x',
    'git push origin +main',
    'git push --mirror',
    'git push origin :claude/x',
    'git push origin --delete claude/x',
    'git push origin HEAD:main',
    'git push origin main',
    'git commit -m "feat: x\n\nCo-Authored-By: Someone <a@b.c>"',
    'gh pr create --body "Generated with [Claude Code](https://claude.com/claude-code)"',
  ])('blocks %s', blocked);
  it.each([
    'npx wrangler deploy --dry-run --outdir dist',
    'npx wrangler versions upload --preview-alias phase-2',
    'npx wrangler pages deploy dist --project-name hum --branch phase-2',
    'npx wrangler pages deploy apps/web/dist --project-name hum --branch main',
    'pnpm --filter @hum/live deploy:prod',
    'CLOUDFLARE_API_TOKEN=proxy-injected pnpm --filter @hum/live deploy:prod',
    'pnpm check && pnpm --filter @hum/web publish:prod',
    'pnpm --filter @hum/live deploy:prod > /tmp/deploy.log 2>&1; echo "exit $?"',
    'pnpm --filter @hum/web publish:prod >> web.log',
    'rg -n "deploy:prod" CLAUDE.md',
    'curl -sS https://api.cloudflare.com/client/v4/accounts/x/pages/projects/layered',
    'curl -sS -X GET https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/veylo/settings',
    'curl -X POST https://api.cloudflare.com/client/v4/accounts/x/pages/projects/hum/deployments -F _worker.js=@w.js',
    'npx wrangler secret list',
    'npx wrangler preview --name phase-2',
    'npx wrangler preview secret list --name phase-2',
    'git push -u origin claude/bold-thompson-ve5z90',
    'git commit -m "chore: scaffold monorepo"',
  ])('allows %s', allowed);

  it('scans commit message files for attribution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-'));
    const bad = join(dir, 'bad.txt');
    const good = join(dir, 'good.txt');
    writeFileSync(bad, 'feat: x\n\nCo-Authored-By: Someone <a@b.c>\n');
    writeFileSync(good, 'docs: explain the local vars file\n');
    blocked(`git commit -F ${bad}`);
    blocked(`gh pr create --title x --body-file ${bad}`);
    allowed(`git commit -F ${good}`);
  });
});

describe('guard-bash.mjs process', () => {
  const hook = join(import.meta.dirname, '../../.claude/hooks/guard-bash.mjs');
  const run = (input: string) => spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });

  it('exits 2 with a reason for a blocked command', () => {
    const res = run(JSON.stringify({ tool_input: { command: 'cat .dev.vars' } }));
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('secret file');
  });
  it('exits 0 for an allowed command', () => {
    expect(run(JSON.stringify({ tool_input: { command: 'pnpm test' } })).status).toBe(0);
  });
  it('fails closed on malformed input', () => {
    expect(run('not json').status).toBe(2);
  });
});
