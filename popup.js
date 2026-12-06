/**
 * 站点面板
 * ================
 * 核心就一个开关：这个站点要不要同步。
 * 没点之前，扩展不会读它的任何数据。
 */

import { presetFor } from './src/core.js';

const $ = (id) => document.getElementById(id);

const call = async (type, extra) => {
  try {
    return await chrome.runtime.sendMessage(Object.assign({ type }, extra || {}));
  } catch (e) {
    return { error: String(e) };
  }
};

const DOT = { ok: '#22c55e', idle: '#94a3b8', error: '#ef4444' };

let origin = '';
let info = null;

const fmtTime = (ts) => {
  if (!ts) return '从未';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const short = (v) => {
  const s = String(v || '');
  if (!s) return '';
  return s.length <= 10 ? '***' : `${s.slice(0, 6)}…${s.slice(-4)}`;
};

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !/^https?:/i.test(tab.url)) {
    $('unsupported').classList.remove('hidden');
    return;
  }
  origin = new URL(tab.url).origin;
  $('main').classList.remove('hidden');
  await refresh();
}

async function refresh() {
  info = await call('site-info', { origin });
  if (!info || info.error) {
    $('state').innerHTML = `<span class="err">读不到状态：${info && info.error}</span>`;
    return;
  }
  render();
}

function renderPreset() {
  const p = presetFor(origin);
  const box = $('presetBox');
  if (!p) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  $('presetNote').textContent = `${p.label}：${p.note}`;
}

function render() {
  renderPreset();

  const { rule, stat, channel } = info;
  const enabled = !!(rule && rule.enabled);

  $('host').textContent = new URL(origin).hostname;
  $('host').title = origin;

  const dot = $('dot');
  dot.style.background = !enabled ? '#94a3b8' : DOT[stat.lastResult] || DOT.ok;
  // ok 状态让圆点轻微呼吸；停止或出错时静止，避免持续闪烁干扰。
  dot.className = enabled && stat.lastResult !== 'error' ? 'dot ok' : 'dot';

  const toggle = $('toggle');
  toggle.textContent = enabled ? '停止同步' : '开始同步';
  toggle.className = enabled ? 'stop' : 'primary';

  // 未启用时把选项区灰掉，避免误以为已经在同步
  const opts = $('opts');
  opts.style.opacity = enabled ? '1' : '0.45';
  opts.style.pointerEvents = enabled ? 'auto' : 'none';

  const rc = rule || { syncCookies: true, syncHeaders: true, cookieNames: [], headerNames: [] };
  $('syncCookies').checked = !!rc.syncCookies;
  $('syncHeaders').checked = !!rc.syncHeaders;

  const cookieNames = rc.cookieNames || [];
  $('cookieInfo').textContent = cookieNames.length
    ? `已选 ${cookieNames.length} 项：${cookieNames.join(', ')}`
    : '全部（未筛选）';

  const hNames = (rc.headerNames || []).map((x) => x.toLowerCase());
  $('headerInfo').textContent = hNames.length ? `已选 ${hNames.length} 项` : '未选';

  renderHeaders(hNames, stat);

  $('ch').textContent =
    channel === 'webdav' ? 'WebDAV' : channel === 'hub' ? 'Hub' : channel === 'sync' ? 'Chrome 同步' : '未配置';

  const stateText = !enabled
    ? '未启用'
    : stat.lastResult === 'ok'
      ? `正常 · ${fmtTime(stat.syncedAt)}`
      : stat.lastResult === 'error'
        ? `<span class="err">${stat.lastError || '出错'}</span>`
        : `${stat.lastResult} · ${fmtTime(stat.syncedAt)}`;
  $('state').innerHTML = stateText;
  // 错误信息可能超出一行，截断后仍能用悬停看到全文。
  $('state').title = $('state').textContent;

  $('sync').disabled = !enabled;
  $('pull').disabled = !enabled;

  const log = $('log');
  if (Array.isArray(stat.events) && stat.events.length) {
    log.innerHTML = stat.events
      .slice(0, 5)
      .map((e) => `<div>${new Date(e.t).toLocaleTimeString()} ${escapeHtml(e.text)}</div>`)
      .join('');
  } else {
    log.textContent = enabled ? '暂无记录' : '点「开始同步」后才会开始工作';
  }
}

