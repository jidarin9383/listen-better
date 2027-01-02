import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, ExternalLink, RefreshCw, Sparkles } from 'lucide-react';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { DismissReason, PersonalOverview } from '../shared/personal';
import type { Album, ConnectionStatus, ListeningStatus, PatrolHealthSummary, Playlist, WeeklyCheckupState } from '../shared/types';
import { AlbumCard, type StatusUpdateOptions } from './AlbumCard';
import { AlbumInspector } from './AlbumInspector';
import { pickReason } from './AlbumNotes';
import { useAlbumKeyboardNav, useIsWideDesktop } from './useAlbumKeyboardNav';

export type NavPage = 'foryou' | 'albums' | 'playlists' | 'settings';
export type SettingsTab = 'connect' | 'taste' | 'sources' | 'advanced';

interface Props {
  albums: Album[];
  playlists: Playlist[];
  connection: ConnectionStatus | null;
  extensionPaired: boolean;
  weeklyCheckup?: WeeklyCheckupState;
  patrolHealth: PatrolHealthSummary | null;
  personal: PersonalOverview | null;
  busy: string | null;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (album: Album) => void;
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
  onDismiss: (albums: Album[], reason: DismissReason) => Promise<void>;
  leavingIds: ReadonlySet<string>;
  onPersonalUpdated: () => Promise<void>;
  go: (page: NavPage, tab?: SettingsTab) => void;
}

function LeavingSlot() {
  return (
    <div className="clean-album-card is-leaving-slot" role="status">
      <RefreshCw size={14} className="spin" aria-hidden="true" />
      <span>正在换一张新的…</span>
    </div>
  );
}

