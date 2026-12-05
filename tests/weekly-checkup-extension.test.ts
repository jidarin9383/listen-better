import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const worker = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const charts = [
  'https://rateyourmusic.com/charts/top/album/2026/',
  'https://www.albumoftheyear.org/must-hear/'
];
const details = [
  'https://rateyourmusic.com/release/album/artist/title/',
  'https://www.albumoftheyear.org/album/1-title.php'
];
const all = [...charts, ...details];
const targets = (urls: string[]) => urls.map(url => ({ url }));
const weeklyCheckup = { targets: targets(all), chartTargets: targets(charts), detailTargets: targets(details) };
type Message = { type: string; mode?: string; url?: string; html?: string };
type Reply = { ok?: boolean; error?: string };
type Alarm = { name: string; scheduledTime: number };
type Listener = (message: Message, sender: { id: string; tab?: { id: number } }, reply: (value: Reply) => void) => boolean;
const event = { addListener: vi.fn() };

function harness({ refreshEnabled = false, backfillEnabled = false } = {}) {
  const storage: Record<string, unknown> = { server: 'https://server.example', token: 'test-extension-token' };
  const alarms = new Map<string, Alarm>();
  const timers = new Map<number, () => void>();
  let timerId = 0;
  let nextTab = 1;
  let onMessage: Listener;
  let onAlarm: (alarm: Alarm) => Promise<void>;
  let onRemoved: (tabId: number) => Promise<void>;
  const tabs = {
    create: vi.fn(async (_options: { windowId: number; url: string; active: boolean }) => ({ id: nextTab++ })),
    remove: vi.fn(async (_tabId: number) => {}),
    update: vi.fn(async (_tabId: number, _options: { active: boolean }) => {}),
    onRemoved: { addListener(listener: typeof onRemoved) { onRemoved = listener; } },
    onUpdated: event
  };
  const chrome = {
    runtime: {
      id: 'test-extension', getManifest: () => ({ version: '0.6.0' }),
      onMessage: { addListener(listener: Listener) { onMessage = listener; } },
      onInstalled: event, onStartup: event
    },
    action: { onClicked: event, setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    storage: { local: {
      get: async (keys: string | string[]) =>
        structuredClone(Object.fromEntries([keys].flat().map(key => [key, storage[key]]))),
      set: async (values: object) => { Object.assign(storage, structuredClone(values)); },
      remove: async (key: string) => { delete storage[key]; }
    } },
    alarms: {
      onAlarm: { addListener(listener: typeof onAlarm) { onAlarm = listener; } },
      get: async (name: string) => alarms.get(name),
      create: async (name: string, options: { when: number }) => {
        alarms.set(name, { name, scheduledTime: options.when });
      },
      clear: async (name: string) => alarms.delete(name)
    },
    tabs,
    windows: { onCreated: event, getAll: async () => [{ id: 1, focused: true }] }
  };
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/config')) return Response.json({
      refresh: { enabled: refreshEnabled, hour: 0, targets: charts },
      detailBackfill: { enabled: backfillEnabled, targets: details },
      weeklyCheckup
    });
    if (url.endsWith('/capture')) {
      return Response.json({ status: 'captured', receipt: { albums: [{}], added: 2, updated: 1 } });
    }
    if (url.endsWith('/report')) return Response.json({ ok: true });
    throw new Error(`Unexpected request: ${url}`);
  });
  const boot = () => runInNewContext(worker, {
    chrome, fetch, URL,
    setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id: number) => timers.delete(id)
  });
  boot();
  return {
    storage, alarms, timers, tabs, fetch,
    restartWorker() { timers.clear(); boot(); },
    message(message: Message) {
      return new Promise<Reply>((resolve) => {
        expect(onMessage(message, { id: chrome.runtime.id }, resolve)).toBe(true);
      });
    },
    async content(type: 'page' | 'challenge', tabId: number, url: string) {
      onMessage({ type, url, html: '<html>captured page</html>' }, { id: chrome.runtime.id, tab: { id: tabId } }, () => {});
      // The content listener returns immediately. Drain its async storage and fetch work.
      await new Promise<void>(resolve => setImmediate(resolve));
    },
    async fireAlarm(name: string) {
      const alarm = alarms.get(name);
      expect(alarm).toBeDefined();
      alarms.delete(name);
      await onAlarm(alarm!);
    },
    async fireTimer() {
      const entry = timers.entries().next().value;
      expect(entry).toBeDefined();
      timers.delete(entry![0]);
      entry![1]();
      await new Promise<void>(resolve => setImmediate(resolve));
    },
    removed: (id: number) => onRemoved(id),
    alarm: (alarm: Alarm) => onAlarm(alarm)
  };
}

