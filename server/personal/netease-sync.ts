import type { NeteaseAlbumAttribution, NeteaseSyncResult, NeteaseSyncStatus } from '../../shared/personal.js';
import type { NeteaseAlbumHistoryEntry, NeteaseClient, NeteaseUserSong } from '../netease.js';
import { todayInTimezone } from '../policy.js';
import { canonicalMatchTitle } from '../sources/normalize.js';
import { normalizeIdentity } from '../sources/parsers.js';
import type { Store } from '../store.js';

const STATE_KEY = 'netease-sync-state';
const SOURCE = 'netease_sync';
const WEEKLY_RANKING_PREFIX = 'listen_ranking_1:';

function daysDiff(dayA: string, dayB: string): number {
  const msA = Date.parse(`${dayA}T00:00:00Z`);
  const msB = Date.parse(`${dayB}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 0;
  return Math.round((msA - msB) / 86_400_000);
}
const evidenceWeights = {
  exposure: 0.1,
  positive_multi_track: 0.5,
  positive_favorite: 0.8,
  positive_cross_day_replay: 1
} as const;

type Evidence = NeteaseAlbumAttribution['evidence'];
type Stream = 'favorite' | 'album_history' | 'song_history' | 'listen_ranking_0' | 'listen_ranking_1';
type TrackObservation = { song: NeteaseUserSong; streams: Set<Stream> };
type AlbumObservation = {
  title: string;
  artists: Set<string>;
  tracks: Map<string, TrackObservation>;
  events: NeteaseAlbumHistoryEntry[];
  rankingGrowth: boolean;
};

interface SyncState {
  baselineEstablishedAt: string;
  lastSyncAt: string;
  seenTrackKeys: Record<string, string>;
  exactAlbumDays: Record<string, string[]>;
  rankingObservations: Record<string, { count: number; day: string; lastSeenDay?: string }>;
  attributions: Record<string, NeteaseAlbumAttribution>;
  initializedStreams: Stream[];
  seenFavorites: string[];
  convertedCandidateIds: string[];
  lastSummary: NeteaseSyncResult;
}

export class NeteaseSyncError extends Error {
  constructor(message: string, readonly statusCode: 400 | 503, readonly streamWarnings: string[] = []) {
    super(message);
  }
}

function readState(store: Store): SyncState | null {
  const raw = store.getValue(STATE_KEY);
  return raw ? JSON.parse(raw) as SyncState : null;
}

export function readNeteaseListenedAlbumIds(store: Store): Set<string> {
  if (!store.database) return new Set();
  const ids = new Set<string>();
  for (const { candidateId, evidence } of Object.values(readState(store)?.attributions ?? {})) {
    if (candidateId && (evidence === 'positive_multi_track' ||
        evidence === 'positive_favorite' || evidence === 'positive_cross_day_replay')) {
      ids.add(candidateId);
    }
  }
  return ids;
}

export function getNeteaseSyncStatus(store: Store): NeteaseSyncStatus {
  const state = readState(store);
  return {
    baselineEstablishedAt: state?.baselineEstablishedAt ?? null,
    lastSyncAt: state?.lastSyncAt ?? null,
    attributions: Object.values(state?.attributions ?? {}),
    lastSummary: state?.lastSummary ?? null
  };
}

function identity(kind: string, id: number, artist: string, title: string): string {
  return JSON.stringify(id > 0 ? [kind, id] : [kind, normalizeIdentity(artist), normalizeIdentity(title)]);
}

function artistKeys(artists: Iterable<string>): Set<string> {
  const result = new Set<string>();
  for (const artist of artists) {
    for (const name of [artist, ...artist.split(/\s*(?:&|\/|;|、|\b(?:with|and|feat|ft)\b\.?)\s*/i)]) {
      const key = normalizeIdentity(name);
      if (key) result.add(key);
    }
  }
  return result;
}

export async function syncNeteaseTaste(
  store: Store, netease: NeteaseClient, options?: { now?: Date }
): Promise<NeteaseSyncResult> {
  const { loggedIn } = await netease.status();
  if (!loggedIn) throw new NeteaseSyncError('网易云尚未登录或授权不可用，请在连接设置中扫码授权后重试', 400);

  const streamWarnings: string[] = [];
  const succeeded: Stream[] = [];
  async function pull<T>(stream: Stream, fetch: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await fetch();
      succeeded.push(stream);
      return result;
    } catch {
      streamWarnings.push(`${stream} 读取失败，请检查网易云授权或 CLI 返回格式`);
      return undefined;
    }
  }
  const favorites = await pull('favorite', () => netease.favoriteTracks());
  const albums = await pull('album_history', () => netease.albumHistory());
  const history = await pull('song_history', () => netease.songHistory());
  const allTime = await pull('listen_ranking_0', () => netease.listenRanking(0));
  const weekly = await pull('listen_ranking_1', () => netease.listenRanking(1));
  if (!succeeded.length) throw new NeteaseSyncError('网易云所有同步来源均读取失败，请检查授权或稍后重试', 503, streamWarnings);

  const now = options?.now ?? new Date();
  const observedAt = now.toISOString();
  return store.transaction(() => {
    const previous = readState(store);
    const initialized = new Set(previous?.initializedStreams);
    const timezone = store.settings().schedule.timezone;
    const day = todayInTimezone(timezone, now);
    const batchId = `netease-sync:${day}`;
    const seenTrackKeys = { ...previous?.seenTrackKeys };
    const exactAlbumDays = { ...previous?.exactAlbumDays };
    const priorRanking: SyncState['rankingObservations'] = {};
    for (const [rawKey, obs] of Object.entries(previous?.rankingObservations ?? {})) {
      if (rawKey.startsWith('[')) {
        try {
          const parsed = JSON.parse(rawKey) as unknown;
          if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
            priorRanking[`${parsed[0]}:${parsed[1]}`] = { ...obs };
            continue;
          }
        } catch {
          // Keep non-JSON keys unchanged.
        }
      }
      priorRanking[rawKey] = { ...obs };
    }
    const rankingObservations = { ...priorRanking };
    const stagnantAllTimeTracks = new Set<string>();
    const seenWeeklyKeys = new Set<string>();
    if (previous && !previous.exactAlbumDays) {
      // Older state mixed exact play dates with undated history observation dates.
      const priorEvents = store.database.prepare(`
        SELECT json_extract(substr(source_event_key, length(?) + 1), '$[1]') AS albumKey, played_at
        FROM listening_events
        WHERE source = ? AND timestamp_precision = 'exact' AND source_event_key LIKE 'netease-sync:%'
      `).all('netease-sync:', SOURCE) as { albumKey: string; played_at: string }[];
      for (const { albumKey, played_at } of priorEvents) {
        const days = exactAlbumDays[albumKey] ??= [];
        const eventDay = todayInTimezone(timezone, new Date(played_at));
        if (!days.includes(eventDay)) days.push(eventDay);
      }
    }
    const attributions = { ...previous?.attributions };
    const seenFavorites = new Set(previous?.seenFavorites);
    const convertedCandidateIds = new Set(previous?.convertedCandidateIds);
    const observations = new Map<string, AlbumObservation>();

    function observeAlbum(id: number, title: string, artists: string[]): AlbumObservation {
      const key = identity('album', id, artists[0] ?? '', title);
      const album = observations.get(key) ?? {
        title, artists: new Set<string>(), tracks: new Map<string, TrackObservation>(), events: [], rankingGrowth: false
      };
      for (const artist of artists) if (artist.trim()) album.artists.add(artist);
      observations.set(key, album);
      return album;
    }

    function observeTrack(song: NeteaseUserSong, stream: Stream, playCount?: number) {
      const artists = song.artists.map(artist => artist.name);
      const key = identity('track', song.originalId, artists[0] ?? '', song.name);
      const album = observeAlbum(song.album.originalId, song.album.name, artists);
      const track = album.tracks.get(key) ?? { song, streams: new Set<Stream>() };
      track.streams.add(stream);
      album.tracks.set(key, track);
      if (stream === 'listen_ranking_1') {
        seenWeeklyKeys.add(key);
        const rankingKey = `${stream}:${key}`;
        const prior = priorRanking[rankingKey];
        if (typeof playCount === 'number' && Number.isFinite(playCount) && playCount > 0 && (!prior || playCount > prior.count)) {
          if (prior && day > prior.day && !stagnantAllTimeTracks.has(key)) {
            album.rankingGrowth = true;
          }
          rankingObservations[rankingKey] = { count: playCount, day, lastSeenDay: day };
        } else if (prior) {
          rankingObservations[rankingKey] = { ...prior, lastSeenDay: day };
        }
        return;
      }
      if (typeof playCount === 'number' && Number.isFinite(playCount) && playCount > 0) {
        const rankingKey = `${stream}:${key}`;
        const prior = priorRanking[rankingKey];
        if (stream === 'listen_ranking_0') {
          if (!prior) {
            rankingObservations[rankingKey] = { count: playCount, day };
          } else if (playCount > prior.count) {
            if (day > prior.day) album.rankingGrowth = true;
            rankingObservations[rankingKey] = { count: playCount, day };
          } else {
            stagnantAllTimeTracks.add(key);
            rankingObservations[rankingKey] = prior;
          }
        }
      }
    }

    for (const { record, playTime } of albums ?? []) {
      if (!(playTime > 0) || !Number.isFinite(new Date(playTime).getTime())) continue;
      observeAlbum(record.originalId, record.name, record.artists.map(artist => artist.name)).events.push({ record, playTime });
    }
    for (const song of favorites?.tracks ?? []) observeTrack(song, 'favorite');
    for (const song of history ?? []) observeTrack(song, 'song_history');
    for (const { song, playCount } of allTime ?? []) observeTrack(song, 'listen_ranking_0', playCount);
    for (const { song, playCount } of weekly ?? []) observeTrack(song, 'listen_ranking_1', playCount);
    if (succeeded.includes('listen_ranking_1')) {
      for (const [rankingKey, obs] of Object.entries(rankingObservations)) {
        if (!rankingKey.startsWith(WEEKLY_RANKING_PREFIX)) continue;
        const trackKey = rankingKey.slice(WEEKLY_RANKING_PREFIX.length);
        if (!seenWeeklyKeys.has(trackKey) && obs.count > 0 && daysDiff(day, obs.lastSeenDay ?? obs.day) > 7) {
          rankingObservations[rankingKey] = { count: 0, day, lastSeenDay: day };
        }
      }
    }

    const candidates = store.albums().map(album => ({
      id: album.id, title: canonicalMatchTitle(album.title), artists: artistKeys([album.artist])
    }));
    const summary: NeteaseSyncResult = {
      baselineEstablishedAt: previous?.baselineEstablishedAt ?? observedAt,
      lastSyncAt: observedAt,
      newEventsAdded: 0, newSignalsAdded: 0, newConversions: 0,
      uniqueMatched: 0, ambiguous: 0, unmatched: 0, streamWarnings
    };
    const firstExposure = store.database.prepare(`
      SELECT COALESCE(
        (SELECT MIN(delivered_at) FROM telegram_deliveries
         WHERE album_id = ? AND kind IN ('scheduled_pick', 'instant_pick', 'manual_pick')),
        (SELECT MIN(shown_at) FROM recommendation_impressions WHERE album_id = ?)
      ) AS exposed_at
    `);
    const insertEvent = store.database.prepare(`
      INSERT OR IGNORE INTO listening_events (
        id, batch_id, source, account_alias, artist, artist_norm, track, track_norm,
        album, album_norm, played_at, timestamp_precision, source_event_key, created_at
      ) VALUES (?, ?, ?, 'netease', ?, ?, ?, ?, ?, ?, ?, 'exact', ?, ?)
    `);
    const insertSignal = store.database.prepare(`
      INSERT OR IGNORE INTO preference_signals (
        id, batch_id, source, entity_type, artist, artist_norm, title, title_norm, album,
        album_norm, genres_json, candidate_id, weight, action_at, observed_at, context, source_signal_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    function signal(
      key: string, entity: 'track' | 'album', artist: string, title: string, album: string,
      candidateId: string | null, evidence: Evidence, genres: string[] = [], actionAt: string | null = null
    ) {
      const id = `netease-sync:${key}`;
      summary.newSignalsAdded += Number(insertSignal.run(
        id, batchId, SOURCE, entity, artist, normalizeIdentity(artist), title, normalizeIdentity(title),
        album, normalizeIdentity(album), JSON.stringify(genres), candidateId,
        evidenceWeights[evidence], actionAt, observedAt, evidence, id
      ).changes);
    }

    const albumTracks = new Map<string, Set<string>>();
    for (const [track, album] of Object.entries(seenTrackKeys)) {
      const tracks = albumTracks.get(album) ?? new Set<string>();
      tracks.add(track);
      albumTracks.set(album, tracks);
    }

    for (const [albumKey, album] of observations) {
      const title = canonicalMatchTitle(album.title);
      const artists = artistKeys(album.artists);
      const matches = candidates.filter(candidate =>
        title && candidate.title === title && [...candidate.artists].some(artist => artists.has(artist))
      );
      const candidateId = matches.length === 1 ? matches[0]!.id : null;
      if (candidateId) summary.uniqueMatched++;
      else if (matches.length > 1) summary.ambiguous++;
      else summary.unmatched++;

      const artist = album.artists.values().next().value ?? '';
      const days = new Set(exactAlbumDays[albumKey]);
      let freshPositive = album.rankingGrowth;
      let latestFreshPlay = '';
      let freshTrack = false;
      let favorite = false;
      const tracks = albumTracks.get(albumKey) ?? new Set<string>();

      for (const [trackKey, { song, streams }] of album.tracks) {
        const trackArtist = song.artists.find(entry => entry.name.trim())?.name ?? artist;
        if (!seenTrackKeys[trackKey]) {
          signal(trackKey, 'track', trackArtist, song.name, album.title, candidateId, 'exposure');
          seenTrackKeys[trackKey] = albumKey;
          if ([...streams].some(stream => initialized.has(stream))) freshTrack = true;
        }
        tracks.add(trackKey);
        if (streams.has('favorite')) {
          favorite = true;
          if (initialized.has('favorite') && !seenFavorites.has(trackKey)) freshPositive = true;
          seenFavorites.add(trackKey);
        }
      }

      for (const { record, playTime } of album.events) {
        const date = new Date(playTime);
        const playedAt = date.toISOString();
        const eventDay = todayInTimezone(timezone, date);
        const eventKey = `netease-sync:${JSON.stringify(['album_history', albumKey, playedAt])}`;
        const eventArtist = record.artists.find(entry => entry.name.trim())?.name ?? artist;
        // Album history carries no track identity.
        const inserted = Number(insertEvent.run(
          eventKey, batchId, SOURCE, eventArtist, normalizeIdentity(eventArtist), '', '',
          record.name, normalizeIdentity(record.name), playedAt, eventKey, observedAt
        ).changes);
        summary.newEventsAdded += inserted;
        const genre = typeof record.genre === 'string' ? record.genre.trim() : '';
        signal(eventKey, 'album', eventArtist, record.name, record.name, candidateId,
          'positive_multi_track', genre ? [genre] : [], playedAt);
        if (inserted && initialized.has('album_history') && playedAt > summary.baselineEstablishedAt) {
          if (playedAt > latestFreshPlay) latestFreshPlay = playedAt;
        }
        days.add(eventDay);
      }

      if (days.size) exactAlbumDays[albumKey] = [...days].sort();
      const crossDay = album.rankingGrowth || (latestFreshPlay !== '' && days.size >= 2);
      const evidence: Evidence[] = ['exposure'];
      if (tracks.size >= 2 || album.events.length) evidence.push('positive_multi_track');
      if (favorite) evidence.push('positive_favorite');
      if (crossDay) evidence.push('positive_cross_day_replay');
      for (const kind of evidence) {
        if (kind === 'exposure' || (kind === 'positive_multi_track' && tracks.size < 2)) continue;
        signal(JSON.stringify([albumKey, kind]), 'album', artist, album.title, album.title, candidateId, kind);
      }
      const strongest = evidence.at(-1)!;
      const prior = attributions[albumKey];
      const retained = prior && evidenceWeights[prior.evidence] > evidenceWeights[strongest] ? prior.evidence : strongest;
      if (!prior || prior.evidence !== retained || prior.candidateId !== candidateId) {
        attributions[albumKey] = { albumKey, artist, title: album.title, candidateId, evidence: retained, updatedAt: observedAt };
      }
      if (previous?.baselineEstablishedAt && candidateId && !convertedCandidateIds.has(candidateId)) {
        const exposure = firstExposure.get(candidateId, candidateId) as { exposed_at: string | null };
        const untimedPositive = freshPositive || (freshTrack && tracks.size >= 2);
        if (exposure.exposed_at && (latestFreshPlay > exposure.exposed_at ||
            (untimedPositive && observedAt > exposure.exposed_at))) {
          convertedCandidateIds.add(candidateId);
          summary.newConversions++;
        }
      }
    }

    const state: SyncState = {
      baselineEstablishedAt: summary.baselineEstablishedAt, lastSyncAt: observedAt,
      seenTrackKeys, exactAlbumDays, rankingObservations, attributions,
      initializedStreams: [...new Set([...initialized, ...succeeded])],
      seenFavorites: [...seenFavorites],
      convertedCandidateIds: [...convertedCandidateIds],
      lastSummary: summary
    };
    store.setValue(STATE_KEY, JSON.stringify(state));
    return summary;
  });
}
