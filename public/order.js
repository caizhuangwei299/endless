'use strict';

const ORDER_ID = location.pathname.split('/').filter(Boolean).pop();
const $ = (id) => document.getElementById(id);

const OP_NAMES = { yd: '移动', lt: '联通', dx: '电信', gd: '广电', mobile: '移动', unicom: '联通', telecom: '电信' };
const REGION_NAMES = {
  beijing: '北京', tianjin: '天津', hebei: '河北', shanxi: '山西', neimenggu: '内蒙古', liaoning: '辽宁', jilin: '吉林',
  heilongjiang: '黑龙江', shanghai: '上海', jiangsu: '江苏', zhejiang: '浙江', anhui: '安徽', fujian: '福建', jiangxi: '江西',
  shandong: '山东', henan: '河南', hubei: '湖北', hunan: '湖南', guangdong: '广东', guangxi: '广西', hainan: '海南',
  chongqing: '重庆', sichuan: '四川', guizhou: '贵州', yunnan: '云南', xizang: '西藏', shaanxi: '陕西', gansu: '甘肃',
  qinghai: '青海', ningxia: '宁夏', xinjiang: '新疆', taiwan: '中国台湾',
};

let order = null;
let acquireLoading = false;
let actionBusy = false;
let pollTimer = null;
let pollBusy = false;
let tickTimer = null;
let syncTimer = null;
let localNotice = ''; // 临时提示（如刚释放）
let lastViewKey = '';

function escapeHtml(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 2200);
  setTimeout(() => el.remove(), 2600);
}

async function copyText(text, okMsg) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) { /* fallback */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
      ta.remove();
    } catch (e) { ok = false; }
  }
  toast(ok ? (okMsg || '已复制') : '复制失败，请长按手动复制', ok ? 'success' : 'error');
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error('服务返回异常，请稍后重试'); }
  if (res.status === 404) {
    const err = new Error(data.msg || '订单不存在或链接已失效');
    err.notFound = true;
    throw err;
  }
  return data;
}

