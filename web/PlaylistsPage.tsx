import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Disc3,
  ExternalLink,
  LoaderCircle,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Wand2
} from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Switch } from '@/components/ui/switch';
import type { AlbumFitSummary } from '../shared/personal';
import type { AiSettings, Album, MonthlyAiDraft, Playlist, Settings } from '../shared/types';
import { ListenPlatformBar } from './AlbumActions';
import type { SettingsTab } from './ForYouPage';

const curationFallbackLabels = new Map([
  ['monthly_cap_reached', '本月入单名额已满，未调用 AI'],
  ['weekly_cap_reached', '本周入单配额已满，未调用 AI（下周自动放出新名额）'],
  ['no_candidates', '本月暂无新的候选专辑，未调用 AI'],
  ['ai_error', 'AI 策展调用失败，已自动回退本地规则'],
  ['ai_disabled', '未开启 AI 策展，使用本地规则']
]);

function getCurrentMonthParts(timezone?: string): { year: string; month: string; day: number } {
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', timezone ? { ...options, timeZone: timezone } : options).formatToParts();
  } catch {
    parts = new Intl.DateTimeFormat('en-US', options).formatToParts();
  }
  const year = parts.find((part) => part.type === 'year')!.value;
  const month = parts.find((part) => part.type === 'month')!.value;
  const day = Number(parts.find((part) => part.type === 'day')!.value);
  return { year, month, day };
}

const editionPalettes = [
  'linear-gradient(150deg, #181A20 0%, #2C1917 65%, #8F2515 100%)',
  'linear-gradient(150deg, #12161F 0%, #1E293B 70%, #334155 100%)',
  'linear-gradient(150deg, #161816 0%, #1F2E26 70%, #2B4738 100%)'
];

const formatDate = (value?: string | null) =>
  value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

function formatEngineBadge(aiSettings: AiSettings | null, draft?: MonthlyAiDraft | null): string {
  if (draft?.engine === 'heuristic') return '本地口碑规则';
  if (draft?.engine === 'ai' && draft.model) {
    const label = draft.provider === 'gemini' ? 'Google Gemini' : draft.provider === 'ollama' ? 'oMLX' : 'OpenAI 兼容';
    return `${label} · ${draft.model}`;
  }
  if (aiSettings?.enabled) {
    const label = aiSettings.provider === 'gemini' ? 'Google Gemini' : aiSettings.provider === 'ollama' ? 'oMLX' : 'OpenAI 兼容';
    return `${label} · ${aiSettings.model}`;
  }
  return '本地口碑规则（未启用 AI）';
}

function MiniCover({ album }: { album: Album | undefined }) {
  const [failed, setFailed] = useState(false);
  if (!album) {
    return (
      <div className="monthly-mini-cover">
        <Disc3 size={14} />
      </div>
    );
  }
  const src = album.coverUrl || `/api/albums/${encodeURIComponent(album.id)}/cover`;
  return (
    <div className="monthly-mini-cover">
      {!failed ? (
        <img loading="lazy" referrerPolicy="no-referrer" src={src} alt="" onError={() => setFailed(true)} />
      ) : (
        <Disc3 size={14} />
      )}
    </div>
  );
}

interface Props {
  playlists: Playlist[];
  albums: Album[];
  fitScores?: Record<string, AlbumFitSummary>;
  settings: Settings | null;
  aiSettings: AiSettings | null;
  draft: MonthlyAiDraft | null;
  loggedIn: boolean;
  busy: boolean;
  previewBusy: boolean;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onSaveSettings: (next: Settings) => Promise<void>;
  onDraftChange: (draft: MonthlyAiDraft | null) => void;
  onDataUpdated: () => Promise<void>;
  onPreviewAi: () => void;
  onSyncNow: () => void;
  notify: (msg: string) => void;
  reportError: (msg: string) => void;
  goSettings: (tab: SettingsTab) => void;
}