const weekly = (mode = 'all') => ({ type: 'weekly-checkup', mode });

it.each([['all', all], ['charts', charts], ['details', details]] as const)(
  'captures every %s target in foreground, closes completed tabs and totals receipts', async (mode, queue) => {
    const h = harness();
    expect(await h.message(weekly(mode))).toEqual({ ok: true });
    expect(h.storage.run).toMatchObject({ queue, status: 'scheduled', foreground: true });
    expect(h.tabs.create).not.toHaveBeenCalled();
    for (const [index, url] of queue.entries()) {
      await h.fireTimer();
      expect(h.tabs.create).toHaveBeenNthCalledWith(index + 1, { windowId: 1, url, active: true });
      await h.content('page', index + 1, url);
      expect(h.tabs.remove).toHaveBeenNthCalledWith(index + 1, index + 1);
      expect(h.storage.run).toMatchObject({
        index: index + 1, tabId: null, capturedCount: index + 1, addedTotal: (index + 1) * 2, updatedTotal: index + 1
      });
    }
    expect(h.storage.run).toMatchObject({ status: 'done' });
    expect(h.alarms.size).toBe(0);
    expect(h.timers.size).toBe(0);
  }
);

it('waits on the same challenge tab across worker reload and resumes after a successful page', async () => {
  const h = harness();
  await h.message(weekly('charts'));
  await h.fireAlarm('run-step');
  const originalTimeout = h.alarms.get('run-timeout')!;
  await h.content('challenge', 1, charts[0]!);
  expect(h.storage.run).toMatchObject({ status: 'waiting_challenge', index: 0, tabId: 1, results: [], blockedOrigins: [] });
  expect(h.tabs.remove).not.toHaveBeenCalled();
  expect(h.tabs.update).toHaveBeenCalledWith(1, { active: true });
  expect(h.alarms.has('run-step')).toBe(false);
  expect(h.alarms.get('run-timeout')!.scheduledTime - originalTimeout.scheduledTime).toBeGreaterThanOrEqual(8 * 60_000);
  await h.alarm(originalTimeout);
  h.restartWorker();
  expect(await h.message(weekly())).toEqual({ error: expect.stringContaining('正在进行') });
  await h.content('page', 1, charts[0]!);
  expect(h.tabs.remove).toHaveBeenCalledWith(1);
  expect(h.storage.run).toMatchObject({ index: 1, capturedCount: 1, blockedOrigins: [] });
  await h.fireAlarm('run-step');
  await h.content('page', 2, charts[1]!);
  expect(h.storage.run).toMatchObject({ status: 'done', capturedCount: 2 });
});

it('advances when the user closes a challenge tab and finishes when the last tab is closed', async () => {
  const h = harness();
  await h.message(weekly('charts'));
  for (const [i, url] of charts.entries()) {
    await h.fireAlarm('run-step');
    await h.content('challenge', i + 1, url);
    await h.removed(i + 1);
    expect(h.storage.run).toMatchObject({
      index: i + 1, tabId: null, capturedCount: 0, blockedOrigins: [],
      status: i === 0 ? 'running' : 'done'
    });
    expect(h.alarms.has('run-timeout')).toBe(false);
  }
  expect(h.tabs.remove).not.toHaveBeenCalled();
  expect(h.alarms.size).toBe(0);
});

it.each(['scheduled', 'running', 'waiting_challenge'] as const)('cancels a %s weekly run without leaving a pending step', async (status) => {
  const h = harness();
  await h.message(weekly());
  if (status !== 'scheduled') await h.fireAlarm('run-step');
  if (status === 'waiting_challenge') await h.content('challenge', 1, charts[0]!);
  expect(h.storage.run).toMatchObject({ status });
  expect(await h.message({ type: 'cancel-run' })).toEqual({ ok: true });
  expect(h.storage.run).toMatchObject({ status: 'cancelled', index: 0, tabId: null });
  expect(h.alarms.size).toBe(0);
  expect(h.timers.size).toBe(0);
  expect(h.tabs.remove.mock.calls).toEqual(status === 'running' ? [[1]] : []);
  await h.alarm({ name: 'run-step', scheduledTime: Date.now() });
  expect(h.tabs.create).toHaveBeenCalledTimes(status === 'scheduled' ? 0 : 1);
  expect(await h.message(weekly())).toEqual({ ok: true });
});

