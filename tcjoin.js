#!/usr/bin/env node
/**
 * 一键接入陶瓦：给邀请码 → 进房间 → 改 mc.env → 重启 bot
 *
 * 用法：
 *   node tcjoin.js U/XXXX-XXXX-XXXX-XXXX
 *   TC_MC_HOST=terracotta node tcjoin.js U/...   # 默认就是 terracotta
 *
 * 为什么要换成 TC_MC_HOST：
 *   陶瓦 /state 返回的 url 是 127.0.0.1:端口（那是陶瓦自己容器内的回环地址），
 *   而 bot 跑在 AstrBot 容器里，得走 docker 网络里的服务名 terracotta。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const tc = require('./terracotta');

const ENV_PATH = path.join(__dirname, 'mc.env');
const HOST_ALIAS = process.env.TC_MC_HOST || 'terracotta';

function readEnv() {
  const txt = fs.readFileSync(ENV_PATH, 'utf8');
  return txt;
}

/** 就地改写 mc.env 里的 MC_HOST / MC_PORT，其余行原样保留 */
function updateEnv(txt, patch) {
  const lines = txt.split('\n');
  const seen = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (m && Object.prototype.hasOwnProperty.call(patch, m[1])) {
      seen.add(m[1]);
      return `${m[1]}=${patch[m[1]]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(patch)) {
    if (!seen.has(k)) out.push(`${k}=${v}`);
  }
  return out.join('\n');
}

function sh(cmdArgs, label) {
  try {
    const out = execFileSync(process.execPath, cmdArgs, {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 60000,
    });
    if (label) console.log(`[${label}] ${out.trim().split('\n').slice(-1)[0] || 'ok'}`);
    return true;
  } catch (e) {
    console.error(`[${label}] 失败：${(e.stdout || e.message || '').toString().trim()}`);
    return false;
  }
}

async function main() {
  const room = (process.argv[2] || '').trim();
  if (!room) {
    console.log('用法：node tcjoin.js U/XXXX-XXXX-XXXX-XXXX');
    process.exit(2);
  }

  console.log(`[陶瓦] 正在加入房间 ${room} …`);
  const r = await tc.join(room, {
    timeoutMs: 150000,
    onProgress: (st) => {
      if (st.state !== 'guest-ok') {
        console.log(`[陶瓦] ${tc.STATE_TEXT[st.state] || st.state}…`);
      }
    },
  });

  console.log(`[陶瓦] ✅ 已连上（面板内地址 ${r.address}）`);
  const host = HOST_ALIAS;
  const port = String(r.port);

  const envTxt = readEnv();
  const patched = updateEnv(envTxt, { MC_HOST: host, MC_PORT: port });
  fs.writeFileSync(ENV_PATH, patched);
  console.log(`[配置] mc.env → MC_HOST=${host} MC_PORT=${port}`);

  console.log('[bot] 正在重启…');
  sh(['launcher.js', 'stop'], 'bot');
  sh(['launcher.js', 'start'], 'bot');
  console.log('[bot] 已拉起，20 秒后看日志确认');
}

main().catch((e) => {
  console.error(`[陶瓦] ${e.message}`);
  process.exit(1);
});
