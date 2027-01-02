import { createHash } from 'node:crypto';
import type { FeedbackQueueState, FeedbackReaction, FeedbackReasonTag } from '../../shared/personal.js';
import { getEffectiveAlbumDescriptors } from '../../shared/review-evidence.js';
import { GENRE_STYLES, resolveGenreTokens, resolveSonicPoleIds } from '../../shared/taste-vocab.js';
import type { Album } from '../../shared/types.js';
import type { Store } from '../store.js';
import { isCompilationCredit, normalizeIdentity } from '../sources/parsers.js';
import { listAvoidanceOverrides, PASSED_PAGE_CONTEXT } from './learning.js';
import { readNeteaseListenedAlbumIds } from './netease-sync.js';
import { readTasteCalibration } from './profile.js';
import { primaryArtist, readSimilarArtists, type SimilarArtist } from './similar-artists.js';
import { TasteGp, unitVector, type TasteFeatures, type TasteObservation } from './taste-gp.js';

const DAY_MS = 86_400_000;
const HALF_LIFE_MS = 180 * DAY_MS;
const SIMILAR_ARTIST_WEIGHT = 0.8;
const EMPTY: ReadonlyMap<string, number> = new Map();
const stylesById = new Map(GENRE_STYLES.map((style) => [style.id, style]));

/** Target preference and noise per kind of evidence. Lower noise means the model trusts it more. */
const EVIDENCE = {
  liked: { target: 1.5, noise: 0.08 },
  disliked: { target: -1.5, noise: 0.08 },
  saved: { target: 1, noise: 0.25 },
  played: { target: 0.7, noise: 0.5 },
  skipped: { target: -0.5, noise: 0.6 },
  listened: { target: 0.2, noise: 1 },
  neutral: { target: -0.2, noise: 0.5 },
  ignored: { target: -0.25, noise: 1 },
  calibrationLike: { target: 1.2, noise: 0.2 },
  calibrationDislike: { target: -1.2, noise: 0.2 },
  calibrationStyle: { target: 0.6, noise: 0.6 }
} as const;

interface SignalRow {
  source: string;
  artist: string;
  artist_norm: string;
  title_norm: string;
  candidate_id: string | null;
  queue_state: FeedbackQueueState | null;
  reaction: FeedbackReaction | null;
  weight: number;
  action_at: string | null;
  observed_at: string;
  context: string | null;
  reason_tags_json: string | null;
}

export interface TasteSampleCounts {
  explicit: number;
  saved: number;
  played: number;
  ignored: number;
  artists: number;
  calibration: number;
}

export interface TasteModel {
  revision: string;
  samples: TasteSampleCounts;
  /** Predicted preference on a 1-99 scale; 50 means no evidence either way. */
  score(album: Album): number;
  uncertainty(album: Album): number;
  reasons(album: Album, limit?: number): string[];
}

function parseList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];
  } catch {
    return [];
  }
}

class FeatureSpace {
  private readonly genreFrequency = new Map<string, number>();
  private readonly soundFrequency = new Map<string, number>();
  private readonly artistGenres = new Map<string, string[]>();
  private readonly total: number;

  constructor(store: Store, albums: Album[], private readonly similar: Map<string, SimilarArtist[]>) {
    const rows = store.database
      .prepare("SELECT artist_norm, genres_json, manual_genres_json FROM artist_metadata WHERE status IN ('resolved', 'manual')")
      .all() as { artist_norm: string; genres_json: string; manual_genres_json: string | null }[];
    for (const row of rows) this.artistGenres.set(row.artist_norm, parseList(row.manual_genres_json || row.genres_json));
    const count = (map: Map<string, number>, keys: Iterable<string>) => {
      for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
    };
    for (const album of albums) {
      count(this.genreFrequency, this.genreKeys(album.genres ?? []));
      count(this.soundFrequency, this.soundKeys(getEffectiveAlbumDescriptors(album)));
    }
    for (const genres of this.artistGenres.values()) count(this.genreFrequency, this.genreKeys(genres));
    this.total = albums.length + this.artistGenres.size;
  }

  private genreKeys(genres: string[]): Set<string> {
    const keys = new Set<string>();
    for (const raw of genres) {
      const key = normalizeIdentity(raw);
      if (key) keys.add(key);
      for (const id of resolveGenreTokens(raw).styleIds) keys.add(`style:${id}`);
    }
    return keys;
  }

