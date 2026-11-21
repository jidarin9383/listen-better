import { useCallback, useEffect, useState } from 'react';
import { Check, FlaskConical, LoaderCircle, Plus, Radio, Rss, Trash2 } from 'lucide-react';
import type { Album, PatrolSelectorConfig, PatrolTarget } from '../shared/types';
import { getWebSourceLabel } from './sourceMeta';

interface PatrolPreset {
  id: string;
  label: string;
  description: string;
  target: Omit<PatrolTarget, 'id' | 'lastCapturedAt' | 'lastState' | 'lastMessage'>;
}

interface PatrolTestPreview {
  sourceId: string;
  total: number;
  albums: Pick<Album, 'id' | 'artist' | 'title' | 'releaseDate' | 'genres' | 'sources'>[];
  warnings: string[];
}

interface Props {
  request<T>(path: string, body?: unknown, method?: string): Promise<T>;
  onTargetsUpdated(): Promise<void>;
}

const STATE_TEXT: Record<'ok' | 'challenge' | 'error', string> = {
  ok: '正常',
  challenge: '需验证',
  error: '失败'
};

export function PatrolPanel({ request, onTargetsUpdated }: Props) {
  const [targets, setTargets] = useState<PatrolTarget[]>([]);
  const [presets, setPresets] = useState<PatrolPreset[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Custom site form state
  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState<'rss' | 'extension'>('rss');
  const [cadence, setCadence] = useState<'daily' | 'weekly'>('daily');
  const [parserMode, setParserMode] = useState<PatrolTarget['parserMode']>('rss');
  const [itemSelector, setItemSelector] = useState('');
  const [titleSelector, setTitleSelector] = useState('');
  const [artistSelector, setArtistSelector] = useState('');
  const [scoreSelector, setScoreSelector] = useState('');
  const [sampleHtml, setSampleHtml] = useState('');
  const [preview, setPreview] = useState<PatrolTestPreview | null>(null);

  const load = useCallback(async () => {
    const res = await request<{ targets: PatrolTarget[]; presets: PatrolPreset[] }>('/patrol/targets');
    setTargets(res.targets);
    setPresets(res.presets);
  }, [request]);

  useEffect(() => {
    void load().catch(() => {});
  }, [load]);

  async function addPreset(preset: PatrolPreset) {
    setBusy(preset.id);
    setError('');
    setNotice('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>('/patrol/targets', preset.target, 'POST');
      setTargets(res.targets);
      setNotice(`已添加「${preset.label}」到巡检列表。`);
      await onTargetsUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : '添加预设站点失败');
    } finally {
      setBusy('');
    }
  }

  async function toggleTarget(target: PatrolTarget) {
    setBusy(`toggle-${target.id}`);
    setError('');
    setNotice('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>(
        `/patrol/targets/${encodeURIComponent(target.id)}`,
        { ...target, enabled: !target.enabled },
        'PUT'
      );
      setTargets(res.targets);
      await onTargetsUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新状态失败');
    } finally {
      setBusy('');
    }
  }

  async function deleteTarget(target: PatrolTarget) {
    setBusy(`del-${target.id}`);
    setError('');
    setNotice('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>(`/patrol/targets/${encodeURIComponent(target.id)}`, {}, 'DELETE');
      setTargets(res.targets);
      setNotice(`已移除巡检页面「${target.label}」。`);
      await onTargetsUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : '移除失败');
    } finally {
      setBusy('');
    }
  }

  async function runRssNow() {
    setBusy('rss-run');
    setError('');
    setNotice('');
    try {
      const res = await request<{ targetsChecked: number; targetsSucceeded: number; added: number; updated: number }>(
        '/patrol/rss/run',
        {}
      );
      await load();
      await onTargetsUpdated();
      setNotice(
        `RSS 巡检完成：检查 ${res.targetsChecked} 项（成功 ${res.targetsSucceeded}），新增 ${res.added} 张、更新 ${res.updated} 张。`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'RSS 巡检失败');
    } finally {
      setBusy('');
    }
  }

  function buildSelectorConfig(): PatrolSelectorConfig | undefined {
    if (!itemSelector.trim() || !titleSelector.trim()) return undefined;
    return {
      itemSelector: itemSelector.trim(),
      titleSelector: titleSelector.trim(),
      ...(artistSelector.trim() ? { artistSelector: artistSelector.trim() } : {}),
      ...(scoreSelector.trim() ? { scoreSelector: scoreSelector.trim() } : {})
    };
  }

  async function testPreview() {
    if (!url.trim()) {
      setError('请先填写目标页面或 RSS URL');
      return;
    }
    setBusy('test');
    setError('');
    setNotice('');
    setPreview(null);
    try {
      const res = await request<PatrolTestPreview>('/patrol/test', {
        url: url.trim(),
        transport,
        parserMode,
        selectorConfig: buildSelectorConfig(),
        ...(sampleHtml.trim() ? { html: sampleHtml } : {})
      });
      setPreview(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : '试抓预览失败');
    } finally {
      setBusy('');
    }
  }

  async function submitCustom(e: React.FormEvent) {
    e.preventDefault();
    setBusy('add-custom');
    setError('');
    setNotice('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>(
        '/patrol/targets',
        {
          label: label.trim() || url.trim(),
          url: url.trim(),
          transport,
          enabled: true,
          cadence,
          parserMode,
          selectorConfig: buildSelectorConfig()
        },
        'POST'
      );
      setTargets(res.targets);
      setLabel('');
      setUrl('');
      setItemSelector('');
      setTitleSelector('');
      setArtistSelector('');
      setScoreSelector('');
      setSampleHtml('');
      setPreview(null);
      setShowAdd(false);
      setNotice('已保存自定义巡检目标；若为浏览器扩展站点，别忘了在 Chrome 扩展设置页点击域名授权。');
      await onTargetsUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存自定义巡检页面失败');
    } finally {
      setBusy('');
    }
  }

  const existingUrls = new Set(targets.map((t) => t.url));
  const enabledCount = targets.filter((t) => t.enabled).length;
  const rssTargets = targets.filter((t) => t.transport === 'rss');
  const extTargets = targets.filter((t) => t.transport === 'extension');

  const renderGroup = (title: string, list: PatrolTarget[]) => {
    if (!list.length) return null;
    return (
      <div className="od-stack" style={{ '--od-gap': '6px' } as React.CSSProperties}>
        <span className="field-hint" style={{ fontWeight: 600 }}>
          {title}（{list.length}）
        </span>
        {list.map((t) => (
          <div
            key={t.id}
            className="od-row"
            style={{
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
              padding: '8px 10px',
              background: 'var(--bg-canvas)',
              border: '1px solid var(--line-subtle)',
              borderRadius: 'var(--radius-sm)',
              fontSize: 'var(--text-xs)'
            }}
          >
            <div style={{ minWidth: 0, flex: '1 1 260px' }}>
              <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                <input
                  type="checkbox"
                  checked={t.enabled}
                  disabled={!!busy}
                  aria-label={`启用 ${t.label}`}
                  onChange={() => void toggleTarget(t)}
                />
                <strong>{t.label}</strong>
                <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                  {getWebSourceLabel(t.sourceId)}
                </span>
                <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                  {t.cadence === 'weekly' ? '每周' : '每日'}
                </span>
                {t.lastState && (
                  <span
                    className={`badge ${t.lastState === 'ok' ? 'badge-pass' : t.lastState === 'challenge' ? 'badge-watch' : 'badge-excluded'}`}
                    style={{ fontSize: '10px' }}
                  >
                    {STATE_TEXT[t.lastState]}
                  </span>
                )}
              </div>
              <div className="field-hint mono-num" style={{ wordBreak: 'break-all', marginTop: '2px' }}>
                {t.url}
              </div>
              {t.lastMessage && (
                <div className="field-hint" style={{ marginTop: '2px' }}>
                  {t.lastMessage}
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!!busy}
              aria-label={`删除 ${t.label}`}
              onClick={() => void deleteTarget(t)}
            >
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="od-stack" style={{ '--od-gap': '12px', marginTop: 'var(--sp-4)', paddingTop: 'var(--sp-4)', borderTop: '1px solid var(--line-subtle)' } as React.CSSProperties}>
      <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          <Radio size={15} />
          <strong style={{ fontSize: 'var(--text-sm)' }}>多站点巡检与 RSS 订阅管理</strong>
          <span className="field-hint mono-num">已启用 {enabledCount} / 24 页</span>
        </div>

        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          {rssTargets.length > 0 && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void runRssNow()}>
              {busy === 'rss-run' ? <LoaderCircle size={13} className="spin" /> : <Rss size={13} />}
              <span>立即巡检 RSS</span>
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAdd((v) => !v)}>
            <Plus size={13} />
            <span>{showAdd ? '收起自定义' : '添加自定义网站'}</span>
          </button>
        </div>
      </div>

      {presets.length > 0 && (
        <div className="od-stack" style={{ '--od-gap': '6px' } as React.CSSProperties}>
          <span className="field-hint">一键添加精选音乐站点与编辑 RSS 订阅</span>
          <div className="patrol-preset-grid">
            {presets.map((p) => {
              const added = existingUrls.has(p.target.url);
              return (
                <div key={p.id} className="patrol-preset-card">
                  <div className="od-row" style={{ justifyContent: 'space-between', gap: '6px' }}>
                    <strong style={{ fontSize: 'var(--text-xs)' }}>{p.label}</strong>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={added || !!busy}
                      onClick={() => void addPreset(p)}
                    >
                      {busy === p.id ? <LoaderCircle size={12} className="spin" /> : added ? <Check size={12} /> : <Plus size={12} />}
                      <span>{added ? '已添加' : '添加'}</span>
                    </button>
                  </div>
                  <span className="field-hint" style={{ fontSize: '11px' }}>
                    {p.description}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {showAdd && (
        <form className="rule-source-box od-stack" style={{ '--od-gap': '10px' } as React.CSSProperties} onSubmit={(e) => void submitCustom(e)}>
          <strong style={{ fontSize: 'var(--text-xs)' }}>添加自定义巡检网站或 RSS 订阅</strong>
          <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '10px' } as React.CSSProperties}>
            <label className="form-field">
              <span className="field-label">显示名称</span>
              <input
                type="text"
                className="input-control"
                placeholder="例如：Resident Advisor Reviews"
                required
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span className="field-label">页面或 RSS 地址</span>
              <input
                type="url"
                className="input-control mono-num"
                placeholder="https://example.com/feed"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          </div>

          <div className="od-grid" style={{ '--od-cols': 3, '--od-gap': '10px' } as React.CSSProperties}>
            <label className="form-field">
              <span className="field-label">采集方式</span>
              <select
                className="input-control"
                value={transport}
                onChange={(e) => {
                  const v = e.target.value as 'rss' | 'extension';
                  setTransport(v);
                  setParserMode(v === 'rss' ? 'rss' : 'selector');
                }}
              >
                <option value="rss">NAS 无人值守 RSS</option>
                <option value="extension">浏览器扩展巡检</option>
              </select>
            </label>
            <label className="form-field">
              <span className="field-label">巡检频率</span>
              <select
                className="input-control"
                value={cadence}
                onChange={(e) => setCadence(e.target.value as 'daily' | 'weekly')}
              >
                <option value="daily">每日</option>
                <option value="weekly">每周</option>
              </select>
            </label>
            <label className="form-field">
              <span className="field-label">解析模式</span>
              <select
                className="input-control"
                value={parserMode}
                onChange={(e) => setParserMode(e.target.value as PatrolTarget['parserMode'])}
              >
                <option value="rss">RSS / Atom 解析</option>
                <option value="builtin">内置站点适配器</option>
                <option value="selector">CSS 选择器 + JSON-LD</option>
                <option value="ai_extract">AI 结构化提取（不捏造评分）</option>
              </select>
            </label>
          </div>

          {transport === 'extension' && parserMode === 'selector' && (
            <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '10px' } as React.CSSProperties}>
              <label className="form-field">
                <span className="field-label">列表条目选择器（必填）</span>
                <input
                  type="text"
                  className="input-control mono-num"
                  placeholder=".review-item"
                  value={itemSelector}
                  onChange={(e) => setItemSelector(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="field-label">专辑标题选择器（必填）</span>
                <input
                  type="text"
                  className="input-control mono-num"
                  placeholder=".album-title"
                  value={titleSelector}
                  onChange={(e) => setTitleSelector(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="field-label">艺人选择器（可选）</span>
                <input
                  type="text"
                  className="input-control mono-num"
                  placeholder=".artist-name"
                  value={artistSelector}
                  onChange={(e) => setArtistSelector(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="field-label">评分选择器（可选）</span>
                <input
                  type="text"
                  className="input-control mono-num"
                  placeholder=".score"
                  value={scoreSelector}
                  onChange={(e) => setScoreSelector(e.target.value)}
                />
              </label>
            </div>
          )}

          {transport === 'extension' && (
            <label className="form-field">
              <span className="field-label">测试 HTML（可选：试抓预览时粘贴页面源码）</span>
              <textarea
                rows={3}
                className="textarea-control mono-num"
                style={{ fontSize: 'var(--text-xs)' }}
                placeholder="若要直接试抓浏览器网页，可粘贴页面 HTML（Ctrl+U / DevTools 复制）…"
                value={sampleHtml}
                onChange={(e) => setSampleHtml(e.target.value)}
              />
            </label>
          )}

          <div className="od-row" style={{ justifyContent: 'flex-end', gap: '8px' }}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void testPreview()}>
              {busy === 'test' ? <LoaderCircle size={13} className="spin" /> : <FlaskConical size={13} />}
              <span>试抓预览</span>
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={!!busy}>
              {busy === 'add-custom' ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
              <span>保存到巡检列表</span>
            </button>
          </div>

          {preview && (
            <div className="banner success od-stack" style={{ '--od-gap': '6px', margin: 0 } as React.CSSProperties}>
              <strong>
                试抓识别 {preview.total} 张专辑（来源：{getWebSourceLabel(preview.sourceId)}）
              </strong>
              <ul style={{ margin: 0, paddingLeft: '18px', fontSize: 'var(--text-xs)' }}>
                {preview.albums.slice(0, 5).map((a) => {
                  const s = a.sources[0];
                  return (
                    <li key={a.id}>
                      {a.artist} — {a.title}
                      {s?.score !== null && s?.score !== undefined ? ` (${s.score}/${s.scale})` : ' (编辑推荐)'}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </form>
      )}

      {renderGroup('NAS 无人值守 RSS 订阅（每日 08:15 自动巡检，每周项于周一 08:15）', rssTargets)}
      {renderGroup('Chrome 扩展巡检页面（由浏览器按每日计划自动巡检；新添后可在扩展设置点「立即巡检一次」）', extTargets)}

      {error && (
        <p className="inline-note" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {notice && (
        <div className="banner success" role="status" style={{ margin: 0 }}>
          <Check size={14} />
          <span>{notice}</span>
        </div>
      )}
    </div>
  );
}
