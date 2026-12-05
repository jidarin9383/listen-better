const $ = (id) => document.getElementById(id);
const STATE = { ok: '已收录', skipped: '已跳过', challenge: '需要验证', error: '失败' };
const RUN = {
  scheduled: '已排队，即将开始',
  running: '进行中',
  waiting_challenge: '当前页正在等待你手动完成验证，通过后会自动收录并继续下一页。',
  cancelled: '已停止',
  waiting_window: '等待打开 Chrome 窗口后自动继续',
  done: '已完成',
  challenge: '遇到验证，已暂停（请在留下的标签页里手动完成）'
};
const time = (at) => (at ? new Date(at).toLocaleString('zh-CN') : '—');

function show(text, cls) {
  const box = $('connection');
  box.hidden = false;
  box.className = `status ${cls}`;
  box.textContent = text;
}

let weeklyBusy = false;
const activeStatuses = ['scheduled', 'running', 'waiting_challenge', 'waiting_window'];
function renderWeekly(weekly, run) {
  const active = activeStatuses.includes(run?.status);
  const weeklyRun = run?.phase === 'weekly' ? run : null;
  const charts = weekly?.chartTargets ?? [];
  const details = weekly?.detailTargets ?? [];
  $('weekly-freshness').textContent = weekly
    ? `RYM 最近收录 ${time(weekly.lastRymCaptureAt)} · AOTY 最近收录 ${time(weekly.lastAotyCaptureAt)}。${weekly.isDue ? ' 建议本周补抓。' : ''}`
    : '连接服务端后可查看巡检队列。';
  $('weekly-queue-summary').textContent = weekly
    ? `核心榜单 ${charts.length} 页 · 差 1 票候选详情 ${details.length} 页（共 ${weekly.nearMissCount} 张候选）· 上限 ${weekly.maxPages} 页`
    : '';
  $('weekly-queue').replaceChildren(...(weekly?.targets ?? []).map((item) => {
    const li = document.createElement('li');
    li.textContent = `${item.source.toUpperCase()} · ${item.label}`;
    return li;
  }));
  $('weekly-all').disabled = weeklyBusy || active || !weekly?.targets?.length;
  $('weekly-charts').disabled = weeklyBusy || active || !charts.length;
  $('weekly-charts').textContent = `仅巡检核心榜单（${weekly ? charts.length : 3} 页）`;
  $('weekly-stop').disabled = weeklyBusy || !weeklyRun || !active;
  const summary = $('weekly-run');
  if (!weeklyRun) {
    summary.textContent = active ? '另一项巡检正在进行。' : '';
    return;
  }
  const status = weeklyRun.status === 'challenge' ? '等待验证超过 10 分钟，巡检已结束。' : RUN[weeklyRun.status];
  const position = ['running', 'waiting_challenge'].includes(weeklyRun.status)
    ? Math.min(weeklyRun.index + 1, weeklyRun.queue.length) : weeklyRun.index;
  const skipped = weeklyRun.results.filter(({ state }) => state === 'skipped').length;
  summary.textContent = `${status} · ${position}/${weeklyRun.queue.length} 页 · 成功收录 ${weeklyRun.capturedCount} 页 · 跳过 ${skipped} 页 · 新增 ${weeklyRun.addedTotal}、更新 ${weeklyRun.updatedTotal}`;
}