  private soundKeys(descriptors: string[]): Set<string> {
    const keys = new Set<string>();
    for (const raw of descriptors) {
      const key = normalizeIdentity(raw);
      if (key) keys.add(key);
      for (const id of resolveSonicPoleIds(raw)) keys.add(`pole:${id}`);
    }
    return keys;
  }

  artist(name: string) {
    const primary = normalizeIdentity(primaryArtist(name));
    if (!primary || isCompilationCredit(primary)) return EMPTY;
    const neighbours = this.similar.get(primary) ?? this.similar.get(normalizeIdentity(name)) ?? [];
    return unitVector([
      ...neighbours.map(({ norm, strength }) => [norm, SIMILAR_ARTIST_WEIGHT * strength] as const),
      [primary, 1] as const
    ]);
  }

  /** Common genres say little about taste, so rare ones weigh more. */
  genre(genres: string[]) {
    return unitVector([...this.genreKeys(genres)].map((key) =>
      [key, Math.log(1 + this.total / (1 + (this.genreFrequency.get(key) ?? 0)))] as const));
  }

  sound(descriptors: string[]) {
    return unitVector([...this.soundKeys(descriptors)].map((key) =>
      [key, Math.log(1 + this.total / (1 + (this.soundFrequency.get(key) ?? 0)))] as const));
  }

  album(album: Pick<Album, 'artist' | 'genres' | 'sources' | 'descriptors'>): TasteFeatures {
    return {
      artist: this.artist(album.artist),
      genre: this.genre(album.genres ?? []),
      sound: this.sound(getEffectiveAlbumDescriptors(album))
    };
  }

  libraryArtist(name: string, norm: string): TasteFeatures {
    return { artist: this.artist(name), genre: this.genre(this.artistGenres.get(norm) ?? []), sound: EMPTY };
  }
}

/** A stated reason narrows which aspects of a disliked album count against similar ones. */
function narrowByReason(features: TasteFeatures, tags: FeedbackReasonTag[]): TasteFeatures {
  if (!tags.length || tags.includes('too_bland')) return features;
  const artist = tags.includes('dislike_artist');
  const genre = tags.includes('wrong_genre');
  const sound = tags.includes('too_harsh');
  return {
    artist: artist ? features.artist : EMPTY,
    genre: genre || sound ? features.genre : EMPTY,
    sound: sound ? features.sound : EMPTY
  };
}