function fmtClock(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDateTime(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseTime(v) {
  if (!v) return NaN;
  let t = Date.parse(v);
  if (isNaN(t)) {
    // 兼容 7 位小数秒
    t = Date.parse(String(v).replace(/(\.\d{3})\d+/, '$1'));
  }
  return t;
}

function recordStatusLabel(r) {
  if (r.status === 'waiting') return '等待短信';
  if (r.status === 'received') return '已收到验证码';
  if (r.status === 'released') return '已释放';
  if (r.status === 'blacked') return '已拉黑';
  return r.status;
}

/* ---------------- 渲染 ---------------- */

function renderHeader() {
  $('projectName').textContent = order.projectName || '接码订单';
  $('projectCode').textContent = `项目代码 ${order.projectCode}`;
  const noteEl = $('orderNote');
  if (order.note) {
    noteEl.style.display = 'block';
    noteEl.textContent = order.note;
  } else {
    noteEl.style.display = 'none';
  }

  const badges = [];
  if (order.status !== 'active') {
    badges.push('<span class="badge gray">订单已停用</span>');
  } else if (order.expired) {
    badges.push('<span class="badge orange">订单已过期</span>');
  } else {
    badges.push('<span class="badge green">订单有效</span>');
  }
  badges.push(`<span class="badge blue">剩余次数 ${order.remainingUses} / ${order.totalUses}</span>`);
  if (order.expiresAt && !order.expired) {
    const left = Math.max(0, order.expiresAt - Date.now());
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    badges.push(`<span class="badge gray">${h >= 24 ? '剩余 ' + Math.floor(h / 24) + ' 天' : '剩余 ' + (h > 0 ? h + ' 小时 ' : '') + m + ' 分钟'}</span>`);
  }
  $('orderMeta').innerHTML = badges.join('');
}

function renderWaiting(w) {
  const phone = w.phone;
  const subParts = [];
  if (w.operator) subParts.push(OP_NAMES[w.operator] || w.operator);
  if (w.origin) subParts.push(REGION_NAMES[w.origin] || w.origin);
  if (w.price !== null && w.price !== undefined) subParts.push(`¥${Number(w.price).toFixed(2)}`);
  const autoTs = parseTime(w.autoReleaseTime);
  const hasAuto = !isNaN(autoTs) && autoTs > Date.now();

  $('actionArea').innerHTML = `
    <div class="number-box">
      <div class="number-label">你的手机号</div>
      <div class="phone-number" id="phoneText">${escapeHtml(phone)}</div>
      ${subParts.length ? `<div class="phone-sub">${escapeHtml(subParts.join(' · '))}</div>` : ''}
    </div>
    <div class="waiting-line"><span class="spinner"></span><span>正在等待短信验证码<span class="dots"></span></span></div>
    <div style="text-align:center;margin-top:8px;font-size:12px;color:var(--muted)">
      已等待 <span id="elapsedText" style="font-weight:700;color:var(--primary)">0</span> 秒
      ${hasAuto ? ` · <span id="autoReleaseText">号码将自动释放</span>` : ''}
    </div>
    <div class="action-grid">
      <button id="copyPhoneBtn" class="btn btn-soft">复制号码</button>
      <button id="releaseBtn" class="btn btn-ghost">释放号码</button>
      <button id="blackBtn" class="btn btn-warn span-2">拉黑这个号码（不可恢复）</button>
    </div>
  `;

  $('copyPhoneBtn').addEventListener('click', () => copyText(phone, '号码已复制'));
  $('releaseBtn').addEventListener('click', () => releaseNumber(phone));
  $('blackBtn').addEventListener('click', () => blackNumber(phone));
  updateWaitingTick();
}

function renderReceived(r) {
  const canGetMore = order.status === 'active' && !order.expired && order.remainingUses > 0;
  $('actionArea').innerHTML = `
    <div class="number-box">
      <div class="number-label">已使用的手机号</div>
      <div class="phone-number" style="font-size:28px">${escapeHtml(r.phone)}</div>
      <div class="phone-sub"><button id="copyPhoneBtn" class="btn btn-ghost btn-sm" style="margin-top:6px">复制号码</button></div>
    </div>
    <div class="code-box">
      <div class="code-label">✓ 已收到验证码</div>
      <div class="code-value">${escapeHtml(r.code || '已收到')}</div>
      ${r.content ? `<div class="sms-content">${escapeHtml(r.content)}</div>` : ''}
      <div class="code-time">${r.receiveTime ? '接收时间：' + escapeHtml(fmtDateTime(r.receiveTime)) : ''}</div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button id="copyCodeBtn" class="btn btn-primary" style="flex:1">复制验证码</button>
        ${r.content ? '<button id="copySmsBtn" class="btn btn-ghost" style="flex:1">复制短信</button>' : ''}
      </div>
    </div>
    ${canGetMore
      ? `<div class="action-stack"><button id="againBtn" class="btn btn-primary btn-lg btn-block">再获取一个号码（剩余 ${order.remainingUses} 次）</button></div>`
      : `<div class="status-banner ${order.remainingUses <= 0 ? 'warn' : 'gray'}" style="margin-top:14px">${order.remainingUses <= 0 ? '本订单可用次数已全部用完' : (order.expired ? '订单已过期' : '订单已停用')}</div>`}
  `;

  $('copyPhoneBtn').addEventListener('click', () => copyText(r.phone, '号码已复制'));
  $('copyCodeBtn').addEventListener('click', () => copyText(r.code || '', '验证码已复制'));
  if (r.content) $('copySmsBtn').addEventListener('click', () => copyText(r.content, '短信内容已复制'));
  if (canGetMore) $('againBtn').addEventListener('click', acquirePhone);
}

function renderAcquire(last) {
  const active = order.status === 'active' && !order.expired;
  const hasLeft = order.remainingUses > 0;
  let html = '';

  if (last && (last.status === 'released' || last.status === 'blacked')) {
    html += `<div class="status-banner info" style="margin-top:14px">${last.status === 'released' ? '号码 ' + escapeHtml(last.phone) + ' 已释放' : '号码 ' + escapeHtml(last.phone) + ' 已拉黑'}</div>`;
  }
  if (localNotice) {
    html += `<div class="status-banner info" style="margin-top:12px">${escapeHtml(localNotice)}</div>`;
  }

  if (!active || !hasLeft) {
    let reason = '';
    if (order.status !== 'active') reason = '订单已被停用，请联系卖家。';
    else if (order.expired) reason = '订单已过期，请联系卖家重新获取链接。';
    else reason = '可用次数已用完，如需继续接码请联系卖家。';
    html += `<div class="center-box" style="padding:26px 8px 10px">
      <div class="big-icon">${order.expired ? '⌛' : order.status !== 'active' ? '⛔' : '✅'}</div>
      <h3>${order.expired ? '订单已过期' : order.status !== 'active' ? '订单已停用' : '次数已用完'}</h3>
      <p>${reason}</p>
    </div>`;
    $('actionArea').innerHTML = html;
    return;
  }

  html += `<div class="center-box" style="padding:22px 6px 6px">
      <div class="big-icon">📱</div>
      <h3>点击下方按钮获取手机号</h3>
      <p>获取号码后，请把它填到需要注册/登录的平台<br>本页面会自动接收并显示短信验证码</p>
    </div>
    <div class="action-stack">
      <button id="acquireBtn" class="btn btn-primary btn-lg btn-block">获取手机号（剩余 ${order.remainingUses} 次）</button>
    </div>`;
  $('actionArea').innerHTML = html;
  $('acquireBtn').addEventListener('click', acquirePhone);
}

function renderHistory() {
  const records = (order.records || []).slice().reverse();
  if (!records.length) {
    $('historyCard').style.display = 'none';
    return;
  }
  $('historyCard').style.display = 'block';
  $('historyCount').textContent = `共 ${records.length} 条`;
  $('historyList').innerHTML = records.map((r) => {
    const badgeCls = r.status === 'received' ? 'green' : r.status === 'waiting' ? 'blue' : 'gray';
    const sub = [fmtTime(r.acquiredAt)];
    if (r.status === 'received' && r.content) sub.push(r.content);
    return `<div class="history-item">
      <div style="min-width:0">
        <div class="history-phone">${escapeHtml(r.phone)}</div>
        <div class="history-sub" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:250px">${escapeHtml(sub.join(' · '))}</div>
      </div>
      <div style="text-align:right;flex-shrink:0">
        ${r.code ? `<div class="history-code">${escapeHtml(r.code)}</div>` : `<span class="badge ${badgeCls}">${recordStatusLabel(r)}</span>`}
      </div>
    </div>`;
  }).join('');
}

function render() {
  if (!order) return;
  renderHeader();

  const waiting = order.waiting;
  const records = order.records || [];
  const latest = records.length ? records[records.length - 1] : null;

  let viewKey = 'acquire';
  if (waiting) viewKey = 'waiting:' + waiting.phone;
  else if (latest && latest.status === 'received') viewKey = 'received:' + latest.phone + ':' + (latest.code || '');

  // 仅在视图切换或数据变化时重建 DOM，避免轮询/计时刷新打断点击
  if (viewKey !== lastViewKey) {
    lastViewKey = viewKey;
    if (waiting) renderWaiting(waiting);
    else if (latest && latest.status === 'received') renderReceived(latest);
    else renderAcquire(latest);
  } else if (waiting) {
    // 保持等待视图时，若按钮因忙碌被禁用则同步状态
    syncBusyState();
  }
  renderHistory();

  if (waiting) startPolling(); else stopPolling();
  if (!tickTimer) tickTimer = setInterval(updateWaitingTick, 1000);
}

function syncBusyState() {
  const rel = $('releaseBtn');
  const blk = $('blackBtn');
  if (rel) rel.disabled = actionBusy || releaseCooldownLeft() > 0;
  if (blk) blk.disabled = actionBusy;
}

function releaseCooldownLeft() {
  const w = order && order.waiting;
  if (!w || !w.acquiredAt) return 0;
  const left = 10000 - (Date.now() - w.acquiredAt);
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

function updateWaitingTick() {
  if (!order || !order.waiting) return;
  const w = order.waiting;
  const elapsed = Math.max(0, Math.floor((Date.now() - (w.acquiredAt || Date.now())) / 1000));
  const e = $('elapsedText');
  if (e) e.textContent = String(elapsed);

  const autoEl = $('autoReleaseText');
  if (autoEl) {
    const t = parseTime(w.autoReleaseTime);
    if (!isNaN(t)) {
      const left = Math.max(0, Math.ceil((t - Date.now()) / 1000));
      autoEl.textContent = left > 0
        ? `约 ${Math.floor(left / 60)} 分 ${left % 60} 秒后自动释放`
        : '号码已到自动释放时间';
    }
  }

  const rel = $('releaseBtn');
  if (rel) {
    const cd = releaseCooldownLeft();
    rel.disabled = actionBusy || cd > 0;
    rel.textContent = cd > 0 ? `释放号码 (${cd}s)` : '释放号码';
  }
  const blk = $('blackBtn');
  if (blk) blk.disabled = actionBusy;
}

/* ---------------- 数据与操作 ---------------- */

function applyOrder(o) {
  order = o;
  if (order && order.waiting) localNotice = '';
  render();
}

function showError(title, msg) {
  $('loadingCard').style.display = 'none';
  $('mainView').style.display = 'none';
  $('errorCard').style.display = 'block';
  $('errorTitle').textContent = title;
  $('errorMsg').textContent = msg;
}

async function loadOrder(showLoading) {
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID));
    if (!data.ok) throw new Error(data.msg || '加载失败');
    $('loadingCard').style.display = 'none';
    $('errorCard').style.display = 'none';
    $('mainView').style.display = 'block';
    applyOrder(data.order);
  } catch (e) {
    if (showLoading !== false) showError('无法打开订单', e.message || '加载失败，请稍后重试');
  }
}

