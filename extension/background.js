// Listen Better extension worker.
// A: pages opened by the user are forwarded to Listen Better (content.js -> here -> /api/ext/capture).
// B: an optional, server-configured daily refresh opens a few chart pages in background tabs.
//    It stops at the first verification challenge and leaves that tab for the user; it never solves challenges.

const VERSION = chrome.runtime.getManifest().version;
const TICK_MINUTES = 30;
const PAGE_TIMEOUT_MS = 2 * 60 * 1000;
const GAP_MIN_MS = 30 * 1000;
const GAP_MAX_MS = 75 * 1000;
const FOREGROUND_GAP_MIN_MS = 2500;
const FOREGROUND_GAP_MAX_MS = 4500;
const FOREGROUND_CHALLENGE_TIMEOUT_MS = 10 * 60 * 1000;
const START_JITTER_MS = 10 * 60 * 1000;
const AUTO_BACKFILL_COOLDOWN_MS = 25 * 60 * 1000;
const RETRY_DELAYS_MS = [3000, 8000, 15000];
const RECENT_LIMIT = 20;

const BADGE = {
  sending: { text: '…', color: '#6b7280' },
  ok: { text: '✓', color: '#16a34a' },
  skipped: { text: '✓', color: '#6b7280' },
  challenge: { text: '!', color: '#d97706' },
  error: { text: '✗', color: '#dc2626' }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toLocaleDateString('sv-SE'); // local YYYY-MM-DD
const random = (min, max) => Math.round(min + Math.random() * (max - min));
const sourceOf = (url) => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('rateyourmusic.com')) return 'rym';
    if (host.endsWith('albumoftheyear.org')) return 'aoty';
    if (host.endsWith('pitchfork.com')) return 'pitchfork';
    if (host === 'daily.bandcamp.com') return 'bandcamp_daily';
    if (host.endsWith('stereogum.com')) return 'stereogum';
    if (host.endsWith('thequietus.com')) return 'the_quietus';
    if (host.endsWith('sputnikmusic.com')) return 'sputnikmusic';
    if (host.endsWith('anydecentmusic.com')) return 'anydecentmusic';
    if (host === 'music.douban.com') return 'douban';
    return `custom:${host.replace(/^www\./, '') || 'site'}`;
  } catch {
    return 'custom:site';
  }
};
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

async function badge(state, tabId) {
  const b = BADGE[state];
  const target = tabId === undefined ? {} : { tabId };
  try {
    await chrome.action.setBadgeText({ ...target, text: b.text });
    await chrome.action.setBadgeBackgroundColor({ ...target, color: b.color });
  } catch {
    // Tab was closed meanwhile.
  }
}

async function remember(entry) {
  const { recent = [] } = await chrome.storage.local.get('recent');
  await chrome.storage.local.set({ recent: [{ ...entry, at: new Date().toISOString() }, ...recent].slice(0, RECENT_LIMIT) });
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, init = {}) {
  const { server, token } = await chrome.storage.local.get(['server', 'token']);
  if (!server || !token) throw new ApiError(0, '扩展尚未配置「听点好的」地址和配对令牌');
  let response;
  try {
    response = await fetch(server + path, {
      ...init,
      headers: { ...(init.headers || {}), authorization: `Bearer ${token}`, 'x-listen-better-extension': VERSION }
    });
  } catch {
    throw new ApiError(0, `无法连接「听点好的」（${server}）`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, body.error || `HTTP ${response.status}`);
  return body;
}

// ---------- A: forward pages ----------

async function submitPage(url, html) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api('/api/ext/capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, html })
      });
    } catch (e) {
      // 409: Listen Better is running another job and holds the library lock.
      if (e instanceof ApiError && e.status === 409 && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw e;
    }
  }
}

async function handlePage(tabId, url, html) {
  await badge('sending', tabId);
  try {
    const result = await submitPage(url, html);
    if (result.status === 'skipped') {
      await badge('skipped', tabId);
      await remember({ url, state: 'skipped', message: '30 分钟内已收录过，跳过' });
      return { state: 'skipped', reason: 'recent' };
    }
    const r = result.receipt;
    await badge('ok', tabId);
    await chrome.storage.local.remove('lastChallengeDate');
    await remember({ url, state: 'ok', message: `${r.albums.length} 条评分证据，新增 ${r.added}、更新 ${r.updated}` });
    return { state: 'ok', captured: result.status === 'captured', added: r.added, updated: r.updated };
  } catch (e) {
    const challenge = e instanceof ApiError && e.status === 422 && /验证/.test(e.message);
    await badge(challenge ? 'challenge' : 'error', tabId);
    await remember({ url, state: challenge ? 'challenge' : 'error', message: e.message });
    return { state: challenge ? 'challenge' : 'error' };
  }
}

