import { useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, EyeOff, FastForward, RotateCcw, Sparkles, X } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { formatSourceScore } from '../shared/format';
import type { FeedbackReaction, FeedbackReasonTag } from '../shared/personal';
import { sanitizeReviewSnippets } from '../shared/review-evidence';
import type { Album, ListeningStatus } from '../shared/types';
import { AlbumAiReviewBlock, CrossSourceSpec, ListenPlatformBar, SourceReviewLinks } from './AlbumActions';

export interface StatusUpdateOptions {
  reaction?: FeedbackReaction;
  reasonTags?: FeedbackReasonTag[];
  recommendationSetId?: string;
  slotType?: 'preference' | 'exploration';
}

interface Props {
  album: Album;
  slotType?: 'preference' | 'exploration';
  recommendationSetId?: string;
  reason?: string;
  fitScore?: number;
  fitTier?: 'high' | 'medium' | 'low';
  sparseEvidence?: boolean;
  evidenceConfidence?: 'high' | 'medium' | 'low';
  aiEnabled?: boolean;
  busyKey?: string | null;
  isFocused?: boolean;
  isInspected?: boolean;
  onInspect?: (album: Album) => void;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (album: Album) => void;
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
}

const FEEDBACK_BUTTONS: { id: ListeningStatus; label: string; reaction?: FeedbackReaction }[] = [
  { id: 'liked', label: '喜欢', reaction: 'liked' },
  { id: 'saved', label: '想听' },
  { id: 'listened', label: '已听' },
  { id: 'disliked', label: '不合口味', reaction: 'disliked' }
];

const REASON_TAGS: { id: FeedbackReasonTag; label: string }[] = [
  { id: 'wrong_genre', label: '风格不对口' },
  { id: 'too_harsh', label: '太吵太暗' },
  { id: 'too_bland', label: '太闷无感' },
  { id: 'dislike_artist', label: '不喜此艺人' }
];

function AlbumCover({ album }: { album: Album }) {
  const src = album.coverUrl || `/api/albums/${encodeURIComponent(album.id)}/cover`;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return (
    <div className="sleeve-box clean-card-cover">
      {failedSrc !== src ? (
        <img
          loading="lazy"
          referrerPolicy="no-referrer"
          className="cover-img-fill"
          src={src}
          alt={`${album.artist}《${album.title}》封面`}
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <div className="bespoke-cover" style={{ padding: '10px' }}>
          <span className="bespoke-cover-title" style={{ fontSize: '0.88rem', lineHeight: 1.2 }}>
            {album.artist}
          </span>
        </div>
      )}
    </div>
  );
}

