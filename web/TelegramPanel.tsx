import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Check, ChevronRight, Copy, KeyRound, LoaderCircle, Send } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Switch } from '@/components/ui/switch';
import type { TelegramSettings, TelegramStatus } from '../shared/types';

interface Props {
  request<T>(path: string, body?: unknown, method?: string): Promise<T>;
  notify?: (msg: string) => void;
  reportError?: (msg: string) => void;
}

const WEEKDAYS = [
  { id: 1, label: '一' },
  { id: 2, label: '二' },
  { id: 3, label: '三' },
  { id: 4, label: '四' },
  { id: 5, label: '五' },
  { id: 6, label: '六' },
  { id: 0, label: '日' }
];

export function TelegramPanel({ request, notify, reportError }: Props) {
  const [settings, setSettings] = useState<TelegramSettings | null>(null);
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [botToken, setBotToken] = useState('');
  const [clearBotToken, setClearBotToken] = useState(false);
  const [checkMessage, setCheckMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState('');
  const [localError, setLocalError] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const didInitAdvancedRef = useRef(false);

  const load = useCallback(async () => {
    const res = await request<{ settings: TelegramSettings; status: TelegramStatus }>('/telegram');
    setSettings(res.settings);
    setStatus(res.status);
    if (!didInitAdvancedRef.current) {
      didInitAdvancedRef.current = true;
      if (Boolean(res.settings.proxyUrl) || res.settings.apiBaseUrl !== 'https://api.telegram.org') {
        setAdvancedOpen(true);
      }
    }
  }, [request]);

  useEffect(() => {
    void load().catch(() => setLocalError('Telegram 推送配置加载失败'));
  }, [load]);

  if (!settings) return null;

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

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!settings) return;
    await act('save', async () => {
      const res = await request<{ settings: TelegramSettings; status: TelegramStatus }>(
        '/telegram',
        {
          enabled: settings.enabled,
          chatId: settings.chatId,
          apiBaseUrl: settings.apiBaseUrl,
          proxyUrl: settings.proxyUrl,
          scheduledPush: settings.scheduledPush,
          instantPush: settings.instantPush,
          challengeAlerts: settings.challengeAlerts,
          ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
          ...(clearBotToken ? { clearBotToken: true } : {})
        },
        'PUT'
      );
      setSettings(res.settings);
      setStatus(res.status);
      setBotToken('');
      setClearBotToken(false);
      notify?.('Telegram 推送配置已保存。');
    });
  }

  const toggleWeekday = (day: number) => {
    const cur = settings.scheduledPush.daysOfWeek;
    const next = cur.includes(day) ? cur.filter((d) => d !== day) : [...cur, day].sort();
    if (!next.length) return;
    setSettings({
      ...settings,
      scheduledPush: { ...settings.scheduledPush, daysOfWeek: next }
    });
  };

  const isConfigured = settings.enabled || Boolean(settings.hasBotToken) || Boolean(settings.chatId);

  return (
    <section className="rules-section" aria-labelledby="telegram-heading">
      <div className="section-bar">
        <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
          <h2 id="telegram-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
            Telegram Bot 推送
          </h2>
          <span
            className={`badge ${
              !settings.enabled
                ? 'badge-excluded'
                : status?.boundChatId && status?.configured
                  ? 'badge-pass'
                  : 'badge-watch'
            }`}
          >
            {!settings.enabled
              ? '未开启'
              : status?.boundChatId && status?.configured
                ? status.running
                  ? '轮询在线'
                  : '已绑定'
                : '待绑定'}
          </span>
        </div>

        <label className="toggle-wrap select-none">
          <Switch
            checked={settings.enabled}
            onCheckedChange={(checked) => setSettings({ ...settings, enabled: checked })}
          />
          <span>{settings.enabled ? '已启用' : '已关闭'}</span>
        </label>
      </div>

      <form onSubmit={(e) => void save(e)} className="od-stack" style={{ '--od-gap': '16px' } as React.CSSProperties}>
        <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '16px' } as React.CSSProperties}>
          <div className="form-field">
            <div className="ai-label-row">
              <label className="field-label" htmlFor="tg-token-input">
                Bot Token（来自 @BotFather）
              </label>
              {(Boolean(botToken.trim()) || settings.hasBotToken || clearBotToken) && (
                <button
                  type="button"
                  className={`ai-inline-action-btn ${clearBotToken ? 'is-clearing' : ''}`}
                  onClick={() => {
                    if (botToken.trim()) setBotToken('');
                    else setClearBotToken((v) => !v);
                  }}
                >
                  {clearBotToken ? '撤销清除' : '清除'}
                </button>
              )}
            </div>
            <input
              id="tg-token-input"
              type="password"
              className="input-control mono-num"
              autoComplete="new-password"
              disabled={clearBotToken}
              value={botToken}
              onChange={(e) => {
                setBotToken(e.target.value);
                if (e.target.value.trim()) setClearBotToken(false);
              }}
              placeholder={settings.hasBotToken && !clearBotToken ? '已安全保存于本机（留空保留）' : '123456789:AA...'}
            />
          </div>

          <label className="form-field">
            <span className="field-label">已绑定 Chat ID</span>
            <input
              className="input-control mono-num"
              value={settings.chatId}
              onChange={(e) => setSettings({ ...settings, chatId: e.target.value })}
              placeholder="点击「生成绑定码」自动绑定"
            />
          </label>
        </div>

        <div className="od-row" style={{ flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            onClick={() =>
              void act('check', async () => {
                setCheckMessage(null);
                const res = await request<{ ok: boolean; message: string }>('/telegram/check', {
                  ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
                  ...(clearBotToken ? { clearBotToken: true } : {}),
                  apiBaseUrl: settings.apiBaseUrl,
                  proxyUrl: settings.proxyUrl
                });
                setCheckMessage({ ok: res.ok, text: res.message });
                await load();
              })
            }
          >
            {busy === 'check' ? <LoaderCircle size={13} className="spin" /> : <Bell size={13} />}
            <span>测试连接</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!!busy || !settings.hasBotToken}
            onClick={() =>
              void act('bind', async () => {
                await request('/telegram/bind-code', {});
                await load();
              })
            }
          >
            <KeyRound size={13} />
            <span>生成绑定码</span>
          </button>

          {settings.hasBotToken && settings.chatId && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!!busy}
              onClick={() =>
                void act('push-now', async () => {
                  const res = await request<{ sentCount: number; message: string }>('/telegram/push-now', {});
                  notify?.(res.message);
                  await load();
                })
              }
            >
              {busy === 'push-now' ? <LoaderCircle size={13} className="spin" /> : <Send size={13} />}
              <span>立即试推精选</span>
            </button>
          )}
        </div>

        {checkMessage && (
          <div className={`ai-test-feedback ${checkMessage.ok ? 'is-ok' : 'is-error'}`} role="status">
            <span className="ai-test-status-line">
              <span className="ai-test-dot" aria-hidden="true" />
              <span>{checkMessage.text}</span>
            </span>
          </div>
        )}

        {status?.pendingBindCode && (
          <div className="token-code-box" role="status">
            <strong style={{ color: '#FFFFFF', fontSize: 'var(--text-sm)' }}>
              10 分钟内有效：先保存配置，然后在 Telegram 给 Bot 发送：
            </strong>
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <span className="mono-num">
                <strong>/bind {status.pendingBindCode}</strong>
              </span>
              <button
                type="button"
                className="ticker-link-btn"
                onClick={() => {
                  void navigator.clipboard.writeText(`/bind ${status.pendingBindCode}`).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? '已复制' : '复制指令'}
              </button>
            </div>
          </div>
        )}

        {isConfigured && (
          <div className="od-stack" style={{ '--od-gap': '12px', borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)' } as React.CSSProperties}>
            <label className="toggle-wrap select-none">
              <Switch
                checked={settings.scheduledPush.enabled}
                onCheckedChange={(checked) =>
                  setSettings({
                    ...settings,
                    scheduledPush: { ...settings.scheduledPush, enabled: checked }
                  })
                }
              />
              <span>定时推送精选推荐</span>
            </label>

            {settings.scheduledPush.enabled && (
              <div className="od-row" style={{ flexWrap: 'wrap', '--od-gap': '14px' } as React.CSSProperties}>
                <label className="form-field" style={{ width: '90px' }}>
                  <span className="field-label">时（0–23）</span>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    className="input-control mono-num"
                    value={settings.scheduledPush.hour}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        scheduledPush: { ...settings.scheduledPush, hour: Number(e.target.value) }
                      })
                    }
                  />
                </label>
                <label className="form-field" style={{ width: '90px' }}>
                  <span className="field-label">分（0–59）</span>
                  <input
                    type="number"
                    min={0}
                    max={59}
                    className="input-control mono-num"
                    value={settings.scheduledPush.minute}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        scheduledPush: { ...settings.scheduledPush, minute: Number(e.target.value) }
                      })
                    }
                  />
                </label>
                <label className="form-field" style={{ width: '110px' }}>
                  <span className="field-label">每次最多（张）</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    className="input-control mono-num"
                    value={settings.scheduledPush.maxAlbums}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        scheduledPush: { ...settings.scheduledPush, maxAlbums: Number(e.target.value) }
                      })
                    }
                  />
                </label>
                <div className="form-field">
                  <span className="field-label">推送星期</span>
                  <div className="od-cluster" style={{ '--od-gap': '4px' } as React.CSSProperties}>
                    {WEEKDAYS.map((d) => {
                      const active = settings.scheduledPush.daysOfWeek.includes(d.id);
                      return (
                        <button
                          key={d.id}
                          type="button"
                          className={`listen-pill ${active ? 'is-active' : ''}`}
                          onClick={() => toggleWeekday(d.id)}
                        >
                          {d.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        <Collapsible
          className="ai-advanced-disclosure overflow-hidden"
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
        >
          <CollapsibleTrigger className="ai-advanced-summary group flex w-full cursor-pointer items-center justify-between text-left">
            <span className="ai-advanced-summary-left">
              <ChevronRight size={14} className="text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" aria-hidden="true" />
              <span>高级推送与网络代理</span>
            </span>
            <span className="ai-advanced-hint">{settings.proxyUrl || '默认配置'}</span>
          </CollapsibleTrigger>

          <CollapsiblePanel>
            <div className="ai-advanced-body">
              <label className="toggle-wrap select-none">
                <Switch
                  checked={settings.scheduledPush.waitForAiReview}
                  onCheckedChange={(checked) =>
                    setSettings({
                      ...settings,
                      scheduledPush: { ...settings.scheduledPush, waitForAiReview: checked }
                    })
                  }
                />
                <span>AI 功能开启时，优先推送已有完整乐评的专辑（缺乐评时照常推送）</span>
              </label>

              <div className="od-row" style={{ flexWrap: 'wrap', justifyContent: 'space-between', '--od-gap': '12px' } as React.CSSProperties}>
                <label className="toggle-wrap select-none">
                  <Switch
                    checked={settings.instantPush.enabled}
                    onCheckedChange={(checked) =>
                      setSettings({
                        ...settings,
                        instantPush: { ...settings.instantPush, enabled: checked }
                      })
                    }
                  />
                  <span>高契合新专即时推送</span>
                </label>

                {settings.instantPush.enabled && (
                  <div className="od-row" style={{ '--od-gap': '6px', fontSize: 'var(--text-xs)' } as React.CSSProperties}>
                    <span className="field-hint">免打扰：</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      className="input-control mono-num"
                      style={{ width: '64px', padding: '4px 8px' }}
                      value={settings.instantPush.quietStartHour}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          instantPush: { ...settings.instantPush, quietStartHour: Number(e.target.value) }
                        })
                      }
                    />
                    <span>–</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      className="input-control mono-num"
                      style={{ width: '64px', padding: '4px 8px' }}
                      value={settings.instantPush.quietEndHour}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          instantPush: { ...settings.instantPush, quietEndHour: Number(e.target.value) }
                        })
                      }
                    />
                    <span>点</span>
                  </div>
                )}
              </div>

              <label className="toggle-wrap select-none">
                <Switch
                  checked={settings.challengeAlerts}
                  onCheckedChange={(checked) => setSettings({ ...settings, challengeAlerts: checked })}
                />
                <span>站点需人机验证时推送提醒</span>
              </label>

              <label className="form-field">
                <span className="field-label">HTTP(S) 代理地址</span>
                <input
                  className="input-control mono-num"
                  placeholder="如 http://127.0.0.1:7890"
                  value={settings.proxyUrl}
                  onChange={(e) => setSettings({ ...settings, proxyUrl: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span className="field-label">Bot API 根地址（默认官方）</span>
                <input
                  className="input-control mono-num"
                  placeholder="https://api.telegram.org"
                  value={settings.apiBaseUrl}
                  onChange={(e) => setSettings({ ...settings, apiBaseUrl: e.target.value })}
                />
              </label>
            </div>
          </CollapsiblePanel>
        </Collapsible>

        <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
            {status?.lastPushAt ? `最近推送：${new Date(status.lastPushAt).toLocaleString('zh-CN')}` : '暂无推送记录'}
            {status?.lastError ? ` · 最近异常：${status.lastError}` : ''}
          </span>
          <button type="submit" className="btn btn-primary btn-sm" disabled={!!busy}>
            {busy === 'save' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
            <span>保存 Telegram 设置</span>
          </button>
        </div>
      </form>

      {localError && (
        <p className="inline-note" role="alert">
          {localError}
        </p>
      )}
    </section>
  );
}