function collectObservations(store: Store, albums: Album[], space: FeatureSpace, now: Date) {
  const db = store.database;
  const byId = new Map(albums.map((album) => [album.id, album]));
  const samples: TasteSampleCounts = { explicit: 0, saved: 0, played: 0, ignored: 0, artists: 0, calibration: 0 };
  const observations: TasteObservation[] = [];
  const dismissed = new Map<'genre' | 'sound' | 'artist', Set<string>>([['genre', new Set()], ['sound', new Set()], ['artist', new Set()]]);
  for (const override of listAvoidanceOverrides(store)) {
    const split = override.indexOf(':');
    const kind = override.slice(0, split);
    const key = override.slice(split + 1);
    if (kind === 'artist') dismissed.get('artist')!.add(key);
    if (kind === 'genre') for (const id of [key, ...resolveGenreTokens(key).styleIds.map((style) => `style:${style}`)]) dismissed.get('genre')!.add(id);
    if (kind === 'descriptor') for (const id of [key, ...resolveSonicPoleIds(key).map((pole) => `pole:${pole}`)]) dismissed.get('sound')!.add(id);
  }

  const add = (
    key: string, label: string, features: TasteFeatures, evidence: { target: number; noise: number },
    explicit: boolean, at?: string | null
  ) => {
    let used = features;
    if (evidence.target < 0) {
      // Avoidances the user dismissed must not be learned again from the same dislike.
      const keep = (space: 'genre' | 'sound' | 'artist') =>
        new Map([...features[space]].filter(([feature]) => !dismissed.get(space)!.has(feature)));
      used = { artist: keep('artist'), genre: keep('genre'), sound: keep('sound') };
    }
    if (!used.artist.size && !used.genre.size && !used.sound.size) return false;
    const age = at ? Math.max(0, now.getTime() - Date.parse(at)) : 0;
    const noise = evidence.noise * Math.pow(2, Number.isFinite(age) ? age / HALF_LIFE_MS : 0);
    observations.push({ key, label, explicit, target: evidence.target, noise, features: used });
    return true;
  };

  const rows = db.prepare(`
    SELECT source, artist, artist_norm, title_norm, candidate_id, queue_state, reaction, weight,
           action_at, observed_at, context, reason_tags_json
    FROM preference_signals ORDER BY rowid ASC
  `).all() as unknown as SignalRow[];
  const albumIdByIdentity = new Map(albums.map((album) => [`${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`, album.id]));
  const played = readNeteaseListenedAlbumIds(store);
  const latest = new Map<string, SignalRow>();
  const library = new Map<string, { name: string; weight: number }>();
  const addLibrary = (norm: string, name: string, weight: number) => {
    if (!norm || isCompilationCredit(norm)) return;
    const entry = library.get(norm) ?? { name, weight: 0 };
    entry.weight += weight;
    library.set(norm, entry);
  };
  for (const row of rows) {
    const albumId = (row.candidate_id && byId.has(row.candidate_id) ? row.candidate_id : undefined) ??
      albumIdByIdentity.get(`${row.artist_norm}:${row.title_norm}`);
    if (row.source === 'in-app' || row.source === 'legacy-migration') {
      latest.set(albumId ?? `${row.artist_norm}:${row.title_norm}`, row);
    } else if (!(row.source === 'netease_sync' && albumId && played.has(albumId))) {
      // Plays of a catalog album are counted once, on the album itself.
      addLibrary(row.artist_norm, row.artist, row.weight);
    }
  }
  const listens = db.prepare("SELECT artist, artist_norm, COUNT(*) AS plays FROM listening_events WHERE source <> 'netease_sync' GROUP BY artist_norm")
    .all() as { artist: string; artist_norm: string; plays: number }[];
  for (const row of listens) addLibrary(row.artist_norm, row.artist, Math.log1p(row.plays));

  for (const [norm, { name, weight }] of library) {
    if (Math.abs(weight) < 0.3) continue;
    const evidence = { target: weight > 0 ? 1 : -1, noise: 1.5 / Math.min(Math.abs(weight), 4) };
    if (add(`artist:${norm}`, weight > 0 ? `你常听 ${name}` : `你不喜欢 ${name}`, space.libraryArtist(name, norm), evidence, false)) samples.artists++;
  }

  const answered = new Set<string>();
  for (const [id, row] of latest) {
    const album = byId.get(id);
    const at = row.action_at ?? row.observed_at;
    if (!album) continue;
    const features = space.album(album);
    const title = `《${album.title}》`;
    const key = `album:${id}`;
    if (row.reaction === 'liked') {
      if (add(key, `你喜欢${title}`, features, EVIDENCE.liked, true, at)) samples.explicit++;
    } else if (row.reaction === 'disliked') {
      const narrowed = narrowByReason(features, parseList(row.reason_tags_json) as FeedbackReasonTag[]);
      if (add(key, `你不喜欢${title}`, narrowed, EVIDENCE.disliked, true, at)) samples.explicit++;
    } else if (row.reaction === 'neutral') {
      add(key, `你对${title}无感`, features, EVIDENCE.neutral, true, at);
    } else if (row.queue_state === 'saved') {
      if (add(key, `你想听${title}`, features, EVIDENCE.saved, true, at)) samples.saved++;
    } else if (row.queue_state === 'skipped' && row.context === PASSED_PAGE_CONTEXT) {
      if (add(key, `你换掉了${title}`, features, EVIDENCE.ignored, false, at)) samples.ignored++;
    } else if (row.queue_state === 'skipped') {
      if (add(key, `你跳过了${title}`, features, EVIDENCE.skipped, true, at)) samples.saved++;
    } else if (row.queue_state === 'listened' && !played.has(id)) {
      add(key, `你听过${title}`, features, EVIDENCE.listened, false, at);
    } else {
      // Undone feedback, or a bare "listened" that NetEase plays describe better.
      continue;
    }
    answered.add(id);
  }

  for (const id of played) {
    const album = byId.get(id);
    if (!album || answered.has(id)) continue;
    if (add(`album:${id}`, `你常听《${album.title}》`, space.album(album), EVIDENCE.played, false)) samples.played++;
    answered.add(id);
  }

  const ignored = db.prepare(`
    SELECT album_id FROM recommendation_impressions
    GROUP BY album_id HAVING COUNT(DISTINCT strftime('%Y-%W', shown_at)) >= 2
  `).all() as { album_id: string }[];
  for (const { album_id } of ignored) {
    const album = byId.get(album_id);
    if (!album || answered.has(album_id) || latest.get(album_id)?.queue_state === 'listened') continue;
    if (add(`album:${album_id}`, `《${album.title}》多次推荐你都没理会`, space.album(album), EVIDENCE.ignored, false)) samples.ignored++;
  }

  const calibration = readTasteCalibration(store);
  for (const id of calibration?.preferredStyles ?? []) {
    const style = stylesById.get(id);
    if (style && add(`style:${id}`, `你偏爱 ${style.labelEn}`, { artist: EMPTY, genre: space.genre([style.labelEn]), sound: EMPTY },
      EVIDENCE.calibrationStyle, false)) samples.calibration++;
  }
  for (const [id, vote] of Object.entries(calibration?.albumVotes ?? {})) {
    if ((vote.vote !== 'like' && vote.vote !== 'dislike') || answered.has(id)) continue;
    const album = byId.get(id);
    const full = album ? space.album(album) : {
      artist: space.artist(vote.artist), genre: space.genre(vote.genres ?? []), sound: space.sound(vote.descriptors ?? [])
    };
    const features = vote.scope === 'artist' ? { ...full, genre: EMPTY, sound: EMPTY }
      : vote.scope === 'sound' ? { ...full, artist: EMPTY } : full;
    const liked = vote.vote === 'like';
    if (add(`vote:${id}`, `你${liked ? '喜欢' : '不喜欢'}《${vote.title}》`, features,
      liked ? EVIDENCE.calibrationLike : EVIDENCE.calibrationDislike, true, vote.votedAt)) samples.calibration++;
  }
  return { observations, samples };
}

