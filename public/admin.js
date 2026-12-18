'use strict';

const REGIONS = [
  ['beijing', '北京'], ['tianjin', '天津'], ['hebei', '河北'], ['shanxi', '山西'], ['neimenggu', '内蒙古'],
  ['liaoning', '辽宁'], ['jilin', '吉林'], ['heilongjiang', '黑龙江'], ['shanghai', '上海'], ['jiangsu', '江苏'],
  ['zhejiang', '浙江'], ['anhui', '安徽'], ['fujian', '福建'], ['jiangxi', '江西'], ['shandong', '山东'],
  ['henan', '河南'], ['hubei', '湖北'], ['hunan', '湖南'], ['guangdong', '广东'], ['guangxi', '广西'],
  ['hainan', '海南'], ['chongqing', '重庆'], ['sichuan', '四川'], ['guizhou', '贵州'], ['yunnan', '云南'],
  ['xizang', '西藏'], ['shaanxi', '陕西'], ['gansu', '甘肃'], ['qinghai', '青海'], ['ningxia', '宁夏'],
  ['xinjiang', '新疆'], ['taiwan', '中国台湾'],
];

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('adminToken') || '';
let projectsState = { name: '', pageIndex: 1, pageSize: 30, count: 0, list: [], loading: false };
let selectedProject = null;
let ordersCache = [];
let refreshTimer = null;
let lastCreatedLink = '';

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

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function api(path, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (token) headers['x-admin-token'] = token;
  let res;
  try {
    res = await fetch(path, { ...options, headers });
  } catch (e) {
    throw new Error('网络异常，请检查服务是否在运行');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error('服务端返回异常'); }
  if (res.status === 401) {
    showLogin();
    throw new Error(data.msg || '登录已失效，请重新登录');
  }
  return data;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

/* ---------------- 登录 ---------------- */

function showLogin() {
  token = '';
  sessionStorage.removeItem('adminToken');
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  $('adminView').style.display = 'none';
  $('loginView').style.display = 'flex';
  setTimeout(() => $('loginPwd').focus(), 50);
}

function showAdmin() {
  $('loginView').style.display = 'none';
  $('adminView').style.display = 'block';
  if (!refreshTimer) {
    refreshTimer = setInterval(() => loadOrders(true), 15000);
  }
}

async function doLogin() {
  const pwd = $('loginPwd').value;
  if (!pwd) return toast('请输入管理员密码', 'error');
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = '登录中...';
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.msg || '登录失败');
    token = pwd;
    sessionStorage.setItem('adminToken', token);
    $('loginPwd').value = '';
    showAdmin();
    loadOrders();
    toast('登录成功', 'success');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '登 录';
  }
}

/* ---------------- 项目搜索 ---------------- */

function renderProjects() {
  const box = $('projectResults');
  const list = projectsState.list;
  box.style.display = 'block';
  if (!list.length) {
    box.innerHTML = '<div class="empty-tip">没有找到相关项目，换个关键词试试</div>';
  } else {
    box.innerHTML = list.map((p, idx) => {
      const dis = p.status === 0;
      const tags = [];
      if (p.isVoice) tags.push('<span class="mini-tag">语音</span>');
      if (p.isSend) tags.push('<span class="mini-tag">发送</span>');
      if (dis) tags.push('<span class="mini-tag red">已禁用</span>');
      const sel = selectedProject && selectedProject.code === p.code ? ' selected' : '';
      return `<div class="project-item${sel}${dis ? ' disabled' : ''}" data-idx="${idx}" style="${dis ? 'opacity:.5;cursor:not-allowed' : ''}">
        <div style="min-width:0">
          <div class="pname">${escapeHtml(p.name || '-')}</div>
          <div class="pmeta"><span>代码：${escapeHtml(p.code || '-')}</span>${tags.join('')}</div>
        </div>
        <div class="price">¥${Number(p.price || 0).toFixed(2)}</div>
      </div>`;
    }).join('');
    box.querySelectorAll('.project-item').forEach((el) => {
      el.addEventListener('click', () => {
        const p = list[Number(el.dataset.idx)];
        if (p.status === 0) return toast('该项目已禁用', 'error');
        selectedProject = p;
        renderProjects();
        renderSelected();
      });
    });
  }
  const totalPages = Math.max(1, Math.ceil((projectsState.count || 0) / projectsState.pageSize));
  if (projectsState.count > projectsState.pageSize) {
    $('projectPager').style.display = 'flex';
    $('pagerInfo').textContent = `第 ${projectsState.pageIndex} / ${totalPages} 页，共 ${projectsState.count} 个项目`;
    $('prevPageBtn').disabled = projectsState.pageIndex <= 1;
    $('nextPageBtn').disabled = projectsState.pageIndex >= totalPages;
  } else {
    $('projectPager').style.display = 'none';
  }
}

