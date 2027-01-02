import { randomUUID } from 'node:crypto';
import { getEffectiveAlbumDescriptors } from '../../shared/review-evidence.js';
import type { FeedbackQueueState, FeedbackReaction, FeedbackReasonTag } from '../../shared/personal.js';
import type { Album, ListeningStatus } from '../../shared/types.js';
import type { Store } from '../store.js';
import { normalizeIdentity } from '../sources/parsers.js';
import { PASSED_PAGE_CONTEXT } from './learning.js';
import { recordTastePrediction } from './taste-eval.js';

function mapStatus(
  status: ListeningStatus,
  explicitReaction?: FeedbackReaction
): { queueState: FeedbackQueueState; reaction: FeedbackReaction | null; weight: number } {
  if (explicitReaction === 'disliked') return { queueState: 'skipped', reaction: 'disliked', weight: -2.8 };
  if (explicitReaction === 'neutral' && (status === 'disliked' || status === 'listened')) {
    return { queueState: 'listened', reaction: 'neutral', weight: -0.4 };
  }
  if (explicitReaction === 'liked' || status === 'liked') return { queueState: 'listened', reaction: 'liked', weight: 2.5 };
  switch (status) {
    case 'saved':
      return { queueState: 'saved', reaction: null, weight: 0.6 };
    case 'listened':
      return { queueState: 'listened', reaction: null, weight: 0.4 };
    case 'disliked':
      return { queueState: 'skipped', reaction: 'disliked', weight: -2.8 };
    case 'skipped':
      return { queueState: 'skipped', reaction: null, weight: -0.25 };
    default:
      return { queueState: 'unheard', reaction: null, weight: 0 };
  }
}

export interface FeedbackExtra {
  reasonTags?: FeedbackReasonTag[];
  recommendationSetId?: string;
  slotType?: 'preference' | 'exploration';
}

/** Appends a timestamped user feedback event without overwriting historical actions. */
export function recordAlbumFeedback(
  store: Store,
  album: Album,
  status: ListeningStatus,
  explicitReaction?: FeedbackReaction,
  context = 'library-ui',
  extra: FeedbackExtra = {}
): void {
  const now = new Date().toISOString();
  // Passing over a page is too vague to move scores; only the preference model reads it, as a faint hint.
  const passedPage = context === PASSED_PAGE_CONTEXT;
  const mapped = { ...mapStatus(status, explicitReaction), ...(passedPage ? { weight: 0 } : {}) };
  const artistNorm = normalizeIdentity(album.artist);
  const titleNorm = normalizeIdentity(album.title);
  const descriptors = getEffectiveAlbumDescriptors(album).slice(0, 20);
  const reasonTags = [...new Set(extra.reasonTags ?? [])];
  try {
    if (!passedPage) recordTastePrediction(store, album, mapped.queueState, mapped.reaction);
  } catch (error) {
    // Measuring accuracy must never block the feedback itself.
    console.warn('Taste prediction could not be recorded:', error instanceof Error ? error.message : 'unknown error');
  }
  const sourceTags = [...new Set((album.sources ?? []).filter((s) => s.status === 'ok').map((s) => s.source))];

  store.database.prepare(`
    INSERT INTO preference_signals(
      id, batch_id, source, entity_type, artist, artist_norm, title, title_norm,
      album, album_norm, genres_json, candidate_id, queue_state, reaction, rating,
      weight, action_at, observed_at, context, source_signal_key,
      reason_tags_json, descriptors_json, recommendation_set_id, slot_type, source_tags_json
    ) VALUES (?, NULL, 'in-app', 'album', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    album.artist,
    artistNorm,
    album.title,
    titleNorm,
    album.title,
    titleNorm,
    JSON.stringify(album.genres ?? []),
    album.id,
    mapped.queueState,
    mapped.reaction,
    mapped.weight,
    now,
    now,
    context,
    JSON.stringify(reasonTags),
    JSON.stringify(descriptors),
    extra.recommendationSetId ?? null,
    extra.slotType ?? null,
    JSON.stringify(sourceTags)
  );
}

/** Records a cold-start manual favorite artist or album. */
export function addManualFavorite(
  store: Store,
  input: { artist: string; title?: string; genres?: string[] }
): void {
  const artist = input.artist.trim();
  const title = input.title?.trim() || artist;
  const artistNorm = normalizeIdentity(artist);
  const titleNorm = normalizeIdentity(title);
  if (!artistNorm) throw new Error('请填写艺人名称');
  const now = new Date().toISOString();
  store.database.prepare(`
    INSERT INTO preference_signals(
      id, batch_id, source, entity_type, artist, artist_norm, title, title_norm,
      album, album_norm, genres_json, candidate_id, queue_state, reaction, rating,
      weight, action_at, observed_at, context, source_signal_key
    ) VALUES (?, NULL, 'in-app-favorite', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'liked', NULL, 2.0, ?, ?, 'manual-cold-start', NULL)
  `).run(
    randomUUID(),
    input.title?.trim() ? 'album' : 'artist',
    artist,
    artistNorm,
    title,
    titleNorm,
    title,
    titleNorm,
    JSON.stringify([...new Set((input.genres ?? []).map((g) => g.trim()).filter(Boolean))]),
    now,
    now
  );
}
