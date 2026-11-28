'use strict';

/**
 * 陶瓦（Terracotta）联机客户端封装
 * ----------------------------------------------------------------
 * 让 bot 以「访客」身份加入别人的房间，拿到联机地址后再启动 play.js。
 *
 * 陶瓦是一个开源 P2P 联机工具（Terracotta + EasyTier），本机跑一个二进制后
 * 会在 127.0.0.1:46681 起一个控制面板，对外路由如下：
 *
 *   GET /meta                            版本信息
 *   GET /state                           { index, state, ... } 状态快照
 *   GET /state/guesting?room=邀请码       以访客身份加入房间（200 成功 / 400 邀请码格式错）
 *   GET /state/ide                       房主模式（共享本机存档）
 *   GET /state/scanning                  扫描本地存档
 *   GET /panic                           紧急断开
 *   GET /log                             运行日志（纯文本）
 *
 * state 的取值：
 *   waiting          空闲
 *   guest-connecting 连接房间中
 *   guest-starting   隧道建立中
 *   guest-ok         已加入，此时响应里带 url（形如 10.x.x.x:25565），这就是 MC 地址
 *   exception        异常，响应里带 type
 *
 * 注意：房主本人在 MC 里是「多人游戏 → 陶瓦联机大厅」自动发现的，那是局域网
 * 组播那一套。bot（mineflayer）用不了自动发现，只能显式连 host:port，
 * 所以必须走 guest-ok 里的备用联机地址。
 *
 * 环境变量：
 *   TC_API   控制面板地址，默认 http://terracotta:46682（容器内）
 *
 * 用法（CLI）：
 *   node terracotta.js join U/XXXX-XXXX-XXXX-XXXX
 *   node terracotta.js status
 *   node terracotta.js leave
 */

const DEFAULT_API = process.env.TC_API || 'http://terracotta:46682';

/** 邀请码：U/ 开头 + 4 组 4 位大写字母数字（不是十六进制，可能含 G/H/L/Q 等），例如 U/M42F-6B65-FLQG-95NN */
const ROOM_RE = /^U\/[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}$/i;

/** state → 给人看的中文描述 */
const STATE_TEXT = {
  waiting: '空闲',
  'host-scanning': '扫描本地存档',
  'host-starting': '创建房间中',
  'host-ok': '房间已创建（房主模式）',
  'guest-connecting': '连接房间中',
  'guest-starting': '隧道建立中',
  'guest-ok': '已加入房间',
  exception: '异常',
};

/** exception.type → 中文原因（与陶瓦 UI 的提示保持一致） */
const EXCEPTION_TEXT = {
  0: '加入房间失败：房间已关闭或网络不稳定',
  1: '房间连接断开：房间已关闭或网络不稳定',
  2: '加入房间失败：EasyTier 已崩溃',
  3: '创建房间失败：EasyTier 已崩溃',
  4: '房间已关闭：房主已退出存档',
  5: '协议错误：房主发送了错误的响应数据',
};

// ---------------------------------------------------------------- 基础工具

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 带超时的 GET。陶瓦面板偶发会卡住，不加超时轮询会一直挂着。
 * @returns {Promise<{status:number,json:any,text:string}>}
 */