export function PlaylistsPage({
  playlists,
  albums,
  fitScores,
  settings,
  aiSettings,
  draft,
  loggedIn,
  busy,
  previewBusy,
  request,
  onSaveSettings,
  onDraftChange,
  onDataUpdated,
  onPreviewAi,
  onSyncNow,
  notify,
  reportError,
  goSettings
}: Props) {
  const maxAlbums = settings?.playlist.maxAlbumsPerMonth ?? 12;
  const aiCurated = (settings?.playlist.aiCurated ?? true) && Boolean(aiSettings?.enabled);
  const aiDesc = (settings?.playlist.aiDescription ?? true) && Boolean(aiSettings?.enabled);

  const [rulesOpen, setRulesOpen] = useState(false);
  const [namePattern, setNamePattern] = useState(settings?.playlist.namePattern ?? '高分新专辑｜YYYY-MM');
  const [maxPerMonth, setMaxPerMonth] = useState(maxAlbums);
  const [autoSync, setAutoSync] = useState(settings?.autoSyncPlaylist ?? true);
  const [aiCuratedRule, setAiCuratedRule] = useState(settings?.playlist.aiCurated ?? true);
  const [aiDescRule, setAiDescRule] = useState(settings?.playlist.aiDescription ?? true);

  const { year, month, day } = getCurrentMonthParts(settings?.schedule?.timezone);
  const currentMonth = `${year}-${month}`;
  const currentDraft = draft?.month === currentMonth ? draft : null;

  const [descDraft, setDescDraft] = useState(currentDraft?.description ?? '');
  const [localBusy, setLocalBusy] = useState<string | null>(null);
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [prunePreviewOpen, setPrunePreviewOpen] = useState(false);

  useEffect(() => {
    if (settings) {
      setNamePattern(settings.playlist.namePattern);
      setMaxPerMonth(settings.playlist.maxAlbumsPerMonth ?? 12);
      setAutoSync(settings.autoSyncPlaylist ?? true);
      setAiCuratedRule(settings.playlist.aiCurated ?? true);
      setAiDescRule(settings.playlist.aiDescription ?? true);
    }
  }, [settings]);

  useEffect(() => {
    setDescDraft(currentDraft?.description ?? '');
  }, [currentDraft?.description, currentDraft?.generatedAt]);

  useEffect(() => {
    if (playlists.length > 0 && Object.keys(expandedMonths).length === 0) {
      setExpandedMonths({ [playlists[0]!.month]: true });
    }
  }, [playlists, expandedMonths]);

  const albumMap = useMemo(() => new Map(albums.map((a) => [a.id, a])), [albums]);

  const currentPlaylist = playlists.find((p) => p.month === currentMonth);
  const activePlaylist = currentPlaylist ?? playlists[0] ?? null;
  const admittedThisMonth = new Set([
    ...(currentPlaylist?.albumIds ?? []),
    ...albums.filter((album) => album.admittedMonth === currentMonth).map((album) => album.id)
  ]).size;
  const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const week = Math.ceil(day / 7);
  // Mirror the server's cumulative allowance in seven-day blocks.
  const weeklyAllowance = currentDraft?.weeklyAllowance
    ?? Math.min(maxAlbums, Math.ceil((maxAlbums * week) / Math.ceil(daysInMonth / 7)));
  const pacingNote = admittedThisMonth >= maxAlbums
    ? '本月入单名额已满，暂不新增。'
    : admittedThisMonth >= weeklyAllowance
      ? '本周累计配额已用完，下周自动放出新名额。'
      : '配额按周累计释放，给后续发行留出名额。';
  const fallbackReason = currentDraft?.fallbackReason;
  const fallbackNote = fallbackReason ? curationFallbackLabels.get(fallbackReason) : undefined;
  const isOverLimit = Boolean(activePlaylist && activePlaylist.albumIds.length > maxAlbums);

  const activePlaylistAlbums = useMemo(() => {
    if (!activePlaylist) return [];
    const set = new Set(activePlaylist.albumIds);
    return albums
      .filter((a) => set.has(a.id) || a.admittedMonth === activePlaylist.month)
      .sort((a, b) => (fitScores?.[b.id]?.score ?? 0) - (fitScores?.[a.id]?.score ?? 0));
  }, [activePlaylist, albums, fitScores]);

  const pruneKeepPreview = useMemo(() => activePlaylistAlbums.slice(0, maxAlbums), [activePlaylistAlbums, maxAlbums]);
  const pruneDropPreview = useMemo(() => activePlaylistAlbums.slice(maxAlbums), [activePlaylistAlbums, maxAlbums]);

  const runLocal = async (key: string, fn: () => Promise<void>) => {
    setLocalBusy(key);
    reportError('');
    try {
      await fn();
    } catch (e) {
      reportError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setLocalBusy(null);
    }
  };

  const handleMoveDraftItem = async (albumId: string, toAdmit: boolean) => {
    if (!currentDraft) return;
    const currentAdmittedIds = currentDraft.admitted.map((x) => x.albumId);
    const nextAdmittedIds = toAdmit
      ? [...new Set([...currentAdmittedIds, albumId])]
      : currentAdmittedIds.filter((id) => id !== albumId);
    await runLocal(`move-${albumId}`, async () => {
      const res = await request<{ draft: MonthlyAiDraft }>('/playlists/draft', {
        admittedIds: nextAdmittedIds,
        description: descDraft.trim() || currentDraft.description
      }, 'PUT');
      onDraftChange(res.draft);
    });
  };

  const handleSaveDraftDescription = async () => {
    if (!currentDraft) return;
    await runLocal('save-desc', async () => {
      const res = await request<{ draft: MonthlyAiDraft }>('/playlists/draft', {
        admittedIds: currentDraft.admitted.map((x) => x.albumId),
        description: descDraft.trim() || currentDraft.description
      }, 'PUT');
      onDraftChange(res.draft);
      notify('已保存本月歌单简介修改。');
    });
  };

  const handleRewriteDescription = async () => {
    if (!currentDraft) return;
    await runLocal('rewrite-desc', async () => {
      const res = await request<{ draft: MonthlyAiDraft }>('/playlists/draft/rewrite-description', {
        albumIds: currentDraft.admitted.map((x) => x.albumId)
      });
      onDraftChange(res.draft);
      setDescDraft(res.draft.description);
      notify('已根据当前入单专辑重新撰写连贯导语。');
    });
  };

  const handleSyncConfirmedDraft = async () => {
    if (!currentDraft) return;
    await runLocal('sync-draft', async () => {
      const res = await request<{ mode: 'run' | 'description_updated'; playlist?: Playlist }>('/playlists/draft/sync', {
        admittedIds: currentDraft.admitted.map((x) => x.albumId),
        description: descDraft.trim() || currentDraft.description
      });
      await onDataUpdated();
      notify(
        res.mode === 'description_updated'
          ? '已同步更新本月歌单导语。'
          : '已按确认方案开始同步到网易云歌单…'
      );
    });
  };

  const handlePrune = async (syncMode: 'local_only' | 'recreate_netease') => {
    if (!activePlaylist) return;
    await runLocal(`prune-${syncMode}`, async () => {
      const res = await request<{ playlist: Playlist; previousPlaylistUrl?: string; removedIds: string[]; modeUsed: string }>(
        `/playlists/${encodeURIComponent(activePlaylist.month)}/prune`,
        {
          keepAlbumIds: pruneKeepPreview.map((a) => a.id),
          targetCount: maxAlbums,
          syncMode
        }
      );
      setPrunePreviewOpen(false);
      await onDataUpdated();
      notify(
        syncMode === 'local_only'
          ? `已在本地精简至 ${res.playlist.albumIds.length} 张专辑（移出 ${res.removedIds.length} 张）。`
          : `已生成 ${res.playlist.albumIds.length} 张精选歌单并同步至网易云。`
      );
    });
  };

  const newAdmitCount = currentDraft ? currentDraft.admitted.filter((item) => item.decision === 'admit').length : 0;

  return (
    <>
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">月度歌单</h1>
          <p className="view-subtitle">硬口碑初筛后结合契合度与 AI 二次把关入单，支持人工微调后同步网易云。</p>
        </div>

        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={previewBusy || busy || !!localBusy} onClick={onPreviewAi}>
            {previewBusy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            <span>{previewBusy ? '生成预览中…' : '预览本月 AI 选单与导语'}</span>
          </button>
          {loggedIn ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || !!localBusy} onClick={onSyncNow}>
              <ArrowDownToLine size={14} />
              <span>{busy ? '同步中…' : '立即自动同步'}</span>
            </button>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => goSettings('connect')}>
              <span>连接网易云</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="od-stack" style={{ gap: '4px' }}>
        <strong className="mono-num">
          本月已收 {admittedThisMonth} / 本周配额 {weeklyAllowance} / 本月上限 {maxAlbums}
        </strong>
        <span className="field-hint">{pacingNote}</span>
      </div>

      {isOverLimit && activePlaylist && (
        <section className="monthly-overlimit-banner" role="alert">
          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '12px' } as React.CSSProperties}>
            <div className="od-row" style={{ '--od-gap': '10px', alignItems: 'flex-start' } as React.CSSProperties}>
              <AlertTriangle size={18} style={{ color: 'var(--warn-ink)', flexShrink: 0, marginTop: '2px' }} />
              <div className="od-stack" style={{ '--od-gap': '2px' } as React.CSSProperties}>
                <strong style={{ fontSize: 'var(--text-sm)', color: 'var(--warn-ink)' }}>
                  《{activePlaylist.name}》当前已收录 {activePlaylist.albumIds.length} 张，超出每月上限 {maxAlbums} 张
                </strong>
                <span className="field-hint">
                  系统已自动暂停向该歌单继续新增专辑；你可以按契合度精简到 {maxAlbums} 张，或调高月度上限。
                </span>
              </div>
            </div>

            <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!!localBusy}
                onClick={() => setPrunePreviewOpen((v) => !v)}
              >
                <Scissors size={13} />
                <span>{prunePreviewOpen ? '收起精简预览' : `按契合度精简至 ${maxAlbums} 张`}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setRulesOpen(true)}
              >
                <SlidersHorizontal size={13} />
                <span>调整上限</span>
              </button>
            </div>
          </div>

          {prunePreviewOpen && (
            <div className="monthly-prune-drawer">
              <div className="monthly-decisions-grid">
                <div className="monthly-decision-col">
                  <span className="field-label">将保留的高契合专辑（{pruneKeepPreview.length} 张）</span>
                  <ul className="monthly-decision-list">
                    {pruneKeepPreview.map((alb, idx) => (
                      <li key={alb.id}>
                        <div className="od-row" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                          <span className="mono-num field-hint">#{idx + 1}</span>
                          <strong style={{ flex: '1 1 auto' }}>{alb.artist} — {alb.title}</strong>
                          {fitScores?.[alb.id] && (
                            <span className={`badge mono-num fit-badge-${fitScores[alb.id]!.tier}`}>
                              契合 {fitScores[alb.id]!.score}%
                            </span>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="monthly-decision-col">
                  <span className="field-label">将移出本期（{pruneDropPreview.length} 张，仍保留在全部新专库）</span>
                  <ul className="monthly-decision-list">
                    {pruneDropPreview.map((alb) => (
                      <li key={alb.id}>
                        <div className="od-row" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                          <strong style={{ flex: '1 1 auto' }}>{alb.artist} — {alb.title}</strong>
                          {fitScores?.[alb.id] && (
                            <span className={`badge mono-num fit-badge-${fitScores[alb.id]!.tier}`}>
                              契合 {fitScores[alb.id]!.score}%
                            </span>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <div className="od-row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!!localBusy}
                  onClick={() => void handlePrune('local_only')}
                >
                  {localBusy === 'prune-local_only' ? <LoaderCircle size={13} className="spin" /> : null}
                  <span>仅本地精简记录</span>
                </button>
                {loggedIn && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!!localBusy}
                    onClick={() => void handlePrune('recreate_netease')}
                  >
                    {localBusy === 'prune-recreate_netease' ? <LoaderCircle size={13} className="spin" /> : null}
                    <span>精简并生成洁净版网易云歌单</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      <section className="compact-rules-bar" aria-label="月度歌单规则与设置">
        <Collapsible open={rulesOpen} onOpenChange={setRulesOpen}>
          <CollapsibleTrigger className="group flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 text-left">
            <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
              <span className="badge badge-neutral">{formatEngineBadge(aiSettings)}</span>
              <span className="field-hint mono-num">每月上限 {maxAlbums} 张 · 近 {settings?.lookbackDays ?? 90} 天</span>
              <span className="field-hint">{aiCurated ? 'AI 二次把关已开启' : '按契合度与口碑排序截断'}</span>
              <span className="field-hint">{autoSync ? '自动同步已开启' : '自动同步已暂停'}</span>
            </div>
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <ChevronRight size={13} className="transition-transform duration-200 group-data-panel-open:rotate-90" />
              <span>规则配置与说明</span>
            </span>
          </CollapsibleTrigger>

          <CollapsiblePanel>
            <div className="od-stack" style={{ '--od-gap': '16px', marginTop: 'var(--sp-3)', paddingTop: 'var(--sp-3)', borderTop: '1px solid var(--line-subtle)' } as React.CSSProperties}>
              {settings && (
                <form
                  className="od-stack"
                  style={{ '--od-gap': '12px' } as React.CSSProperties}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runLocal('save-playlist-rules', async () => {
                      await onSaveSettings({
                        ...settings,
                        autoSyncPlaylist: autoSync,
                        playlist: {
                          ...settings.playlist,
                          namePattern,
                          maxAlbumsPerMonth: maxPerMonth,
                          aiCurated: aiCuratedRule,
                          aiDescription: aiDescRule
                        }
                      });
                      notify('月度歌单规则已保存。');
                    });
                  }}
                >
                  <div className="od-row" style={{ '--od-gap': '10px', flexWrap: 'wrap', alignItems: 'flex-end' } as React.CSSProperties}>
                    <label className="form-field" style={{ flex: '1 1 240px' }}>
                      <span className="field-label">月度歌单名称模板（需包含 YYYY-MM）</span>
                      <input
                        required
                        className="input-control"
                        value={namePattern}
                        onChange={(e) => setNamePattern(e.target.value)}
                      />
                    </label>
                    <label className="form-field" style={{ width: '140px' }}>
                      <span className="field-label">单月入单上限（张）</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        required
                        className="input-control mono-num"
                        value={maxPerMonth}
                        onChange={(e) => setMaxPerMonth(Number(e.target.value))}
                      />
                    </label>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={localBusy === 'save-playlist-rules'}>
                      保存规则
                    </button>
                  </div>

                  <div className="od-cluster" style={{ '--od-gap': '18px' } as React.CSSProperties}>
                    <label className="flex items-center gap-2 text-xs text-foreground">
                      <Switch checked={autoSync} onCheckedChange={setAutoSync} />
                      <span>新专达标时自动同步至网易云</span>
                    </label>
                    <label className="flex items-center gap-2 text-xs text-foreground">
                      <Switch checked={aiCuratedRule} onCheckedChange={setAiCuratedRule} />
                      <span>AI 二次把关入单</span>
                    </label>
                    <label className="flex items-center gap-2 text-xs text-foreground">
                      <Switch checked={aiDescRule} onCheckedChange={setAiDescRule} />
                      <span>AI 撰写连贯导语</span>
                    </label>
                  </div>
                </form>
              )}

              <div className="monthly-rules-grid">
                <div className="monthly-rule-step">
                  <span className="monthly-rule-num">01 · 口碑初筛</span>
                  <p className="monthly-rule-desc">从已开启站点筛选近 {settings?.lookbackDays ?? 90} 天内无评分分歧的入选新专。</p>
                </div>
                <div className="monthly-rule-step">
                  <span className="monthly-rule-num">02 · 契合度 + 把关</span>
                  <p className="monthly-rule-desc">
                    {aiCurated
                      ? `结合品味画像与契合度把关，单月最多精选 ${maxAlbums} 张；若网易云未收录则顺延递补。`
                      : `严格按契合度与跨站口碑排入前 ${maxAlbums} 张；若网易云未收录则顺延递补。`}
                  </p>
                </div>
                <div className="monthly-rule-step">
                  <span className="monthly-rule-num">03 · 曲目排序与去重</span>
                  <p className="monthly-rule-desc">写入网易云时按契合度从高到低排布曲目，自动跳过已隐藏与往月专辑。</p>
                </div>
                <div className="monthly-rule-step">
                  <span className="monthly-rule-num">04 · 连贯简介生成</span>
                  <p className="monthly-rule-desc">
                    {aiDesc ? 'AI 梳理本月主题脉络撰写连贯短评导语，支持手动修改。' : '使用客观评分摘要作为歌单简介。'}
                  </p>
                </div>
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      {currentDraft && (
        <section className="monthly-draft-card" aria-label="本月 AI 歌单方案工作台">
          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
            <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
              <strong style={{ fontSize: 'var(--text-body)' }}>本月方案工作台：《{currentDraft.playlistName}》</strong>
              <span className={`badge ${currentDraft.engine === 'ai' ? 'badge-pass' : 'badge-split'}`}>
                {formatEngineBadge(aiSettings, currentDraft)}
              </span>
              {currentDraft.manualOverrides && <span className="badge badge-near">已手动微调</span>}
            </div>
            <span className="mono-num field-hint">生成于 {formatDate(currentDraft.generatedAt)}</span>
          </div>
          {fallbackNote && <p className="field-hint" role="status">{fallbackNote}</p>}

          <div className="od-stack" style={{ '--od-gap': '8px' } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
              <span className="field-label">歌单导语（支持直接编辑后同步）</span>
              <span className="mono-num field-hint">{descDraft.length} / {settings?.playlist.descriptionMaxChars ?? 1000} 字</span>
            </div>
            <textarea
              rows={4}
              className="textarea-control"
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
            />
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!!localBusy}
                  onClick={() => void handleRewriteDescription()}
                >
                  {localBusy === 'rewrite-desc' ? <LoaderCircle size={13} className="spin" /> : <Wand2 size={13} />}
                  <span>AI 重写导语</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={!!localBusy || descDraft.trim() === currentDraft.description.trim()}
                  onClick={() => void handleSaveDraftDescription()}
                >
                  保存导语修改
                </button>
              </div>

              {loggedIn && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!!localBusy || busy}
                  onClick={() => void handleSyncConfirmedDraft()}
                >
                  {localBusy === 'sync-draft' ? <LoaderCircle size={13} className="spin" /> : <ArrowDownToLine size={13} />}
                  <span>{newAdmitCount > 0 ? `按当前方案同步（新增 ${newAdmitCount} 张）` : '仅同步当前导语到网易云'}</span>
                </button>
              )}
            </div>
          </div>

          <div className="monthly-decisions-grid">
            <div className="monthly-decision-col">
              <span className="field-label">拟入单专辑（{currentDraft.admitted.length} 张 / 上限 {maxAlbums} 张）</span>
              {currentDraft.admitted.length ? (
                <ul className="monthly-decision-list">
                  {currentDraft.admitted.map((item) => {
                    const live = albumMap.get(item.albumId);
                    const score = fitScores?.[item.albumId]?.score ?? item.fitScore;
                    const tier = fitScores?.[item.albumId]?.tier ?? (score !== undefined ? (score >= 72 ? 'high' : score >= 48 ? 'medium' : 'low') : undefined);
                    return (
                      <li key={item.albumId} className="monthly-workbench-item">
                        <MiniCover album={live} />
                        <div className="monthly-workbench-body">
                          <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as React.CSSProperties}>
                            <span className={`badge ${item.decision === 'retained' ? 'badge-excluded' : 'badge-pass'}`}>
                              {item.decision === 'retained' ? '已保留' : '拟新增'}
                            </span>
                            {typeof score === 'number' && (
                              <span className={`badge mono-num fit-badge-${tier ?? 'medium'}`}>契合 {score}%</span>
                            )}
                            <strong>{item.artist} — {item.title}</strong>
                          </div>
                          <span className="field-hint">{item.reason}</span>
                        </div>
                        {item.decision !== 'retained' && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title="移出本期方案"
                            disabled={!!localBusy}
                            onClick={() => void handleMoveDraftItem(item.albumId, false)}
                          >
                            <span>移出</span>
                            <ArrowRight size={12} />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="field-hint">当前暂无达到门槛的新专辑。</p>
              )}
            </div>

            {currentDraft.held.length > 0 && (
              <div className="monthly-decision-col">
                <span className="field-label">暂缓 / 候选池（{currentDraft.held.length} 张）</span>
                <ul className="monthly-decision-list">
                  {currentDraft.held.map((item) => {
                    const live = albumMap.get(item.albumId);
                    const score = fitScores?.[item.albumId]?.score ?? item.fitScore;
                    const tier = fitScores?.[item.albumId]?.tier ?? (score !== undefined ? (score >= 72 ? 'high' : score >= 48 ? 'medium' : 'low') : undefined);
                    return (
                      <li key={item.albumId} className="monthly-workbench-item">
                        <MiniCover album={live} />
                        <div className="monthly-workbench-body">
                          <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as React.CSSProperties}>
                            <span className="badge badge-watch">暂缓</span>
                            {typeof score === 'number' && (
                              <span className={`badge mono-num fit-badge-${tier ?? 'medium'}`}>契合 {score}%</span>
                            )}
                            <strong>{item.artist} — {item.title}</strong>
                          </div>
                          <span className="field-hint">{item.reason}</span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          title="手动拉入本期方案"
                          disabled={!!localBusy}
                          onClick={() => void handleMoveDraftItem(item.albumId, true)}
                        >
                          <ArrowLeft size={12} />
                          <span>拉入</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        </section>
      )}

      {!playlists.length ? (
        <div className="editorial-panel" style={{ textAlign: 'center', padding: 'var(--sp-10)' }}>
          <div className="od-stack" style={{ '--od-gap': '12px', alignItems: 'center' } as React.CSSProperties}>
            <Disc3 size={28} style={{ color: 'var(--ink-tertiary)' }} />
            <h3 className="cjk-heading" style={{ fontSize: 'var(--text-h3)' }}>尚无已同步的月度歌单</h3>
            <p className="field-hint" style={{ maxWidth: '440px', fontSize: 'var(--text-sm)' }}>
              {loggedIn
                ? '当有新的高分专辑通过把关且在网易云匹配到完整曲目时，系统会自动建单并同步；你也可先点击上方「预览本月 AI 选单与导语」。'
                : '连接网易云音乐后，新入选的高分专辑会自动整理到当月歌单；当前也可先预览本月 AI 选单与导语。'}
            </p>
          </div>
        </div>
      ) : (
        <div className="editions-grid">
          {playlists.map((p, i) => {
            const pIdSet = new Set(p.albumIds);
            const pAlbums = albums
              .filter((a) => pIdSet.has(a.id) || a.admittedMonth === p.month)
              .sort((a, b) => (fitScores?.[b.id]?.score ?? 0) - (fitScores?.[a.id]?.score ?? 0));
            const listenedCount = pAlbums.filter((a) => a.listeningStatus === 'listened' || a.listeningStatus === 'liked').length;
            const genreCounts = new Map<string, number>();
            for (const a of pAlbums) {
              for (const g of a.genres.slice(0, 2)) genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1);
            }
            const topGenres = [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([g]) => g);
            const isExpanded = Boolean(expandedMonths[p.month]);

            return (
              <article className="edition-card" key={p.id}>
                <div className="edition-sleeve-art" style={{ background: editionPalettes[i % editionPalettes.length] }}>
                  <div className="od-row" style={{ justifyContent: 'space-between', position: 'relative', zIndex: 2 }}>
                    <span className="bespoke-cover-kicker">EDITION {String(i + 1).padStart(2, '0')}</span>
                    <span className="badge-format" style={{ background: 'rgba(255,255,255,0.16)' }}>
                      {p.albumIds.length} ALBUMS
                    </span>
                  </div>
                  <div className="od-stack" style={{ '--od-gap': '6px', position: 'relative', zIndex: 2 } as React.CSSProperties}>
                    <span className="latin-display" style={{ fontSize: '2.5rem', color: '#FFFFFF' }}>
                      {p.month}
                    </span>
                    <h2 className="cjk-heading" style={{ fontSize: '1.25rem', color: '#FFFFFF' }}>
                      {p.name}
                    </h2>
                  </div>
                </div>

                <div className="od-stack" style={{ '--od-gap': '10px' } as React.CSSProperties}>
                  <div
                    className="od-row"
                    style={{ justifyContent: 'space-between', borderBottom: '1px solid var(--line-subtle)', paddingBottom: '8px' }}
                  >
                    <span className="field-hint">收录规模与进度</span>
                    <strong className="mono-num" style={{ fontSize: 'var(--text-sm)' }}>
                      {p.albumIds.length} 张 · {p.trackCount} 首 · 已听 {listenedCount}/{pAlbums.length || p.albumIds.length}
                    </strong>
                  </div>

                  {topGenres.length > 0 && (
                    <div className="od-cluster" style={{ '--od-gap': '4px' } as React.CSSProperties}>
                      {topGenres.map((g) => (
                        <span className="clean-genre-chip" key={g}>{g}</span>
                      ))}
                    </div>
                  )}

                  {p.description && <p className="edition-desc-excerpt">{p.description}</p>}

                  <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '8px' } as React.CSSProperties}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setExpandedMonths((cur) => ({ ...cur, [p.month]: !cur[p.month] }))}
                    >
                      {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      <span>{isExpanded ? '收起专辑清单' : `展开收录清单（${pAlbums.length}）`}</span>
                    </button>
                    <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                      <span className="mono-num field-hint">{formatDate(p.updatedAt)}</span>
                      <a href={p.url} target="_blank" rel="noreferrer" className="btn btn-primary btn-sm">
                        <span>打开网易云</span>
                        <ExternalLink size={13} />
                      </a>
                    </div>
                  </div>

                  {isExpanded && pAlbums.length > 0 && (
                    <ul className="edition-album-list">
                      {pAlbums.map((alb, idx) => {
                        const fit = fitScores?.[alb.id];
                        return (
                          <li key={alb.id} className="edition-album-row">
                            <MiniCover album={alb} />
                            <div className="monthly-workbench-body">
                              <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as React.CSSProperties}>
                                <span className="mono-num field-hint">#{idx + 1}</span>
                                <strong>{alb.artist} — {alb.title}</strong>
                                {fit && (
                                  <span className={`badge mono-num fit-badge-${fit.tier}`}>契合 {fit.score}%</span>
                                )}
                                {alb.listeningStatus && alb.listeningStatus !== 'unheard' && (
                                  <span className="badge badge-neutral">
                                    {alb.listeningStatus === 'liked' ? '喜欢' : alb.listeningStatus === 'saved' ? '想听' : alb.listeningStatus === 'listened' ? '已听' : alb.listeningStatus}
                                  </span>
                                )}
                              </div>
                              <span className="field-hint">
                                {alb.genres.slice(0, 3).join(' / ') || '流派待补充'}
                                {alb.match?.tracks.length ? ` · ${alb.match.tracks.length} 首曲目` : ''}
                              </span>
                            </div>
                            <ListenPlatformBar album={alb} compact />
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