async function handleChallenge(tabId, url) {
  await badge('challenge', tabId);
  await serializeRun(() => onTabResult(tabId, { state: 'challenge' }, url));
  await remember({ url, state: 'challenge', message: '页面需要验证，请在这个标签页里手动完成' });
  await api('/api/ext/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: sourceOf(url), state: 'challenge', message: '浏览器扩展遇到验证页，请在 Chrome 中打开该页面手动完成一次', url })
  }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'page' && tabId !== undefined) {
    handlePage(tabId, message.url, message.html).then(result =>
      serializeRun(() => onTabResult(tabId, result, message.url)));
  } else if (message?.type === 'challenge' && tabId !== undefined) {
    void handleChallenge(tabId, message.url);
  } else if (message?.type === 'run-now') {
    serializeRun(() => startRun(true)).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  } else if (message?.type === 'backfill-now') {
    serializeRun(() => startRun(true, null, { backfillOnly: true })).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  } else if (message?.type === 'weekly-checkup') {
    startWeeklyCheckup(message.mode).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  } else if (message?.type === 'cancel-run') {
    serializeRun(cancelRun).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  } else if (message?.type === 'config-now') {
    fetchAndStoreConfig().then(() => sendResponse({ ok: true }), (e) => sendResponse({ error: e.message }));
    return true;
  } else if (message?.type === 'tick-now') {
    serializeRun(tick).then(() => sendResponse({ ok: true }), (e) => sendResponse({ error: e.message }));
    return true;
  }
  return false;
});

// ---------- B: scheduled refresh & detail-page relay ----------

async function fetchAndStoreConfig() {
  const config = await api('/api/ext/config');
  await chrome.storage.local.set({ config, lastContact: new Date().toISOString(), lastError: null });
  return config;
}

function uniqueUrls(list) {
  return [...new Set(Array.isArray(list) ? list : [])];
}

// A capture, timeout, or tab removal can arrive while another event is updating the same run.
let runOperation = Promise.resolve();
function serializeRun(operation) {
  const next = runOperation.then(operation);
  runOperation = next.catch(() => {});
  return next;
}

let stepTimer;
async function clearStep() {
  clearTimeout(stepTimer);
  await chrome.alarms.clear('run-step');
}

async function scheduleStep(delay, foreground = false) {
  await chrome.alarms.create('run-step', { when: Date.now() + delay });
  if (foreground) {
    // The short timer sets the normal cadence; the alarm recovers if the worker restarts.
    stepTimer = setTimeout(() => void serializeRun(step), delay);
  }
}

const ACTIVE_STATUSES = ['scheduled', 'running', 'waiting_challenge'];
const STALE_RUN_GRACE_MS = 2 * 60 * 1000;

async function getRun() {
  return (await chrome.storage.local.get('run')).run || null;
}
async function setRun(run) {
  run.updatedAt = new Date().toISOString();
  await chrome.storage.local.set({ run });
}

async function getTargetWindowId() {
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (!Array.isArray(wins) || !wins.length) return null;
    const focused = wins.find((w) => w.focused && typeof w.id === 'number');
    return focused?.id ?? wins.find((w) => typeof w.id === 'number')?.id ?? null;
  } catch {
    return null;
  }
}

async function isRunActivelyInFlight(run) {
  if (!run || !ACTIVE_STATUSES.includes(run.status)) return false;
  if (run.status === 'waiting_challenge') return true;
  const [stepAlarm, timeoutAlarm] = await Promise.all([
    chrome.alarms.get('run-step'),
    chrome.alarms.get('run-timeout')
  ]);
  if (stepAlarm || timeoutAlarm) return true;
  const updatedMs = Date.parse(run.updatedAt || run.startedAt || '') || 0;
  if (updatedMs && Date.now() - updatedMs < STALE_RUN_GRACE_MS) return true;
  // Clear orphaned run left without alarms (e.g. after a service worker reload or closed-window failure).
  run.status = 'done';
  run.finishedAt = run.finishedAt || new Date().toISOString();
  run.tabId = null;
  await setRun(run);
  return false;
}

