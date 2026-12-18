'use strict';

/**
 * Endless 短信接码订单服务
 * - 管理员创建订单链接（/admin）
 * - 买家打开链接取号、收码、释放/拉黑（/o/:id）
 * - 上游 API 密钥只保存在服务端，绝不下发给浏览器
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'orders.json');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.warn('[config] 读取 config.json 失败，将使用环境变量:', e.message);
  }
  return {
    port: Number(process.env.PORT || cfg.port || 3000),
    apiBase: (process.env.API_BASE || cfg.apiBase || 'https://www.sms-endless.com').replace(/\/+$/, ''),
    apiKey: process.env.API_KEY || cfg.apiKey || '',
    adminPassword: process.env.ADMIN_PASSWORD || cfg.adminPassword || 'admin123',
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || cfg.publicBaseUrl || '').replace(/\/+$/, ''),
  };
}

const config = loadConfig();
if (!config.apiKey) {
  console.error('缺少 API Key，请在 config.json 的 apiKey 中填写，或设置环境变量 API_KEY');
  process.exit(1);
}

/* ------------------------------ 数据存储 ------------------------------ */

let orders = [];

function loadOrders() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      orders = Array.isArray(parsed.orders) ? parsed.orders : [];
    }
  } catch (e) {
    console.error('[data] 读取订单数据失败:', e.message);
    orders = [];
  }
}

let saveTimer = null;
function saveOrders() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ orders }, null, 2), 'utf8');
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.error('[data] 保存订单数据失败:', e.message);
    }
  }, 30);
}

function saveOrdersNow() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ orders }, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[data] 保存订单数据失败:', e.message);
  }
}

loadOrders();

/* ------------------------------ 工具函数 ------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function timingSafeEqualText(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function getBaseUrl(req) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function isExpired(order) {
  return !!(order.expiresAt && Date.now() > order.expiresAt);
}

function remainingUses(order) {
  return Math.max(0, (order.totalUses || 0) - (order.usedUses || 0));
}

// 同一订单的取号/释放操作串行化，避免并发重复取号
const orderLocks = new Set();
async function withOrderLock(orderId, fn) {
  if (orderLocks.has(orderId)) {
    const err = new Error('操作进行中，请稍后再试');
    err.statusCode = 429;
    throw err;
  }
  orderLocks.add(orderId);
  try {
    return await fn();
  } finally {
    orderLocks.delete(orderId);
  }
}

/* ------------------------------ 上游 API ------------------------------ */

async function upstream(method, pathname, { query = {}, body = null } = {}) {
  const url = new URL(config.apiBase + pathname);
  url.searchParams.set('apiKey', config.apiKey);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  try {
    const resp = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return { ok: false, code: resp.status, msg: `上游返回异常 (HTTP ${resp.status})`, data: null };
    }
    const ok = Number(json.code) === 200;
    return {
      ok,
      code: json.code !== undefined ? json.code : resp.status,
      msg: json.msg || (ok ? '成功' : `请求失败 (${resp.status})`),
      data: json.data !== undefined ? json.data : null,
    };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? '上游接口超时，请稍后重试' : `上游接口请求失败: ${e.message}`;
    return { ok: false, code: 0, msg, data: null };
  }
}

/* ------------------------------ 订单视图 ------------------------------ */

function publicRecord(r) {
  return {
    phone: r.phone,
    status: r.status, // waiting | received | released | blacked
    code: r.code || '',
    content: r.content || '',
    receiveTime: r.receiveTime || '',
    acquiredAt: r.acquiredAt || null,
    releasedAt: r.releasedAt || null,
    autoReleaseTime: r.autoReleaseTime || null,
    price: r.price === undefined ? null : r.price,
    operator: r.operator || '',
    origin: r.origin || '',
  };
}

function publicOrder(order) {
  const expired = isExpired(order);
  const waiting = (order.records || []).find((r) => r.status === 'waiting') || null;
  return {
    id: order.id,
    projectCode: order.projectCode,
    projectName: order.projectName,
    note: order.note || '',
    totalUses: order.totalUses,
    usedUses: order.usedUses,
    remainingUses: expired ? 0 : remainingUses(order),
    status: order.status,
    expired,
    expiresAt: order.expiresAt || null,
    createdAt: order.createdAt,
    operator: order.operator || '',
    origin: order.origin || '',
    waiting: waiting ? publicRecord(waiting) : null,
    records: (order.records || []).map(publicRecord),
  };
}

function adminOrder(order, req) {
  return {
    ...publicOrder(order),
    link: `${getBaseUrl(req)}/o/${order.id}`,
    lastActionAt: order.lastActionAt || null,
  };
}

