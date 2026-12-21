const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { prepareProductionEnv } = require('../scripts/prepare-production-env.cjs');

const base = [
  '# production',
  'NODE_ENV=production',
  'DB_DATABASE=example',
  'DB_USERNAME=app',
  'DB_PASSWORD=mock-password',
  'DB_ROOT_PASSWORD=mock-root',
  'JWT_SECRET=mock-signing-key',
  'PUBLIC_BASE_URL=https://example.org',
  'AGENT_ENCRYPTION_KEY=' + 'a'.repeat(64),
  "OPTIONAL='keep # and $ and = unchanged'",
].join('\n');
const key = 'mock-$KEY#with=specials';
const prepare = (env, apiKey = key) =>
  prepareProductionEnv({ ENV_PRODUCTION: env, YIXIN_API_KEY: apiKey });

test('保留原配置并追加独立密钥，兼容 CRLF 和缺少末尾换行', () => {
  for (const input of [base, base + '\n', base.replaceAll('\n', '\r\n')]) {
    assert.equal(prepare(input), base + "\nYIXIN_API_KEY='" + key + "'\n");
  }
});

test('拦截误覆盖、重复字段、缺失或无效的生产配置', () => {
  for (const input of [
    '',
    key,
    'YIXIN_API_KEY=' + key,
    base + '\nexport YIXIN_API_KEY = old',
    base + '\nDB_PASSWORD=another',
    base.replace('production\nDB_DATABASE', 'test\nDB_DATABASE'),
    base.replace('mock-root', "''"),
    base.replace('mock-signing-key', '  '),
    base.replace('a'.repeat(64), 'short'),
  ]) {
    assert.throws(() => prepare(input));
  }
  for (const name of ['DB_DATABASE', 'DB_PASSWORD', 'JWT_SECRET', 'AGENT_ENCRYPTION_KEY']) {
    assert.throws(() => prepare(base.replace(name + '=', 'OTHER=')), new RegExp(name));
  }
});

test('拒绝空白、夹带配置或误填赋值语句的 Yixin 密钥', () => {
  for (const invalid of ['', ' ', 'YIXIN_API_KEY=mock', 'a\nOTHER=b', "a'b", 'a\\b']) {
    assert.throws(() => prepare(base, invalid), /YIXIN_API_KEY/);
  }
});

test('生成文件权限为 0600，错误时不泄露输入或覆盖文件', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'production-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.env.production');
  function write(input) {
    const result = spawnSync(
      process.execPath,
      [require.resolve('../scripts/prepare-production-env.cjs'), file],
      {
        env: { ENV_PRODUCTION: input, YIXIN_API_KEY: key },
        encoding: 'utf8',
      },
    );
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(key) && !result.stderr.includes('mock-password'));
    return result.status;
  }
  assert.equal(write(base), 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(write(key), 1);
  assert.equal(write(base + '\nEXTRA=1'), 1);
  assert.equal(readFileSync(file, 'utf8'), prepare(base));
});