async function acquirePhone() {
  if (acquireLoading || actionBusy) return;
  acquireLoading = true;
  localNotice = '';
  const btn = $('acquireBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在获取号码...'; }
  const again = $('againBtn');
  if (again) { again.disabled = true; again.textContent = '正在获取号码...'; }
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/phone', { method: 'POST', body: '{}' });
    if (data.order) {
      applyOrder(data.order);
    }
    if (!data.ok) {
      if (data.order) applyOrder(data.order);
      throw new Error(data.msg || '获取号码失败');
    }
    toast('号码已获取，正在等待短信', 'success');
  } catch (e) {
    if (e.notFound) return showError('订单不存在', e.message);
    toast(e.message || '获取号码失败', 'error');
    if (order) render();
  } finally {
    acquireLoading = false;
  }
}

async function releaseNumber(phone) {
  if (actionBusy) return;
  if (releaseCooldownLeft() > 0) return toast('获取号码 10 秒后才能释放', 'error');
  if (!confirm('确定释放这个号码吗？释放后将不再接收该号码的短信。')) return;
  actionBusy = true;
  updateWaitingTick();
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/release', {
      method: 'POST', body: JSON.stringify({ phone }),
    });
    if (data.order) order = data.order;
    if (!data.ok) toast(data.msg || '释放失败', 'error');
    else { localNotice = '号码已释放'; toast(data.msg || '号码已释放', 'success'); }
  } catch (e) {
    if (e.notFound) return showError('订单不存在', e.message);
    toast(e.message || '释放失败', 'error');
  } finally {
    actionBusy = false;
    lastViewKey = '';
    render();
  }
}

