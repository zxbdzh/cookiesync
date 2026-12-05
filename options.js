/**
 * 设置页
 * ================
 * 全局配置 + 已启用站点列表。站点级的东西都在 popup 里改。
 */

import { loadCfg, saveCfg, listRules } from './src/core.js';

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

await fill();
await renderSites();