export function ForYouPage({
  albums,
  playlists,
  connection,
  extensionPaired,
  weeklyCheckup,
  patrolHealth,
  personal,
  busy,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude,
  onDismiss,
  leavingIds,
  onPersonalUpdated,
  go
}: Props) {
  const [tasteOpen, setTasteOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sortBy, setSortBy] = useState<'fit' | 'explore' | 'releaseDate' | 'topScore'>('fit');
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const isWide = useIsWideDesktop(1120);
  const autoGenAttemptedRef = useRef(false);
  const picksRef = useRef<HTMLElement>(null);

  const selectedAlbums = albums.filter((a) => !a.excluded && a.decision?.status === 'selected');
  const activeSelected = selectedAlbums.filter((a) => (a.listeningStatus ?? 'unheard') === 'unheard');
  const latestSet = personal?.recommendations[0];
  const profile = personal?.profile;
  const persona = personal?.persona ?? latestSet?.persona ?? null;
  const fitScores = personal?.fitScores;

  useEffect(() => {
    if (personal && !latestSet && activeSelected.length > 0 && !autoGenAttemptedRef.current) {
      autoGenAttemptedRef.current = true;
      void request('/recommendations/generate', {})
        .then(() => onPersonalUpdated())
        .catch(() => {});
    }
  }, [personal, latestSet, activeSelected.length, request, onPersonalUpdated]);

  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const activePlaylist = playlists.find((p) => p.month === currentMonth) ?? playlists[0] ?? null;

  const liveById = useMemo(() => new Map(albums.map((a) => [a.id, a])), [albums]);
  // The picks arrive more often than the whole library, so they know better whether there is an excerpt.
  const withLiveState = useCallback((album: Album): Album => {
    const live = liveById.get(album.id);
    return live ? { ...live, noPreview: album.noPreview } : album;
  }, [liveById]);
  const normalizedMaxScore = (a: Album): number => {
    const scores = a.sources
      .filter((s) => s.status === 'ok' && s.score !== null && s.scale > 0)
      .map((s) => (s.score! / s.scale) * 100);
    return scores.length ? Math.max(...scores) : 0;
  };

  const weeklyItems = useMemo(() => {
    const base =
      latestSet
        ? latestSet.items
            .map((item) => {
              const album = withLiveState(item.album);
              const liveFit = fitScores?.[album.id]?.score;
              const fitScore = typeof liveFit === 'number' ? liveFit : item.matchIndex;
              return {
                album,
                slotType: item.slotType,
                discovery: item.discovery,
                rank: item.rank,
                fitScore,
                fitTier: fitScores?.[album.id]?.tier,
                reason: pickReason(item.reasons)
              };
            })
            .filter((x) => !x.album.excluded)
        : [...activeSelected]
            .sort((a, b) => (fitScores?.[b.id]?.score ?? 0) - (fitScores?.[a.id]?.score ?? 0))
            .slice(0, 10)
            .map((album, idx) => ({
              album,
              slotType: 'preference' as const,
              discovery: false,
              rank: idx + 1,
              fitScore: fitScores?.[album.id]?.score,
              fitTier: fitScores?.[album.id]?.tier,
              reason: undefined
            }));

    return [...base].sort((a, b) => {
      if (sortBy === 'fit') {
        if (latestSet) return a.rank - b.rank;
        const slotDiff = (a.slotType === 'preference' ? 0 : 1) - (b.slotType === 'preference' ? 0 : 1);
        const fitDiff = (b.fitScore ?? 0) - (a.fitScore ?? 0);
        if (fitDiff !== 0) return fitDiff;
        if (slotDiff !== 0) return slotDiff;
        return a.rank - b.rank;
      }
      if (sortBy === 'explore') {
        const slotDiff = (a.slotType === 'exploration' ? 0 : 1) - (b.slotType === 'exploration' ? 0 : 1);
        if (slotDiff !== 0) return slotDiff;
        const fitDiff = (b.fitScore ?? 0) - (a.fitScore ?? 0);
        if (fitDiff !== 0) return fitDiff;
        return a.rank - b.rank;
      }
      if (sortBy === 'releaseDate') {
        const dateDiff = (b.album.releaseDate || '').localeCompare(a.album.releaseDate || '');
        if (dateDiff !== 0) return dateDiff;
      } else if (sortBy === 'topScore') {
        const scoreDiff = normalizedMaxScore(b.album) - normalizedMaxScore(a.album);
        if (scoreDiff !== 0) return scoreDiff;
      }
      return (b.fitScore ?? 0) - (a.fitScore ?? 0) || a.rank - b.rank;
    });
  }, [latestSet, withLiveState, fitScores, activeSelected, sortBy]);

  const weeklyIds = useMemo(() => new Set(weeklyItems.map((x) => x.album.id)), [weeklyItems]);
  const moreItems = useMemo(
    () =>
      (personal?.upNext ?? [])
        .map((item) => ({
          album: withLiveState(item.album),
          discovery: item.discovery,
          reason: pickReason(item.reasons)
        }))
        .filter(({ album }) => !album.excluded && !weeklyIds.has(album.id)),
    [personal?.upNext, withLiveState, weeklyIds]
  );

  const allEntries = useMemo(
    () => [
      ...weeklyItems.map((x) => ({
        album: x.album,
        slotType: x.slotType,
        recommendationSetId: latestSet?.id,
        reason: x.reason,
        fitScore: x.fitScore
      })),
      ...moreItems.map(({ album, reason }) => ({
        album,
        slotType: undefined,
        recommendationSetId: undefined,
        reason,
        fitScore: fitScores?.[album.id]?.score
      }))
    ],
    [weeklyItems, moreItems, latestSet?.id, fitScores]
  );
  const entryMap = useMemo(() => new Map(allEntries.map((e) => [e.album.id, e])), [allEntries]);
  const allAlbumIds = useMemo(() => allEntries.map((e) => e.album.id), [allEntries]);

  const toggleQuickStatus = useCallback(
    (id: string, target: 'liked' | 'saved' | 'listened') => {
      const entry = entryMap.get(id);
      if (!entry) return;
      const cur = entry.album.listeningStatus ?? 'unheard';
      const next: ListeningStatus = cur === target ? 'unheard' : target;
      onStatus(entry.album, next, {
        ...(next === 'liked' ? { reaction: 'liked' as const } : {}),
        recommendationSetId: entry.recommendationSetId,
        slotType: entry.slotType
      });
    },
    [entryMap, onStatus]
  );

  const dismissOne = useCallback(
    (album: Album) => {
      const idx = allEntries.findIndex((e) => e.album.id === album.id);
      // Keep the detail panel open on the next album instead of closing it.
      setInspectedId((cur) => (cur === album.id ? (allEntries[idx + 1] ?? allEntries[idx - 1])?.album.id ?? null : cur));
      void onDismiss([album], 'not_interested');
    },
    [allEntries, onDismiss]
  );

  const showNewPage = async () => {
    setRefreshing(true);
    setInspectedId(null);
    try {
      await onDismiss(allEntries.map((e) => e.album), 'new_page');
      picksRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } finally {
      setRefreshing(false);
    }
  };

  const handleInspectById = useCallback(
    (id: string) => {
      if (isWide) {
        setInspectedId((cur) => (cur === id ? null : id));
      } else {
        const card = document.querySelector(`[data-album-id="${id.replace(/"/g, '\\"')}"] .clean-card-footer .btn-ghost`);
        if (card instanceof HTMLElement) card.click();
      }
    },
    [isWide]
  );

  const { focusedId, setFocusedId } = useAlbumKeyboardNav({
    albumIds: allAlbumIds,
    onLike: (id) => toggleQuickStatus(id, 'liked'),
    onSave: (id) => toggleQuickStatus(id, 'saved'),
    onListened: (id) => toggleQuickStatus(id, 'listened'),
    onDismiss: (id) => {
      const album = entryMap.get(id)?.album;
      if (album && !leavingIds.has(id)) dismissOne(album);
    },
    onInspect: handleInspectById,
    onEscape: () => {
      if (inspectedId) {
        setInspectedId(null);
        return true;
      }
      return false;
    }
  });

  useEffect(() => {
    if (inspectedId) setFocusedId(inspectedId);
  }, [inspectedId, setFocusedId]);

  const inspectedIdx = inspectedId ? allEntries.findIndex((e) => e.album.id === inspectedId) : -1;
  const inspectedEntry = inspectedIdx >= 0 ? allEntries[inspectedIdx] : undefined;

  const previewTags = persona?.preferredGenres?.length
    ? persona.preferredGenres.slice(0, 4)
    : profile?.topGenres.slice(0, 4).map((g) => g.name) ?? [];
  const topArtists = profile?.topArtistsLongTerm.slice(0, 4).map((a) => a.name) ?? [];
  const avoidedPreview = [
    ...(profile?.avoidedGenres ?? []).slice(0, 4).map((g) => g.name),
    ...(profile?.avoidedDescriptors ?? []).slice(0, 3).map((d) => d.name)
  ];
  const learning = profile?.learning;
  const calibrationSummary = profile?.calibrationSummary;
  const hasTasteData = Boolean((profile && !profile.coldStart) || persona || topArtists.length > 0 || avoidedPreview.length > 0);
  const failedToday = patrolHealth?.failedToday.length ?? 0;
  const staleTargets = patrolHealth?.staleTargets.length ?? 0;
  const patrolNeedsAttention = failedToday > 0 || staleTargets > 0;
  const showOnboarding = selectedAlbums.length === 0 && (!connection?.loggedIn || !hasTasteData);
  const weeklyPrefCount = weeklyItems.filter((x) => x.slotType === 'preference').length;
  const weeklyExploreCount = weeklyItems.filter((x) => x.slotType === 'exploration').length;

  return (
    <>
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">为你推荐</h1>
          <p className="view-subtitle">根据跨站高分口碑与你的听歌偏好持续更新。</p>
        </div>

        <div className="od-row" style={{ '--od-gap': '10px', flexWrap: 'wrap' } as React.CSSProperties}>
          {activePlaylist ? (
            <a href={activePlaylist.url} target="_blank" rel="noreferrer" className="playlist-status-pill">
              <span className="status-dot" aria-hidden="true" />
              <span>
                歌单《{activePlaylist.name}》· {activePlaylist.albumIds.length} 张
              </span>
              <ExternalLink size={12} />
            </a>
          ) : connection?.loggedIn ? (
            <span className="playlist-status-pill">
              <span className="status-dot" aria-hidden="true" />
              <span>已连网易云 · 新专自动写入歌单</span>
            </span>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => go('settings', 'connect')}>
              <span>连接网易云自动同步歌单</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      </div>

      {patrolHealth && (patrolNeedsAttention ? (
        <div className="challenge-strip" role="alert">
          <span>⚠ 服务端巡检异常：今日失败 {failedToday} 个 / 长期未成功 {staleTargets} 个</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => go('settings', 'sources')}>
            查看来源
          </button>
        </div>
      ) : patrolHealth.dueServerTotal > 0 && (
        <p className="field-hint" role="status">
          {patrolHealth.succeededToday === 0
            ? '服务端巡检已就绪 · 等待下次自动巡检'
            : `服务端巡检正常 · 今日 ${patrolHealth.succeededToday}/${patrolHealth.dueServerTotal} 个源成功`}
        </p>
      ))}

      {extensionPaired && weeklyCheckup?.isDue && (
        <div className="od-cluster">
          <span className="field-hint">RYM / AOTY 建议本周补抓</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => go('settings', 'sources')}>
            查看逐页补抓清单
          </button>
        </div>
      )}

      {showOnboarding && (
        <section className="onboarding-banner" aria-label="首次使用引导">
          <div className="od-stack" style={{ '--od-gap': '6px', maxWidth: '640px' } as React.CSSProperties}>
            <h2 className="cjk-heading" style={{ fontSize: 'var(--text-h3)' }}>
              连接网易云 → 校准口味 → 开始听
            </h2>
            <p className="field-hint" style={{ fontSize: 'var(--text-sm)' }}>
              扫码连接网易云，设置偏好后就可以开始听歌。Chrome 扩展为可选补充，用于收录 RYM / AOTY。
            </p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => go('settings', connection?.loggedIn ? 'taste' : 'connect')}>
            <span>{connection?.loggedIn ? '校准口味' : '连接网易云'}</span>
            <ArrowRight size={15} />
          </button>
        </section>
      )}

      {/* Collapsed-by-default Taste Summary Card (Display Only) */}
      <section className="taste-strip-card" aria-label="我的口味">
        <div className="taste-strip-bar">
          <div className="od-cluster" style={{ '--od-gap': '10px', flex: '1 1 auto' } as React.CSSProperties}>
            <span className="taste-strip-title">
              <Sparkles size={14} style={{ color: 'var(--accent)' }} />
              <span>我的口味</span>
            </span>

            {hasTasteData ? (
              <>
                {calibrationSummary?.configured && (
                  <span className="badge badge-pass">
                    已校准{calibrationSummary.hardAvoidanceCount > 0 ? ` · 硬避雷 ${calibrationSummary.hardAvoidanceCount}` : ''}
                  </span>
                )}
                {previewTags.map((tag) => (
                  <span className="clean-genre-chip" key={tag}>
                    {tag}
                  </span>
                ))}
                {topArtists.length > 0 && (
                  <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                    常听 {topArtists.slice(0, 3).join('、')}
                    {topArtists.length > 3 ? ' 等' : ''}
                  </span>
                )}
              </>
            ) : (
              <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                还没设置偏好，先看看高分新专
              </span>
            )}
          </div>

          <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
            <button
              type="button"
              className={`btn ${hasTasteData ? 'btn-ghost' : 'btn-primary'} btn-sm`}
              onClick={() => go('settings', 'taste')}
            >
              {hasTasteData ? '口味校准' : '去校准口味'}
            </button>
            {hasTasteData && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                aria-expanded={tasteOpen}
                onClick={() => setTasteOpen((v) => !v)}
              >
                <span>{tasteOpen ? '收起' : '展开'}</span>
                {tasteOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            )}
          </div>
        </div>

        {tasteOpen && hasTasteData && (
          <div className="taste-strip-body">
            {persona?.summary && (
              <p style={{ fontSize: 'var(--text-sm)', lineHeight: 1.7, color: 'var(--ink-primary)' }}>{persona.summary}</p>
            )}

            <div className="taste-strip-grid">
              {persona && persona.sonicSignatures.length > 0 && (
                <div className="taste-strip-col">
                  <span className="field-hint">声音质感</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {persona.sonicSignatures.map((s) => (
                      <span className="sonic-chip" key={s}>
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {(persona?.preferredGenres.length || profile?.topGenres.length) ? (
                <div className="taste-strip-col">
                  <span className="field-hint">偏爱流派</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {(persona?.preferredGenres.length
                      ? persona.preferredGenres
                      : profile!.topGenres.slice(0, 8).map((g) => g.name)
                    ).map((g) => (
                      <span className="badge badge-pass" key={g}>
                        {g}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {profile && profile.topArtistsLongTerm.length > 0 && (
                <div className="taste-strip-col">
                  <span className="field-hint">常听艺人</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {profile.topArtistsLongTerm.slice(0, 8).map((a) => (
                      <span className="clean-genre-chip" key={a.key}>
                        {a.name}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {persona && persona.explorationAngles.length > 0 && (
                <div className="taste-strip-col">
                  <span className="field-hint">探索方向</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {persona.explorationAngles.map((ang) => (
                      <span className="badge badge-split" key={ang}>
                        {ang}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {avoidedPreview.length > 0 && (
                <div className="taste-strip-col">
                  <span className="field-hint">避雷方向（来自负反馈）</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {avoidedPreview.map((av) => (
                      <span className="badge badge-watch" key={av}>
                        {av}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {learning && (
              <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', paddingTop: '8px', borderTop: '1px solid var(--line-subtle)', fontSize: 'var(--text-xs)' }}>
                <span className="field-hint">
                  已学习 {learning.sampleCount} 条明确正负反馈
                  {personal?.profile.model?.evaluation.engine === 'model' ? ' · 新模型排序中' : ' · 新模型试运行中'}
                </span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => go('settings', 'taste')}>
                  查看学习详情
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Weekly Picks */}
      <section ref={picksRef} aria-labelledby="weekly-picks-heading" style={{ marginBottom: 'var(--sp-10)', scrollMarginTop: '16px' }}>
        <div className="section-bar">
          <div className="od-cluster" style={{ '--od-gap': '12px' } as React.CSSProperties}>
            <h2 id="weekly-picks-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
              今天的推荐
            </h2>
            {weeklyItems.length > 0 && (
              <span className="clean-genre-chip mono-num">
                {weeklyPrefCount > 0 ? `核心 ${weeklyPrefCount} · ` : ''}探索 {weeklyExploreCount}
                {latestSet?.engine === 'ai' ? ' · AI' : ''}
              </span>
            )}
            {weeklyItems.length > 0 && (
              <span className="kb-hint-bar" aria-hidden="true">
                快捷键：J / K 切换 · P 试听 · L 喜欢 · S 想听 · E 已听 · N 不感兴趣 · Enter 详情
              </span>
            )}
          </div>
          <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
            {weeklyItems.length > 0 && (
              <Select
                value={sortBy}
                onValueChange={(value) => {
                  if (value) setSortBy(value as 'fit' | 'explore' | 'releaseDate' | 'topScore');
                }}
              >
                <SelectTrigger size="sm" aria-label="推荐排序方式" className="w-auto min-w-[146px] bg-card font-medium">
                  <SelectValue>
                    {sortBy === 'fit'
                      ? '按推荐度（契合优先）'
                      : sortBy === 'explore'
                        ? '探索发现优先'
                        : sortBy === 'releaseDate'
                          ? '按最新发布'
                          : '按跨站高分'}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="fit">按推荐度（契合优先）</SelectItem>
                  <SelectItem value="explore">探索发现优先</SelectItem>
                  <SelectItem value="releaseDate">按最新发布</SelectItem>
                  <SelectItem value="topScore">按跨站高分</SelectItem>
                </SelectPopup>
              </Select>
            )}
            {latestSet && allEntries.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={refreshing || !!busy}
                title="这一页没表态的专辑不再出现，全部换成新的"
                onClick={() => void showNewPage()}
              >
                <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
                <span>{refreshing ? '正在换…' : '换一批'}</span>
              </button>
            )}
          </div>
        </div>

        {weeklyItems.length > 0 ? (
          <div className="clean-card-grid">
            {weeklyItems.map(({ album, slotType, discovery, reason, fitScore, fitTier }) => leavingIds.has(album.id) ? (
              <LeavingSlot key={album.id} />
            ) : (
              <AlbumCard
                key={album.id}
                album={album}
                slotType={slotType}
                discovery={discovery}
                recommendationSetId={latestSet?.id}
                reason={reason}
                fitScore={fitScore}
                fitTier={fitTier}
                aiEnabled={personal?.aiEnabled}
                busyKey={busy}
                isFocused={focusedId === album.id}
                isInspected={isWide && inspectedId === album.id}
                onInspect={isWide ? (a) => setInspectedId((cur) => (cur === a.id ? null : a.id)) : undefined}
                request={request}
                onAlbumUpdated={onAlbumUpdated}
                onStatus={onStatus}
                onToggleExclude={onToggleExclude}
                onDismiss={dismissOne}
              />
            ))}
          </div>
        ) : !showOnboarding ? (
          <div className="editorial-panel" style={{ textAlign: 'center', padding: 'var(--sp-8)' }}>
            <p className="field-hint" style={{ fontSize: 'var(--text-sm)', marginBottom: '12px' }}>
              没听过的新专都看完了。每天巡检到新专辑后，会自动补到这里；看过没表态的，还在「全部新专」里。
            </p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => go('albums')}>
              <span>查看全部新专</span>
              <ArrowRight size={13} />
            </button>
          </div>
        ) : null}
      </section>

      {moreItems.length > 0 && (
        <section aria-labelledby="more-albums-heading">
          <div className="section-bar">
            <h2 id="more-albums-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
              更多没听过的新专
            </h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => go('albums')}>
              <span>查看全部</span>
              <ArrowRight size={14} />
            </button>
          </div>

          <div className="clean-card-grid">
            {moreItems.map(({ album, discovery, reason }) => leavingIds.has(album.id) ? (
              <LeavingSlot key={album.id} />
            ) : (
              <AlbumCard
                key={album.id}
                album={album}
                discovery={discovery}
                reason={reason}
                fitScore={fitScores?.[album.id]?.score}
                fitTier={fitScores?.[album.id]?.tier}
                aiEnabled={personal?.aiEnabled}
                busyKey={busy}
                isFocused={focusedId === album.id}
                isInspected={isWide && inspectedId === album.id}
                onInspect={isWide ? (a) => setInspectedId((cur) => (cur === a.id ? null : a.id)) : undefined}
                request={request}
                onAlbumUpdated={onAlbumUpdated}
                onStatus={onStatus}
                onToggleExclude={onToggleExclude}
                onDismiss={dismissOne}
              />
            ))}
          </div>

          {latestSet && (
            <div className="load-more-bar">
              <button type="button" className="btn btn-primary" disabled={refreshing || !!busy} onClick={() => void showNewPage()}>
                <RefreshCw size={14} className={refreshing ? 'spin' : undefined} />
                <span>{refreshing ? '正在换…' : '都不感兴趣，换一批'}</span>
              </button>
            </div>
          )}
        </section>
      )}

      {isWide && inspectedEntry && (
        <AlbumInspector
          album={inspectedEntry.album}
          index={inspectedIdx}
          total={allEntries.length}
          slotType={inspectedEntry.slotType}
          recommendationSetId={inspectedEntry.recommendationSetId}
          reason={inspectedEntry.reason}
          fitScore={inspectedEntry.fitScore}
          fitSummary={fitScores?.[inspectedEntry.album.id]}
          aiEnabled={personal?.aiEnabled}
          busyKey={busy}
          request={request}
          onAlbumUpdated={onAlbumUpdated}
          onStatus={onStatus}
          onToggleExclude={onToggleExclude}
          onDismiss={dismissOne}
          onPrev={() => inspectedIdx > 0 && setInspectedId(allEntries[inspectedIdx - 1]!.album.id)}
          onNext={() => inspectedIdx < allEntries.length - 1 && setInspectedId(allEntries[inspectedIdx + 1]!.album.id)}
          onClose={() => setInspectedId(null)}
        />
      )}
    </>
  );
}
