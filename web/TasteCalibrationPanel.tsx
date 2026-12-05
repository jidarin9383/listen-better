import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Disc3,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  ThumbsDown,
  ThumbsUp
} from 'lucide-react';
import type {
  CalibrationAnchorAlbum,
  PersonalOverview,
  TasteCalibrationConfig,
  TasteCalibrationResponse
} from '../shared/personal';
import {
  GENRE_BUCKETS,
  GENRE_STYLES,
  HARD_AVOIDANCE_RULES,
  SONIC_POLES,
  TASTE_VOCAB_VERSION,
  resolveGenreTokens,
  resolveSonicPoleIds
} from '../shared/taste-vocab';

interface Props {
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onPersonalUpdated: () => Promise<void>;
  notify: (msg: string) => void;
  reportError: (msg: string) => void;
}

type VoteKind = 'like' | 'dislike' | 'unheard' | 'unsure';
type VoteScope = 'both' | 'artist' | 'sound';

const PAGE_SIZE = 8;

const PAIR_LABELS: Record<string, string> = {
  texture: '音色质感',
  mood: '情绪底色',
  density: '编配密度',
  palette: '音色来源',
  rhythm: '节奏律动',
  focus: '声音重心'
};

const POLE_SHORT_HINTS: Record<string, string> = {
  atmospheric: '空间感与氛围',
  raw_abrasive: '失真、粗粝、噪点',
  melodic_warm: '旋律柔和温暖',
  dark_brooding: '阴郁、压抑、冷峻',
  minimal_sparse: '编配克制留白',
  dense_maximal: '层次密集宏大',
  acoustic_organic: '原声自然乐器',
  synthetic_electronic: '合成器与电子音色',
  groove_rhythmic: '节拍清晰带舞感',
  abstract_freeform: '结构自由实验',
  vocal_forward: '人声与歌词主导',
  instrumental_textural: '器乐与织体主导'
};

const VOTE_OPTIONS: { id: VoteKind; label: string }[] = [
  { id: 'like', label: '喜欢' },
  { id: 'dislike', label: '不喜欢' },
  { id: 'unheard', label: '没听过' },
  { id: 'unsure', label: '不确定' }
];

const SCOPE_OPTIONS: { id: VoteScope; label: string }[] = [
  { id: 'both', label: '全部' },
  { id: 'artist', label: '仅艺人' },
  { id: 'sound', label: '仅风格' }
];

function emptyDraft(): TasteCalibrationConfig {
  return {
    version: TASTE_VOCAB_VERSION,
    updatedAt: '',
    preferredBuckets: [],
    preferredStyles: [],
    preferredSonicPoles: [],
    hardAvoidances: [],
    albumVotes: {}
  };
}

function serializeDraft(cfg: TasteCalibrationConfig): string {
  return JSON.stringify({
    preferredBuckets: [...cfg.preferredBuckets].sort(),
    preferredStyles: [...cfg.preferredStyles].sort(),
    preferredSonicPoles: [...cfg.preferredSonicPoles].sort(),
    hardAvoidances: [...cfg.hardAvoidances].sort(),
    albumVotes: Object.keys(cfg.albumVotes)
      .sort()
      .map((id) => {
        const v = cfg.albumVotes[id]!;
        return [id, v.vote, v.scope ?? 'both'];
      })
  });
}

function AnchorCover({ anchor }: { anchor: CalibrationAnchorAlbum }) {
  const [failed, setFailed] = useState(false);
  if (anchor.coverUrl && !failed) {
    return (
      <div className="sleeve-box cal-anchor-cover">
        <img
          loading="lazy"
          referrerPolicy="no-referrer"
          className="cover-img-fill"
          src={anchor.coverUrl}
          alt={`${anchor.artist}《${anchor.title}》封面`}
          onError={() => setFailed(true)}
        />
      </div>
    );
  }
  return (
    <div
      className="sleeve-box cal-anchor-cover cal-anchor-sleeve"
      data-bucket={anchor.bucketId ?? 'rock'}
      aria-hidden="true"
    >
      <Disc3 size={17} style={{ opacity: 0.55 }} />
      {anchor.releaseDate && <span className="mono-num cal-anchor-year">{anchor.releaseDate.slice(0, 4)}</span>}
    </div>
  );
}

