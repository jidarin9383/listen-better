import { Fragment, useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy, KeyRound, LoaderCircle, Puzzle, Unplug } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Switch } from '@/components/ui/switch';
import type { ExtensionState } from '../shared/types';
import { PatrolPanel } from './PatrolPanel';
import { getWebSourceLabel } from './sourceMeta';

interface Props {
  request<T>(path: string, body?: unknown, method?: string): Promise<T>;
  onChanged(): Promise<void>;
  notify?: (msg: string) => void;
  reportError?: (msg: string) => void;
}

const stateLabel = { ok: '正常', challenge: '需要验证', error: '失败' } as const;
const time = (at?: string) =>
  at ? new Date(at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '从未';
const ONLINE_MS = 65 * 60 * 1000;

export function ExtensionPanel({ request, onChanged, notify, reportError }: Props) {
  const [state, setState] = useState<ExtensionState | null>(null);
  const [token, setToken] = useState('');
  const [copied, setCopied] = useState('');
  const [draft, setDraft] = useState<{
    enabled: boolean;
    hour: number;
    detailBackfill: boolean;
    detailBatchSize: number;
  } | null>(null);
  const [busy, setBusy] = useState('');
  const [localError, setLocalError] = useState('');

  const load = useCallback(async () => {
    const s = await request<ExtensionState>('/extension');
    setState(s);
    setDraft(
      (d) =>
        d ?? {
          enabled: s.refresh.enabled,
          hour: s.refresh.hour,
          detailBackfill: s.refresh.detailBackfill ?? true,
          detailBatchSize: s.refresh.detailBatchSize ?? 4
        }
    );
  }, [request]);

  useEffect(() => {
    void load().catch(() => setLocalError('扩展状态加载失败'));
    const t = window.setInterval(() => void load().catch(() => {}), 15000);
    return () => window.clearInterval(t);
  }, [load]);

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

  const online = Boolean(state?.lastSeen && Date.now() - new Date(state.lastSeen).getTime() < ONLINE_MS);
  const challenges = state?.reports.filter((r) => r.state === 'challenge') ?? [];

  return (
    <section className="rules-section" aria-labelledby="extension-heading">
      <div className="section-bar">
        <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
          <h2 id="extension-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
            Chrome 自动收录扩展
          </h2>
          <span className={`badge ${!state ? 'badge-excluded' : !state.paired ? 'badge-excluded' : online ? 'badge-pass' : 'badge-watch'}`}>
            {!state ? '检查中…' : !state.paired ? '未配对' : online ? '在线' : '已配对'}
          </span>
          {state?.paired && state.lastSeen && (
            <span className="field-hint mono-num" style={{ fontSize: 'var(--text-xs)' }}>
              最近心跳 {time(state.lastSeen)}
            </span>
          )}
        </div>

        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!!busy}
            onClick={() =>
              void act('token', async () => {
                const r = await request<{ token: string }>('/extension/token', {});
                setToken(r.token);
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
                  setState(await request<ExtensionState>('/extension/token', undefined, 'DELETE'));
                  notify?.('已解除扩展配对。');
                })
              }
            >
              <Unplug size={14} />
              <span>解除配对</span>
            </button>
          )}
        </div>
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

      {state?.paired && state.reports.length > 0 && (
        <Collapsible style={{ marginBottom: 'var(--sp-4)' }}>
          <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
            <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
            <span>各站点最近采集状态（{state.reports.length} 项）</span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="rule-source-box" style={{ marginTop: '8px' }}>
              {state.reports.map((r) => (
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

      {draft && (
        <form
          className="od-stack"
          style={{ '--od-gap': '12px' } as React.CSSProperties}
          onSubmit={(e) => {
            e.preventDefault();
            void act('refresh', async () => {
              const s = await request<ExtensionState>(
                '/extension/refresh',
                {
                  enabled: draft.enabled,
                  hour: draft.hour,
                  targets: state?.refresh.targets ?? [],
                  detailBackfill: draft.detailBackfill,
                  detailBatchSize: draft.detailBatchSize
                },
                'PUT'
              );
              setState(s);
              notify?.('巡检计划已保存。');
              await onChanged();
            });
          }}
        >
          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '12px' } as React.CSSProperties}>
            <label className="toggle-wrap select-none">
              <Switch
                checked={draft.enabled}
                onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
              />
              <span>每日定时巡检榜单（Chrome 开启时后台运行）</span>
            </label>

            {draft.enabled && (
              <label className="od-row" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <span className="field-hint">每日运行时间（点）</span>
                <input
                  type="number"
                  className="input-control mono-num"
                  style={{ width: '78px', padding: '5px 10px' }}
                  min={0}
                  max={23}
                  required
                  value={draft.hour}
                  onChange={(e) => setDraft({ ...draft, hour: Number(e.target.value) })}
                />
              </label>
            )}
          </div>

          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '12px' } as React.CSSProperties}>
            <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
              <label className="toggle-wrap select-none">
                <Switch
                  checked={draft.detailBackfill}
                  onCheckedChange={(checked) => setDraft({ ...draft, detailBackfill: checked })}
                />
                <span>自动补抓详情页乐评、完整评分与封面</span>
              </label>

              {state?.paired && (state.pendingDetailCount ?? 0) > 0 && (
                <span className="badge badge-neutral mono-num">
                  待补抓 {state.pendingDetailCount} 张 · 约{' '}
                  {Math.ceil(state.pendingDetailCount! / Math.max(1, draft.detailBatchSize))} 轮
                </span>
              )}
            </div>

            <button type="submit" className="btn btn-primary btn-sm" disabled={!!busy}>
              {busy === 'refresh' ? <LoaderCircle size={14} className="spin" /> : <Puzzle size={14} />}
              <span>保存巡检计划</span>
            </button>
          </div>
        </form>
      )}

      <PatrolPanel
        request={request}
        notify={notify}
        reportError={reportError}
        onTargetsUpdated={async () => {
          const s = await request<ExtensionState>('/extension');
          setState(s);
          await onChanged();
        }}
      />

      {localError && (
        <p className="inline-note" role="alert" style={{ marginTop: 'var(--sp-3)' }}>
          {localError}
        </p>
      )}
    </section>
  );
}