function findOrder(id) {
  return orders.find((o) => o.id === id);
}

/* ------------------------------ 管理员接口 ------------------------------ */

function requireAdmin(req, res) {
  const token = req.headers['x-admin-token'];
  if (!token || !timingSafeEqualText(token, config.adminPassword)) {
    sendJson(res, 401, { ok: false, msg: '管理员密码错误或未登录' });
    return false;
  }
  return true;
}

const PROJECT_CACHE_TTL = 60 * 1000;
const projectCache = new Map();

async function handleAdminProjects(req, res, url) {
  const name = (url.searchParams.get('name') || '').trim();
  const pageIndex = Math.max(1, parseInt(url.searchParams.get('pageIndex') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get('pageSize') || '30', 10) || 30));
  const cacheKey = `${name}|${pageIndex}|${pageSize}`;
  const cached = projectCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PROJECT_CACHE_TTL) {
    return sendJson(res, 200, { ok: true, ...cached.value, cached: true });
  }
  const r = await upstream('GET', '/api/v1/project', { query: { pageIndex, pageSize, name } });
  if (!r.ok) return sendJson(res, 200, { ok: false, msg: r.msg });
  const data = r.data || {};
  const list = (Array.isArray(data.list) ? data.list : []).map((p) => ({
    code: p.code,
    name: p.name,
    price: p.price,
    type: p.type,
    status: p.status,
    isVoice: p.isVoice,
    smsNumber: p.smsNumber,
    phoneUsageNumber: p.phoneUsageNumber,
  }));
  const value = { count: data.count || list.length, pageIndex: data.pageIndex || pageIndex, pageSize: data.pageSize || pageSize, list };
  projectCache.set(cacheKey, { at: Date.now(), value });
  if (projectCache.size > 200) projectCache.clear();
  sendJson(res, 200, { ok: true, ...value });
}

async function handleAdminOrders(req, res, url, pathname) {
  if (req.method === 'GET' && pathname === '/api/admin/orders') {
    const list = orders
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((o) => adminOrder(o, req));
    return sendJson(res, 200, { ok: true, list });
  }

  if (req.method === 'POST' && pathname === '/api/admin/orders') {
    const body = await readJsonBody(req);
    const projectCode = String(body.projectCode || '').trim();
    const projectName = String(body.projectName || '').trim();
    const totalUses = Math.min(100, Math.max(1, parseInt(body.totalUses, 10) || 1));
    const expiresInHours = Math.min(24 * 90, Math.max(0, Number(body.expiresInHours) || 0));
    const operator = ['', 'yd', 'lt', 'dx', 'gd'].includes(body.operator) ? body.operator : '';
    const origin = /^[a-z]{1,20}$/.test(String(body.origin || '')) ? String(body.origin) : '';
    const note = String(body.note || '').trim().slice(0, 200);

    if (!projectCode || !projectName) {
      return sendJson(res, 400, { ok: false, msg: '请先选择项目' });
    }

    const order = {
      id: crypto.randomBytes(9).toString('base64url'),
      projectCode,
      projectName,
      note,
      totalUses,
      usedUses: 0,
      operator,
      origin,
      status: 'active',
      createdAt: Date.now(),
      expiresAt: expiresInHours > 0 ? Date.now() + expiresInHours * 3600 * 1000 : null,
      records: [],
    };
    orders.push(order);
    saveOrdersNow();
    return sendJson(res, 200, { ok: true, order: adminOrder(order, req) });
  }

  const m = pathname.match(/^\/api\/admin\/orders\/([A-Za-z0-9_-]+)$/);
  if (!m) return sendJson(res, 404, { ok: false, msg: '接口不存在' });
  const order = findOrder(m[1]);
  if (!order) return sendJson(res, 404, { ok: false, msg: '订单不存在' });

  if (req.method === 'GET') {
    return sendJson(res, 200, { ok: true, order: adminOrder(order, req) });
  }

  if (req.method === 'PATCH') {
    const body = await readJsonBody(req);
    if (body.status === 'active' || body.status === 'disabled') {
      order.status = body.status;
    }
    if (body.totalUses !== undefined) {
      const n = parseInt(body.totalUses, 10);
      if (Number.isFinite(n) && n >= order.usedUses && n <= 100) order.totalUses = n;
    }
    if (body.note !== undefined) order.note = String(body.note || '').trim().slice(0, 200);
    saveOrdersNow();
    return sendJson(res, 200, { ok: true, order: adminOrder(order, req) });
  }

  if (req.method === 'DELETE') {
    orders = orders.filter((o) => o.id !== order.id);
    saveOrdersNow();
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 405, { ok: false, msg: '不支持的请求方法' });
}

