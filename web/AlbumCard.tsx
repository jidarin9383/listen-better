import { useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { formatSourceScore } from '../shared/format';
import type { FeedbackReaction } from '../shared/personal';
import { sanitizeReviewSnippets } from '../shared/review-evidence';
import type { Album, ListeningStatus } from '../shared/types';
import { AlbumAiReviewBlock, CrossSourceSpec, ListenPlatformBar, SourceReviewLinks } from './AlbumActions';
import { AlbumCover } from './AlbumCover';
import { AlbumFeedback } from './AlbumFeedback';
import { AlbumNotes } from './AlbumNotes';
import { useReportSeen } from './seen';

export interface StatusUpdateOptions {
  reaction?: FeedbackReaction;
  recommendationSetId?: string;
  slotType?: 'preference' | 'exploration';
}

interface Props {
  album: Album;
  slotType?: 'preference' | 'exploration';
  /** Praised, but by too few sources so far. */
  discovery?: boolean;
  recommendationSetId?: string;
  reason?: string;
  fitScore?: number;
  fitTier?: 'high' | 'medium' | 'low';
  aiEnabled?: boolean;
  busyKey?: string | null;
  isFocused?: boolean;
  isInspected?: boolean;
  onInspect?: (album: Album) => void;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (album: Album) => void;
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
  onDismiss: (album: Album) => void;
}

export function AlbumCard({
  album,
  slotType,
  discovery = false,
  recommendationSetId,
  reason,
  fitScore,
  fitTier,
  aiEnabled = false,
  busyKey,
  isFocused = false,
  isInspected = false,
  onInspect,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude,
  onDismiss
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const currentStatus = album.listeningStatus ?? 'unheard';
  const isHidden = album.excluded || currentStatus === 'disliked' || currentStatus === 'skipped';
  const snippets = album.sources.flatMap((s) =>
    sanitizeReviewSnippets(s.reviewSnippets, s.source).map((r) => ({ source: s.source, ...r }))
  );
  const cardRef = useReportSeen<HTMLElement>(album.id, currentStatus === 'unheard' && !album.excluded);

  return (
    <article
      ref={cardRef}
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
            {discovery && (
              <span className="badge evidence-muted-badge" title="评分达标，但目前仅有少数来源评价，尚未满足入选条件">
                评价较少
              </span>
            )}
            {slotType === 'exploration' && !discovery && <span className="badge badge-split">探索</span>}
            {album.admittedMonth && <span className="badge badge-pass mono-num">歌单 {album.admittedMonth}</span>}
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

      <AlbumNotes album={album} reason={reason} full={expanded} />

      <div className="clean-card-links-row">
        <SourceReviewLinks album={album} compact />
        <ListenPlatformBar album={album} compact />
      </div>

      <div className="clean-card-footer">
        <AlbumFeedback
          album={album}
          busyKey={busyKey}
          recommendationSetId={recommendationSetId}
          slotType={slotType}
          onStatus={onStatus}
          onToggleExclude={onToggleExclude}
          onDismiss={onDismiss}
        />

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={onInspect ? isInspected : expanded}
          onClick={() => {
            if (onInspect) onInspect(album);
            else setExpanded((v) => !v);
          }}
        >
          <span>{onInspect ? (isInspected ? '关闭详情' : '详情') : expanded ? '收起' : '详情'}</span>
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