async function render() {
  const s = await chrome.storage.local.get(['server', 'token', 'config', 'run', 'recent', 'lastContact', 'lastError', 'lastRunDate']);
  if (document.activeElement !== $('server')) $('server').value = s.server || '';
  if (document.activeElement !== $('token')) $('token').value = s.token || '';
  renderWeekly(s.config?.weeklyCheckup, s.run);
  const refresh = s.config?.refresh;
  const backfill = s.config?.detailBackfill;
  const formatRunSummary = (run) => {
    if (!run) return '—';
    const phaseLabel = run.phase === 'backfill' ? '详情补抓' : '榜单刷新';
    const statusLabel = RUN[run.status] || run.status;
    if (run.status === 'running' && Array.isArray(run.queue) && run.queue.length) {
      return `${time(run.startedAt)} · ${statusLabel}（${phaseLabel} ${Math.min(run.index + 1, run.queue.length)}/${run.queue.length}）`;
    }
    return `${time(run.startedAt)} · ${phaseLabel} · ${statusLabel}`;
  };
  const rows = [
    ['巡检状态', refresh ? (refresh.enabled ? `已开启，每天 ${refresh.hour}:00 后执行` : '未开启') : '尚未读取「听点好的」配置'],
    ['巡检页面', refresh?.targets?.length ? refresh.targets.join('\n') : '—'],
    ['详情补抓', backfill?.enabled ? `已开启（每批 ${backfill.batchSize} 页 · 待补 ${backfill.pendingCount ?? 0} 个链接 · 榜后自动接力并每 30 分钟续补）` : '未开启'],
    ['上次巡检', formatRunSummary(s.run?.phase === 'weekly' ? null : s.run)],
    ['最近联系', s.lastError ? `${time(s.lastContact)}（失败：${s.lastError}）` : time(s.lastContact)]
  ];
  $('refresh').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v; dd.style.whiteSpace = 'pre-wrap'; dd.style.margin = '0';
    return [dt, dd];
  }));
  const customOrigins = Array.isArray(s.config?.customOrigins) ? s.config.customOrigins : [];
  const customBox = $('custom-origins-box');
  if (customBox) {
    customBox.hidden = customOrigins.length === 0;
    if (customOrigins.length) {
      const nodes = await Promise.all(customOrigins.map(async (origin) => {
        const row = document.createElement('div');
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.justifyContent = 'space-between';
        row.style.gap = '8px';
        row.style.margin = '4px 0';
        const label = document.createElement('span');
        label.textContent = origin;
        const ok = await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false);
        const btn = document.createElement('button');
        btn.className = ok ? 'secondary' : '';
        btn.style.marginTop = '0';
        btn.textContent = ok ? '已授权 ✓' : '一键授权读取';
        btn.disabled = ok;
        btn.addEventListener('click', async () => {
          const granted = await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
          if (granted) await render();
        });
        row.append(label, btn);
        return row;
      }));
      $('custom-origins').replaceChildren(...nodes);
    }
  }
  const recent = s.recent || [];
  if (recent.length) {
    $('recent').replaceChildren(...recent.map((r) => {
      const li = document.createElement('li');
      const tag = document.createElement('strong'); tag.className = r.state; tag.textContent = STATE[r.state] || r.state;
      const meta = document.createElement('small'); meta.textContent = ` ${time(r.at)} · ${r.message}`;
      const url = document.createElement('div'); url.className = 'muted'; url.textContent = r.url;
      li.append(tag, meta, url);
      return li;
    }));
  }
}

$('save').addEventListener('click', async () => {
  let origin;
  try {
    const url = new URL($('server').value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    origin = url.origin;
  } catch {
    show('地址格式不对，示例：http://192.168.1.10:3210', 'error');
    return;
  }
  const token = $('token').value.trim();
  if (!/^(?:lb|ar)_[A-Za-z0-9_-]{20,100}$/.test(token)) {
    show('配对令牌格式不对，请从「听点好的」复制完整令牌', 'error');
    return;
  }
  // Only the configured Listen Better origin is granted, not every site.
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) {
    show('需要允许扩展访问这个「听点好的」地址才能发送页面', 'error');
    return;
  }
  await chrome.storage.local.set({ server: origin, token });
  const result = await chrome.runtime.sendMessage({ type: 'tick-now' });
  const { lastError } = await chrome.storage.local.get('lastError');
  if (result?.error || lastError) show(`连接失败：${result?.error || lastError}`, 'error');
  else show('已连接。之后打开支持的页面将自动收录，图标会显示 ✓ / ! / ✗。', 'ok');
  await render();
});

$('run').addEventListener('click', async () => {
  const result = await chrome.runtime.sendMessage({ type: 'run-now' });
  if (result?.error) show(result.error, 'error');
  else show('已开始巡检：将在后台逐页打开配置页面，每页间隔 30–75 秒。', 'ok');
  await render();
});

$('backfill').addEventListener('click', async () => {
  const result = await chrome.runtime.sendMessage({ type: 'backfill-now' });
  if (result?.error) show(result.error, 'error');
  else show('已开始低频补抓入选专辑详情页（间隔 30–75 秒），遇验证即停。', 'ok');
  await render();
});

async function weeklyAction(message) {
  if (weeklyBusy) return;
  weeklyBusy = true;
  const error = $('weekly-error');
  error.hidden = true;
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (result?.error) throw new Error(result.error);
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    weeklyBusy = false;
    await render();
  }
}

$('weekly-all').addEventListener('click', () => weeklyAction({ type: 'weekly-checkup', mode: 'all' }));
$('weekly-charts').addEventListener('click', () => weeklyAction({ type: 'weekly-checkup', mode: 'charts' }));
$('weekly-stop').addEventListener('click', () => weeklyAction({ type: 'cancel-run' }));

chrome.storage.onChanged.addListener(render);
void render();
void chrome.storage.local.get(['server', 'token']).then(async ({ server, token }) => {
  if (!server || !token) return;
  const result = await chrome.runtime.sendMessage({ type: 'config-now' });
  if (result?.error) show(result.error, 'error');
}).catch(() => show('无法读取服务端巡检配置', 'error'));