/* ------------------------------ 买家接口 ------------------------------ */

async function handleOrderApi(req, res, url, pathname) {
  // GET /api/order/:id
  let m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)$/);
  if (m && req.method === 'GET') {
    const order = findOrder(m[1]);
    if (!order) return sendJson(res, 404, { ok: false, msg: '订单不存在或链接已失效' });
    return sendJson(res, 200, { ok: true, order: publicOrder(order) });
  }

  // POST /api/order/:id/phone
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/phone$/);
  if (m && req.method === 'POST') {
    const order = findOrder(m[1]);
    if (!order) return sendJson(res, 404, { ok: false, msg: '订单不存在或链接已失效' });
    if (order.status !== 'active') return sendJson(res, 400, { ok: false, msg: '订单已停用，请联系卖家' });
    if (isExpired(order)) return sendJson(res, 400, { ok: false, msg: '订单已过期，请联系卖家' });
    if (remainingUses(order) <= 0) return sendJson(res, 400, { ok: false, msg: '可用次数已用完，请联系卖家' });

    try {
      await withOrderLock(order.id, async () => {
        // 双重检查，防止并发
        if (order.status !== 'active' || isExpired(order)) throw Object.assign(new Error('订单已失效'), { statusCode: 400 });
        const waiting = (order.records || []).find((r) => r.status === 'waiting');
        if (waiting) {
          const err = new Error('当前已有正在接收验证码的号码');
          err.statusCode = 409;
          err.extra = { order: publicOrder(order) };
          throw err;
        }
        if (remainingUses(order) <= 0) {
          throw Object.assign(new Error('可用次数已用完，请联系卖家'), { statusCode: 400 });
        }

        const query = { projectCode: order.projectCode, count: 1 };
        if (order.operator) query.operator = order.operator;
        if (order.origin) query.origin = order.origin;
        const r = await upstream('GET', '/api/v1/phone/search', { query });
        if (!r.ok) {
          throw Object.assign(new Error(r.msg || '获取手机号失败'), { statusCode: 502 });
        }
        const list = Array.isArray(r.data) ? r.data : r.data && r.data.number ? [r.data] : [];
        const item = list.find((x) => x && x.number);
        if (!item) {
          throw Object.assign(new Error('暂无可用号码，请稍后再试'), { statusCode: 502 });
        }

        order.usedUses = (order.usedUses || 0) + 1;
        order.records = order.records || [];
        order.records.push({
          phone: String(item.number),
          status: 'waiting',
          code: '',
          content: '',
          receiveTime: '',
          acquiredAt: Date.now(),
          releasedAt: null,
          autoReleaseTime: item.autoReleaseTime || null,
          price: item.price === undefined ? null : item.price,
          operator: item.operator || '',
          origin: item.origin || '',
        });
        order.lastActionAt = Date.now();
        saveOrdersNow();
        sendJson(res, 200, { ok: true, order: publicOrder(order) });
      });
    } catch (e) {
      const payload = { ok: false, msg: e.message || '获取手机号失败' };
      if (e.extra && e.extra.order) payload.order = e.extra.order;
      sendJson(res, e.statusCode || 500, payload);
    }
    return;
  }

  // GET /api/order/:id/code?phone=xxx
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/code$/);
  if (m && req.method === 'GET') {
    const order = findOrder(m[1]);
    if (!order) return sendJson(res, 404, { ok: false, msg: '订单不存在或链接已失效' });
    if (order.status !== 'active') return sendJson(res, 400, { ok: false, msg: '订单已停用，请联系卖家' });
    const phone = String(url.searchParams.get('phone') || '').trim();
    const record = (order.records || []).find((r) => r.phone === phone);
    if (!record) return sendJson(res, 404, { ok: false, msg: '号码不属于该订单' });
    if (record.status === 'received') {
      return sendJson(res, 200, { ok: true, found: true, record: publicRecord(record), order: publicOrder(order) });
    }
    if (record.status !== 'waiting') {
      return sendJson(res, 200, { ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
    }
    const r = await upstream('POST', '/api/v1/phone/code', {
      body: { Numbers: [phone], projectCode: order.projectCode },
    });
    if (!r.ok) {
      // 未收到验证码时上游可能返回非 200 的业务提示，不当作致命错误
      return sendJson(res, 200, { ok: true, found: false, upstreamMsg: r.msg, record: publicRecord(record), order: publicOrder(order) });
    }
    const list = Array.isArray(r.data) ? r.data : r.data && (r.data.code || r.data.phoneNumber) ? [r.data] : [];
    const hit = list.find((x) => x && String(x.phoneNumber || '') === phone && String(x.code || '').trim()) ||
      list.find((x) => x && String(x.code || '').trim());
    if (hit) {
      record.code = String(hit.code || '').trim();
      record.content = String(hit.content || '');
      record.receiveTime = hit.receiveTime || '';
      record.status = 'received';
      record.releasedAt = Date.now();
      order.lastActionAt = Date.now();
      saveOrdersNow();
      return sendJson(res, 200, { ok: true, found: true, record: publicRecord(record), order: publicOrder(order) });
    }
    sendJson(res, 200, { ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
    return;
  }

  // POST /api/order/:id/release | /black
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/(release|black)$/);
  if (m && req.method === 'POST') {
    const order = findOrder(m[1]);
    if (!order) return sendJson(res, 404, { ok: false, msg: '订单不存在或链接已失效' });
    const action = m[2];
    const body = await readJsonBody(req);
    const phone = String(body.phone || '').trim();
    const record = (order.records || []).find((r) => r.phone === phone);
    if (!record) return sendJson(res, 404, { ok: false, msg: '号码不属于该订单' });
    if (record.status !== 'waiting') {
      return sendJson(res, 200, { ok: true, order: publicOrder(order), msg: '该号码已处理，无需重复操作' });
    }
    const r = await upstream('POST', action === 'release' ? '/api/v1/phone/release' : '/api/v1/phone/black', {
      body: { numbers: [phone], projectCode: order.projectCode },
    });
    if (!r.ok) {
      const alreadyReleased = action === 'release' && /已经.*释放|已释放/.test(r.msg || '');
      if (!alreadyReleased) {
        return sendJson(res, 200, { ok: false, msg: r.msg || (action === 'release' ? '释放失败' : '拉黑失败'), order: publicOrder(order) });
      }
    }
    record.status = action === 'release' ? 'released' : 'blacked';
    record.releasedAt = Date.now();
    order.lastActionAt = Date.now();
    saveOrdersNow();
    sendJson(res, 200, { ok: true, order: publicOrder(order), msg: action === 'release' ? '号码已释放' : '号码已拉黑' });
    return;
  }

  sendJson(res, 404, { ok: false, msg: '接口不存在' });
}

/* ------------------------------ 静态资源 ------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': path.extname(filePath) === '.html' ? 'no-store' : 'public, max-age=300',
    });
    res.end(buf);
  });
}

/* ------------------------------ HTTP 服务 ------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (e) {
    return sendJson(res, 400, { ok: false, msg: '非法请求' });
  }
  const pathname = decodeURIComponent(url.pathname);

  try {
    // 健康检查
    if (pathname === '/api/health') return sendJson(res, 200, { ok: true, time: Date.now() });

    // 管理员登录
    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (timingSafeEqualText(body.password, config.adminPassword)) {
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 401, { ok: false, msg: '密码错误' });
    }

    // 管理员接口
    if (pathname.startsWith('/api/admin/')) {
      if (!requireAdmin(req, res)) return;
      if (pathname === '/api/admin/projects' && req.method === 'GET') {
        return await handleAdminProjects(req, res, url);
      }
      if (pathname === '/api/admin/orders' || pathname.startsWith('/api/admin/orders/')) {
        return await handleAdminOrders(req, res, url, pathname);
      }
      return sendJson(res, 404, { ok: false, msg: '接口不存在' });
    }

    // 买家接口
    if (pathname.startsWith('/api/order/')) {
      return await handleOrderApi(req, res, url, pathname);
    }

    // 页面路由
    if (pathname === '/' || pathname === '/admin' || pathname === '/admin/') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'));
    }
    if (/^\/o\/[A-Za-z0-9_-]+\/?$/.test(pathname)) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'order.html'));
    }

    // 静态文件
    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(PUBLIC_DIR, safePath);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return serveStatic(res, filePath);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (e) {
    console.error('[server] 未处理异常:', e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, msg: '服务器内部错误' });
    else res.end();
  }
});

process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

server.listen(config.port, '0.0.0.0', () => {
  console.log('==============================================');
  console.log('  Endless 接码订单服务已启动');
  console.log(`  管理后台: http://localhost:${config.port}/admin`);
  console.log(`  买家页面: http://localhost:${config.port}/o/<订单ID>`);
  console.log(`  上游接口: ${config.apiBase}`);
  console.log(`  管理员密码: ${config.adminPassword === 'admin123' ? 'admin123（默认，请尽快修改 config.json）' : '已自定义'}`);
  console.log('==============================================');
});
