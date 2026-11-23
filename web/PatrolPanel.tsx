import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, ExternalLink, FlaskConical, LoaderCircle, Plus, Radio, Rss, Trash2 } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { Album, PatrolSelectorConfig, PatrolTarget } from '../shared/types';
import { getWebSourceLabel } from './sourceMeta';

const TRANSPORT_LABELS: Record<'extension' | 'rss', string> = {
  extension: 'Chrome 扩展巡检',
  rss: 'RSS / Atom 订阅'
};

const CADENCE_LABELS: Record<'daily' | 'weekly', string> = {
  daily: '每日',
  weekly: '每周'
};

const PARSER_MODE_LABELS: Record<PatrolTarget['parserMode'], string> = {
  selector: 'CSS 选择器 + JSON-LD',
  builtin: '内置站点适配器',
  ai_extract: 'AI 结构化提取',
  rss: 'RSS / Atom 解析'
};

const resolvePreviewUrl = (raw: string): string => raw.replaceAll('{year}', String(new Date().getFullYear()));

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
  notify?: (msg: string) => void;
  reportError?: (msg: string) => void;
}

const STATE_TEXT: Record<'ok' | 'challenge' | 'error', string> = {
  ok: '正常',
  challenge: '需验证',
  error: '失败'
};

function looksLikeFeedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return /\/feed\/?$/i.test(u.pathname) || /\.(?:xml|rss|atom)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function PatrolPanel({ request, onTargetsUpdated, notify, reportError }: Props) {
  const [targets, setTargets] = useState<PatrolTarget[]>([]);
  const [presets, setPresets] = useState<PatrolPreset[]>([]);
  const [busy, setBusy] = useState('');
  const [localError, setLocalError] = useState('');

  // Custom site form state
  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState<'rss' | 'extension'>('extension');
  const [cadence, setCadence] = useState<'daily' | 'weekly'>('daily');
  const [parserMode, setParserMode] = useState<PatrolTarget['parserMode']>('selector');
  const [transportOverridden, setTransportOverridden] = useState(false);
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

  function emitError(msg: string) {
    setLocalError(msg);
    reportError?.(msg);
  }

  function emitNotice(msg: string) {
    setLocalError('');
    notify?.(msg);
  }

  async function togglePresetOrTarget(preset: PatrolPreset, existing?: PatrolTarget) {
    const key = existing ? `toggle-${existing.id}` : preset.id;
    setBusy(key);
    setLocalError('');
    try {
      if (existing) {
        const nextEnabled = !existing.enabled;
        const res = await request<{ targets: PatrolTarget[] }>(
          `/patrol/targets/${encodeURIComponent(existing.id)}`,
          { ...existing, enabled: nextEnabled },
          'PUT'
        );
        setTargets(res.targets);
        emitNotice(`${nextEnabled ? '已启用' : '已暂停'}「${existing.label}」。`);
      } else {
        const res = await request<{ targets: PatrolTarget[] }>('/patrol/targets', preset.target, 'POST');
        setTargets(res.targets);
        emitNotice(`已开启「${preset.label}」巡检。`);
      }
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '更新站点状态失败');
    } finally {
      setBusy('');
    }
  }

  async function toggleTarget(target: PatrolTarget) {
    setBusy(`toggle-${target.id}`);
    setLocalError('');
    try {
      const nextEnabled = !target.enabled;
      const res = await request<{ targets: PatrolTarget[] }>(
        `/patrol/targets/${encodeURIComponent(target.id)}`,
        { ...target, enabled: nextEnabled },
        'PUT'
      );
      setTargets(res.targets);
      emitNotice(`${nextEnabled ? '已启用' : '已暂停'}「${target.label}」。`);
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '更新状态失败');
    } finally {
      setBusy('');
    }
  }

  async function deleteTarget(target: PatrolTarget) {
    setBusy(`del-${target.id}`);
    setLocalError('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>(`/patrol/targets/${encodeURIComponent(target.id)}`, {}, 'DELETE');
      setTargets(res.targets);
      emitNotice(`已移除自定义页面「${target.label}」。`);
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '移除失败');
    } finally {
      setBusy('');
    }
  }

  async function runRssNow() {
    setBusy('rss-run');
    setLocalError('');
    try {
      const res = await request<{ targetsChecked: number; targetsSucceeded: number; added: number; updated: number }>(
        '/patrol/rss/run',
        {}
      );
      await load();
      await onTargetsUpdated();
      emitNotice(`订阅刷新完成：${res.targetsSucceeded}/${res.targetsChecked} 成功，新增 ${res.added} 张、更新 ${res.updated} 张。`);
    } catch (e) {
      emitError(e instanceof Error ? e.message : 'RSS 刷新失败');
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
      emitError('请先填写目标网址');
      return;
    }
    setBusy('test');
    setLocalError('');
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
      emitError(e instanceof Error ? e.message : '试抓预览失败');
    } finally {
      setBusy('');
    }
  }

  async function submitCustom(e: React.FormEvent) {
    e.preventDefault();
    setBusy('add-custom');
    setLocalError('');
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
      setTransportOverridden(false);
      setShowAdd(false);
      emitNotice(
        transport === 'rss'
          ? '已添加自定义订阅源。'
          : '已添加自定义巡检页面（请在扩展设置页点击该域名授权）。'
      );
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '保存自定义站点失败');
    } finally {
      setBusy('');
    }
  }

  const enabledCount = targets.filter((t) => t.enabled).length;
  const presetByUrl = new Map(presets.map((p) => [p.target.url, p]));
  const targetByUrl = new Map(targets.map((t) => [t.url, t]));
  const activeRssTargets = targets.filter((t) => t.transport === 'rss' && t.enabled);

  // Build unified card list:
  // 1) All targets that are NOT in presets (i.e. core RYM/AOTY/P4K targets + user custom targets)
  // 2) Followed by all built-in presets merged with their current target state
  const nonPresetTargets = targets.filter((t) => !presetByUrl.has(t.url));

  return (
    <div
      className="od-stack"
      style={{
        '--od-gap': '14px',
        marginTop: 'var(--sp-4)',
        paddingTop: 'var(--sp-4)',
        borderTop: '1px solid var(--line-subtle)'
      } as React.CSSProperties}
    >
      <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          <Radio size={15} />
          <strong style={{ fontSize: 'var(--text-sm)' }}>巡检站点与榜单</strong>
          <span className="field-hint mono-num">已启用 {enabledCount} / 24 页</span>
        </div>

        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          {activeRssTargets.length > 0 && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void runRssNow()}>
              {busy === 'rss-run' ? <LoaderCircle size={13} className="spin" /> : <Rss size={13} />}
              <span>立即刷新自定义订阅</span>
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAdd((v) => !v)}>
            <Plus size={13} />
            <span>{showAdd ? '收起' : '添加自定义站点'}</span>
          </button>
        </div>
      </div>

      {showAdd && (
        <form className="rule-source-box od-stack" style={{ '--od-gap': '12px' } as React.CSSProperties} onSubmit={(e) => void submitCustom(e)}>
          <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '10px' } as React.CSSProperties}>
            <label className="form-field">
              <span className="field-label">站点名称</span>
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
              <span className="field-label">榜单或文章页网址</span>
              <input
                type="url"
                className="input-control mono-num"
                placeholder="https://example.com/reviews"
                required
                value={url}
                onChange={(e) => {
                  const nextUrl = e.target.value;
                  setUrl(nextUrl);
                  if (!transportOverridden) {
                    const isFeed = looksLikeFeedUrl(nextUrl);
                    setTransport(isFeed ? 'rss' : 'extension');
                    setParserMode(isFeed ? 'rss' : 'selector');
                  }
                }}
              />
            </label>
          </div>

          <Collapsible>
            <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
              <ChevronRight size={13} className="text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
              <span>高级解析选项（可选 · 默认自动识别网页 / Schema.org / RSS）</span>
            </CollapsibleTrigger>

            <CollapsiblePanel>
              <div className="od-stack" style={{ '--od-gap': '10px', marginTop: 'var(--sp-3)' } as React.CSSProperties}>
                <div className="od-grid" style={{ '--od-cols': 3, '--od-gap': '10px' } as React.CSSProperties}>
                  <div className="form-field">
                    <span className="field-label">采集方式</span>
                    <Select
                      value={transport}
                      onValueChange={(value) => {
                        if (!value) return;
                        const v = value as 'rss' | 'extension';
                        setTransportOverridden(true);
                        setTransport(v);
                        setParserMode(v === 'rss' ? 'rss' : 'selector');
                      }}
                    >
                      <SelectTrigger aria-label="采集方式" className="bg-card">
                        <SelectValue>{TRANSPORT_LABELS[transport]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="extension">Chrome 扩展巡检</SelectItem>
                        <SelectItem value="rss">RSS / Atom 订阅</SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="form-field">
                    <span className="field-label">巡检频率</span>
                    <Select
                      value={cadence}
                      onValueChange={(value) => {
                        if (value) setCadence(value as 'daily' | 'weekly');
                      }}
                    >
                      <SelectTrigger aria-label="巡检频率" className="bg-card">
                        <SelectValue>{CADENCE_LABELS[cadence]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="daily">每日</SelectItem>
                        <SelectItem value="weekly">每周</SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="form-field">
                    <span className="field-label">解析模式</span>
                    <Select
                      value={parserMode}
                      onValueChange={(value) => {
                        if (value) setParserMode(value as PatrolTarget['parserMode']);
                      }}
                    >
                      <SelectTrigger aria-label="解析模式" className="bg-card">
                        <SelectValue>{PARSER_MODE_LABELS[parserMode]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="selector">CSS 选择器 + JSON-LD</SelectItem>
                        <SelectItem value="builtin">内置站点适配器</SelectItem>
                        <SelectItem value="ai_extract">AI 结构化提取</SelectItem>
                        <SelectItem value="rss">RSS / Atom 解析</SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                </div>

              {transport === 'extension' && parserMode === 'selector' && (
                <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '10px' } as React.CSSProperties}>
                  <label className="form-field">
                    <span className="field-label">列表条目选择器</span>
                    <input
                      type="text"
                      className="input-control mono-num"
                      placeholder=".review-item"
                      value={itemSelector}
                      onChange={(e) => setItemSelector(e.target.value)}
                    />
                  </label>
                  <label className="form-field">
                    <span className="field-label">专辑标题选择器</span>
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
                  <span className="field-label">测试 HTML（可选：粘贴页面源码预览提取结果）</span>
                  <textarea
                    rows={3}
                    className="textarea-control mono-num"
                    style={{ fontSize: 'var(--text-xs)' }}
                    placeholder="粘贴页面源码试抓效果…"
                    value={sampleHtml}
                    onChange={(e) => setSampleHtml(e.target.value)}
                  />
                </label>
              )}

              <div>
                <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void testPreview()}>
                  {busy === 'test' ? <LoaderCircle size={13} className="spin" /> : <FlaskConical size={13} />}
                  <span>试抓预览</span>
                </button>
              </div>
              </div>
            </CollapsiblePanel>
          </Collapsible>

          <div className="od-row" style={{ justifyContent: 'flex-end', gap: '8px' }}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={!!busy}>
              {busy === 'add-custom' ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
              <span>保存到巡检列表</span>
            </button>
          </div>

          {preview && (
            <div className="banner success od-stack" style={{ '--od-gap': '6px', margin: 0 } as React.CSSProperties}>
              <strong>
                识别到 {preview.total} 张专辑（{getWebSourceLabel(preview.sourceId)}）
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

      <div className="source-toggle-grid">
        {nonPresetTargets.map((t) => {
          const isCustom = !['aoty', 'rym', 'pitchfork'].includes(t.sourceId) || t.transport === 'rss';
          return (
            <div key={t.id} className={`source-toggle-card ${t.enabled ? 'is-enabled' : ''}`}>
              <div className="source-toggle-card-head">
                <div className="od-cluster" style={{ '--od-gap': '6px', minWidth: 0 } as React.CSSProperties}>
                  <strong style={{ fontSize: 'var(--text-xs)' }}>{t.label}</strong>
                  <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                    {getWebSourceLabel(t.sourceId)}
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

                <div className="od-cluster" style={{ '--od-gap': '6px', flexShrink: 0 } as React.CSSProperties}>
                  <a
                    href={resolvePreviewUrl(t.url)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="banner-close"
                    title="在 Chrome 打开此页测试采集"
                    aria-label={`在 Chrome 打开 ${t.label}`}
                  >
                    <ExternalLink size={12} />
                  </a>
                  {isCustom && (
                    <button
                      type="button"
                      className="banner-close"
                      disabled={!!busy}
                      aria-label={`移除 ${t.label}`}
                      title="从巡检列表移除"
                      onClick={() => void deleteTarget(t)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                  <Switch
                    checked={t.enabled}
                    disabled={!!busy}
                    aria-label={`启用 ${t.label}`}
                    onCheckedChange={() => void toggleTarget(t)}
                  />
                </div>
              </div>
              <span className="field-hint mono-num" style={{ fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.lastMessage || t.url}>
                {t.lastMessage || t.url}
              </span>
            </div>
          );
        })}

        {presets.map((p) => {
          const existing = targetByUrl.get(p.target.url);
          const enabled = Boolean(existing?.enabled);
          return (
            <div key={p.id} className={`source-toggle-card ${enabled ? 'is-enabled' : ''}`}>
              <div className="source-toggle-card-head">
                <div className="od-cluster" style={{ '--od-gap': '6px', minWidth: 0 } as React.CSSProperties}>
                  <strong style={{ fontSize: 'var(--text-xs)' }}>{p.label}</strong>
                  <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                    {getWebSourceLabel(p.target.sourceId)}
                  </span>
                  {existing?.lastState && (
                    <span
                      className={`badge ${existing.lastState === 'ok' ? 'badge-pass' : existing.lastState === 'challenge' ? 'badge-watch' : 'badge-excluded'}`}
                      style={{ fontSize: '10px' }}
                    >
                      {STATE_TEXT[existing.lastState]}
                    </span>
                  )}
                </div>

                <div className="od-cluster" style={{ '--od-gap': '6px', flexShrink: 0 } as React.CSSProperties}>
                  <a
                    href={resolvePreviewUrl(p.target.url)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="banner-close"
                    title="在 Chrome 打开此页测试采集"
                    aria-label={`在 Chrome 打开 ${p.label}`}
                  >
                    <ExternalLink size={12} />
                  </a>
                  <Switch
                    checked={enabled}
                    disabled={!!busy}
                    aria-label={`启用 ${p.label}`}
                    onCheckedChange={() => void togglePresetOrTarget(p, existing)}
                  />
                </div>
              </div>
              <span className="field-hint" style={{ fontSize: '11px', lineHeight: 1.45 }} title={existing?.lastMessage || p.description}>
                {existing?.lastMessage || p.description}
              </span>
            </div>
          );
        })}
      </div>

      {localError && (
        <p className="inline-note" role="alert" style={{ margin: 0 }}>
          {localError}
        </p>
      )}
    </div>
  );
}