function dataRevision(store: Store, albums: Album[], now: Date): string {
  const db = store.database;
  const mark = (sql: string) => Object.values(db.prepare(sql).get() as Record<string, unknown>);
  return createHash('sha256').update(JSON.stringify([
    now.toISOString().slice(0, 10),
    albums.map(({ id, artist, genres, descriptors, sources }) =>
      [id, artist, genres, descriptors, (sources ?? []).map((source) => [source.status, source.descriptors])]),
    mark('SELECT COUNT(*) AS n, MAX(rowid) AS top FROM preference_signals'),
    mark('SELECT COUNT(*) AS n, MAX(rowid) AS top FROM recommendation_impressions'),
    mark('SELECT COUNT(*) AS n, MAX(created_at) AS top FROM listening_events'),
    mark('SELECT COUNT(*) AS n, MAX(updated_at) AS top FROM artist_metadata'),
    mark('SELECT COUNT(*) AS n, MAX(fetched_at) AS top FROM artist_similarity'),
    [...listAvoidanceOverrides(store)].sort(),
    [...readNeteaseListenedAlbumIds(store)].sort(),
    readTasteCalibration(store)
  ])).digest('hex');
}

const models = new WeakMap<Store, TasteModel>();

/** Builds the preference model from all stored evidence, reusing it until that evidence changes. */
export function getTasteModel(store: Store, now = new Date(), albums = store.albums()): TasteModel {
  const revision = dataRevision(store, albums, now);
  const cached = models.get(store);
  if (cached?.revision === revision) return cached;

  const space = new FeatureSpace(store, albums, readSimilarArtists(store));
  const { observations, samples } = collectObservations(store, albums, space, now);
  const gp = new TasteGp(observations);
  const model: TasteModel = {
    revision,
    samples,
    score: (album) => Math.max(1, Math.min(99, Math.round(100 / (1 + Math.exp(-2.4 * gp.mean(space.album(album))))))),
    uncertainty: (album) => Math.sqrt(gp.predict(space.album(album)).variance),
    reasons: (album, limit = 2) => gp.influences(space.album(album), 12)
      .filter(({ key, value }) => value > 0.03 && key !== `album:${album.id}`)
      // Prefer an album the user rated over a library artist of similar strength.
      .sort((a, b) => b.value * (b.explicit ? 1.5 : 1) - a.value * (a.explicit ? 1.5 : 1))
      .slice(0, limit)
      .map(({ label }) => `因为${label}`)
  };
  models.set(store, model);
  return model;
}
