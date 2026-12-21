const { writeFileSync } = require('node:fs');
const { parseEnv } = require('node:util');

// 只校验部署所需的配置。保留原文，避免重新序列化改变 Compose 对引号、注释和变量的解析。
function prepareProductionEnv({ ENV_PRODUCTION: raw = '', YIXIN_API_KEY: secret = '' }) {
  const base = raw.replace(/\r\n/g, '\n');
  const names = new Set();
  for (const line of base.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (!name || names.has(name)) throw new Error('ENV_PRODUCTION 行格式不正确或变量重复');
    if (name === 'YIXIN_API_KEY') throw new Error('YIXIN_API_KEY 只能在独立 Secret 中配置');
    names.add(name);
  }

  const config = parseEnv(base);
  for (const name of [
    'DB_DATABASE',
    'DB_USERNAME',
    'DB_PASSWORD',
    'DB_ROOT_PASSWORD',
    'JWT_SECRET',
    'PUBLIC_BASE_URL',
    'AGENT_ENCRYPTION_KEY',
  ]) {
    if (!config[name]?.trim()) throw new Error(`ENV_PRODUCTION 缺少必需变量 ${name}`);
  }
  if (config.NODE_ENV !== 'production') throw new Error('NODE_ENV 必须为 production');
  if (!/^[0-9a-f]{64}$/i.test(config.AGENT_ENCRYPTION_KEY)) {
    throw new Error('AGENT_ENCRYPTION_KEY 格式错误');
  }

  // 单引号使 Compose 原样读取 $ 和 #。拒绝多行、引号和误粘贴的 KEY=value。
  const key = secret.trim();
  if (!key || /[^!-~]|['"\\]/.test(key) || key.startsWith('YIXIN_API_KEY=')) {
    throw new Error('YIXIN_API_KEY 缺失或格式错误，请仅填写单行密钥');
  }
  return `${base}${base.endsWith('\n') ? '' : '\n'}YIXIN_API_KEY='${key}'\n`;
}

if (require.main === module) {
  try {
    const content = prepareProductionEnv(process.env);
    writeFileSync(process.argv[2], content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    console.error('生成生产配置失败', error.message);
    process.exitCode = 1;
  }
}

module.exports = { prepareProductionEnv };
