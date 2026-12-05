/**
 * 设置页
 * ================
 * 全局配置 + 已启用站点列表。站点级的东西都在 popup 里改。
 */

import { loadCfg, saveCfg, listRules, putRule } from './src/core.js';

const $ = (id) => document.getElementById(id);

const call = async (type, extra) => {
  try {
    return await chrome.runtime.sendMessage(Object.assign({ type }, extra || {}));
  } catch (e) {
    return { ok: false, error: String(e) };
  }
};

function msg(text, kind) {
  const el = $('msg');
  el.textContent = text;
  el.className = kind || '';
}

/** 请求通道域名的访问权限（manifest 里已经给了 all_urls，这里只是兜底） */
async function ensureOrigin(raw) {
  if (!raw) return true;
  try {
    const u = new URL(raw);
    const pattern = `${u.protocol}//${u.hostname}/*`;
    if (await chrome.permissions.contains({ origins: [pattern] })) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

const fmt = (ts) => (ts ? new Date(ts).toLocaleString() : '—');

async function fill() {
  const cfg = await loadCfg();
  $('davUrl').value = cfg.webdavUrl || '';
  $('davUser').value = cfg.webdavUser || '';
  $('davPass').value = cfg.webdavPass || '';
  $('hubUrl').value = cfg.hubUrl || '';
  $('hubKey').value = cfg.hubKey || '';
  $('useSyncStorage').checked = !!cfg.useSyncStorage;
  $('encrypt').checked = cfg.encrypt !== false;
  $('passphrase').value = cfg.passphrase || '';
  $('deviceName').value = cfg.deviceName || '';
}

async function renderSites() {
  const rules = await listRules();
  const box = $('sites');

  if (!rules.length) {
    box.innerHTML = '<div class="empty">还没有启用任何站点。</div>';
    return;
  }

  box.innerHTML = `
    <table>
      <thead>
        <tr><th>站点</th><th>状态</th><th>同步项</th><th>最近同步</th><th></th></tr>
      </thead>
      <tbody>
        ${rules
          .map(
            (r) => `
          <tr>
            <td class="mono">${escapeHtml(new URL(r.origin).hostname)}</td>
            <td><span class="tag ${r.enabled ? 'on' : 'off'}">${r.enabled ? '同步中' : '已停止'}</span></td>
            <td>${r.syncCookies ? `cookie ${(r.cookieNames || []).length || '全部'}` : ''}${
              r.syncHeaders && (r.headerNames || []).length
                ? ` · header ${r.headerNames.length}`
                : ''
            }</td>
            <td>${fmt(r.lastSyncAt)}</td>
            <td style="text-align:right">
              <button class="sm" data-toggle="${escapeHtml(r.origin)}">${r.enabled ? '停止' : '启用'}</button>
              <button class="sm danger" data-del="${escapeHtml(r.origin)}">删除</button>
            </td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`;

  box.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const origin = btn.dataset.toggle;
      const rule = rules.find((r) => r.origin === origin);
      await call(rule && rule.enabled ? 'site-disable' : 'site-enable', { origin });
      await renderSites();
    });
  });

  box.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const origin = btn.dataset.del;
      if (!confirm(`删除 ${origin} 的规则？网盘里的数据不会删。`)) return;
      await call('rule-delete', { origin });
      await renderSites();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ============ 事件 ============ */

$('save').addEventListener('click', async () => {
  const dav = $('davUrl').value.trim();
  const hub = $('hubUrl').value.trim();
  const ok1 = await ensureOrigin(dav);
  const ok2 = await ensureOrigin(hub);
  if (!ok1 || !ok2) msg('没有拿到通道域名的访问权限，同步会失败', 'err');

  await saveCfg({
    webdavUrl: dav,
    webdavUser: $('davUser').value.trim(),
    webdavPass: $('davPass').value,
    hubUrl: hub,
    hubKey: $('hubKey').value.trim(),
    useSyncStorage: $('useSyncStorage').checked,
    encrypt: $('encrypt').checked,
    passphrase: $('passphrase').value,
  });
  await call('cfg-changed');
  msg('已保存', 'ok');
});

$('test').addEventListener('click', async () => {
  msg('测试中…');
  const r = await call('test-channel', { origin: 'https://example.com' });
  if (r && r.ok) {
    msg(
      `通道 ${r.channel} 正常${r.hasData ? '，已有数据' : '，暂无数据'}${r.encrypted ? '（已加密）' : ''}`,
      'ok'
    );
  } else {
    msg(`失败：${(r && r.error) || '未知错误'}`, 'err');
  }
});

$('saveOther').addEventListener('click', async () => {
  await saveCfg({ deviceName: $('deviceName').value.trim() });
  msg('已保存', 'ok');
});

/* ============================================================
 * 模板导入导出（配合 mcp/server.mjs）
 * ========================================================== */

function tplMsg(text, kind) {
  const el = $('tplMsg');
  el.textContent = text;
  el.style.color = kind === 'err' ? '#b91c1c' : kind === 'ok' ? '#15803d' : '';
}

$('exportTpl').addEventListener('click', async () => {
  const rules = await listRules();
  if (!rules.length) {
    tplMsg('还没有任何站点规则可以导出', 'err');
    return;
  }

  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    templates: rules.map((r) => ({ origin: r.origin, rule: r })),
  };

  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'cookiesync-templates.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  tplMsg(`已导出 ${rules.length} 条规则。把这个文件交给 Agent，它能读到你的现状`, 'ok');
});

/** 两种形状都认：{templates:[{origin,rule}]} 和 {rules:{origin:rule}} */
function normalizeImport(parsed) {
  const list = [];
  if (parsed && Array.isArray(parsed.templates)) {
    for (const t of parsed.templates) {
      if (t && t.origin) list.push({ origin: t.origin, rule: t.rule || t });
    }
  } else if (parsed && parsed.rules && typeof parsed.rules === 'object') {
    for (const [origin, rule] of Object.entries(parsed.rules)) {
      list.push({ origin, rule: rule || {} });
    }
  }
  return list.filter((x) => /^https?:\/\/[^/]+$/.test(x.origin));
}

async function importTemplates(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    tplMsg(`不是合法 JSON：${String(e).slice(0, 80)}`, 'err');
    return 0;
  }

  const list = normalizeImport(parsed);
  if (!list.length) {
    tplMsg('没找到可用条目（需要 templates 数组或 rules 对象，且 origin 形如 https://x.com）', 'err');
    return 0;
  }

  let n = 0;
  for (const item of list) {
    // 导入即启用：模板的语义就是「导进来就能用」
    await putRule(item.origin, { ...item.rule, enabled: true });
    await call('site-enable', { origin: item.origin });
    n += 1;
  }
  await renderSites();
  tplMsg(
    `已导入 ${n} 条并启用。打开这些站点时会自动采集；如果那边还没登录，先登录一次`,
    'ok'
  );
  return n;
}

$('importTpl').addEventListener('click', () => $('importFile').click());

$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const text = await file.text();
  await importTemplates(text);
  e.target.value = ''; // 允许再次选同一个文件
});

$('importPaste').addEventListener('click', async () => {
  const text = $('pasteBox').value.trim();
  if (!text) {
    tplMsg('先粘贴 JSON', 'err');
    return;
  }
  const n = await importTemplates(text);
  if (n) $('pasteBox').value = '';
});

await fill();
await renderSites();