async function resumeWaitingRun() {
  const run = await getRun();
  if (!run || run.status !== 'waiting_window') return false;
  const windowId = await getTargetWindowId();
  if (windowId === null) return false;
  run.status = 'scheduled';
  run.tabId = null;
  await setRun(run);
  await scheduleStep(2000, run.foreground);
  return true;
}

async function tick() {
  let config;
  try {
    config = await fetchAndStoreConfig();
  } catch (e) {
    await chrome.storage.local.set({ lastError: e.message });
    return;
  }
  const refresh = config.refresh || {};
  const backfill = config.detailBackfill || {};
  if (refresh.enabled !== true && backfill.enabled !== true) return;
  if (await resumeWaitingRun()) return;
  const run = await getRun();
  if (await isRunActivelyInFlight(run)) return;
  if ((await getTargetWindowId()) === null) return;

  const chartTargets = uniqueUrls(refresh.targets);
  const backfillTargets = uniqueUrls(backfill.targets);
  const { lastRunDate, lastChallengeDate, lastAutoBackfillAt } = await chrome.storage.local.get([
    'lastRunDate',
    'lastChallengeDate',
    'lastAutoBackfillAt'
  ]);

  if (refresh.enabled === true && chartTargets.length && lastRunDate !== today() && new Date().getHours() >= refresh.hour) {
    await startRun(false, chartTargets, { backfillOnly: false });
    return;
  }

  if (
    backfill.enabled === true &&
    backfillTargets.length &&
    lastChallengeDate !== today() &&
    (!lastAutoBackfillAt || Date.now() - lastAutoBackfillAt >= AUTO_BACKFILL_COOLDOWN_MS)
  ) {
    await chrome.storage.local.set({ lastAutoBackfillAt: Date.now() });
    await startRun(false, backfillTargets, { backfillOnly: true, noJitter: true });
  }
}

async function startWeeklyCheckup(mode = 'all') {
  if (!['all', 'charts', 'details'].includes(mode)) return { error: '巡检模式无效' };
  const config = await fetchAndStoreConfig();
  const weekly = config.weeklyCheckup;
  const items = mode === 'charts' ? weekly?.chartTargets : mode === 'details' ? weekly?.detailTargets : weekly?.targets;
  const targets = uniqueUrls(Array.isArray(items) ? items.map(item => item?.url).filter(url => typeof url === 'string') : []).slice(0, 10);
  if (!targets.length) return { error: '当前没有可巡检的页面' };
  return serializeRun(() => startRun(true, targets, { foreground: true }));
}

async function cancelRun() {
  const run = await getRun();
  if (!run || (!ACTIVE_STATUSES.includes(run.status) && run.status !== 'waiting_window')) return { ok: true };
  await clearStep();
  await chrome.alarms.clear('run-timeout');
  const tabId = run.tabId;
  const keepTab = run.status === 'waiting_challenge';
  run.status = 'cancelled';
  run.finishedAt = new Date().toISOString();
  run.tabId = null;
  await setRun(run);
  if (tabId != null && !keepTab) await chrome.tabs.remove(tabId).catch(() => {});
  return { ok: true };
}

async function startRun(manual, targets, opts = {}) {
  const current = await getRun();
  if (await isRunActivelyInFlight(current)) return { error: '已有巡检正在进行' };
  const backfillOnly = Boolean(opts.backfillOnly);
  if (current?.foreground && current.status === 'waiting_window') return { error: '前台巡检正在等待 Chrome 窗口' };
  if (manual && !opts.foreground) {
    await chrome.storage.local.remove('lastChallengeDate');
  }
  let phase = opts.foreground ? 'weekly' : backfillOnly ? 'backfill' : 'charts';
  if (!targets) {
    const config = await fetchAndStoreConfig();
    if (backfillOnly) {
      targets = config?.detailBackfill?.enabled ? uniqueUrls(config.detailBackfill.targets) : [];
    } else {
      const charts = uniqueUrls(config?.refresh?.targets);
      if (charts.length) {
        targets = charts;
      } else if (config?.detailBackfill?.enabled) {
        phase = 'backfill';
        targets = uniqueUrls(config.detailBackfill.targets);
      } else {
        targets = [];
      }
    }
  } else {
    targets = uniqueUrls(targets);
  }
  if (!targets.length) {
    return { error: backfillOnly ? '当前没有需要补抓的已入选专辑详情页（或尚未开启详情页补抓开关）' : '没有配置要刷新的页面' };
  }
  // Mark the day first so an interrupted chart refresh is not retried every tick.
  if (!backfillOnly && !opts.foreground) {
    await chrome.storage.local.set({ lastRunDate: today() });
  }
  const delay = manual ? 0 : opts.noJitter ? random(3000, 15000) : random(0, START_JITTER_MS);
  await setRun({
    status: 'scheduled', phase, manual, queue: targets, index: 0, tabId: null,
    startedAt: new Date().toISOString(), results: [], blockedOrigins: [],
    ...(opts.foreground ? { foreground: true, capturedCount: 0, addedTotal: 0, updatedTotal: 0 } : {})
  });
  await scheduleStep(Math.max(delay, 1000), opts.foreground);
  return { ok: true };
}

