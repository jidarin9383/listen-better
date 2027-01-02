import { Sparkles } from 'lucide-react';
import { getEffectiveAlbumDescriptors, sanitizeReviewSnippets } from '../shared/review-evidence';
import { resolveSonicPoleIds, SONIC_POLES } from '../shared/taste-vocab';
import type { Album } from '../shared/types';
import { AlbumAiReviewBlock } from './AlbumActions';
import { getWebSourceLabel } from './sourceMeta';

/** The reason worth reading: the scores are on the card already. */
export function pickReason(reasons: string[]): string | undefined {
  return reasons.find((reason) => !/^(?:AOTY|RYM|Pitchfork|公开口碑|评价较少)/.test(reason)) ?? reasons[0];
}

/** The best available description of an album that has no Chinese review yet. */
function describeWithoutReview(album: Album): { text: string; quotedFrom?: string } {
  const summarized = album.sources.find((s) => s.editorialSummary?.trim());
  if (summarized) return { text: summarized.editorialSummary!.trim(), quotedFrom: summarized.source };
  const poles = new Set(getEffectiveAlbumDescriptors(album).flatMap(resolveSonicPoleIds));
  if (poles.size) {
    return { text: `整体听感偏向${SONIC_POLES.filter(({ id }) => poles.has(id)).slice(0, 4).map(({ labelZh }) => labelZh).join('、')}。` };
  }
  for (const { source, reviewSnippets } of album.sources) {
    const snippet = sanitizeReviewSnippets(reviewSnippets, source)[0];
    if (snippet) return { text: snippet.text, quotedFrom: source };
  }
  return { text: album.noPreview ? '暂无乐评与试听。' : '暂无乐评，可点击封面试听。' };
}

/** Why the album is here, and what reviews say about it. */
export function AlbumNotes({ album, reason, full = false }: { album: Album; reason?: string; full?: boolean }) {
  const reviewed = album.aiReview?.evidenceLevel === 'full' && Boolean(album.aiReview.shortReview);
  const { text, quotedFrom } = reviewed ? { text: '' } : describeWithoutReview(album);
  return (
    <>
      {reason && (
        <div className="match-eyebrow">
          <Sparkles size={11} style={{ flexShrink: 0, color: 'var(--accent)' }} />
          <span>{reason}</span>
        </div>
      )}
      {reviewed ? (
        <AlbumAiReviewBlock album={album} mode="short" compact={!full} />
      ) : (
        <p className={`clean-ai-quote ${full ? '' : 'od-clamp-3'}`.trim()} lang={quotedFrom ? 'en' : undefined}>
          {quotedFrom && `${getWebSourceLabel(quotedFrom)}：`}{text}
        </p>
      )}
    </>
  );
}
