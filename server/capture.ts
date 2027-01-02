import { randomUUID } from 'node:crypto';
import { sanitizeReviewSnippets } from '../shared/review-evidence.js';
import type { Album, ChartCapture, CaptureReceipt, Observation, SourceName, TagEvidenceLevel, TagProvenanceEntry } from '../shared/types.js';
import type { Store } from './store.js';
import { decide, todayInTimezone } from './policy.js';
import {
  canonicalMatchTitle,
  cleanCapturedAlbum,
  isEditorialSource,
  normalizeGenres
} from './sources/normalize.js';
import { normalizeIdentity } from './sources/parsers.js';

const COLLAB_SPLIT_RE = /\s*(?:&|\/|;|\bwith\b|\band\b|\bfeat\.?|\bft\.?)\s*/i;
const DETAIL_URL_RE = /\/release\/|\/album\/|\/reviews\/albums\/|\/review\/|\/subject\/|\/album-of-the-day\/|\/quietus-reviews\//;
/** Charts and review indexes match the pattern above too, but list many albums. */
const LIST_URL_RE = /\/charts\/|\/reviews\/albums\/?(?:[?#]|$)/;
const EDITORIAL_DATE_TOLERANCE_DAYS = 60;

export function hasCollabSeparator(artist: string): boolean {
  return COLLAB_SPLIT_RE.test(artist);
}

export function primaryArtistNorm(artist: string): string {
  const first = artist.split(COLLAB_SPLIT_RE).map((p) => p.trim()).find(Boolean) ?? '';
  return normalizeIdentity(first);
}

function absDaysDiff(a: string, b: string): number | null {
  if (!a || !b) return null;
  const msA = Date.parse(`${a}T00:00:00Z`);
  const msB = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return null;
  return Math.abs(msA - msB) / 86_400_000;
}

export function isEditorialOnlyAlbum(album: Pick<Album, 'sources'>): boolean {
  return (
    album.sources.length > 0 &&
    album.sources.every((s) => isEditorialSource(s.source) || s.score === null || Boolean(s.editorialPick))
  );
}

function datesCompatibleForMerge(
  a: Pick<Album, 'releaseDate' | 'sources'>,
  b: Pick<Album, 'releaseDate' | 'sources'>
): boolean {
  if (!a.releaseDate || !b.releaseDate) return true;
  if (a.releaseDate === b.releaseDate) return true;
  if (isEditorialOnlyAlbum(a) || isEditorialOnlyAlbum(b)) {
    const diff = absDaysDiff(a.releaseDate, b.releaseDate);
    return diff !== null && diff <= EDITORIAL_DATE_TOLERANCE_DAYS;
  }
  return false;
}

export function isCollaborativeSameRelease(
  a: { artist: string; title: string; releaseDate: string; format: string; sources?: Observation[] },
  b: { artist: string; title: string; releaseDate: string; format: string; sources?: Observation[] }
): boolean {
  const titleA = canonicalMatchTitle(a.title);
  const titleB = canonicalMatchTitle(b.title);
  if (!titleA || titleA !== titleB) return false;
  if (!hasCollabSeparator(a.artist) && !hasCollabSeparator(b.artist)) return false;
  const primA = primaryArtistNorm(a.artist);
  const primB = primaryArtistNorm(b.artist);
  if (primA.length < 3 || primA !== primB) return false;
  if (a.format !== 'Unknown' && b.format !== 'Unknown' && a.format !== b.format) return false;
  if (a.releaseDate && b.releaseDate) {
    if (a.releaseDate === b.releaseDate) return true;
    const editorialSide =
      (a.sources?.length ? isEditorialOnlyAlbum({ sources: a.sources }) : false) ||
      (b.sources?.length ? isEditorialOnlyAlbum({ sources: b.sources }) : false);
    if (!editorialSide) return false;
    const diff = absDaysDiff(a.releaseDate, b.releaseDate);
    return diff !== null && diff <= EDITORIAL_DATE_TOLERANCE_DAYS;
  }
  return titleA.length >= 2;
}

const tagEvidenceStrength = { album: 3, artist: 2, 'media-prior': 1 } as const;

function evidenceStrength(level?: TagEvidenceLevel): number {
  return level ? tagEvidenceStrength[level] ?? 0 : 0;
}

function weakerEvidenceLevel(a?: TagEvidenceLevel, b?: TagEvidenceLevel): TagEvidenceLevel | undefined {
  if (!a || !b) return undefined;
  return evidenceStrength(a) <= evidenceStrength(b) ? a : b;
}

function setOptionalLevel<K extends 'tagEvidenceLevel' | 'genreEvidenceLevel' | 'descriptorEvidenceLevel'>(
  obs: Observation,
  key: K,
  level: TagEvidenceLevel | undefined
): void {
  if (level !== undefined) obs[key] = level;
  else delete obs[key];
}

function pickTagChannel(
  oldTags: string[] | undefined,
  oldLevel: TagEvidenceLevel | undefined,
  freshTags: string[] | undefined,
  freshLevel: TagEvidenceLevel | undefined
): { tags: string[] | undefined; level: TagEvidenceLevel | undefined; hasTags: boolean } {
  const oldHas = Boolean(oldTags?.length);
  const freshHas = Boolean(freshTags?.length);
  const oldEff = oldHas ? oldLevel : undefined;
  const freshEff = freshHas ? freshLevel : undefined;
  const oldS = evidenceStrength(oldEff);
  const freshS = evidenceStrength(freshEff);

  if (oldS > freshS) {
    return { tags: oldTags?.slice(), level: oldEff, hasTags: oldHas };
  }
  if (freshS > oldS) {
    return { tags: freshTags?.slice(), level: freshEff, hasTags: freshHas };
  }
  if (freshHas) {
    return { tags: freshTags!.slice(), level: freshEff, hasTags: true };
  }
  if (oldHas) {
    return { tags: oldTags!.slice(), level: oldEff, hasTags: true };
  }
  return { tags: freshTags ? freshTags.slice() : oldTags?.slice(), level: undefined, hasTags: false };
}

export function mergeObservation(oldObs: Observation | undefined, freshObs: Observation): Observation {
  const next = structuredClone(freshObs);
  const freshGLvl = next.rawGenres?.length ? (next.genreEvidenceLevel ?? next.tagEvidenceLevel) : undefined;
  const freshDLvl = next.rawDescriptors?.length ? (next.descriptorEvidenceLevel ?? next.tagEvidenceLevel) : undefined;
  const oldGLvl = oldObs?.rawGenres?.length ? (oldObs.genreEvidenceLevel ?? oldObs.tagEvidenceLevel) : undefined;
  const oldDLvl = oldObs?.rawDescriptors?.length ? (oldObs.descriptorEvidenceLevel ?? oldObs.tagEvidenceLevel) : undefined;

  const mergedG = pickTagChannel(oldObs?.rawGenres, oldGLvl, next.rawGenres, freshGLvl);
  const mergedD = pickTagChannel(oldObs?.rawDescriptors, oldDLvl, next.rawDescriptors, freshDLvl);

  if (mergedG.tags !== undefined) next.rawGenres = mergedG.tags;
  else delete next.rawGenres;
  if (mergedD.tags !== undefined) next.rawDescriptors = mergedD.tags;
  else delete next.rawDescriptors;

  const hasG = mergedG.hasTags;
  const hasD = mergedD.hasTags;
  const gLvl = mergedG.level;
  const dLvl = mergedD.level;

  if (hasG && hasD && gLvl !== dLvl) {
    setOptionalLevel(next, 'genreEvidenceLevel', gLvl);
    setOptionalLevel(next, 'descriptorEvidenceLevel', dLvl);
    setOptionalLevel(next, 'tagEvidenceLevel', weakerEvidenceLevel(gLvl, dLvl));
  } else {
    setOptionalLevel(next, 'tagEvidenceLevel', hasG ? gLvl : hasD ? dLvl : undefined);
    delete next.genreEvidenceLevel;
    delete next.descriptorEvidenceLevel;
  }

  if (oldObs?.detailCaptured && !next.detailCaptured) {
    next.detailCaptured = true;
    if (next.criticScore === undefined && oldObs.criticScore !== undefined) next.criticScore = oldObs.criticScore;
    if (next.criticVotes === undefined && oldObs.criticVotes !== undefined) next.criticVotes = oldObs.criticVotes;
    if (!next.descriptors?.length && oldObs.descriptors?.length) next.descriptors = [...oldObs.descriptors];
    if (!next.editorialSummary && oldObs.editorialSummary) next.editorialSummary = oldObs.editorialSummary;
    if (!next.reviewSnippets?.length && oldObs.reviewSnippets?.length) {
      const cleaned = sanitizeReviewSnippets(oldObs.reviewSnippets, next.source);
      if (cleaned.length) next.reviewSnippets = cleaned;
    }
  }
  return next;
}

function pickPreferredObservation(a: Observation, b: Observation): Observation {
  const scoreRank = (o: Observation) => (o.status === 'ok' && o.score !== null ? 2 : DETAIL_URL_RE.test(o.url) ? 1 : 0);
  const [winner, loser] =
    scoreRank(b) !== scoreRank(a)
      ? scoreRank(b) > scoreRank(a)
        ? [b, a]
        : [a, b]
      : Date.parse(b.observedAt) >= Date.parse(a.observedAt)
        ? [b, a]
        : [a, b];
  return mergeObservation(loser, winner);
}

function mergeEnrichmentTags(target: Album, incoming: Album): void {
  if (!incoming.enrichmentTags?.length) return;
  const entries = new Map<string, TagProvenanceEntry>();
  for (const entry of [...(target.enrichmentTags ?? []), ...incoming.enrichmentTags]) {
    const key = JSON.stringify([entry.source, entry.level]);
    const previous = entries.get(key);
    const rawGenres = previous?.rawGenres ?? entry.rawGenres;
    const rawDescriptors = previous?.rawDescriptors ?? entry.rawDescriptors;
    const newest = previous && Date.parse(previous.observedAt) > Date.parse(entry.observedAt) ? previous : entry;
    entries.set(key, {
      ...newest,
      ...(rawGenres ? { rawGenres: [...new Set([...(previous?.rawGenres ?? []), ...(entry.rawGenres ?? [])])] } : {}),
      ...(rawDescriptors ? {
        rawDescriptors: [...new Set([...(previous?.rawDescriptors ?? []), ...(entry.rawDescriptors ?? [])])]
      } : {})
    });
  }
  target.enrichmentTags = [...entries.values()];
}

function mergeAlbumRecords(target: Album, incoming: Album): void {
  const targetWasEditorial = isEditorialOnlyAlbum(target);
  const incomingIsEditorial = isEditorialOnlyAlbum(incoming);

  const bySource = new Map<SourceName, Observation>();
  for (const obs of [...target.sources, ...incoming.sources]) {
    const prev = bySource.get(obs.source);
    bySource.set(obs.source, prev ? pickPreferredObservation(prev, obs) : mergeObservation(undefined, obs));
  }
  target.sources = [...bySource.values()];
  if ((!target.releaseDate || (targetWasEditorial && !incomingIsEditorial)) && incoming.releaseDate) {
    target.releaseDate = incoming.releaseDate;
  }
  if (target.format === 'Unknown' && incoming.format !== 'Unknown') target.format = incoming.format;
  target.coverUrl ||= incoming.coverUrl;
  target.genres = normalizeGenres([...target.genres, ...incoming.genres], target.artist, target.title);
  if (incoming.descriptors?.length) {
    target.descriptors = [...new Set([...(target.descriptors ?? []), ...incoming.descriptors])];
  }
  mergeEnrichmentTags(target, incoming);
  if (incoming.capturedLinks) {
    target.capturedLinks = { ...target.capturedLinks, ...incoming.capturedLinks };
  }
  target.admittedMonth ||= incoming.admittedMonth;
  // An answer given on either record counts for the album.
  if (!target.listeningStatus || target.listeningStatus === 'unheard') target.listeningStatus = incoming.listeningStatus ?? target.listeningStatus;
  target.excluded ||= incoming.excluded;
  target.match ||= incoming.match;
}

/** One artist's records that point to the same album page are one release, however each list writes the title. */
function shareAlbumPage(a: Album, b: Album): boolean {
  return primaryArtistNorm(a.artist) === primaryArtistNorm(b.artist) &&
    a.sources.some(({ url }) => DETAIL_URL_RE.test(url) && !LIST_URL_RE.test(url) && b.sources.some((other) => other.url === url));
}

function hasSourceUrlConflict(a: Album, b: Album): boolean {
  for (const oa of a.sources) {
    if (oa.status !== 'ok' && oa.score === null) continue;
    if (!DETAIL_URL_RE.test(oa.url)) continue;
    const ob = b.sources.find((x) => x.source === oa.source && DETAIL_URL_RE.test(x.url) && (x.status === 'ok' || x.score !== null));
    if (ob && ob.url !== oa.url) return true;
  }
  return false;
}

export function dedupeCollaborativeAlbums(
  albums: Album[], mergedInto?: Map<string, string>
): { albums: Album[]; mergedCount: number } {
  const out: Album[] = [];
  let mergedCount = 0;
  for (const raw of albums) {
    const item = structuredClone(raw);
    const existing = out.find((a) => {
      const sameArtist = normalizeIdentity(a.artist) === normalizeIdentity(item.artist);
      const exactTitle = normalizeIdentity(a.title) === normalizeIdentity(item.title);
      const canonTitle = canonicalMatchTitle(a.title) === canonicalMatchTitle(item.title);
      if (!(sameArtist && (exactTitle || canonTitle)) && !isCollaborativeSameRelease(a, item) && !shareAlbumPage(a, item)) return false;
      if (!datesCompatibleForMerge(a, item)) return false;
      if (a.format !== 'Unknown' && item.format !== 'Unknown' && a.format !== item.format) return false;
      return !hasSourceUrlConflict(a, item);
    });
    if (existing) {
      mergeAlbumRecords(existing, item);
      if (item.id !== existing.id) mergedInto?.set(item.id, existing.id);
      mergedCount++;
    } else {
      out.push(item);
    }
  }
  return { albums: out, mergedCount };
}

/** The HTTP caller holds the shared job lock. All persistent changes are atomic. */
export function saveCapture(store: Store, input: ChartCapture): CaptureReceipt {
  return store.transaction(() => {
    const { albums, userStateSeq: startUserStateSeq } = store.snapshotAlbums();
    const startSnapshot = structuredClone(albums);
    const settings = store.settings();
    const receipt: CaptureReceipt = { ...structuredClone(input), id: randomUUID(), added: 0, updated: 0 };

    for (const rawFresh of receipt.albums) {
      const obs = rawFresh.sources.length === 1 ? rawFresh.sources[0] : undefined;
      if (obs) {
        const descriptors = obs.descriptors ?? rawFresh.descriptors;
        const backfilledGenres = obs.rawGenres === undefined && Boolean(rawFresh.genres?.length);
        const backfilledDescriptors = obs.rawDescriptors === undefined && Boolean(descriptors?.length);
        if (backfilledGenres) obs.rawGenres = [...rawFresh.genres];
        if (backfilledDescriptors) obs.rawDescriptors = [...descriptors!];
        const defaultLevel: TagEvidenceLevel = obs.source === 'rapreviews' ? 'media-prior' : 'album';
        if (obs.genreEvidenceLevel !== undefined || obs.descriptorEvidenceLevel !== undefined) {
          if (backfilledGenres && obs.genreEvidenceLevel === undefined && obs.tagEvidenceLevel === undefined) {
            obs.genreEvidenceLevel = defaultLevel;
          }
          if (backfilledDescriptors && obs.descriptorEvidenceLevel === undefined && obs.tagEvidenceLevel === undefined) {
            obs.descriptorEvidenceLevel = defaultLevel;
          }
        } else if (obs.rawGenres?.length || obs.rawDescriptors?.length) {
          obs.tagEvidenceLevel ??= defaultLevel;
        }
      }
      const fresh = cleanCapturedAlbum(rawFresh);
      if (!fresh) {
        receipt.warnings.push(`${rawFresh.artist} — ${rawFresh.title}：识别为专栏或非专辑新闻条目，已过滤`);
        continue;
      }

      let same = albums.filter(
        (a) =>
          normalizeIdentity(a.artist) === normalizeIdentity(fresh.artist) &&
          normalizeIdentity(a.title) === normalizeIdentity(fresh.title)
      );
      if (!same.length) {
        const canonTitle = canonicalMatchTitle(fresh.title);
        const byCanon = albums.filter(
          (a) => normalizeIdentity(a.artist) === normalizeIdentity(fresh.artist) && canonicalMatchTitle(a.title) === canonTitle
        );
        if (byCanon.length === 1) same = byCanon;
      }
      if (!same.length) {
        const freshUrl = fresh.sources[0]?.url;
        if (freshUrl && DETAIL_URL_RE.test(freshUrl)) {
          const byUrl = albums.filter((a) => a.sources.some((s) => s.url === freshUrl));
          if (byUrl.length === 1) same = byUrl;
        }
      }
      if (!same.length) {
        const collab = albums.filter((a) => isCollaborativeSameRelease(a, fresh));
        if (collab.length === 1) same = collab;
      }

      const old = same[0];
      const oldSource = old?.sources.find((o) => o.source === input.source && DETAIL_URL_RE.test(o.url));
      const urlConflict = oldSource && oldSource.url !== fresh.sources[0]?.url;
      const dateConflict = Boolean(old && !datesCompatibleForMerge(old, fresh));
      const formatConflict = Boolean(old && old.format !== 'Unknown' && fresh.format !== 'Unknown' && old.format !== fresh.format);

      if (same.length > 1 || urlConflict || dateConflict || formatConflict) {
        receipt.warnings.push(`${fresh.artist} — ${fresh.title}：日期或版本待核对，保留采集证据但未合并`);
        if (same.length <= 1) (receipt.conflicts ??= []).push(structuredClone(fresh));
        continue;
      }

      if (old) {
        const oldWasEditorial = isEditorialOnlyAlbum(old);
        const freshIsEditorial = isEditorialOnlyAlbum(fresh);
        const freshSources = new Set(fresh.sources.map((o) => o.source));
        const mergedObs = fresh.sources.map((f) => mergeObservation(old.sources.find((o) => o.source === f.source), f));
        old.sources = old.sources.filter((o) => !freshSources.has(o.source)).concat(mergedObs);

        if ((!old.releaseDate || (oldWasEditorial && !freshIsEditorial)) && fresh.releaseDate) {
          old.releaseDate = fresh.releaseDate;
        }
        if (old.format === 'Unknown') old.format = fresh.format;
        old.coverUrl ||= fresh.coverUrl;
        old.genres = normalizeGenres([...old.genres, ...fresh.genres], old.artist, old.title);
        if (fresh.descriptors?.length) old.descriptors = [...new Set([...(old.descriptors ?? []), ...fresh.descriptors])];
        mergeEnrichmentTags(old, fresh);
        if (fresh.capturedLinks) old.capturedLinks = { ...old.capturedLinks, ...fresh.capturedLinks };
        receipt.updated++;
      } else {
        const created = structuredClone(fresh);
        created.sources = created.sources.map((f) => mergeObservation(undefined, f));
        albums.push(created);
        receipt.added++;
      }
    }

    const today = todayInTimezone(settings.schedule.timezone, new Date(input.observedAt));
    for (const a of albums) a.decision = decide(a, settings, today);
    store.saveAlbumsPreservingUserState(albums, startSnapshot, { startUserStateSeq });
    store.saveCapture(receipt);
    store.setValue('latest-preview', '');
    return receipt;
  });
}

export function mergeCaptureConflict(store: Store, captureId: string, observationUrl: string): CaptureReceipt {
  return store.transaction(() => {
    const receipt = store.getCapture(captureId);
    const item = receipt?.conflicts?.find((c) => c.sources[0]?.url === observationUrl);
    if (!receipt || !item) throw new Error('待合并记录不存在');
    const { albums, userStateSeq: startUserStateSeq } = store.snapshotAlbums();
    const startSnapshot = structuredClone(albums);
    const settings = store.settings();
    let same = albums.filter(
      (a) => normalizeIdentity(a.artist) === normalizeIdentity(item.artist) && normalizeIdentity(a.title) === normalizeIdentity(item.title)
    );
    if (!same.length) {
      const collab = albums.filter((a) => isCollaborativeSameRelease(a, item));
      if (collab.length === 1) same = collab;
    }
    const old = same[0];
    if (old) {
      mergeAlbumRecords(old, item);
      old.rationale = '已人工确认版本并合并跨站评分证据';
      receipt.updated++;
    } else {
      const created = structuredClone(item);
      created.sources = created.sources.map((f) => mergeObservation(undefined, f));
      albums.push(created);
      receipt.added++;
    }
    receipt.conflicts = (receipt.conflicts ?? []).filter((c) => c.sources[0]?.url !== observationUrl);
    const today = todayInTimezone(settings.schedule.timezone);
    for (const a of albums) a.decision = decide(a, settings, today);
    store.saveAlbumsPreservingUserState(albums, startSnapshot, { startUserStateSeq });
    store.updateCapture(receipt);
    store.setValue('latest-preview', '');
    return receipt;
  });
}
