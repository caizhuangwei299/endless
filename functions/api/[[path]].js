/**
 * Endless 接码订单服务 — Cloudflare Pages Functions 版本
 *
 * 路径：functions/api/[[path]].js，接管 /api/* 的全部请求。
 * 静态页面（admin.html / order.html 等）由 Pages 直接托管，不需要在这里处理。
 *
 * 绑定（Pages 控制台 → 设置 → 绑定 / Bindings）：
 *   - ORDERS : KV 命名空间，变量名必须叫 ORDERS，保存订单
 * 环境变量 / Secret（Pages 控制台 → 设置 → 变量和机密）：
 *   - API_KEY         上游接码平台密钥（务必设为 Secret / 加密，不要写进代码）
 *   - ADMIN_PASSWORD  管理员后台密码（建议设为 Secret / 加密）
 *   - API_BASE        可选，默认 https://www.sms-endless.com
 *   - PUBLIC_BASE_URL 可选，默认自动使用当前访问域名
 *
 * 注意：环境变量和绑定改动后，需要在「部署 / Deployments」里重新部署一次才会生效。
 */

/**
 * Endless 接码订单服务 — Cloudflare Workers 版本
 *
 * 绑定：
 *   - ASSETS : 静态资源（./public）
 *   - ORDERS : KV 命名空间，保存订单
 * 环境变量 / Secret：
 *   - API_KEY         上游接码平台密钥（务必用 wrangler secret put 设置，不要写进代码）
 *   - ADMIN_PASSWORD  管理员后台密码（建议用 secret 设置）
 *   - API_BASE        可选，默认 https://www.sms-endless.com
 *   - PUBLIC_BASE_URL 可选，默认自动使用当前访问域名
 */

const PROJECT_CACHE_TTL = 60 * 1000;
const projectCache = new Map();
const orderLocks = new Set();

/* ------------------------------ 基础工具 ------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getConfig(env) {
  return {
    apiBase: String(env.API_BASE || 'https://www.sms-endless.com').replace(/\/+$/, ''),
    apiKey: env.API_KEY || '',
    adminPassword: env.ADMIN_PASSWORD || 'admin123',
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  };
}

function timingSafeEqualText(a, b) {
  const ea = new TextEncoder().encode(String(a || ''));
  const eb = new TextEncoder().encode(String(b || ''));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

function randomId() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getBaseUrl(req, env) {
  const cfg = getConfig(env);
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;
  return new URL(req.url).origin;
}

function isExpired(order) {
  return !!(order.expiresAt && Date.now() > order.expiresAt);
}

function remainingUses(order) {
  return Math.max(0, (order.totalUses || 0) - (order.usedUses || 0));
}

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

/* ------------------------------ KV 存储 ------------------------------ */

const orderKey = (id) => `order:${id}`;