async function step() {
  const run = await getRun();
  if (!run || !['scheduled', 'running'].includes(run.status) || run.tabId != null) return;
  if (run.foreground) await clearStep();
  const blocked = new Set(Array.isArray(run.blockedOrigins) ? run.blockedOrigins : []);
  while (run.index < run.queue.length && blocked.has(originOf(run.queue[run.index]))) {
    run.results.push({ url: run.queue[run.index], state: 'skipped' });
    run.index += 1;
  }
  if (run.index >= run.queue.length) {
    if (run.phase === 'charts') {
      try {
        const config = await fetchAndStoreConfig();
        const extra = config?.detailBackfill?.enabled
          ? uniqueUrls(config.detailBackfill.targets).filter((u) => !run.queue.includes(u) && !blocked.has(originOf(u)))
          : [];
        if (extra.length) {
          run.phase = 'backfill';
          run.queue.push(...extra);
          await setRun(run);
        }
      } catch {
        // Complete chart run cleanly if server config cannot be fetched right now.
      }
    }
    if (run.index >= run.queue.length) {
      run.status = blocked.size && !run.results.some((r) => r.state === 'ok' || r.reason === 'recent') ? 'challenge' : 'done';
      run.finishedAt = new Date().toISOString();
      await setRun(run);
      await fetchAndStoreConfig().catch(() => {});
      return;
    }
  }
  const windowId = await getTargetWindowId();
  if (windowId === null) {
    run.status = 'waiting_window';
    run.tabId = null;
    await setRun(run);
    return;
  }
  if (!run.manual) {
    // Pending alarms and window-open events can resume runs without passing through tick().
    const config = await fetchAndStoreConfig().catch(() => null);
    const phaseConfig = run.phase === 'backfill' ? config?.detailBackfill : config?.refresh;
    if (phaseConfig?.enabled !== true) {
      run.status = 'done';
      run.finishedAt = new Date().toISOString();
      await setRun(run);
      return;
    }
  }
  let tab;
  try {
    tab = await chrome.tabs.create({ windowId, url: run.queue[run.index], active: run.foreground === true });
  } catch {
    run.status = 'waiting_window';
    run.tabId = null;
    await setRun(run);
    return;
  }
  run.status = 'running';
  run.tabId = tab.id;
  run.timeoutAt = Date.now() + PAGE_TIMEOUT_MS;
  await setRun(run);
  await chrome.alarms.create('run-timeout', { when: run.timeoutAt });
}

