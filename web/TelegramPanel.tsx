import { useCallback, useEffect, useState } from 'react';
import { Bell, Check, ChevronRight, Copy, KeyRound, LoaderCircle, Send } from 'lucide-react';
import type { TelegramSettings, TelegramStatus } from '../shared/types';

interface Props {
  request<T>(path: string, body?: unknown, method?: string): Promise<T>;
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

export function TelegramPanel({ request }: Props) {
  const [settings, setSettings] = useState<TelegramSettings | null>(null);
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [botToken, setBotToken] = useState('');
  const [clearBotToken, setClearBotToken] = useState(false);
  const [checkMessage, setCheckMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    const res = await request<{ settings: TelegramSettings; status: TelegramStatus }>('/telegram');
    setSettings(res.settings);
    setStatus(res.status);
  }, [request]);

  useEffect(() => {
    void load().catch(() => setError('Telegram 推送配置加载失败'));
  }, [load]);

  if (!settings) return null;

  async function act(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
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
      setNotice('Telegram 推送配置已保存。');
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

  return (
    <section className="rules-section" aria-labelledby="telegram-heading">
      <div className="section-bar">
        <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
          <h2 id="telegram-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
            Telegram Bot 双向推送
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
                : '待配置绑定'}
          </span>
        </div>

        <label className="toggle-wrap">
          <input
            type="checkbox"
            className="toggle-input"
            checked={settings.enabled}
            onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
          />
          <span>{settings.enabled ? '已启用' : '已关闭'}</span>
        </label>
      </div>

      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)', marginBottom: 'var(--sp-4)' }}>
        将高匹配推荐专辑直接推送到 Telegram，点击消息按钮（喜欢 / 想听 / 不合口味 + 原因）会实时回传学习模型，使后续推荐越来越准。
      </p>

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
              placeholder="点击下方「生成绑定码」自动绑定，或手填数字 ID"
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
            <span>测试 Bot 连接</span>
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
            <span>生成一次性绑定码</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!!busy || !settings.hasBotToken || !settings.chatId}
            onClick={() =>
              void act('push-now', async () => {
                const res = await request<{ sentCount: number; message: string }>('/telegram/push-now', {});
                setNotice(res.message);
                await load();
              })
            }
          >
            {busy === 'push-now' ? <LoaderCircle size={13} className="spin" /> : <Send size={13} />}
            <span>立即试推精选</span>
          </button>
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
              10 分钟内有效：先保存并启用 Bot，然后在 Telegram 给你的 Bot 发送以下命令完成绑定：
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

        <div className="od-stack" style={{ '--od-gap': '12px', borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)' } as React.CSSProperties}>
          <label className="toggle-wrap">
            <input
              type="checkbox"
              className="toggle-input"
              checked={settings.scheduledPush.enabled}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  scheduledPush: { ...settings.scheduledPush, enabled: e.target.checked }
                })
              }
            />
            <span>定时推送精选推荐专辑</span>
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

          <label className="toggle-wrap">
            <input
              type="checkbox"
              className="toggle-input"
              checked={settings.scheduledPush.waitForAiReview}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  scheduledPush: { ...settings.scheduledPush, waitForAiReview: e.target.checked }
                })
              }
            />
            <span>优先等待 AI 原页乐评提炼就绪后再推送（超过 24 小时自动兜底发出）</span>
          </label>

          <div className="od-row" style={{ flexWrap: 'wrap', justifyContent: 'space-between', '--od-gap': '12px' } as React.CSSProperties}>
            <label className="toggle-wrap">
              <input
                type="checkbox"
                className="toggle-input"
                checked={settings.instantPush.enabled}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    instantPush: { ...settings.instantPush, enabled: e.target.checked }
                  })
                }
              />
              <span>新专辑刚通过巡检时即时推送</span>
            </label>

            {settings.instantPush.enabled && (
              <div className="od-row" style={{ '--od-gap': '6px', fontSize: 'var(--text-xs)' } as React.CSSProperties}>
                <span className="field-hint">免打扰时段：</span>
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
                <span>点至</span>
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

          <label className="toggle-wrap">
            <input
              type="checkbox"
              className="toggle-input"
              checked={settings.challengeAlerts}
              onChange={(e) => setSettings({ ...settings, challengeAlerts: e.target.checked })}
            />
            <span>Chrome 扩展遇到站点人机验证时推送提醒（每站 24 小时内最多提醒 1 次）</span>
          </label>
        </div>

        <details className="ai-advanced-disclosure">
          <summary className="ai-advanced-summary">
            <span className="ai-advanced-summary-left">
              <ChevronRight size={14} className="ai-disclosure-chevron" aria-hidden="true" />
              <span>网络代理与自定义 API 地址（可选）</span>
            </span>
            <span className="ai-advanced-hint">{settings.proxyUrl || settings.apiBaseUrl}</span>
          </summary>

          <div className="ai-advanced-body">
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
        </details>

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

      {error && (
        <p className="inline-note" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <div className="banner success" role="status" style={{ marginTop: 'var(--sp-3)', marginBottom: 0 }}>
          <Check size={15} />
          <span>{notice}</span>
        </div>
      )}
    </section>
  );
}