it('serializes concurrent weekly starts and rejects other starts during the active run', async () => {
  const h = harness();
  const results = await Promise.all([h.message(weekly('charts')), h.message(weekly('details'))]);
  expect(results).toEqual([{ ok: true }, { error: expect.stringContaining('正在进行') }]);
  const before = h.storage.run;
  for (const type of ['run-now', 'backfill-now']) {
    expect(await h.message({ type })).toEqual({ error: expect.stringContaining('正在进行') });
  }
  expect(h.storage.run).toEqual(before);
  expect(h.tabs.create).not.toHaveBeenCalled();
});

it.each([['run-now', 'charts', charts], ['backfill-now', 'backfill', details]] as const)(
  'keeps %s on its existing background queue', async (type, phase, queue) => {
    const h = harness({ backfillEnabled: true });
    expect(await h.message({ type })).toEqual({ ok: true });
    expect(h.storage.run).toMatchObject({ phase, queue });
    await h.fireAlarm('run-step');
    expect(h.tabs.create).toHaveBeenCalledWith({ windowId: 1, active: false, url: queue[0] });
  }
);

it('keeps default tick passive even when a weekly queue is available', async () => {
  const h = harness();
  await h.alarm({ name: 'tick', scheduledTime: Date.now() });
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(h.storage.run).toBeUndefined();
  expect(h.tabs.create).not.toHaveBeenCalled();
  expect(h.alarms.size).toBe(0);
});

it('keeps explicitly enabled automatic refresh on a background alarm', async () => {
  const h = harness({ refreshEnabled: true });
  await h.alarm({ name: 'tick', scheduledTime: Date.now() });
  expect(h.tabs.create).not.toHaveBeenCalled();
  expect(h.storage.run).toMatchObject({ manual: false, phase: 'charts', queue: charts });
  await h.fireAlarm('run-step');
  expect(h.tabs.create).toHaveBeenCalledWith({ windowId: 1, active: false, url: charts[0] });
});

it('also pauses when the capture endpoint identifies a verification page', async () => {
  const h = harness();
  await h.message(weekly('charts'));
  await h.fireAlarm('run-step');
  h.fetch.mockResolvedValueOnce(Response.json({ error: '需要验证' }, { status: 422 }));
  await h.content('page', 1, charts[0]!);
  expect(h.storage.run).toMatchObject({ status: 'waiting_challenge', tabId: 1, index: 0, blockedOrigins: [] });
  expect(h.tabs.remove).not.toHaveBeenCalled();
  await h.content('page', 1, charts[0]!);
  expect(h.storage.run).toMatchObject({ status: 'running', tabId: null, index: 1, capturedCount: 1 });
});

it('preserves the old background challenge behavior across sites', async () => {
  const h = harness();
  await h.message({ type: 'run-now' });
  await h.fireAlarm('run-step');
  await h.content('challenge', 1, charts[0]!);
  expect(h.storage.run).toMatchObject({ index: 1, tabId: null, blockedOrigins: ['https://rateyourmusic.com'] });
  expect(h.tabs.remove).not.toHaveBeenCalled();
  await h.fireAlarm('run-step');
  expect(h.tabs.create).toHaveBeenLastCalledWith({ windowId: 1, url: charts[1], active: false });
});

it('does not count a server deduplication skip as a successful capture', async () => {
  const h = harness();
  await h.message(weekly('charts'));
  await h.fireAlarm('run-step');
  h.fetch.mockResolvedValueOnce(Response.json({ status: 'skipped', reason: 'recent' }));
  await h.content('page', 1, charts[0]!);
  expect(h.tabs.remove).toHaveBeenCalledWith(1);
  expect(h.storage.run).toMatchObject({
    index: 1, capturedCount: 0, addedTotal: 0, updatedTotal: 0,
    results: [{ url: charts[0], state: 'skipped', reason: 'recent' }]
  });
  await h.fireAlarm('run-step');
  expect(h.tabs.create).toHaveBeenLastCalledWith({ windowId: 1, url: charts[1], active: true });
  await h.content('page', 2, charts[1]!);
  expect(h.storage.run).toMatchObject({ status: 'done', capturedCount: 1, addedTotal: 2, updatedTotal: 1 });

  const summary = { textContent: '' };
  const stubElement = () => ({ addEventListener: vi.fn(), replaceChildren: vi.fn(), append: vi.fn(), style: {} });
  runInNewContext(readFileSync(new URL('../extension/options.js', import.meta.url), 'utf8'), {
    document: {
      getElementById: (id: string) => id === 'weekly-run' ? summary : stubElement(),
      createElement: stubElement
    },
    chrome: {
      storage: { local: { get: async () => ({ run: h.storage.run }) }, onChanged: event }
    }
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(summary.textContent).toContain('成功收录 1 页 · 跳过 1 页');
});
