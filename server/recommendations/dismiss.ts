import { randomUUID } from 'node:crypto';
import type { DismissReason, RecommendationItem, RecommendationSet } from '../../shared/personal.js';
import type { Album, ListeningStatus } from '../../shared/types.js';
import { recordAlbumFeedback } from '../personal/feedback.js';
import { PASSED_PAGE_CONTEXT } from '../personal/learning.js';
import { readNeteaseListenedAlbumIds } from '../personal/netease-sync.js';
import type { Store } from '../store.js';
import { computeTasteData } from '../personal/profile.js';
import { listRecommendationSets, listUpNext, refillRecommendationSet } from './ranker.js';

const UNDO_KEY = 'dismissal-undo';

export interface Dismissal {
  changed: Album[];
  set: RecommendationSet | null;
  upNext: RecommendationItem[];
  undoToken?: string;
}

interface DismissalUndo {
  token: string;
  setId: string | null;
  items: RecommendationItem[];
  previous: [albumId: string, status: ListeningStatus][];
}

/**
 * Takes albums out of every list for good and puts new ones in their place.
 * A new page only drops albums the user has not answered; their answers stay as they are.
 */
export function dismissAlbums(
  store: Store, albumIds: string[], reason: DismissReason, now = new Date()
): Dismissal {
  const before: RecommendationSet | undefined = listRecommendationSets(store, 1)[0];
  const picks = new Map(before?.items.map((item) => [item.album.id, item]));
  const newPage = reason === 'new_page';
  // An album already further down the page would look like a repeat when it moved up.
  const below = before && !newPage ? listUpNext(store, computeTasteData(store, now), before, now) : [];
  const played = readNeteaseListenedAlbumIds(store);
  const byId = new Map(store.albums().map((album) => [album.id, album]));
  // Turning down an album one knows says far more than turning down one that merely looks unappealing.
  const statusFor = (id: string): ListeningStatus => {
    const status = byId.get(id)?.listeningStatus ?? 'unheard';
    return !newPage && (status === 'liked' || status === 'listened' || played.has(id)) ? 'disliked' : 'skipped';
  };
  const answered: ListeningStatus[] = newPage
    ? ['saved', 'listened', 'liked', 'disliked', 'skipped']
    : ['disliked', 'skipped'];
  const changed = store.setUserAlbumsStatus(
    new Map(albumIds.map((id) => [id, statusFor(id)])),
    (album) => !album.excluded && !answered.includes(album.listeningStatus ?? 'unheard'),
    (album) => {
      const pick = picks.get(album.id);
      recordAlbumFeedback(store, album, album.listeningStatus!, undefined, newPage ? PASSED_PAGE_CONTEXT : 'not-interested', {
        ...(pick ? { recommendationSetId: before!.id, slotType: pick.slotType } : {})
      });
    }
  );
  // Also without changes: answered albums still make room when a new page is asked for.
  const refilled = before &&
    refillRecommendationSet(store, newPage ? { ...before, engine: 'heuristic' } : before, {
      now, deprioritizedIds: new Set(below.map(({ album }) => album.id))
    });
  const page = refilled
    ? { set: refilled.set, upNext: listUpNext(store, refilled.taste, refilled.set, now, refilled.offers) }
    : { set: null, upNext: [] };
  if (!changed.length) return { ...page, changed: [] };

  const undo: DismissalUndo = {
    token: randomUUID(),
    setId: before?.id ?? null,
    items: before?.items ?? [],
    previous: changed.map(({ album, previous }) => [album.id, previous])
  };
  store.setValue(UNDO_KEY, JSON.stringify(undo));
  return { ...page, changed: changed.map(({ album }) => album), undoToken: undo.token };
}

/** Takes back the latest dismissal. Returns null when it is no longer the latest one. */
export function undoDismissal(store: Store, token: string, now = new Date()): Dismissal | null {
  let undo: DismissalUndo;
  try {
    undo = JSON.parse(store.getValue(UNDO_KEY) || 'null') as DismissalUndo;
  } catch {
    return null;
  }
  if (!undo || undo.token !== token) return null;
  const previous = new Map(undo.previous);
  const changed = store.setUserAlbumsStatus(
    previous,
    (album) => album.listeningStatus === 'skipped' || album.listeningStatus === 'disliked',
    (album) => recordAlbumFeedback(store, album, previous.get(album.id)!, undefined, 'undo')
  );
  let latest = listRecommendationSets(store, 1)[0];
  if (latest && latest.id === undo.setId) {
    latest = { ...latest, items: undo.items };
    store.database.prepare('UPDATE recommendation_sets SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify(latest), latest.id);
  }
  store.setValue(UNDO_KEY, '');
  return {
    changed: changed.map(({ album }) => album),
    set: latest ?? null,
    upNext: listUpNext(store, computeTasteData(store, now), latest, now)
  };
}