export function AlbumCard({
  album,
  slotType,
  recommendationSetId,
  reason,
  fitScore,
  fitTier,
  sparseEvidence = false,
  evidenceConfidence,
  aiEnabled = false,
  busyKey,
  isFocused = false,
  isInspected = false,
  onInspect,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [showReasonPicker, setShowReasonPicker] = useState(false);
  const [selectedReasons, setSelectedReasons] = useState<FeedbackReasonTag[]>([]);

  const currentStatus = album.listeningStatus ?? 'unheard';
  const isHidden = album.excluded || currentStatus === 'disliked' || currentStatus === 'skipped';
  const hasAiShort = Boolean(album.aiReview?.evidenceLevel === 'full' && album.aiReview?.shortReview);
  const editorialSummary = !hasAiShort
    ? album.sources.find((s) => s.editorialSummary)?.editorialSummary
    : undefined;
  const quoteText = reason || editorialSummary;
  const rawSnippets = album.sources.flatMap((s) =>
    sanitizeReviewSnippets(s.reviewSnippets, s.source).map((r) => ({ source: s.source, ...r }))
  );
  const snippets =
    !hasAiShort && quoteText
      ? rawSnippets.filter((r) => r.text.trim() !== quoteText.trim())
      : rawSnippets;

  const handleFeedbackClick = (fb: (typeof FEEDBACK_BUTTONS)[number]) => {
    const active = currentStatus === fb.id;
    const nextStatus: ListeningStatus = active ? 'unheard' : fb.id;
    if (nextStatus === 'disliked') {
      setShowReasonPicker(true);
      setSelectedReasons([]);
      onStatus(album, 'disliked', {
        reaction: 'disliked',
        recommendationSetId,
        slotType
      });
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
    const next = selectedReasons.includes(tag)
      ? selectedReasons.filter((t) => t !== tag)
      : [...selectedReasons, tag];
    setSelectedReasons(next);
    onStatus(album, 'disliked', {
      reaction: 'disliked',
      reasonTags: next,
      recommendationSetId,
      slotType
    });
  };

  return (
    <article
      data-album-id={album.id}
      className={`clean-album-card ${isHidden ? 'is-muted-card' : ''} ${isFocused ? 'is-kb-focused' : ''} ${isInspected ? 'is-inspected' : ''}`.trim()}
    >
      <div className="clean-card-head">
        <AlbumCover album={album} />
        <div className="clean-card-meta">
          <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
            {typeof fitScore === 'number' && fitScore > 0 && (
              <span
                className={`badge mono-num fit-badge-${fitTier ?? (fitScore >= 72 ? 'high' : fitScore >= 48 ? 'medium' : 'low')}`}
                title="综合常听艺人、偏爱流派、听感质感与跨站口碑计算（不含曝光轮换惩罚）"
              >
                契合 {fitScore}%
              </span>
            )}
            {sparseEvidence && typeof fitScore === 'number' && fitScore > 0 && (
              <span
                className="badge evidence-muted-badge"
                title={`当前证据置信度：${evidenceConfidence === 'high' ? '高' : evidenceConfidence === 'medium' ? '中' : '弱'}（仅弱线索或口碑分，不单独触发硬避雷）`}
              >
                证据较少
              </span>
            )}
            {slotType === 'exploration' && <span className="badge badge-split">探索</span>}
            {album.admittedMonth && <span className="badge badge-pass mono-num">歌单 {album.admittedMonth}</span>}
            {album.decision?.status === 'disagreement' && !album.excluded && <span className="badge badge-watch">评分分歧</span>}
          </div>
          <h3 className="serif-title od-clamp-2" style={{ fontSize: '1.15rem' }}>
            {album.title}
          </h3>
          <div className="clean-card-artist">
            <span>{album.artist}</span>
            {album.releaseDate && <span className="mono-num"> · {album.releaseDate}</span>}
          </div>
          {album.genres.length > 0 && (
            <div className="od-cluster" style={{ '--od-gap': '4px' } as React.CSSProperties}>
              {album.genres.slice(0, 3).map((g) => (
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
        <>
          {reason && (
            <div className="match-eyebrow">
              <Sparkles size={11} style={{ flexShrink: 0, color: 'var(--accent)' }} />
              <span>{reason}</span>
            </div>
          )}
          <AlbumAiReviewBlock album={album} aiEnabled={aiEnabled} mode="short" compact={!expanded} />
        </>
      ) : (
        quoteText && <p className={expanded ? 'clean-ai-quote' : 'clean-ai-quote od-clamp-2'}>{quoteText}</p>
      )}

      <div className="clean-card-links-row">
        <SourceReviewLinks album={album} compact />
        <ListenPlatformBar album={album} compact />
      </div>

      {showReasonPicker && currentStatus === 'disliked' && !album.excluded && (
        <div className="dislike-reason-bar" role="group" aria-label="补充不合口味原因（可选）">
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
              disabled={busyKey === `status-${album.id}`}
              title="本次跳过（不计入避雷）"
              onClick={() => {
                setShowReasonPicker(false);
                setSelectedReasons([]);
                onStatus(album, 'skipped', { recommendationSetId, slotType });
              }}
            >
              <FastForward size={11} />
              <span>仅跳过</span>
            </button>
            <button
              type="button"
              className="listen-pill"
              disabled={busyKey === `exclude-${album.id}`}
              title="从推荐和资料库列表永久隐藏"
              onClick={() => {
                setShowReasonPicker(false);
                setSelectedReasons([]);
                onToggleExclude(album);
              }}
            >
              <EyeOff size={11} />
              <span>永久隐藏</span>
            </button>
            <button
              type="button"
              className="banner-close"
              aria-label="收起原因选择"
              onClick={() => setShowReasonPicker(false)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <div className="clean-card-footer">
        <div className="listen-pills" role="group" aria-label="收听反馈">
          {album.excluded || currentStatus === 'skipped' ? (
            <button
              type="button"
              className="listen-pill"
              disabled={busyKey === `exclude-${album.id}` || busyKey === `status-${album.id}`}
              onClick={() => {
                setShowReasonPicker(false);
                if (album.excluded) {
                  onToggleExclude(album);
                } else {
                  onStatus(album, 'unheard', { recommendationSetId, slotType });
                }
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

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={onInspect ? isInspected : expanded}
          onClick={() => {
            if (onInspect) onInspect(album);
            else setExpanded((v) => !v);
          }}
        >
          <span>{onInspect ? (isInspected ? '关闭详情' : '乐评详情') : expanded ? '收起' : '乐评详情'}</span>
          {expanded && !onInspect ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {!onInspect && expanded && (
        <div className="clean-card-drawer">
          <CrossSourceSpec album={album} />

          <AlbumAiReviewBlock
            album={album}
            aiEnabled={aiEnabled}
            mode="full"
            request={request}
            onAlbumUpdated={onAlbumUpdated}
          />

          {snippets.length > 0 && (
            <Collapsible className="scraped-quotes-details overflow-hidden">
              <CollapsibleTrigger className="scraped-quotes-summary group flex w-full cursor-pointer items-center justify-between text-left">
                <span className="inline-flex items-center gap-1.5">
                  <ChevronRight className="size-3.5 transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>原网页评论摘录（{snippets.length} 条）</span>
                </span>
                <span className="text-xs font-normal text-muted-foreground">展开 / 收起</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="scraped-quotes-body">
                  {snippets.slice(0, 6).map((sn, i) => (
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
              </CollapsiblePanel>
            </Collapsible>
          )}
        </div>
      )}
    </article>
  );
}