function renderHeaders(selected, stat) {
  const captured = stat.headers || {};
  // 合并：已选的 + 已经抓到的，去重
  const all = [...new Set([...selected, ...Object.keys(captured)])].sort();

  const box = $('hlist');
  if (!all.length) {
    box.innerHTML = `<div class="muted" style="font-size:11px;padding:2px 0">
      还没发现 header。打开页面操作几下（登录、翻页），会自动识别。
    </div>`;
    return;
  }

  box.innerHTML = all
    .map((n) => {
      const on = selected.includes(n);
      const v = captured[n];
      return `<div class="hitem">
        <input type="checkbox" data-name="${escapeAttr(n)}" ${on ? 'checked' : ''} />
        <span class="n">${escapeHtml(n)}</span>
        <span class="v">${v ? escapeHtml(v) : '未捕获'}</span>
      </div>`;
    })
    .join('');

  box.querySelectorAll('input[type=checkbox]').forEach((el) => {
    el.addEventListener('change', async () => {
      const name = el.dataset.name;
      const cur = new Set((info.rule && info.rule.headerNames) || []);
      if (el.checked) cur.add(name);
      else cur.delete(name);
      await call('rule-update', { origin, patch: { headerNames: [...cur] } });
      await refresh();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

/* ============ 事件 ============ */

$('toggle').addEventListener('click', async () => {
  const btn = $('toggle');
  const enabled = info && info.rule && info.rule.enabled;
  btn.disabled = true;
  btn.textContent = enabled ? '停止中…' : '启动中…';
  await call(enabled ? 'site-disable' : 'site-enable', { origin });
  btn.disabled = false;
  await refresh();
});

$('syncCookies').addEventListener('change', async (e) => {
  await call('rule-update', { origin, patch: { syncCookies: e.target.checked } });
  await refresh();
});

$('syncHeaders').addEventListener('change', async (e) => {
  await call('rule-update', { origin, patch: { syncHeaders: e.target.checked } });
  await refresh();
});

$('sync').addEventListener('click', async () => {
  const btn = $('sync');
  btn.disabled = true;
  btn.textContent = '同步中…';
  await call('sync-now', { origin, direction: 'both' });
  btn.textContent = '立即同步';
  btn.disabled = false;
  await refresh();
});

$('pull').addEventListener('click', async () => {
  const btn = $('pull');
  btn.disabled = true;
  btn.textContent = '拉取中…';
  // 用户明确要求用云端覆盖本机，传 force 跳过版本检查。
  await call('sync-now', { origin, direction: 'pull', force: true });
  btn.textContent = '用云端覆盖';
  btn.disabled = false;
  await refresh();
});

$('opt').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

$('applyPreset').addEventListener('click', async () => {
  const p = presetFor(origin);
  if (!p) return;
  await call('rule-update', { origin, patch: p.rule });
  // 套用预设通常就是要开始同步，顺手打开
  await call('site-enable', { origin });
  await refresh();
});

$('clear').addEventListener('click', async () => {
  if (
    !confirm(
      `清掉本机 ${origin} 的 cookie 和请求头记录？\n\n云端数据不受影响。\n如果这个站点的登录页见到失效 cookie 会跳走，这一步能让你重新进登录页。`
    )
  ) {
    return;
  }
  const r = await call('clear-local', { origin });
  await refresh();
  alert(`已清除 ${(r && r.cleared) || 0} 条记录`);
});

$('del').addEventListener('click', async () => {
  if (!confirm(`删除 ${origin} 的同步规则？\n已上传的云端数据不会删除。`)) return;
  await call('rule-delete', { origin });
  await refresh();
});

init();
setInterval(() => {
  if (info && info.rule && info.rule.enabled) refresh();
}, 2500);