async function blackNumber(phone) {
  if (actionBusy) return;
  if (!confirm('确定拉黑这个号码吗？拉黑后该号码将无法再被获取，且不可恢复。')) return;
  actionBusy = true;
  updateWaitingTick();
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/black', {
      method: 'POST', body: JSON.stringify({ phone }),
    });
    if (data.order) order = data.order;
    if (!data.ok) toast(data.msg || '拉黑失败', 'error');
    else { localNotice = '号码已拉黑'; toast(data.msg || '号码已拉黑', 'success'); }
  } catch (e) {
    if (e.notFound) return showError('订单不存在', e.message);
    toast(e.message || '拉黑失败', 'error');
  } finally {
    actionBusy = false;
    lastViewKey = '';
    render();
  }
}

/* ---------------- 轮询验证码 ---------------- */

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollCode, 3000);
  setTimeout(pollCode, 1200);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

async function pollCode() {
  if (pollBusy || !order || !order.waiting) return;
  pollBusy = true;
  const phone = order.waiting.phone;
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/code?phone=' + encodeURIComponent(phone));
    if (!data.ok) return;
    if (data.order) {
      // 订单状态可能变化（被停用等），同步一次
      order = data.order;
    }
    if (data.found && data.record && data.record.status === 'received') {
      lastViewKey = '';
      toast('验证码已收到：' + data.record.code, 'success');
      render();
      return;
    }
    // 若服务端显示等待记录已被处理，刷新视图
    if (order && !order.waiting) { lastViewKey = ''; render(); }
  } catch (e) {
    // 网络波动忽略，下个周期重试
  } finally {
    pollBusy = false;
  }
}

/* ---------------- 初始化 ---------------- */

async function init() {
  if (!ORDER_ID) {
    showError('链接无效', '订单链接不正确，请联系卖家重新获取。');
    return;
  }
  await loadOrder(true);

  // 定期同步订单状态（停用、过期、剩余次数等）
  syncTimer = setInterval(() => {
    if (document.hidden) return;
    if (order && order.waiting) return; // 等待中由 pollCode 同步
    loadOrder(false);
  }, 20000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && order) {
      if (order.waiting) pollCode(); else loadOrder(false);
    }
  });
}

init();
