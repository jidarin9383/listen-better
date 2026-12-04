import type { Album, ChartCapture } from '../../shared/types.js';
import { computeTasteData, splitArtistNorms } from '../personal/profile.js';
import { albumId } from '../policy.js';
import type { Store } from '../store.js';
import { fetchSafePublicJson, type AdapterFetchOptions } from './server-fetch.js';

const NO_PROFILE = '尚未建立个人常听艺人画像，跳过 ListenBrainz 艺人雷达匹配';
const NOISE = /\b(?:reissue|remaster(?:ed)?|live|compilation|deluxe)\b/i;
const EXCLUDED_SECONDARY_TYPE = /^(?:live|compilation|soundtrack|remix|dj-mix|spokenword|interview)$/i;
const USER_AGENT = 'ListenBetter/0.3.0 (+https://github.com/jidarin9383/listen-better)';

type FreshRelease = {
  release_group_primary_type?: unknown;
  release_group_secondary_type?: unknown;
  release_group_secondary_types?: unknown;
  artist_credit_name?: unknown;
  release_name?: unknown;
  release_date?: unknown;
  caa_release_mbid?: unknown;
  caa_id?: unknown;
  release_tags?: unknown;
  release_group_mbid?: unknown;
};

export function parseListenBrainzFreshReleases(
  payload: unknown,
  knownArtistNorms: Set<string>,
  pageUrl: string
): ChartCapture {
  const observedAt = new Date().toISOString();
  const capture: ChartCapture = { source: 'listenbrainz', pageUrl, observedAt, albums: [], warnings: [] };
  if (!knownArtistNorms.size) {
    capture.warnings.push(NO_PROFILE);
    return capture;
  }

  const releases = (payload as { payload?: { releases?: (FreshRelease | null)[] } } | null)?.payload?.releases;
  const albums: Album[] = [];
  for (const release of Array.isArray(releases) ? releases : []) {
    const type = release?.release_group_primary_type;
    if (!release || (type !== 'Album' && type !== 'EP')) continue;
    const secondaryTypes = [release.release_group_secondary_type, release.release_group_secondary_types].flat();
    if (secondaryTypes.some(
      (value) => typeof value === 'string' && EXCLUDED_SECONDARY_TYPE.test(value.trim())
    )) continue;
    const artist = typeof release.artist_credit_name === 'string' ? release.artist_credit_name.trim() : '';
    const title = typeof release.release_name === 'string' ? release.release_name.trim() : '';
    if (!artist || !title || NOISE.test(title)) continue;
    if (!splitArtistNorms(artist).some((norm) => knownArtistNorms.has(norm))) continue;
    const releaseDate = release.release_date;
    if (typeof releaseDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) continue;
    const tags = Array.isArray(release.release_tags) ? release.release_tags : [];
    const genres = [...new Set(tags.flatMap((tag) => typeof tag === 'string' && tag.trim() ? [tag.trim()] : []))].slice(0, 6);
    const coverId = release.caa_release_mbid;
    const coverUrl = typeof coverId === 'string' && /^[\w-]+$/.test(coverId) && release.caa_id
      ? `https://coverartarchive.org/release/${coverId}/front-500`
      : undefined;
    const groupId = release.release_group_mbid;
    const url = typeof groupId === 'string' && /^[\w-]+$/.test(groupId)
      ? `https://musicbrainz.org/release-group/${groupId}`
      : pageUrl;
    albums.push({
      id: albumId(artist, title), artist, title, releaseDate, format: type === 'EP' ? 'EP' : 'LP',
      coverUrl, genres, excluded: false,
      sources: [{
        source: 'listenbrainz', score: null, scale: 10, votes: null, editorialPick: true, url, observedAt,
        status: 'ok', collectionMethod: 'server-fetch', sourcePageUrl: pageUrl, detailCaptured: true,
        notes: '命中个人常听艺人新专雷达（ListenBrainz）'
      }]
    });
  }

  const seen = new Set<string>();
  for (const album of albums.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))) {
    if (seen.has(album.id)) continue;
    seen.add(album.id);
    capture.albums.push(album);
    if (capture.albums.length === 60) break;
  }
  return capture;
}

export async function fetchAndParseListenBrainzRadar(
  url: string,
  store?: Store,
  options?: AdapterFetchOptions
): Promise<ChartCapture> {
  const knownArtistNorms = new Set<string>();
  if (store) {
    for (const [key, entry] of computeTasteData(store).artistScoreMap) {
      if (entry.score <= 0) continue;
      if (key) knownArtistNorms.add(key);
      for (const token of splitArtistNorms(entry.name)) knownArtistNorms.add(token);
    }
  }
  if (!knownArtistNorms.size) return parseListenBrainzFreshReleases(null, knownArtistNorms, url);
  const { payload, pageUrl } = await fetchSafePublicJson(url, {
    ...options, userAgent: USER_AGENT, maxBytes: 8 * 1024 * 1024
  });
  return parseListenBrainzFreshReleases(payload, knownArtistNorms, pageUrl);
}
