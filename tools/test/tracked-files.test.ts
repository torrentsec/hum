import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Second line of defence behind .gitignore and the guard hook: fail CI if a
// secret-like file is ever tracked (e.g. after `git add -f`).
const SECRET_PATH =
  /(?:^|\/)(?:\.dev\.vars(?!\.example$)\S*|\.env(?!\.example$)\S*|\.npmrc|[^/]*secret[^/]*|[^/]+\.pem|[^/]+\.key|id_(?:rsa|ed25519))$/i;

describe('repository', () => {
  it('tracks no secret-like files', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    expect(files.filter((f) => SECRET_PATH.test(f))).toEqual([]);
  });
});
