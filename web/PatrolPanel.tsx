import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, ExternalLink, FlaskConical, LoaderCircle, Plus, Radio, Trash2 } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { Album, PatrolSelectorConfig, PatrolTarget } from '../shared/types';
import { getWebSourceLabel } from './sourceMeta';

const TRANSPORT_LABELS: Record<PatrolTarget['transport'], string> = {
  server: '服务端直连',
  extension: 'Chrome 扩展（可选）',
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
const targetUrlKey = ({ transport, url }: Pick<PatrolTarget, 'transport' | 'url'>) =>
  `${transport}:${url.replace(/#.*$/, '').replace(/\/+(?=\?|$)/, '')}`;

interface PatrolPreset {
  id: string;
  label: string;
  description: string;
  target: Omit<PatrolTarget, 'id' | 'lastCapturedAt' | 'lastSuccessAt' | 'lastState' | 'lastMessage'>;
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
  onBackgroundQueued?: (delayMs?: number) => void;
  notify?: (msg: string) => void;
  reportError?: (msg: string) => void;
}

const STATE_TEXT: Record<'ok' | 'challenge' | 'error', string> = {
  ok: '正常',
  challenge: '需验证',
  error: '失败'
};

function lastSuccessfulCapture(target?: PatrolTarget): string | undefined {
  return target?.lastSuccessAt || (target?.lastState === 'ok' ? target.lastCapturedAt : undefined);
}

function looksLikeFeedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return /\/(?:feed|rss|atom)\/?$/i.test(u.pathname) || /\.(?:xml|rss|atom)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function PatrolPanel({ request, onTargetsUpdated, onBackgroundQueued, notify, reportError }: Props) {
  const [targets, setTargets] = useState<PatrolTarget[]>([]);
  const [presets, setPresets] = useState<PatrolPreset[]>([]);
  const [busy, setBusy] = useState('');
  const [localError, setLocalError] = useState('');
  const [runSummary, setRunSummary] = useState('');

  // Custom site form state
  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState<PatrolTarget['transport']>('server');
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
    void load().catch(() => setLocalError('采集源加载失败，请重新打开「来源」后重试。'));
  }, [load]);

  function emitError(msg: string) {
    setLocalError(msg);
    reportError?.(msg);
  }

  function emitNotice(msg: string) {
    setLocalError('');
    notify?.(msg);
  }

  async function toggleSource(target: PatrolPreset['target'], existing?: PatrolTarget) {
    const enabled = !existing?.enabled;
    setBusy('toggle');
    setLocalError('');
    try {
      const res = await request<{ targets: PatrolTarget[] }>(
        existing ? `/patrol/targets/${encodeURIComponent(existing.id)}` : '/patrol/targets',
        { ...target, enabled },
        existing ? 'PUT' : 'POST'
      );
      setTargets(res.targets);
      emitNotice(`${enabled ? '已启用' : '已暂停'}「${target.label}」。`);
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '更新站点状态失败');
    } finally {
      setBusy('');
    }
  }

  async function deleteTarget(target: PatrolTarget) {
    if (!window.confirm(`移除自定义站点「${target.label}」？`)) return;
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

  async function runPatrol(target?: PatrolTarget) {
    setBusy(target ? `run-${target.id}` : 'run-all');
    setLocalError('');
    setRunSummary('');
    try {
      const res = await request<{ targetsChecked: number; targetsSucceeded: number; added: number; updated: number }>(
        '/patrol/run',
        target ? { targetId: target.id } : { includeRss: true },
        'POST'
      );
      const summary = `服务端采集完成：${res.targetsSucceeded}/${res.targetsChecked} 成功，新增 ${res.added} 张、更新 ${res.updated} 张。`;
      setRunSummary(target ? `「${target.label}」${summary}` : summary);
      await Promise.all([load(), onTargetsUpdated()]);
      onBackgroundQueued?.(2500);
    } catch (e) {
      emitError(e instanceof Error ? e.message : '服务端采集失败');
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
        ...(transport === 'extension' && sampleHtml.trim() ? { html: sampleHtml } : {})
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
      setTransport('server');
      setCadence('daily');
      setParserMode('selector');
      setTransportOverridden(false);
      setShowAdd(false);
      emitNotice(
        transport === 'extension'
          ? '已添加扩展巡检页面，请在 Chrome 扩展设置中授权该域名。'
          : '已添加服务端采集源。'
      );
      await onTargetsUpdated();
    } catch (e) {
      emitError(e instanceof Error ? e.message : '保存自定义站点失败');
    } finally {
      setBusy('');
    }
  }

  const targetById = new Map(targets.map((target) => [target.id, target]));
  const targetByUrl = new Map(targets.map((target) => [targetUrlKey(target), target]));
  const presetRows = presets.map((preset) => ({
    key: preset.id,
    preset,
    existing: targetById.get(preset.id) ?? targetByUrl.get(targetUrlKey(preset.target))
  }));
  const matchedIds = new Set(presetRows.map(({ existing }) => existing?.id));
  const rows = [
    ...presetRows,
    ...targets.filter((target) => !matchedIds.has(target.id)).map((target) => ({
      key: target.id, preset: undefined, existing: target
    }))
  ];
  const extensionRows = rows.filter(({ existing, preset }) => (existing ?? preset?.target)?.transport === 'extension');
  const serverRows = rows.filter(({ existing, preset }) => (existing ?? preset?.target)?.transport !== 'extension');
  const enabledServerTargets = targets.filter((target) => target.enabled && (target.transport === 'server' || target.transport === 'rss'));
  const enabledCount = enabledServerTargets.length;
  const staleBefore = Date.now() - 7 * 86_400_000;
  const hasAttempted = (target: PatrolTarget) =>
    Boolean(target.lastCapturedAt || target.lastState || target.lastSuccessAt);
  const pendingFirstRunCount = enabledServerTargets.filter((target) => !hasAttempted(target)).length;
  const staleCount = enabledServerTargets.filter((target) => {
    if (!hasAttempted(target)) return false;
    const lastSuccess = Date.parse(lastSuccessfulCapture(target) ?? '');
    return !Number.isFinite(lastSuccess) || lastSuccess <= staleBefore;
  }).length;
  const failedCount = enabledServerTargets.filter(({ lastState }) => lastState === 'error' || lastState === 'challenge').length;
  const healthClass = !enabledCount
    ? 'badge-neutral'
    : failedCount || staleCount
      ? 'badge-watch'
      : pendingFirstRunCount === enabledCount
        ? 'badge-neutral'
        : 'badge-pass';
  const healthLabel = !enabledCount
    ? '暂无启用的服务端源'
    : failedCount || staleCount
      ? `最近失败 ${failedCount} 个 · 近 7 天无成功 ${staleCount} 个`
      : pendingFirstRunCount === enabledCount
        ? `服务端巡检已就绪 · ${pendingFirstRunCount} 个待采集`
        : pendingFirstRunCount > 0
          ? `服务端巡检正常（${enabledCount - pendingFirstRunCount}/${enabledCount} · ${pendingFirstRunCount} 个待采集）`
          : `服务端巡检正常（${enabledCount}/${enabledCount}）`;

  function renderSource({ key, preset, existing }: (typeof rows)[number]) {
    const target = existing ?? preset?.target;
    if (!target) return null;
    const state = existing?.lastState;
    const stateClass = state === 'ok' ? 'badge-pass' : state === 'challenge' ? 'badge-watch' : state === 'error' ? 'badge-excluded' : 'badge-neutral';
    const lastSuccess = lastSuccessfulCapture(existing);
    const lastFailure = state && state !== 'ok' ? existing?.lastCapturedAt : undefined;

    return (
      <div key={key} className="rule-source-box od-stack" style={{ '--od-gap': '8px' } as React.CSSProperties}>
        <div className="od-row" style={{ justifyContent: 'space-between', gap: '8px' }}>
          <strong className="text-sm">{target.label}</strong>
          <Switch
            checked={Boolean(existing?.enabled)}
            disabled={!!busy}
            aria-label={`启用 ${target.label}`}
            onCheckedChange={() => void toggleSource(target, existing)}
          />
        </div>
        <div className="od-cluster" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as React.CSSProperties}>
          <span className="badge badge-neutral">{getWebSourceLabel(target.sourceId)}</span>
          <span className={`badge ${stateClass}`}>{state ? STATE_TEXT[state] : '待采集'}</span>
          <span className="field-hint">{TRANSPORT_LABELS[target.transport]}</span>
        </div>
        <div className="field-hint mono-num">最近成功 · {lastSuccess ? new Date(lastSuccess).toLocaleString('zh-CN') : '暂无成功记录'}</div>
        {lastFailure && <div className="field-hint mono-num">最近失败 · {new Date(lastFailure).toLocaleString('zh-CN')}</div>}
        <div className="field-hint break-words">{existing?.lastMessage || preset?.description || target.url}</div>
        <div className="od-row" style={{ justifyContent: 'flex-end', gap: '8px', marginTop: 'auto' }}>
          {target.transport !== 'extension' && existing && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy}
              aria-label={`立即试采 ${target.label}`} onClick={() => void runPatrol(existing)}>
              {busy === `run-${existing.id}` ? <LoaderCircle size={13} className="spin" /> : <FlaskConical size={13} />}
              立即试采
            </button>
          )}
          <a href={resolvePreviewUrl(target.url)} target="_blank" rel="noopener noreferrer"
            className="banner-close" aria-label={`打开 ${target.label}`}>
            <ExternalLink size={13} />
          </a>
          {!preset && existing && (
            <button type="button" className="banner-close" disabled={!!busy}
              aria-label={`移除 ${existing.label}`} onClick={() => void deleteTarget(existing)}>
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <section className="rules-section" aria-labelledby="patrol-heading">
      <div className="section-bar">
        <div className="od-cluster" style={{ '--od-gap': '8px', flexWrap: 'wrap' } as React.CSSProperties}>
          <h2 id="patrol-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>服务端自动采集</h2>
          <span className={`badge ${healthClass}`}>{healthLabel}</span>
        </div>
        <button type="button" className="btn btn-primary" disabled={!!busy || !enabledCount} onClick={() => void runPatrol()}>
          {busy === 'run-all' ? <LoaderCircle size={15} className="spin" /> : <Radio size={15} />}
          <span>{busy === 'run-all' ? '正在采集…' : '立即采集全部服务端源'}</span>
        </button>
      </div>

      <div className="od-stack" style={{ '--od-gap': '14px' } as React.CSSProperties}>
        <p className="field-hint" style={{ margin: 0 }}>
          已启用 {enabledCount} 个服务端源。NAS 按计划直接采集网页和 RSS / Atom，无需保持 Chrome 开启。
        </p>
        {runSummary && <p className="inline-note" role="status" style={{ margin: 0 }}>{runSummary}</p>}
        <div className="source-toggle-grid">{serverRows.map(renderSource)}</div>

        <Collapsible open={showAdd} onOpenChange={setShowAdd}>
          <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
            <ChevronRight size={13} className="text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
            添加自定义站点
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <form className="rule-source-box od-stack" style={{ '--od-gap': '12px', marginTop: 'var(--sp-3)' } as React.CSSProperties} onSubmit={(e) => void submitCustom(e)}>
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
                        setTransport(isFeed ? 'rss' : 'server');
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
                            const v = value as PatrolTarget['transport'];
                            setTransportOverridden(true);
                            setTransport(v);
                            setParserMode(v === 'rss' ? 'rss' : 'selector');
                          }}
                        >
                          <SelectTrigger aria-label="采集方式" className="bg-card">
                            <SelectValue>{TRANSPORT_LABELS[transport]}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {Object.entries(TRANSPORT_LABELS).map(([value, text]) => (
                              <SelectItem key={value} value={value}>{text}</SelectItem>
                            ))}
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

                    {transport !== 'rss' && parserMode === 'selector' && (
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
                  </div>
                </CollapsiblePanel>
              </Collapsible>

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
                  {preview.warnings.length > 0 && <p className="field-hint" style={{ margin: 0 }}>{preview.warnings.join('；')}</p>}
                </div>
              )}
            </form>
          </CollapsiblePanel>
        </Collapsible>

        {extensionRows.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
              <ChevronRight size={13} className="text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
              可选扩展巡检页面（RYM / AOTY / Bandcamp 等）
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="source-toggle-grid" style={{ marginTop: 'var(--sp-3)' }}>
                {extensionRows.map(renderSource)}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        )}

        {localError && <p className="inline-note" role="alert" style={{ margin: 0 }}>{localError}</p>}
      </div>
    </section>
  );
}
