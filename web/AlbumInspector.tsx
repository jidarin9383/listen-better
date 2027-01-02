import { useEffect } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Sheet, SheetClose, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from '@/components/ui/sheet';
import { formatSourceScore } from '../shared/format';
import type { AlbumFitSummary } from '../shared/personal';
import { sanitizeReviewSnippets } from '../shared/review-evidence';
import type { Album, ListeningStatus } from '../shared/types';
import { AlbumAiReviewBlock, CrossSourceSpec, ListenPlatformBar, SourceReviewLinks } from './AlbumActions';
import type { StatusUpdateOptions } from './AlbumCard';
import { AlbumCover } from './AlbumCover';
import { AlbumFeedback } from './AlbumFeedback';
import { AlbumNotes } from './AlbumNotes';

interface Props {
  album: Album;
  index: number;
  total: number;
  slotType?: 'preference' | 'exploration';
  recommendationSetId?: string;
  reason?: string;
  fitScore?: number;
  fitSummary?: AlbumFitSummary;
  aiEnabled?: boolean;
  busyKey?: string | null;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (album: Album) => void;
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
  onDismiss: (album: Album) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function AlbumInspector({
  album,
  index,
  total,
  slotType,
  recommendationSetId,
  reason,
  fitScore,
  fitSummary,
  aiEnabled = false,
  busyKey,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude,
  onDismiss,
  onPrev,
  onNext,
  onClose
}: Props) {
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

  const snippets = album.sources.flatMap((s) =>
    sanitizeReviewSnippets(s.reviewSnippets, s.source).map((r) => ({ source: s.source, ...r }))
  );

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetPopup
        side="right"
        showCloseButton={false}
        aria-label={`${album.artist}《${album.title}》详情`}
        className="w-full max-w-[540px] border-l border-border bg-background shadow-2xl sm:max-w-[540px]"
      >
        <SheetHeader className="flex-row items-center justify-between gap-3 border-b border-border bg-card px-5 py-3.5 sm:px-6">
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="icon-sm"
              disabled={index <= 0}
              aria-label="上一张专辑"
              onClick={onPrev}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              disabled={index >= total - 1}
              aria-label="下一张专辑"
              onClick={onNext}
            >
              <ChevronRight className="size-4" />
            </Button>
            <span className="mono-num ml-1.5 text-xs text-muted-foreground">
              {index + 1} / {total}
            </span>
          </div>

          <SheetClose
            render={
              <Button variant="ghost" size="icon-sm" aria-label="关闭详情面板" />
            }
          >
            <X className="size-4" />
          </SheetClose>
        </SheetHeader>

        <SheetPanel className="p-5 sm:p-6">
          <div className="flex flex-col gap-4">
            <div className="flex items-start gap-4">
              <AlbumCover album={album} />

              <div className="clean-card-meta flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  {typeof (fitScore ?? fitSummary?.score) === 'number' && (fitScore ?? fitSummary?.score ?? 0) > 0 && (
                    <span
                      className={`badge mono-num fit-badge-${fitSummary?.tier ?? ((fitScore ?? 0) >= 72 ? 'high' : (fitScore ?? 0) >= 48 ? 'medium' : 'low')}`}
                    >
                      契合 {fitScore ?? fitSummary?.score}%
                    </span>
                  )}
                  {slotType === 'exploration' && <span className="badge badge-split">探索</span>}
                  {album.admittedMonth && <span className="badge badge-pass mono-num">歌单 {album.admittedMonth}</span>}
                </div>
                <SheetTitle className="serif-title text-[1.45rem] font-medium leading-tight text-foreground">
                  {album.title}
                </SheetTitle>
                <div className="clean-card-artist" style={{ whiteSpace: 'normal' }}>
                  <span>{album.artist}</span>
                  {album.releaseDate && <span className="mono-num"> · {album.releaseDate}</span>}
                </div>
                {album.genres.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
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

            <AlbumNotes album={album} reason={reason} full />

            <div className="clean-card-links-row">
              <SourceReviewLinks album={album} compact />
              <ListenPlatformBar album={album} compact={false} />
            </div>

            <div className="border-y border-border py-2.5">
              <AlbumFeedback
                album={album}
                busyKey={busyKey}
                recommendationSetId={recommendationSetId}
                slotType={slotType}
                onStatus={onStatus}
                onToggleExclude={onToggleExclude}
                onDismiss={onDismiss}
              />
            </div>

            <CrossSourceSpec album={album} />

            {fitSummary && (
              <div className="fit-breakdown-box">
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    <span className="field-label">口味契合拆解</span>
                    {fitSummary.evidenceConfidence && (
                      <span className={`badge ${fitSummary.sparseEvidence ? 'evidence-muted-badge' : 'badge-excluded'}`}>
                        证据{fitSummary.evidenceConfidence === 'high' ? '强' : fitSummary.evidenceConfidence === 'medium' ? '中' : '弱'}
                      </span>
                    )}
                  </div>
                  <span className="mono-num text-xs text-muted-foreground">
                    {fitSummary.scoredBy === 'model'
                      ? `口碑 ${fitSummary.qualityScore}/20`
                      : `艺人 +${fitSummary.artistAffinity} · 流派 +${fitSummary.genreOverlap} · 听感 +${fitSummary.descriptorAffinity} · 口碑 +${fitSummary.qualityScore}${fitSummary.negativePenalty > 0 ? ` · 避雷 -${fitSummary.negativePenalty}` : ''}`}
                  </span>
                </div>
                {typeof fitSummary.modelScore === 'number' && (
                  <p className="field-hint" style={{ margin: 0 }}>
                    {fitSummary.scoredBy === 'model' ? '' : `新模型（试运行）预测 ${fitSummary.modelScore}%`}
                    {fitSummary.modelReasons?.length
                      ? `${fitSummary.scoredBy === 'model' ? '' : '，'}${fitSummary.modelReasons.join('，也')}`
                      : fitSummary.scoredBy === 'model' ? '还没有听过或评价过相近的专辑' : ''}
                  </p>
                )}
                {(fitSummary.matchedArtists.length > 0 || fitSummary.matchedGenres.length > 0 || fitSummary.matchedDescriptors.length > 0 || fitSummary.penalizedFeatures.length > 0) && (
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {fitSummary.matchedArtists.map((a) => (
                      <span className="badge badge-pass" key={`ma-${a}`}>常听 · {a}</span>
                    ))}
                    {fitSummary.matchedGenres.map((g) => (
                      <span className="clean-genre-chip" key={`mg-${g}`}>{g}</span>
                    ))}
                    {fitSummary.matchedDescriptors.map((d) => (
                      <span className="sonic-chip" key={`md-${d}`}>{d}</span>
                    ))}
                    {fitSummary.penalizedFeatures.map((p) => (
                      <span className="badge badge-watch" key={`pf-${p}`}>避雷 · {p}</span>
                    ))}
                  </div>
                )}
              </div>
            )}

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
                    {snippets.slice(0, 8).map((sn, i) => (
                      <div className="quote-excerpt-item" key={i}>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="badge badge-excluded">
                            {sn.source.toUpperCase()} · {sn.kind === 'critic' ? sn.publication || '媒体' : sn.author || '听众'}
                          </span>
                          {sn.score != null && (
                            <span className="mono-num text-xs text-muted-foreground">
                              评分 {formatSourceScore(sn.score, sn.score > 10 ? 100 : 10)}
                            </span>
                          )}
                        </div>
                        <p className="text-xs leading-relaxed text-foreground">{sn.text}</p>
                      </div>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            )}
          </div>
        </SheetPanel>
      </SheetPopup>
    </Sheet>
  );
}
