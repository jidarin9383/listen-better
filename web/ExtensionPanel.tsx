import { Fragment, useEffect, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy, KeyRound, LoaderCircle, RefreshCw, Unplug } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Switch } from '@/components/ui/switch';
import type { ExtensionRefresh, ExtensionState } from '../shared/types';
import { getWebSourceLabel } from './sourceMeta';

interface Props {
  request<T>(path: string, body?: unknown, method?: string): Promise<T>;
  state: ExtensionState | null;
  onStateUpdated(state: ExtensionState): void;
  notify?: (msg: string) => void;
  reportError?: (msg: string) => void;
}

const stateLabel = { ok: '正常', challenge: '需要验证', error: '失败' } as const;
const time = (at?: string) =>
  at ? new Date(at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '从未';
const captureTime = (at?: string) => {
  if (!at) return time(at);
  const parsed = Date.parse(at);
  if (!Number.isFinite(parsed)) return time(at);
  const days = Math.max(0, Math.floor((Date.now() - parsed) / 86_400_000));
  return `${time(at)}（${days} 天前）`;
};
const ONLINE_MS = 65 * 60 * 1000;

export function ExtensionPanel({ request, state, onStateUpdated, notify, reportError }: Props) {
  const [token, setToken] = useState('');
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const [busy, setBusy] = useState('');
  const [localError, setLocalError] = useState('');
  async function load() {
    onStateUpdated(await request<ExtensionState>('/extension'));
  }

  async function act(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setLocalError('');
    try {
      await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '操作失败';
      setLocalError(msg);
      reportError?.(msg);
    } finally {
      setBusy('');
    }
  }

  async function copy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied(''), 1500);
    } catch {
      const msg = '无法写入剪贴板，请手动复制';
      setLocalError(msg);
      reportError?.(msg);
    }
  }

  async function saveRefresh(patch: Partial<Pick<ExtensionRefresh, 'enabled' | 'hour'>>, message: string) {
    await act('refresh', async () => {
      // Page targets can change in the source list while this panel is open.
      const { refresh } = await request<ExtensionState>('/extension');
      onStateUpdated(await request<ExtensionState>('/extension/refresh', { ...refresh, ...patch }, 'PUT'));
      notify?.(message);
    });
  }

  const refresh = state?.refresh;
  const weekly = state?.weeklyCheckup;
  const reports = state?.reports.filter((report) => report.channel !== 'server') ?? [];
  const challenges = state?.paired ? reports.filter((report) => report.state === 'challenge') : [];
  const lastSeen = state?.lastSeen;
  const online = Boolean(lastSeen && Date.now() - new Date(lastSeen).getTime() < ONLINE_MS);
  const latestChallenge = challenges[0];
  const challengeKey = latestChallenge ? `${latestChallenge.source}:${latestChallenge.at}` : '';

  useEffect(() => {
    if (challengeKey) setOpen(true);
  }, [challengeKey]);

  return (
    <section className="rules-section" aria-labelledby="extension-heading">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="section-bar" style={{ marginBottom: 'var(--sp-2)' }}>
          <h2 id="extension-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
            <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-left">
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
              浏览器扩展与 RYM / AOTY 补抓
            </CollapsibleTrigger>
          </h2>
          <div className="od-cluster">
            {weekly?.isDue && <span className="badge badge-watch">建议本周补抓</span>}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!!busy}
              onClick={() => void act('reload', load)}
            >
              {busy === 'reload' ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
              <span>刷新状态</span>
            </button>
            <span className={`badge ${!state?.paired ? 'badge-excluded' : online ? 'badge-pass' : 'badge-watch'}`}>
              {!state ? '状态待确认' : !state.paired ? '未配对' : online ? '在线' : '已配对'}
            </span>
          </div>
        </div>
        <p className="field-hint" style={{ margin: 0 }}>
          RYM、AOTY 和 Bandcamp 会拦截服务端访问，需要由你的 Chrome 打开收录。日常访问支持的页面时，扩展也会自动收录。
        </p>

        {state?.paired && refresh && (
          <div className="od-stack" style={{ '--od-gap': '6px', marginTop: 'var(--sp-3)' } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '12px' } as React.CSSProperties}>
              <label className="toggle-wrap select-none">
                <Switch
                  checked={refresh.enabled}
                  disabled={!!busy}
                  onCheckedChange={(enabled) =>
                    void saveRefresh({ enabled }, enabled ? '已开启每日自动更新，扩展会在半小时内读取新设置。' : '已关闭每日自动更新。')
                  }
                />
                <span>每天自动更新榜单</span>
              </label>
              {refresh.enabled && (
                <label className="od-row" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                  <span className="field-hint">每天几点后执行（0–23）</span>
                  <input
                    key={refresh.hour}
                    type="number"
                    className="input-control mono-num"
                    style={{ width: '78px', padding: '5px 10px' }}
                    min={0}
                    max={23}
                    defaultValue={refresh.hour}
                    disabled={!!busy}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                    onBlur={(e) => {
                      const hour = e.currentTarget.valueAsNumber;
                      if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
                        e.currentTarget.value = String(refresh.hour);
                      } else if (hour !== refresh.hour) {
                        void saveRefresh({ hour }, `已改为每天 ${hour}:00 后执行。`);
                      }
                    }}
                  />
                </label>
              )}
            </div>
            <p className="field-hint" style={{ margin: 0 }}>
              {refresh.enabled
                ? 'Chrome 开着时，扩展会在后台逐页打开榜单，收录后关闭标签。当天错过的会在下次打开 Chrome 后补跑。遇到人机验证会保留标签，等你手动通过。'
                : '未开启时，RYM 和 AOTY 只在你手动打开页面或点扩展里的补抓时更新。'}
            </p>
          </div>
        )}

        {weekly && (
          <div className="od-stack" style={{ marginTop: 'var(--sp-2)' }}>
            <p className="field-hint">
              RYM 最近成功收录 {captureTime(weekly.lastRymCaptureAt)} · AOTY 最近成功收录 {captureTime(weekly.lastAotyCaptureAt)}
            </p>
            {weekly.targets.length > 0 && (
              <details open={weekly.isDue || undefined}>
                <summary className="cursor-pointer">
                  待补抓 · 核心榜单 {weekly.chartTargets.length} 页 · 差 1 票候选详情 {weekly.detailTargets.length} 页
                </summary>
                <ul className="list-disc pl-5">
                  {weekly.targets.map((item) => (
                    <li key={item.url}>
                      <a className="underline" href={item.url} target="_blank" rel="noreferrer">
                        {item.kind === 'detail' ? `${getWebSourceLabel(item.source)} · ` : ''}{item.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}

        <CollapsiblePanel>
          <div className="od-stack" style={{ '--od-gap': '14px', marginTop: 'var(--sp-4)' } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!!busy}
                  onClick={() =>
                    void act('token', async () => {
                      const r = await request<{ token: string }>('/extension/token', {});
                      setToken(r.token);
                      setOpen(true);
                      await load();
                    })
                  }
                >
                  {busy === 'token' ? <LoaderCircle size={14} className="spin" /> : <KeyRound size={14} />}
                  <span>{state?.paired ? '重置配对令牌' : '生成配对令牌'}</span>
                </button>
                {state?.paired && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger-ink)' }}
                    disabled={!!busy}
                    onClick={() =>
                      void act('revoke', async () => {
                        setToken('');
                        const s = await request<ExtensionState>('/extension/token', undefined, 'DELETE');
                        onStateUpdated(s);
                        notify?.('已解除扩展配对。');
                      })
                    }
                  >
                    <Unplug size={14} />
                    <span>解除配对</span>
                  </button>
                )}
              </div>
              {state?.paired && lastSeen && (
                <span className="field-hint mono-num">最近心跳 {time(lastSeen)}</span>
              )}
            </div>

            {challenges.map((r) => (
              <div className="disambig-card" role="alert" key={r.source} style={{ marginBottom: 'var(--sp-3)' }}>
                <div className="od-row-top" style={{ '--od-gap': '10px' } as React.CSSProperties}>
                  <AlertTriangle size={18} style={{ color: 'var(--warn-ink)', flexShrink: 0, marginTop: '2px' }} />
                  <div className="od-field" style={{ '--od-gap': '2px' } as React.CSSProperties}>
                    <strong style={{ fontSize: 'var(--text-sm)', color: 'var(--warn-ink)' }}>
                      {getWebSourceLabel(r.source)} 需要完成一次验证
                    </strong>
                    <span className="field-hint" style={{ color: 'var(--ink-secondary)' }}>
                      打开{' '}
                      <a href={r.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline', fontWeight: 600 }}>
                        这个页面
                      </a>{' '}
                      手动通过后继续收录。
                    </span>
                  </div>
                </div>
              </div>
            ))}

            {state?.paired && reports.length > 0 && (
              <Collapsible style={{ marginBottom: 'var(--sp-4)' }}>
                <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>各站点最近采集状态（{reports.length} 项）</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="rule-source-box" style={{ marginTop: '8px' }}>
                    {reports.map((r) => (
                      <Fragment key={r.source}>
                        <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', paddingBlock: '4px' }}>
                          <span style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>{getWebSourceLabel(r.source)}</span>
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-secondary)' }}>
                            {stateLabel[r.state]} · <span className="mono-num">{time(r.at)}</span>
                          </span>
                        </div>
                      </Fragment>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            )}

            {token && (
              <div className="token-code-box" role="status" style={{ marginBottom: 'var(--sp-5)' }}>
                <strong style={{ color: '#FFFFFF', fontSize: 'var(--text-sm)' }}>
                  一次性令牌（复制填入 Chrome 扩展设置页并点击「保存并连接」）：
                </strong>
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                  <span style={{ wordBreak: 'break-all' }}>
                    服务器地址：<strong>{location.origin}</strong>
                  </span>
                  <button type="button" className="ticker-link-btn" onClick={() => void copy('origin', location.origin)}>
                    {copied === 'origin' ? <Check size={12} /> : <Copy size={12} />} {copied === 'origin' ? '已复制' : '复制地址'}
                  </button>
                </div>
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                  <span style={{ wordBreak: 'break-all' }}>
                    配对令牌：<strong>{token}</strong>
                  </span>
                  <button type="button" className="ticker-link-btn" onClick={() => void copy('token', token)}>
                    {copied === 'token' ? <Check size={12} /> : <Copy size={12} />} {copied === 'token' ? '已复制' : '复制令牌'}
                  </button>
                </div>
              </div>
            )}


          </div>
        </CollapsiblePanel>
      </Collapsible>
      {localError && (
        <p className="inline-note" role="alert" style={{ marginTop: 'var(--sp-3)' }}>
          {localError}
        </p>
      )}
    </section>
  );
}