async function httpGet(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        // /log 这类纯文本接口不是 JSON，忽略
      }
    }
    return { status: res.status, json, text };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`请求陶瓦面板超时（${timeoutMs}ms）：${url}`);
    }
    throw new Error(`连不上陶瓦面板：${url} —— ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析 "10.1.2.3:25565" / "[fd00::1]:25565" 这类地址。
 * @returns {{host:string, port:number}|null}
 */
function parseAddress(url) {
  if (!url || typeof url !== 'string') return null;
  const s = url.trim();
  // [IPv6]:port
  let m = s.match(/^\[([^\]]+)\]:(\d+)$/);
  if (m) return { host: m[1], port: parseInt(m[2], 10) };
  // host:port
  m = s.match(/^([^:\s]+):(\d{1,5})$/);
  if (m) return { host: m[1], port: parseInt(m[2], 10) };
  // 只有主机名，用默认端口
  if (/^[A-Za-z0-9.\-]+$/.test(s)) return { host: s, port: 25565 };
  return null;
}

/** 读当前状态快照 */
async function status(api = DEFAULT_API) {
  const { status: code, json } = await httpGet(`${api}/state`);
  if (code !== 200) throw new Error(`读取陶瓦状态失败：HTTP ${code}`);
  return json || {};
}

/** 断开当前房间（陶瓦面板的紧急断开） */
async function leave(api = DEFAULT_API) {
  const { status: code } = await httpGet(`${api}/panic`);
  return code === 200;
}

// ---------------------------------------------------------------- 加入房间

/**
 * 以访客身份加入房间，阻塞到连上为止。
 *
 * @param {string} room 邀请码，形如 U/XXXX-XXXX-XXXX-XXXX
 * @param {object} [opts]
 * @param {string} [opts.api]         面板地址
 * @param {number} [opts.timeoutMs]   等连上的总超时，默认 120s（大厅打洞慢的时候挺久的）
 * @param {number} [opts.intervalMs]  轮询间隔，默认 700ms
 * @param {function} [opts.onProgress] 状态变化回调 (stateObj) => void，给日志用
 * @returns {Promise<{address:string, host:string, port:number, state:object}>}
 */
async function join(room, opts = {}) {
  const api = opts.api || DEFAULT_API;
  const timeoutMs = opts.timeoutMs ?? 120000;
  const intervalMs = opts.intervalMs ?? 700;
  const onProgress = opts.onProgress || (() => {});

  const code = String(room || '').trim();
  if (!ROOM_RE.test(code)) {
    throw new Error(`邀请码格式不对：「${code}」应为 U/XXXX-XXXX-XXXX-XXXX`);
  }

  // 先记下当前 index，之后 index 变大才代表状态真的变了
  const before = await status(api);
  let lastIndex = typeof before.index === 'number' ? before.index : -1;
  if (before.state !== 'waiting') {
    // 已经有房间在跑，先断干净，避免串房
    await leave(api);
    await sleep(800);
    const fresh = await status(api);
    lastIndex = typeof fresh.index === 'number' ? fresh.index : -1;
  }

  // 发起加入
  const { status: code2, json: joinRes } = await httpGet(
    `${api}/state/guesting?room=${encodeURIComponent(code)}`,
  );
  if (code2 === 400) throw new Error('邀请码格式错误（陶瓦拒绝了请求）');
  if (code2 !== 200) throw new Error(`发起加入房间失败：HTTP ${code2}`);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);

    let st;
    try {
      st = await status(api);
    } catch {
      continue; // 面板短暂无响应不算失败，继续等
    }

    if (typeof st.index === 'number' && st.index <= lastIndex) continue;
    lastIndex = typeof st.index === 'number' ? st.index : lastIndex;
    onProgress(st);

    if (st.state === 'guest-ok') {
      const parsed = parseAddress(st.url);
      if (!parsed) throw new Error(`房间连上了，但地址解析不出来：「${st.url}」`);
      return { address: st.url, host: parsed.host, port: parsed.port, state: st };
    }

    if (st.state === 'exception') {
      const why = EXCEPTION_TEXT[st.type] || `未知异常（type=${st.type}）`;
      throw new Error(why);
    }

    if (st.state === 'waiting') {
      // 中途被弹回空闲，说明连接被取消了
      throw new Error('房间连接已中断（状态回到空闲）');
    }
  }

  throw new Error(
    `等待加入房间超时（${Math.round(timeoutMs / 1000)}s）：` +
      `最后状态 ${STATE_TEXT[lastIndex] || '未知'}`,
  );
}

// ---------------------------------------------------------------- CLI

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  const api = process.env.TC_API || DEFAULT_API;

  try {
    if (cmd === 'join') {
      if (!arg) {
        console.error('用法：node terracotta.js join U/XXXX-XXXX-XXXX-XXXX');
        process.exit(2);
      }
      console.log(`[陶瓦] 加入房间 ${arg}（面板 ${api}）`);
      const r = await join(arg, {
        api,
        onProgress: (st) => {
          const label = STATE_TEXT[st.state] || st.state;
          if (st.state !== 'guest-ok') console.log(`[陶瓦] ${label}…`);
        },
      });
      // 只往 stderr 打过程，stdout 只留结果，方便脚本捕获
      console.error('[陶瓦] 已加入房间');
      console.log(`MC_HOST=${r.host}`);
      console.log(`MC_PORT=${r.port}`);
      return;
    }

    if (cmd === 'status') {
      const st = await status(api);
      console.log(
        `${STATE_TEXT[st.state] || st.state}` +
          (st.url ? `  地址=${st.url}` : '') +
          (st.room ? `  房间=${st.room}` : ''),
      );
      return;
    }

    if (cmd === 'leave') {
      const ok = await leave(api);
      console.log(ok ? '已断开' : '断开的请求没被接受');
      return;
    }

    console.log('用法：');
    console.log('  node terracotta.js join U/XXXX-XXXX-XXXX-XXXX');
    console.log('  node terracotta.js status');
    console.log('  node terracotta.js leave');
  } catch (err) {
    console.error(`[陶瓦] ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  DEFAULT_API,
  ROOM_RE,
  STATE_TEXT,
  EXCEPTION_TEXT,
  parseAddress,
  status,
  leave,
  join,
};