async function getOrder(env, id) {
  const raw = await env.ORDERS.get(orderKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function putOrder(env, order) {
  await env.ORDERS.put(orderKey(order.id), JSON.stringify(order));
}

async function deleteOrder(env, id) {
  await env.ORDERS.delete(orderKey(id));
}

async function listOrders(env) {
  const keys = [];
  let cursor;
  do {
    const res = await env.ORDERS.list({ prefix: 'order:', cursor });
    keys.push(...res.keys.map((k) => k.name));
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  const orders = await Promise.all(keys.map((k) => getOrder(env, k.slice('order:'.length))));
  return orders.filter(Boolean);
}

/* ------------------------------ 上游 API ------------------------------ */

async function upstream(env, method, pathname, { query = {}, body = null } = {}) {
  const cfg = getConfig(env);
  if (!cfg.apiKey) {
    return { ok: false, code: 500, msg: '服务端未配置 API_KEY，请先在 Cloudflare 中设置 Secret', data: null };
  }
  const url = new URL(cfg.apiBase + pathname);
  url.searchParams.set('apiKey', cfg.apiKey);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  try {
    const resp = await fetch(url.toString(), {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) {
      return { ok: false, code: resp.status, msg: `上游返回异常 (HTTP ${resp.status})`, data: null };
    }
    const ok = Number(data.code) === 200;
    return {
      ok,
      code: data.code !== undefined ? data.code : resp.status,
      msg: data.msg || (ok ? '成功' : `请求失败 (${resp.status})`),
      data: data.data !== undefined ? data.data : null,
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
    status: r.status,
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

function adminOrder(order, req, env) {
  return {
    ...publicOrder(order),
    link: `${getBaseUrl(req, env)}/o/${order.id}`,
    lastActionAt: order.lastActionAt || null,
  };
}

/* ------------------------------ 管理员接口 ------------------------------ */

function requireAdmin(request, env) {
  const token = request.headers.get('x-admin-token');
  return !!token && timingSafeEqualText(token, getConfig(env).adminPassword);
}

async function handleAdminProjects(env, url) {
  const name = (url.searchParams.get('name') || '').trim();
  const pageIndex = Math.max(1, parseInt(url.searchParams.get('pageIndex') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get('pageSize') || '30', 10) || 30));
  const cacheKey = `${name}|${pageIndex}|${pageSize}`;
  const cached = projectCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PROJECT_CACHE_TTL) {
    return json({ ok: true, ...cached.value, cached: true });
  }
  const r = await upstream(env, 'GET', '/api/v1/project', { query: { pageIndex, pageSize, name } });
  if (!r.ok) return json({ ok: false, msg: r.msg });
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
  return json({ ok: true, ...value });
}

async function handleAdminOrders(request, env, url, pathname) {
  if (request.method === 'GET' && pathname === '/api/admin/orders') {
    const all = await listOrders(env);
    const list = all
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((o) => adminOrder(o, request, env));
    return json({ ok: true, list });
  }

  if (request.method === 'POST' && pathname === '/api/admin/orders') {
    const body = await request.json().catch(() => ({}));
    const projectCode = String(body.projectCode || '').trim();
    const projectName = String(body.projectName || '').trim();
    const totalUses = Math.min(100, Math.max(1, parseInt(body.totalUses, 10) || 1));
    const expiresInHours = Math.min(24 * 90, Math.max(0, Number(body.expiresInHours) || 0));
    const operator = ['', 'yd', 'lt', 'dx', 'gd'].includes(body.operator) ? body.operator : '';
    const origin = /^[a-z]{1,20}$/.test(String(body.origin || '')) ? String(body.origin) : '';
    const note = String(body.note || '').trim().slice(0, 200);
    if (!projectCode || !projectName) return json({ ok: false, msg: '请先选择项目' }, 400);

    const order = {
      id: randomId(),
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
    await putOrder(env, order);
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  const m = pathname.match(/^\/api\/admin\/orders\/([A-Za-z0-9_-]+)$/);
  if (!m) return json({ ok: false, msg: '接口不存在' }, 404);
  const id = m[1];
  const order = await getOrder(env, id);
  if (!order) return json({ ok: false, msg: '订单不存在' }, 404);

  if (request.method === 'GET') {
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  if (request.method === 'PATCH') {
    const body = await request.json().catch(() => ({}));
    if (body.status === 'active' || body.status === 'disabled') order.status = body.status;
    if (body.totalUses !== undefined) {
      const n = parseInt(body.totalUses, 10);
      if (Number.isFinite(n) && n >= order.usedUses && n <= 100) order.totalUses = n;
    }
    if (body.note !== undefined) order.note = String(body.note || '').trim().slice(0, 200);
    order.lastActionAt = Date.now();
    await putOrder(env, order);
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  if (request.method === 'DELETE') {
    await deleteOrder(env, id);
    return json({ ok: true });
  }

  return json({ ok: false, msg: '不支持的请求方法' }, 405);
}

/* ------------------------------ 买家接口 ------------------------------ */

async function handleOrderApi(request, env, url, pathname) {
  // GET /api/order/:id
  let m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)$/);
  if (m && request.method === 'GET') {
    const order = await getOrder(env, m[1]);
    if (!order) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    return json({ ok: true, order: publicOrder(order) });
  }

  // POST /api/order/:id/phone
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/phone$/);
  if (m && request.method === 'POST') {
    const id = m[1];
    const initial = await getOrder(env, id);
    if (!initial) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    if (initial.status !== 'active') return json({ ok: false, msg: '订单已停用，请联系卖家' }, 400);
    if (isExpired(initial)) return json({ ok: false, msg: '订单已过期，请联系卖家' }, 400);
    if (remainingUses(initial) <= 0) return json({ ok: false, msg: '可用次数已用完，请联系卖家' }, 400);

    try {
      let resultOrder = null;
      await withOrderLock(id, async () => {
        const order = await getOrder(env, id);
        if (!order || order.status !== 'active' || isExpired(order)) {
          throw Object.assign(new Error('订单已失效'), { statusCode: 400 });
        }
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
        const r = await upstream(env, 'GET', '/api/v1/phone/search', { query });
        if (!r.ok) throw Object.assign(new Error(r.msg || '获取手机号失败'), { statusCode: 502 });
        const list = Array.isArray(r.data) ? r.data : r.data && r.data.number ? [r.data] : [];
        const item = list.find((x) => x && x.number);
        if (!item) throw Object.assign(new Error('暂无可用号码，请稍后再试'), { statusCode: 502 });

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
        await putOrder(env, order);
        resultOrder = publicOrder(order);
      });
      return json({ ok: true, order: resultOrder });
    } catch (e) {
      const payload = { ok: false, msg: e.message || '获取手机号失败' };
      if (e.extra && e.extra.order) payload.order = e.extra.order;
      return json(payload, e.statusCode || 500);
    }
  }

  // GET /api/order/:id/code?phone=xxx
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/code$/);
  if (m && request.method === 'GET') {
    const id = m[1];
    const order = await getOrder(env, id);
    if (!order) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    if (order.status !== 'active') return json({ ok: false, msg: '订单已停用，请联系卖家' }, 400);
    const phone = String(url.searchParams.get('phone') || '').trim();
    const record = (order.records || []).find((r) => r.phone === phone);
    if (!record) return json({ ok: false, msg: '号码不属于该订单' }, 404);
    if (record.status === 'received') {
      return json({ ok: true, found: true, record: publicRecord(record), order: publicOrder(order) });
    }
    if (record.status !== 'waiting') {
      return json({ ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
    }
    const r = await upstream(env, 'POST', '/api/v1/phone/code', {
      body: { Numbers: [phone], projectCode: order.projectCode },
    });
    if (!r.ok) {
      return json({ ok: true, found: false, upstreamMsg: r.msg, record: publicRecord(record), order: publicOrder(order) });
    }
    const list = Array.isArray(r.data) ? r.data : r.data && (r.data.code || r.data.phoneNumber) ? [r.data] : [];
    const hit = list.find((x) => x && String(x.phoneNumber || '') === phone && String(x.code || '').trim()) ||
      list.find((x) => x && String(x.code || '').trim());
    if (hit) {
      // 重新读取一次，尽量基于最新数据写入
      const fresh = (await getOrder(env, id)) || order;
      const rec = (fresh.records || []).find((r) => r.phone === phone) || record;
      rec.code = String(hit.code || '').trim();
      rec.content = String(hit.content || '');
      rec.receiveTime = hit.receiveTime || '';
      rec.status = 'received';
      rec.releasedAt = Date.now();
      fresh.lastActionAt = Date.now();
      await putOrder(env, fresh);
      return json({ ok: true, found: true, record: publicRecord(rec), order: publicOrder(fresh) });
    }
    return json({ ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
  }

  // POST /api/order/:id/release | /black
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/(release|black)$/);
  if (m && request.method === 'POST') {
    const id = m[1];
    const action = m[2];
    const order = await getOrder(env, id);
    if (!order) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').trim();
    const record = (order.records || []).find((r) => r.phone === phone);
    if (!record) return json({ ok: false, msg: '号码不属于该订单' }, 404);
    if (record.status !== 'waiting') {
      return json({ ok: true, order: publicOrder(order), msg: '该号码已处理，无需重复操作' });
    }
    const r = await upstream(env, 'POST', action === 'release' ? '/api/v1/phone/release' : '/api/v1/phone/black', {
      body: { numbers: [phone], projectCode: order.projectCode },
    });
    if (!r.ok) {
      const alreadyReleased = action === 'release' && /已经.*释放|已释放/.test(r.msg || '');
      if (!alreadyReleased) {
        return json({ ok: false, msg: r.msg || (action === 'release' ? '释放失败' : '拉黑失败'), order: publicOrder(order) });
      }
    }
    record.status = action === 'release' ? 'released' : 'blacked';
    record.releasedAt = Date.now();
    order.lastActionAt = Date.now();
    await putOrder(env, order);
    return json({ ok: true, order: publicOrder(order), msg: action === 'release' ? '号码已释放' : '号码已拉黑' });
  }

  return json({ ok: false, msg: '接口不存在' }, 404);
}


/* ------------------------------ Pages Function 入口 ------------------------------ */

async function handleApi(request, env) {
  const url = new URL(request.url);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    return json({ ok: false, msg: '非法请求' }, 400);
  }

  try {
    if (pathname === '/api/health') return json({ ok: true, time: Date.now() });

    // 管理员登录
    if (pathname === '/api/admin/login' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (timingSafeEqualText(body.password, getConfig(env).adminPassword)) return json({ ok: true });
      return json({ ok: false, msg: '密码错误' }, 401);
    }

    // 管理员接口
    if (pathname.startsWith('/api/admin/')) {
      if (!requireAdmin(request, env)) return json({ ok: false, msg: '管理员密码错误或未登录' }, 401);
      if (pathname === '/api/admin/projects' && request.method === 'GET') {
        return await handleAdminProjects(env, url);
      }
      if (pathname === '/api/admin/orders' || pathname.startsWith('/api/admin/orders/')) {
        return await handleAdminOrders(request, env, url, pathname);
      }
      return json({ ok: false, msg: '接口不存在' }, 404);
    }

    // 买家接口
    if (pathname.startsWith('/api/order/')) {
      return await handleOrderApi(request, env, url, pathname);
    }

    return json({ ok: false, msg: '接口不存在' }, 404);
  } catch (e) {
    console.error('[pages-fn] 未处理异常:', e && e.stack ? e.stack : e);
    return json({ ok: false, msg: '服务器内部错误' }, 500);
  }
}

export async function onRequest(context) {
  return handleApi(context.request, context.env);
}
