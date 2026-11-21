import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, EyeOff, FastForward, RotateCcw, Sparkles, X } from 'lucide-react';
import { formatSourceScore } from '../shared/format';
import type { FeedbackReasonTag } from '../shared/personal';
import { sanitizeReviewSnippets } from '../shared/review-evidence';
import type { Album, ListeningStatus } from '../shared/types';
import { AlbumAiReviewBlock, CrossSourceSpec, ListenPlatformBar, SourceReviewLinks } from './AlbumActions';
import type { StatusUpdateOptions } from './AlbumCard';

interface Props {
  album: Album;
  index: number;
  total: number;
  slotType?: 'preference' | 'exploration';
  recommendationSetId?: string;
  reason?: string;
  aiEnabled?: boolean;
  busyKey?: string | null;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (album: Album) => void;
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

const FEEDBACK_BUTTONS = [
  { id: 'liked' as const, label: '喜欢', reaction: 'liked' as const },
  { id: 'saved' as const, label: '想听' },
  { id: 'listened' as const, label: '已听' },
  { id: 'disliked' as const, label: '不合口味', reaction: 'disliked' as const }
];

const REASON_TAGS: { id: FeedbackReasonTag; label: string }[] = [
  { id: 'wrong_genre', label: '风格不对口' },
  { id: 'too_harsh', label: '太吵太暗' },
  { id: 'too_bland', label: '太闷无感' },
  { id: 'dislike_artist', label: '不喜此艺人' }
];

export function AlbumInspector({
  album,
  index,
  total,
  slotType,
  recommendationSetId,
  reason,
  aiEnabled = false,
  busyKey,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude,
  onPrev,
  onNext,
  onClose
}: Props) {
  const [selectedReasons, setSelectedReasons] = useState<FeedbackReasonTag[]>([]);
  const [showReasonPicker, setShowReasonPicker] = useState(false);

  useEffect(() => {
    setSelectedReasons([]);
    setShowReasonPicker(album.listeningStatus === 'disliked');
  }, [album.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      if (e.key === 'ArrowLeft' && index > 0) {
        e.preventDefault();
        onPrev();
      } else if (e.key === 'ArrowRight' && index < total - 1) {
        e.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [index, total, onPrev, onNext]);

  const currentStatus = album.listeningStatus ?? 'unheard';
  const coverSrc = album.coverUrl || `/api/albums/${encodeURIComponent(album.id)}/cover`;
  const hasAiShort = Boolean(album.aiReview?.evidenceLevel === 'full' && album.aiReview?.shortReview);
  const editorialSummary = !hasAiShort ? album.sources.find((s) => s.editorialSummary)?.editorialSummary : undefined;
  const quoteText = reason || editorialSummary;
  const rawSnippets = album.sources.flatMap((s) =>
    sanitizeReviewSnippets(s.reviewSnippets, s.source).map((r) => ({ source: s.source, ...r }))
  );
  const snippets =
    !hasAiShort && quoteText
      ? rawSnippets.filter((r) => r.text.trim() !== quoteText.trim())
      : rawSnippets;

  const handleFeedbackClick = (fb: (typeof FEEDBACK_BUTTONS)[number]) => {
    const nextStatus: ListeningStatus = currentStatus === fb.id ? 'unheard' : fb.id;
    if (nextStatus === 'disliked') {
      setShowReasonPicker(true);
      setSelectedReasons([]);
      onStatus(album, 'disliked', { reaction: 'disliked', recommendationSetId, slotType });
      return;
    }
    setShowReasonPicker(false);
    setSelectedReasons([]);
    onStatus(album, nextStatus, {
      ...(nextStatus === 'liked' ? { reaction: 'liked' as const } : {}),
      recommendationSetId,
      slotType
    });
  };

  const toggleReasonTag = (tag: FeedbackReasonTag) => {
    const next = selectedReasons.includes(tag) ? selectedReasons.filter((t) => t !== tag) : [...selectedReasons, tag];
    setSelectedReasons(next);
    onStatus(album, 'disliked', {
      reaction: 'disliked',
      reasonTags: next,
      recommendationSetId,
      slotType
    });
  };

  return (
    <div className="album-inspector-backdrop" onClick={onClose}>
      <aside
        className="album-inspector-panel"
        role="dialog"
        aria-modal="true"
        aria-label={`${album.artist}《${album.title}》详情`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="album-inspector-header">
          <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={index <= 0}
              aria-label="上一张专辑"
              onClick={onPrev}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={index >= total - 1}
              aria-label="下一张专辑"
              onClick={onNext}
            >
              <ChevronRight size={14} />
            </button>
            <span className="mono-num field-hint" style={{ fontSize: 'var(--text-xs)', marginLeft: '4px' }}>
              {index + 1} / {total}
            </span>
          </div>

          <button type="button" className="banner-close" aria-label="关闭详情面板" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="album-inspector-body">
          <div className="od-row-top" style={{ '--od-gap': '16px' } as React.CSSProperties}>
            <div className="sleeve-box" style={{ width: '104px', height: '104px', flexShrink: 0 }}>
              <img
                loading="lazy"
                referrerPolicy="no-referrer"
                className="cover-img-fill"
                src={coverSrc}
                alt={`${album.artist}《${album.title}》封面`}
              />
            </div>

            <div className="clean-card-meta" style={{ flex: '1 1 auto' }}>
              <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                {slotType === 'exploration' && <span className="badge badge-split">探索</span>}
                {album.admittedMonth && <span className="badge badge-pass mono-num">歌单 {album.admittedMonth}</span>}
                {album.decision?.status === 'disagreement' && !album.excluded && <span className="badge badge-watch">评分分歧</span>}
              </div>
              <h2 className="serif-title" style={{ fontSize: '1.45rem', lineHeight: 1.2 }}>
                {album.title}
              </h2>
              <div className="clean-card-artist" style={{ whiteSpace: 'normal' }}>
                <span>{album.artist}</span>
                {album.releaseDate && <span className="mono-num"> · {album.releaseDate}</span>}
              </div>
              {album.genres.length > 0 && (
                <div className="od-cluster" style={{ '--od-gap': '4px', marginTop: '4px' } as React.CSSProperties}>
                  {album.genres.map((g) => (
                    <span className="clean-genre-chip" key={g}>
                      {g}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {album.decision?.status === 'disagreement' && !album.excluded && (
            <div className="disagreement-callout" role="note">
              <span className="disagreement-kicker">评分分歧</span>
              <span>{album.decision.reasons[0] || '各来源评分存在明显高低差异'}</span>
            </div>
          )}

          {hasAiShort ? (
            <div className="od-stack" style={{ '--od-gap': '6px' } as React.CSSProperties}>
              {reason && (
                <div className="match-eyebrow">
                  <Sparkles size={11} style={{ flexShrink: 0, color: 'var(--accent)' }} />
                  <span>{reason}</span>
                </div>
              )}
              <AlbumAiReviewBlock album={album} aiEnabled={aiEnabled} mode="short" />
            </div>
          ) : (
            quoteText && <p className="clean-ai-quote">{quoteText}</p>
          )}

          <div className="clean-card-links-row">
            <SourceReviewLinks album={album} compact />
            <ListenPlatformBar album={album} compact={false} />
          </div>

          <div className="od-stack" style={{ '--od-gap': '8px', paddingBlock: '10px', borderTop: '1px solid var(--line-subtle)', borderBottom: '1px solid var(--line-subtle)' } as React.CSSProperties}>
            <div className="listen-pills" role="group" aria-label="收听反馈">
              {album.excluded || currentStatus === 'skipped' ? (
                <button
                  type="button"
                  className="listen-pill"
                  disabled={busyKey === `exclude-${album.id}` || busyKey === `status-${album.id}`}
                  onClick={() => {
                    if (album.excluded) onToggleExclude(album);
                    else onStatus(album, 'unheard', { recommendationSetId, slotType });
                  }}
                >
                  <span className="od-row" style={{ '--od-gap': '4px' } as React.CSSProperties}>
                    <RotateCcw size={11} />
                    <span>{album.excluded ? '恢复显示' : '恢复（曾跳过）'}</span>
                  </span>
                </button>
              ) : (
                FEEDBACK_BUTTONS.map((fb) => {
                  const active = currentStatus === fb.id;
                  return (
                    <button
                      key={fb.id}
                      type="button"
                      className={`listen-pill ${active ? 'is-active' : ''} ${fb.id === 'disliked' ? 'is-negative-pill' : ''}`.trim()}
                      disabled={busyKey === `status-${album.id}`}
                      onClick={() => handleFeedbackClick(fb)}
                    >
                      {fb.label}
                    </button>
                  );
                })
              )}
            </div>

            {showReasonPicker && currentStatus === 'disliked' && !album.excluded && (
              <div className="dislike-reason-bar">
                <div className="od-cluster" style={{ '--od-gap': '5px', flex: '1 1 auto' } as React.CSSProperties}>
                  {REASON_TAGS.map((rt) => {
                    const active = selectedReasons.includes(rt.id);
                    return (
                      <button
                        key={rt.id}
                        type="button"
                        className={`reason-chip-btn ${active ? 'is-active' : ''}`}
                        disabled={busyKey === `status-${album.id}`}
                        onClick={() => toggleReasonTag(rt.id)}
                      >
                        {rt.label}
                      </button>
                    );
                  })}
                </div>
                <div className="album-feedback-actions">
                  <button
                    type="button"
                    className="listen-pill"
                    onClick={() => {
                      setShowReasonPicker(false);
                      onStatus(album, 'skipped', { recommendationSetId, slotType });
                    }}
                  >
                    <FastForward size={11} />
                    <span>仅跳过</span>
                  </button>
                  <button
                    type="button"
                    className="listen-pill"
                    onClick={() => {
                      setShowReasonPicker(false);
                      onToggleExclude(album);
                    }}
                  >
                    <EyeOff size={11} />
                    <span>永久隐藏</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <CrossSourceSpec album={album} />

          <AlbumAiReviewBlock
            album={album}
            aiEnabled={aiEnabled}
            mode="full"
            request={request}
            onAlbumUpdated={onAlbumUpdated}
          />

          {snippets.length > 0 && (
            <details className="scraped-quotes-details">
              <summary className="scraped-quotes-summary">
                <span>原网页评论摘录（{snippets.length} 条）</span>
                <span className="field-hint">展开 / 收起</span>
              </summary>
              <div className="scraped-quotes-body">
                {snippets.slice(0, 8).map((sn, i) => (
                  <div className="quote-excerpt-item" key={i}>
                    <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', '--od-gap': '6px' } as React.CSSProperties}>
                      <span className="badge badge-excluded">
                        {sn.source.toUpperCase()} · {sn.kind === 'critic' ? sn.publication || '媒体' : sn.author || '听众'}
                      </span>
                      {sn.score != null && (
                        <span className="mono-num field-hint">
                          评分 {formatSourceScore(sn.score, sn.score > 10 ? 100 : 10)}
                        </span>
                      )}
                    </div>
                    <p style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-primary)', lineHeight: 1.62 }}>{sn.text}</p>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </aside>
    </div>
  );
}