function renderSelected() {
  const box = $('selectedBox');
  if (!selectedProject) {
    box.style.display = 'none';
    $('createBtn').disabled = true;
    return;
  }
  box.style.display = 'flex';
  $('selName').textContent = selectedProject.name || selectedProject.code;
  $('selMeta').textContent = `代码 ${selectedProject.code} · 单价 ¥${Number(selectedProject.price || 0).toFixed(2)}`;
  $('createBtn').disabled = false;
}

async function searchProjects(pageIndex) {
  const name = $('projectSearch').value.trim();
  projectsState.name = name;
  projectsState.pageIndex = pageIndex || 1;
  if (projectsState.loading) return;
  projectsState.loading = true;
  const btn = $('projectSearchBtn');
  btn.disabled = true;
  btn.textContent = '搜索中';
  try {
    const qs = new URLSearchParams({ name, pageIndex: projectsState.pageIndex, pageSize: projectsState.pageSize });
    const data = await api('/api/admin/projects?' + qs.toString());
    if (!data.ok) throw new Error(data.msg || '搜索失败');
    projectsState.list = data.list || [];
    projectsState.count = data.count || 0;
    renderProjects();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    projectsState.loading = false;
    btn.disabled = false;
    btn.textContent = '搜索';
  }
}

/* ---------------- 创建订单 ---------------- */

async function createOrder() {
  if (!selectedProject) return toast('请先选择项目', 'error');
  const btn = $('createBtn');
  btn.disabled = true;
  btn.textContent = '生成中...';
  try {
    const payload = {
      projectCode: selectedProject.code,
      projectName: selectedProject.name,
      totalUses: Number($('totalUses').value) || 1,
      expiresInHours: Number($('expiresInHours').value),
      operator: $('operator').value,
      origin: $('origin').value,
      note: $('note').value.trim(),
    };
    const data = await api('/api/admin/orders', { method: 'POST', body: JSON.stringify(payload) });
    if (!data.ok) throw new Error(data.msg || '创建失败');
    lastCreatedLink = data.order.link;
    $('resultLink').value = lastCreatedLink;
    $('resultBox').style.display = 'block';
    $('resultBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    toast('订单链接已生成', 'success');
    loadOrders();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '生成订单链接';
  }
}

/* ---------------- 订单列表 ---------------- */

function orderStatusBadge(o) {
  if (o.status !== 'active') return '<span class="badge gray">已停用</span>';
  if (o.expired) return '<span class="badge orange">已过期</span>';
  if (o.remainingUses <= 0) return '<span class="badge orange">次数用完</span>';
  if (o.waiting) return '<span class="badge blue">接码中</span>';
  return '<span class="badge green">可接码</span>';
}

function recordStatusText(r) {
  if (r.status === 'waiting') return '等待短信';
  if (r.status === 'received') return r.code ? `验证码 ${r.code}` : '已收到';
  if (r.status === 'released') return '已释放';
  if (r.status === 'blacked') return '已拉黑';
  return r.status;
}

function renderOrders() {
  const wrap = $('orderList');
  const list = ordersCache;
  $('ordersCount').textContent = `共 ${list.length} 个`;
  if (!list.length) {
    wrap.innerHTML = '';
    $('orderEmpty').style.display = 'block';
    return;
  }
  $('orderEmpty').style.display = 'none';
  wrap.innerHTML = list.map((o) => {
    const records = (o.records || []).slice(-4).reverse().map((r) => {
      const cls = r.status === 'received' ? 'green' : r.status === 'waiting' ? 'blue' : 'gray';
      const txt = r.status === 'received' && r.code ? r.code : recordStatusText(r);
      return `<span class="badge ${cls}" title="${escapeHtml(r.phone)}">${escapeHtml(r.phone.slice(-4))} · ${escapeHtml(txt)}</span>`;
    }).join('');
    const expireText = o.expiresAt ? fmtTime(o.expiresAt) : '永久有效';
    return `<div class="order-card" data-id="${escapeHtml(o.id)}">
      <div class="order-head">
        <div style="min-width:0">
          <div class="order-title">${escapeHtml(o.projectName)} <span class="mini-tag">${escapeHtml(o.projectCode)}</span> ${orderStatusBadge(o)}</div>
          <div class="order-sub">创建于 ${fmtTime(o.createdAt)}${o.note ? ' · 备注：' + escapeHtml(o.note) : ''}</div>
        </div>
      </div>
      <div class="order-link-line">
        <code title="${escapeHtml(o.link)}">${escapeHtml(o.link)}</code>
        <button class="btn btn-soft btn-sm" data-act="copy">复制链接</button>
        <button class="btn btn-ghost btn-sm" data-act="open">打开</button>
      </div>
      <div class="order-stats">
        <span>已用次数：<b>${o.usedUses}</b> / ${o.totalUses}</span>
        <span>剩余：<b>${o.remainingUses}</b></span>
        <span>有效期至：<b>${expireText}</b></span>
        ${o.operator ? `<span>运营商：<b>${escapeHtml(({ yd: '移动', lt: '联通', dx: '电信', gd: '广电' })[o.operator] || o.operator)}</b></span>` : ''}
        ${o.origin ? `<span>地区：<b>${escapeHtml((REGIONS.find(x => x[0] === o.origin) || [o.origin, o.origin])[1])}</b></span>` : ''}
      </div>
      ${records ? `<div class="order-records">${records}</div>` : ''}
      <div class="order-actions">
        <button class="btn btn-ghost btn-sm" data-act="toggle">${o.status === 'active' ? '停用' : '启用'}</button>
        <button class="btn btn-danger btn-sm" data-act="delete">删除</button>
      </div>
    </div>`;
  }).join('');

  wrap.querySelectorAll('.order-card').forEach((card) => {
    const id = card.dataset.id;
    const order = list.find((x) => x.id === id);
    if (!order) return;
    card.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      const ok = await copyText(order.link);
      toast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
    });
    card.querySelector('[data-act="open"]').addEventListener('click', () => window.open(order.link, '_blank'));
    card.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
      try {
        const data = await api('/api/admin/orders/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: JSON.stringify({ status: order.status === 'active' ? 'disabled' : 'active' }),
        });
        if (!data.ok) throw new Error(data.msg || '操作失败');
        toast(order.status === 'active' ? '订单已停用' : '订单已启用', 'success');
        loadOrders();
      } catch (e) { toast(e.message, 'error'); }
    });
    card.querySelector('[data-act="delete"]').addEventListener('click', async () => {
      if (!confirm('确定删除这个订单吗？删除后买家链接立即失效。')) return;
      try {
        const data = await api('/api/admin/orders/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!data.ok) throw new Error(data.msg || '删除失败');
        toast('订单已删除', 'success');
        loadOrders();
      } catch (e) { toast(e.message, 'error'); }
    });
  });
}