export function TasteCalibrationPanel({ request, onPersonalUpdated, notify, reportError }: Props) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<TasteCalibrationConfig>(emptyDraft);
  const [savedSnapshot, setSavedSnapshot] = useState<string>(() => serializeDraft(emptyDraft()));
  const [anchors, setAnchors] = useState<CalibrationAnchorAlbum[]>([]);
  const [anchorPage, setAnchorPage] = useState(0);
  const [showAllStyles, setShowAllStyles] = useState(false);
  const [activeBucketFocus, setActiveBucketFocus] = useState<string | null>(null);

  const loadCalibration = useCallback(async () => {
    setLoading(true);
    try {
      const res = await request<TasteCalibrationResponse>('/personal/calibration');
      setDraft(res.config);
      setSavedSnapshot(serializeDraft(res.config));
      setAnchors(res.anchors);
    } catch (e) {
      reportError(e instanceof Error ? e.message : '加载口味校准失败');
    } finally {
      setLoading(false);
    }
  }, [request, reportError]);

  useEffect(() => {
    void loadCalibration();
  }, [loadCalibration]);

  const stylesByBucket = useMemo(() => {
    const map = new Map<string, typeof GENRE_STYLES>();
    for (const style of GENRE_STYLES) {
      const list = map.get(style.bucketId) ?? [];
      list.push(style);
      map.set(style.bucketId, list);
    }
    return map;
  }, []);

  const sonicPairs = useMemo(() => {
    const groups = new Map<string, { pairId: string; a?: (typeof SONIC_POLES)[number]; b?: (typeof SONIC_POLES)[number] }>();
    for (const pole of SONIC_POLES) {
      const pair = groups.get(pole.pairId) ?? { pairId: pole.pairId };
      if (pole.side === 'a') pair.a = pole;
      else pair.b = pole;
      groups.set(pole.pairId, pair);
    }
    return [...groups.values()];
  }, []);

  const selectedStyleBuckets = useMemo(() => {
    const set = new Set<string>();
    for (const id of draft.preferredStyles) {
      const style = GENRE_STYLES.find((s) => s.id === id);
      if (style) set.add(style.bucketId);
    }
    return set;
  }, [draft.preferredStyles]);

  const expandedBuckets = useMemo(() => {
    if (showAllStyles) return GENRE_BUCKETS.map((b) => b.id);
    const visible = new Set<string>([...draft.preferredBuckets, ...selectedStyleBuckets]);
    if (activeBucketFocus) visible.add(activeBucketFocus);
    return GENRE_BUCKETS.map((b) => b.id).filter((id) => visible.has(id));
  }, [showAllStyles, draft.preferredBuckets, selectedStyleBuckets, activeBucketFocus]);

  const totalPages = Math.max(1, Math.ceil(anchors.length / PAGE_SIZE));
  const visibleAnchors = useMemo(() => {
    const start = (anchorPage % totalPages) * PAGE_SIZE;
    return anchors.slice(start, start + PAGE_SIZE);
  }, [anchors, anchorPage, totalPages]);

  const dirty = useMemo(() => serializeDraft(draft) !== savedSnapshot, [draft, savedSnapshot]);

  const configured =
    draft.preferredBuckets.length > 0 ||
    draft.preferredStyles.length > 0 ||
    draft.preferredSonicPoles.length > 0 ||
    draft.hardAvoidances.length > 0 ||
    Object.keys(draft.albumVotes).length > 0;

  const styleLabelById = useMemo(() => new Map(GENRE_STYLES.map((s) => [s.id, s.labelZh])), []);
  const poleLabelById = useMemo(() => new Map(SONIC_POLES.map((p) => [p.id, p.labelZh])), []);

  const toggleInList = (
    key: 'preferredBuckets' | 'preferredStyles' | 'preferredSonicPoles' | 'hardAvoidances',
    id: string
  ) => {
    const list = draft[key];
    const enabling = !list.includes(id);
    const nextList = enabling ? [...list, id] : list.filter((item) => item !== id);
    const next: TasteCalibrationConfig = { ...draft, [key]: nextList };
    let notice = '';

    if (enabling && key === 'hardAvoidances') {
      const rule = HARD_AVOIDANCE_RULES.find((r) => r.id === id);
      if (rule) {
        const conflictStyles = new Set(rule.genreIds ?? []);
        const conflictPoles = new Set(rule.sonicIds ?? []);
        const removedLabels = [
          ...draft.preferredStyles.filter((s) => conflictStyles.has(s)).map((s) => styleLabelById.get(s) ?? s),
          ...draft.preferredSonicPoles.filter((p) => conflictPoles.has(p)).map((p) => poleLabelById.get(p) ?? p)
        ];
        if (removedLabels.length) {
          next.preferredStyles = draft.preferredStyles.filter((s) => !conflictStyles.has(s));
          next.preferredSonicPoles = draft.preferredSonicPoles.filter((p) => !conflictPoles.has(p));
          notice = `已自动取消冲突偏好：${removedLabels.join('、')}`;
        }
      }
    } else if (enabling && (key === 'preferredStyles' || key === 'preferredSonicPoles')) {
      const conflictingRules = HARD_AVOIDANCE_RULES.filter(
        (r) =>
          draft.hardAvoidances.includes(r.id) &&
          (key === 'preferredStyles' ? r.genreIds?.includes(id) : r.sonicIds?.includes(id))
      );
      if (conflictingRules.length) {
        const dropIds = new Set(conflictingRules.map((r) => r.id));
        next.hardAvoidances = draft.hardAvoidances.filter((aid) => !dropIds.has(aid));
        notice = `已自动取消冲突避雷：${conflictingRules.map((r) => r.labelZh).join('、')}`;
      }
    }

    setDraft(next);
    if (notice) notify(notice);
  };

  const anchorConflicts = useCallback(
    (anchor: CalibrationAnchorAlbum): string[] => {
      if (!draft.hardAvoidances.length) return [];
      const styleIds = new Set(anchor.genres.flatMap((g) => resolveGenreTokens(g).styleIds));
      const sonicIds = new Set(anchor.descriptors.flatMap((d) => resolveSonicPoleIds(d)));
      return HARD_AVOIDANCE_RULES.filter(
        (rule) =>
          draft.hardAvoidances.includes(rule.id) &&
          ((rule.genreIds ?? []).some((id) => styleIds.has(id)) || (rule.sonicIds ?? []).some((id) => sonicIds.has(id)))
      ).map((rule) => rule.labelZh);
    },
    [draft.hardAvoidances]
  );

  const toggleBucket = (bucketId: string) => {
    const alreadySelected = draft.preferredBuckets.includes(bucketId);
    toggleInList('preferredBuckets', bucketId);
    setActiveBucketFocus(alreadySelected ? null : bucketId);
  };

  const setAnchorVote = (anchor: CalibrationAnchorAlbum, vote: VoteKind) => {
    setDraft((prev) => {
      const existing = prev.albumVotes[anchor.id];
      const nextVotes = { ...prev.albumVotes };
      if (existing?.vote === vote) {
        delete nextVotes[anchor.id];
      } else {
        nextVotes[anchor.id] = {
          vote,
          scope: existing?.scope ?? 'both',
          votedAt: new Date().toISOString(),
          artist: anchor.artist,
          title: anchor.title,
          genres: anchor.genres,
          descriptors: anchor.descriptors
        };
      }
      return { ...prev, albumVotes: nextVotes };
    });
  };

  const setAnchorScope = (anchorId: string, scope: VoteScope) => {
    setDraft((prev) => {
      const existing = prev.albumVotes[anchorId];
      if (!existing) return prev;
      return {
        ...prev,
        albumVotes: {
          ...prev.albumVotes,
          [anchorId]: { ...existing, scope }
        }
      };
    });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await request<TasteCalibrationResponse & { overview: PersonalOverview }>(
        '/personal/calibration',
        {
          preferredBuckets: draft.preferredBuckets,
          preferredStyles: draft.preferredStyles,
          preferredSonicPoles: draft.preferredSonicPoles,
          hardAvoidances: draft.hardAvoidances,
          albumVotes: draft.albumVotes
        },
        'PUT'
      );
      setDraft(res.config);
      setSavedSnapshot(serializeDraft(res.config));
      setAnchors(res.anchors);
      try {
        await request('/recommendations/generate', {});
      } catch {
        // Best-effort refresh when recommendation pool is empty.
      }
      await onPersonalUpdated();
      notify('已保存，本周推荐已更新。');
    } catch (e) {
      reportError(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      const res = await request<TasteCalibrationResponse & { overview: PersonalOverview }>(
        '/personal/calibration',
        undefined,
        'DELETE'
      );
      setDraft(res.config);
      setSavedSnapshot(serializeDraft(res.config));
      setAnchors(res.anchors);
      setAnchorPage(0);
      await onPersonalUpdated();
      notify('已重置口味校准。');
    } catch (e) {
      reportError(e instanceof Error ? e.message : '重置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rules-section cal-workbench" aria-labelledby="taste-calibration-title">
      <div className="section-bar">
        <div className="od-stack" style={{ '--od-gap': '3px' } as React.CSSProperties}>
          <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
            <h2 id="taste-calibration-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
              口味校准
            </h2>
            <span className={`badge ${configured ? 'badge-pass' : 'badge-watch'}`}>
              {configured ? '已设置' : '未设置'}
            </span>
            {dirty && <span className="badge badge-split">未保存</span>}
          </div>
          <p className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
            点选喜欢的风格与听感，立即校准推荐。
          </p>
        </div>

        <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
          {configured && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving || loading}
              onClick={() => void handleReset()}
            >
              <RotateCcw size={13} />
              <span>重置</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving || loading}
            onClick={() => void handleSave()}
          >
            {saving ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
            <span>{saving ? '保存中…' : '保存并更新推荐'}</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="od-row" style={{ '--od-gap': '8px', padding: 'var(--sp-3) 0', color: 'var(--ink-secondary)' } as React.CSSProperties}>
          <LoaderCircle size={15} className="spin" />
          <span style={{ fontSize: 'var(--text-sm)' }}>加载中…</span>
        </div>
      ) : (
        <div className="od-stack" style={{ '--od-gap': '22px' } as React.CSSProperties}>
          {/* 1. Genres */}
          <div className="cal-block">
            <div className="cal-block-head">
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <span className="cal-step-tag mono-num">01</span>
                <h3 className="cal-block-title">常听流派</h3>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowAllStyles((v) => !v)}
              >
                <span>{showAllStyles ? '收起细分' : '展开全部风格'}</span>
                {showAllStyles ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>

            <div className="cal-bucket-grid">
              {GENRE_BUCKETS.map((bucket) => {
                const selected = draft.preferredBuckets.includes(bucket.id);
                const childSelectedCount = (stylesByBucket.get(bucket.id) ?? []).filter((s) =>
                  draft.preferredStyles.includes(s.id)
                ).length;
                return (
                  <button
                    key={bucket.id}
                    type="button"
                    aria-pressed={selected}
                    className={`cal-bucket-card ${selected ? 'is-selected' : childSelectedCount > 0 ? 'is-partial' : ''}`}
                    onClick={() => toggleBucket(bucket.id)}
                  >
                    <div className="od-row" style={{ justifyContent: 'space-between', width: '100%' }}>
                      <strong className="cal-bucket-zh">{bucket.labelZh}</strong>
                      {selected ? (
                        <Check size={14} style={{ color: 'var(--accent)' }} />
                      ) : childSelectedCount > 0 ? (
                        <span className="mono-num cal-count-pill">+{childSelectedCount}</span>
                      ) : null}
                    </div>
                    <span className="cal-bucket-en">{bucket.labelEn}</span>
                  </button>
                );
              })}
            </div>

            {expandedBuckets.length > 0 && (
              <div className="cal-styles-tray">
                {expandedBuckets.map((bucketId) => {
                  const bucket = GENRE_BUCKETS.find((b) => b.id === bucketId)!;
                  const styles = stylesByBucket.get(bucketId) ?? [];
                  return (
                    <div className="cal-style-group" key={bucketId}>
                      <span className="cal-style-group-label">{bucket.labelZh}</span>
                      <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                        {styles.map((style) => {
                          const active = draft.preferredStyles.includes(style.id);
                          return (
                            <button
                              key={style.id}
                              type="button"
                              aria-pressed={active}
                              className={`cal-pill ${active ? 'is-active' : ''}`}
                              onClick={() => toggleInList('preferredStyles', style.id)}
                            >
                              <span>{style.labelZh}</span>
                              <span className="cal-pill-sub">{style.labelEn}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. Sonic Poles */}
          <div className="cal-block">
            <div className="cal-block-head">
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <span className="cal-step-tag mono-num">02</span>
                <h3 className="cal-block-title">听感偏好</h3>
              </div>
              <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                按喜好点选，可多选可跳过
              </span>
            </div>

            <div className="cal-sonic-grid">
              {sonicPairs.map(({ pairId, a, b }) => (
                <div className="cal-sonic-pair" key={pairId}>
                  <div className="cal-sonic-pair-head">
                    <SlidersHorizontal size={12} style={{ color: 'var(--ink-tertiary)' }} />
                    <span>{PAIR_LABELS[pairId] ?? pairId}</span>
                  </div>
                  <div className="cal-sonic-pair-btns">
                    {[a, b].filter(Boolean).map((pole) => {
                      const active = draft.preferredSonicPoles.includes(pole!.id);
                      return (
                        <button
                          key={pole!.id}
                          type="button"
                          aria-pressed={active}
                          className={`cal-sonic-btn ${active ? 'is-active' : ''}`}
                          onClick={() => toggleInList('preferredSonicPoles', pole!.id)}
                        >
                          <div className="od-row" style={{ justifyContent: 'space-between', width: '100%' }}>
                            <strong>{pole!.labelZh}</strong>
                            {active && <Check size={13} />}
                          </div>
                          <span className="cal-sonic-desc">{POLE_SHORT_HINTS[pole!.id] ?? pole!.descriptionZh}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 3. Hard Avoidances */}
          <div className="cal-block">
            <div className="cal-block-head">
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <span className="cal-step-tag mono-num">03</span>
                <h3 className="cal-block-title">不听这些</h3>
              </div>
              <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                选中后直接过滤
              </span>
            </div>

            <div className="cal-avoid-grid">
              {HARD_AVOIDANCE_RULES.map((rule) => {
                const active = draft.hardAvoidances.includes(rule.id);
                return (
                  <button
                    key={rule.id}
                    type="button"
                    aria-pressed={active}
                    className={`cal-avoid-card ${active ? 'is-active' : ''}`}
                    onClick={() => toggleInList('hardAvoidances', rule.id)}
                  >
                    <div className="od-row" style={{ justifyContent: 'space-between', width: '100%' }}>
                      <span className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                        <ShieldAlert size={14} style={{ color: active ? 'var(--danger-ink)' : 'var(--ink-tertiary)' }} />
                        <strong>{rule.labelZh}</strong>
                      </span>
                      {active && <span className="cal-avoid-tag">已避雷</span>}
                    </div>
                    <span className="cal-avoid-desc">{rule.descriptionZh}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Classic Reference Albums */}
          <div className="cal-block">
            <div className="cal-block-head">
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                <span className="cal-step-tag mono-num">04</span>
                <h3 className="cal-block-title">听过哪几张经典？</h3>
                <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                  没听过或不确定直接跳过
                </span>
              </div>
              {totalPages > 1 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setAnchorPage((p) => (p + 1) % totalPages)}
                >
                  <RefreshCw size={12} />
                  <span>换一批（{(anchorPage % totalPages) + 1}/{totalPages}）</span>
                </button>
              )}
            </div>

            <div className="cal-anchor-grid">
              {visibleAnchors.map((anchor) => {
                const entry = draft.albumVotes[anchor.id];
                const currentVote = entry?.vote;
                const currentScope = entry?.scope ?? 'both';
                const conflicts = currentVote === 'like' ? anchorConflicts(anchor) : [];
                return (
                  <article className={`cal-anchor-card ${currentVote ? `is-vote-${currentVote}` : ''}`} key={anchor.id}>
                    <div className="cal-anchor-top">
                      <AnchorCover anchor={anchor} />
                      <div className="cal-anchor-meta">
                        <h4 className="serif-title od-clamp-2 cal-anchor-title">{anchor.title}</h4>
                        <div className="cal-anchor-artist">
                          {anchor.artist}
                          {anchor.releaseDate ? <span className="mono-num"> · {anchor.releaseDate.slice(0, 4)}</span> : null}
                        </div>
                        {anchor.genres.length > 0 && (
                          <div className="od-cluster" style={{ '--od-gap': '4px', marginTop: '4px' } as React.CSSProperties}>
                            {anchor.genres.slice(0, 2).map((g) => (
                              <span className="clean-genre-chip" key={g}>
                                {g}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="cal-vote-row" role="group" aria-label={`评价 ${anchor.title}`}>
                      {VOTE_OPTIONS.map((opt) => {
                        const active = currentVote === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            className={`cal-vote-btn is-${opt.id} ${active ? 'is-active' : ''}`}
                            onClick={() => setAnchorVote(anchor, opt.id)}
                          >
                            {opt.id === 'like' && <ThumbsUp size={11} />}
                            {opt.id === 'dislike' && <ThumbsDown size={11} />}
                            <span>{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {(currentVote === 'like' || currentVote === 'dislike') && (
                      <div className="cal-scope-row">
                        <span className="cal-scope-label">
                          {currentVote === 'like' ? '喜欢原因' : '不喜欢原因'}
                        </span>
                        <div className="od-cluster" style={{ '--od-gap': '4px' } as React.CSSProperties}>
                          {SCOPE_OPTIONS.map((scope) => (
                            <button
                              key={scope.id}
                              type="button"
                              aria-pressed={currentScope === scope.id}
                              className={`cal-scope-btn ${currentScope === scope.id ? 'is-active' : ''}`}
                              onClick={() => setAnchorScope(anchor.id, scope.id)}
                            >
                              {scope.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {conflicts.length > 0 && (
                      <div className="field-hint" style={{ fontSize: '0.7rem', color: 'var(--warn-ink)' }}>
                        提示：与已选避雷「{conflicts.join('、')}」有重叠
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