async function onTabResult(tabId, { state, reason, captured, added = 0, updated = 0, tabRemoved = false }, url) {
  const run = await getRun();
  if (!run || !['running', 'waiting_challenge'].includes(run.status) || run.tabId !== tabId) return;
  if (run.foreground && state === 'challenge') {
    if (run.status === 'waiting_challenge') return;
    run.status = 'waiting_challenge';
    run.timeoutAt = Date.now() + FOREGROUND_CHALLENGE_TIMEOUT_MS;
    await setRun(run);
    await chrome.alarms.create('run-timeout', { when: run.timeoutAt });
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return;
  }
  if (run.status === 'waiting_challenge' && state === 'error') {
    await badge('challenge', tabId);
    return;
  }
  await chrome.alarms.clear('run-timeout');
  const currentUrl = url || run.queue[run.index];
  run.results.push({ url: currentUrl, state, ...(reason ? { reason } : {}) });
  if (state === 'challenge') {
    // Domain-isolated challenge pause: keep this challenged tab open for the user,
    // skip remaining pages on the same origin, and continue with unaffected sites.
    const blocked = new Set(Array.isArray(run.blockedOrigins) ? run.blockedOrigins : []);
    const failedOrigin = originOf(currentUrl);
    if (failedOrigin) blocked.add(failedOrigin);
    run.blockedOrigins = [...blocked];
    await chrome.storage.local.set({ lastChallengeDate: today() });
    await badge('challenge');

    const hasRemainingOtherSite = run.queue
      .slice(run.index + 1)
      .some((u) => !blocked.has(originOf(u)));
    if (hasRemainingOtherSite) {
      run.index += 1;
      run.tabId = null;
      await setRun(run);
      await chrome.alarms.create('run-step', { when: Date.now() + random(GAP_MIN_MS, GAP_MAX_MS) });
      return;
    }

    run.status = 'challenge';
    run.finishedAt = new Date().toISOString();
    run.tabId = null;
    await setRun(run);
    return;
  }
  if (run.foreground && captured) {
    run.capturedCount += 1;
    run.addedTotal += added;
    run.updatedTotal += updated;
  }
  run.index += 1;
  run.tabId = null;
  run.status = 'running';
  await setRun(run);
  if (!tabRemoved) await chrome.tabs.remove(tabId).catch(() => {});
  if (run.foreground && run.index === run.queue.length) {
    await step();
  } else {
    const gap = run.foreground ? random(FOREGROUND_GAP_MIN_MS, FOREGROUND_GAP_MAX_MS) : random(GAP_MIN_MS, GAP_MAX_MS);
    await scheduleStep(gap, run.foreground);
  }
}

const customCaptureSeen = new Set();
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.url) return;
  const origin = originOf(tab.url);
  if (!origin) return;
  const { config } = await chrome.storage.local.get('config');
  const customOrigins = Array.isArray(config?.customOrigins) ? config.customOrigins : [];
  if (!customOrigins.includes(origin)) return;
  const dedupKey = `${tabId}:${tab.url}`;
  if (customCaptureSeen.has(dedupKey)) return;
  const allowed = await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false);
  if (!allowed) return;
  customCaptureSeen.add(dedupKey);
  setTimeout(() => customCaptureSeen.delete(dedupKey), 15000);
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({ url: location.href, html: document.documentElement.outerHTML })
    });
    const res = injected?.[0]?.result;
    if (res?.html) {
      const result = await handlePage(tabId, res.url, res.html);
      await serializeRun(() => onTabResult(tabId, result, res.url));
    }
  } catch {
    // Permission declined or tab navigated away.
  }
});

async function handleRunTimeout(alarm) {
  const run = await getRun();
  if (run?.tabId == null || (run.timeoutAt && alarm.scheduledTime < run.timeoutAt)) return;
  if (run.status === 'waiting_challenge') {
    run.results.push({ url: run.queue[run.index], state: 'challenge' });
    run.status = 'challenge';
    run.finishedAt = new Date().toISOString();
    run.tabId = null;
    await setRun(run);
    return;
  }
  if (run.status === 'running') {
    await remember({ url: run.queue[run.index], state: 'error', message: '页面在 2 分钟内没有完成收录，已跳过' });
    await onTabResult(run.tabId, { state: 'error' });
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'tick') await serializeRun(tick);
  else if (alarm.name === 'run-step') await serializeRun(step);
  else if (alarm.name === 'run-timeout') await serializeRun(() => handleRunTimeout(alarm));
});

chrome.tabs.onRemoved.addListener((tabId) => serializeRun(async () => {
  const run = await getRun();
  if (run?.tabId === tabId) await onTabResult(tabId, { state: run.foreground ? 'skipped' : 'error', tabRemoved: true });
}));

chrome.windows.onCreated.addListener(() => {
  void serializeRun(resumeWaitingRun);
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

async function ensureTick() {
  if (!(await chrome.alarms.get('tick'))) await chrome.alarms.create('tick', { periodInMinutes: TICK_MINUTES, delayInMinutes: 1 });
  await serializeRun(resumeWaitingRun);
}
chrome.runtime.onInstalled.addListener(ensureTick);
chrome.runtime.onStartup.addListener(ensureTick);