async function loadOrders(silent) {
  try {
    const data = await api('/api/admin/orders');
    if (!data.ok) throw new Error(data.msg || '加载失败');
    ordersCache = data.list || [];
    renderOrders();
    if (silent !== true) { /* 首次加载无需提示 */ }
  } catch (e) {
    if (!silent) toast(e.message, 'error');
  }
}

/* ---------------- 初始化 ---------------- */

function init() {
  $('origin').innerHTML = '<option value="">不限</option>' +
    REGIONS.map(([v, n]) => `<option value="${v}">${n}</option>`).join('');

  $('loginBtn').addEventListener('click', doLogin);
  $('loginPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
  $('logoutBtn').addEventListener('click', showLogin);

  $('projectSearchBtn').addEventListener('click', () => searchProjects(1));
  $('projectSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchProjects(1); });
  $('prevPageBtn').addEventListener('click', () => searchProjects(projectsState.pageIndex - 1));
  $('nextPageBtn').addEventListener('click', () => searchProjects(projectsState.pageIndex + 1));

  $('createBtn').addEventListener('click', createOrder);
  $('copyResultBtn').addEventListener('click', async () => {
    const ok = await copyText(lastCreatedLink);
    toast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
  });
  $('openResultBtn').addEventListener('click', () => window.open(lastCreatedLink, '_blank'));
  $('newOrderBtn').addEventListener('click', () => {
    $('resultBox').style.display = 'none';
    selectedProject = null;
    renderSelected();
    renderProjects();
  });
  $('refreshOrdersBtn').addEventListener('click', () => loadOrders().then(() => toast('已刷新')));

  if (token) {
    // 校验已保存的密码是否仍有效
    fetch('/api/admin/orders', { headers: { 'x-admin-token': token } })
      .then((r) => {
        if (r.ok) { showAdmin(); loadOrders(); }
        else showLogin();
      })
      .catch(() => showLogin());
  } else {
    showLogin();
  }
}

init();
