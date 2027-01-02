import { todayInTimezone } from '../policy.js';
import type { Store } from '../store.js';

const SEEN_KEY = 'albums-seen';
/** A late evening still belongs to the day before, so the page does not change under the user at midnight. */
const DAY_STARTS_AT_HOUR = 4;

const seenDay = (store: Store, now: Date) =>
  todayInTimezone(store.settings().schedule.timezone, new Date(now.getTime() - DAY_STARTS_AT_HOUR * 3_600_000));

function readSeen(store: Store): Record<string, string> {
  try {
    return JSON.parse(store.getValue(SEEN_KEY) || '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

/** Remembers the first day each album was really on the user's screen. */
export function markAlbumsSeen(store: Store, albumIds: string[], now = new Date()): void {
  const known = new Set(store.albums().map(({ id }) => id));
  const seen = readSeen(store);
  const added = albumIds.filter((id) => known.has(id) && !seen[id]);
  if (!added.length) return;
  const day = seenDay(store, now);
  for (const id of added) seen[id] = day;
  store.setValue(SEEN_KEY, JSON.stringify(Object.fromEntries(Object.entries(seen).filter(([id]) => known.has(id)))));
}

/** Albums the user already had a look at on an earlier day. */
export function readSeenBeforeToday(store: Store, now = new Date()): Set<string> {
  const today = seenDay(store, now);
  return new Set(Object.entries(readSeen(store)).flatMap(([id, day]) => day < today ? [id] : []));
}
