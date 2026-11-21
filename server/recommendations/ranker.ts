import { randomUUID } from 'node:crypto';
import { formatSourceScore } from '../../shared/format.js';
import type { RecommendationItem, RecommendationSet } from '../../shared/personal.js';
import type { Album, SourceName } from '../../shared/types.js';
import type { Store } from '../store.js';
import { decide, isObservationFresh, isSourceEnabled, todayInTimezone } from '../policy.js';
import { normalizeIdentity } from '../sources/parsers.js';
import { computeTasteData, scoreAlbumTaste, splitArtistNorms, type ComputedTasteData } from '../personal/profile.js';

const sourceLabels: Record<string, string> = {
  aoty: 'AOTY',
  rym: 'RYM',
  pitchfork: 'Pitchfork',
  bandcamp_daily: 'Bandcamp Daily',
  stereogum: 'Stereogum',
  the_quietus: 'The Quietus',
  sputnikmusic: 'Sputnik',
  anydecentmusic: 'AnyDecentMusic',
  douban: '豆瓣音乐'
};

export function formatQualifyingSources(album: Album, sources: SourceName[]): string {
  return sources
    .map((name) => {
      const label = sourceLabels[name] ?? name.toUpperCase();
      const o = album.sources.find((s) => s.source === name && s.status === 'ok');
      if (!o || o.score === null) return o?.editorialPick ? `${label} 推荐` : label;
      return `${label} ${formatSourceScore(o.score, o.scale)}${o.bestNewMusic ? ' BNM' : ''}`;
    })
    .join(' · ');
}

export interface ScoredCandidate {
  album: Album;
  qualifyingSources: SourceName[];
  artistAffinity: number;
  genreOverlap: number;
  descriptorAffinity: number;
  referenceBoost: number;
  negativePenalty: number;
  exposurePenalty: number;
  sourceTrustMultiplier: number;
  preferenceScore: number;
  matchedArtists: string[];
  matchedGenres: string[];
  matchedDescriptors: string[];
  penalizedFeatures: string[];
  isSaved: boolean;
}

export function readUnclickedImpressionCounts(store: Store, nowMs: number): Map<string, number> {
  const cutoff = new Date(nowMs - 14 * 86_400_000).toISOString();
  const recentSetIds = (
    store.database
      .prepare('SELECT id FROM recommendation_sets ORDER BY created_at DESC LIMIT 8')
      .all() as { id: string }[]
  ).map((r) => r.id);

  if (!recentSetIds.length) return new Map();

  const placeholders = recentSetIds.map(() => '?').join(',');
  const rows = store.database
    .prepare(
      `SELECT album_id, COUNT(*) AS cnt
       FROM recommendation_impressions
       WHERE shown_at >= ? AND recommendation_set_id IN (${placeholders})
       GROUP BY album_id`
    )
    .all(cutoff, ...recentSetIds) as { album_id: string; cnt: number }[];

  const map = new Map<string, number>();
  for (const r of rows) map.set(r.album_id, r.cnt);
  return map;
}

export function scoreEligibleCandidates(
  store: Store,
  taste: ComputedTasteData,
  now = new Date()
): ScoredCandidate[] {
  const nowMs = now.getTime();
  const { artistScoreMap, genreScoreMap, descriptorScoreMap, candidateStates, learning } = taste;
  const settings = store.settings();
  const today = todayInTimezone(settings.schedule.timezone, now);
  const albums = store.albums();
  const impressionCounts = readUnclickedImpressionCounts(store, nowMs);
  const weights = learning.weights;

  const eligible: ScoredCandidate[] = [];
  for (const album of albums) {
    if (album.excluded) continue;
    const decision = decide(album, settings, today);
    if (decision.status !== 'selected') continue;
    const freshOk = album.sources.some(
      (s) => isSourceEnabled(settings, s.source) && s.status === 'ok' && isObservationFresh(s, nowMs)
    );
    if (!freshOk) continue;

    // Exclude already-listened, liked, skipped or disliked albums from weekly recommendations
    const state =
      candidateStates.get(album.id) ??
      candidateStates.get(`${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`);
    if (state) {
      if (state.reaction === 'liked' || state.reaction === 'disliked') continue;
      if (state.queueState === 'listened' || state.queueState === 'skipped') continue;
    } else if (album.listeningStatus && ['liked', 'listened', 'skipped', 'disliked'].includes(album.listeningStatus)) {
      continue;
    }

    const match = scoreAlbumTaste(album, artistScoreMap, genreScoreMap, descriptorScoreMap, weights);
    const isSaved = state ? state.queueState === 'saved' : album.listeningStatus === 'saved';
    const hasBnm = album.sources.some((s) => s.status === 'ok' && s.bestNewMusic);
    const baseRef = (isSaved ? 8 : 0) + (hasBnm ? 4 : 0) + (decision.qualifyingSources.length >= 3 ? 3 : 0);
    const referenceBoost = Math.min(15, Math.round(baseRef * weights.wQuality));

    const shownCount = isSaved ? 0 : (impressionCounts.get(album.id) ?? 0);
    const exposurePenalty = Math.min(20, shownCount * 6);

    const positiveRaw = match.artistAffinity + match.genreOverlap + match.descriptorAffinity + referenceBoost;
    const adjustedPositive = Math.round(positiveRaw * match.sourceTrustMultiplier);
    const preferenceScore = adjustedPositive - match.negativePenalty - exposurePenalty;

    eligible.push({
      album,
      qualifyingSources: decision.qualifyingSources,
      artistAffinity: match.artistAffinity,
      genreOverlap: match.genreOverlap,
      descriptorAffinity: match.descriptorAffinity,
      referenceBoost,
      negativePenalty: match.negativePenalty,
      exposurePenalty,
      sourceTrustMultiplier: match.sourceTrustMultiplier,
      preferenceScore,
      matchedArtists: match.matchedArtists.slice(0, 3),
      matchedGenres: match.matchedGenres.slice(0, 4),
      matchedDescriptors: match.matchedDescriptors.slice(0, 3),
      penalizedFeatures: match.penalizedFeatures.slice(0, 4),
      isSaved
    });
  }
  return eligible;
}

export function recordRecommendationImpressions(store: Store, set: RecommendationSet): void {
  if (!set.items.length) return;
  const insert = store.database.prepare(`
    INSERT INTO recommendation_impressions(
      id, recommendation_set_id, album_id, slot_type, rank,
      artist_score, genre_score, descriptor_score, quality_score, negative_penalty,
      sources_json, shown_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  store.transaction(() => {
    for (const item of set.items) {
      const okSources = item.album.sources.filter((s) => s.status === 'ok').map((s) => s.source);
      insert.run(
        randomUUID(),
        set.id,
        item.album.id,
        item.slotType,
        item.rank,
        item.breakdown.artistAffinity,
        item.breakdown.genreOverlap,
        item.breakdown.descriptorAffinity ?? 0,
        item.breakdown.referenceBoost,
        item.breakdown.negativePenalty ?? 0,
        JSON.stringify(okSources),
        set.createdAt
      );
    }
  });
}

export function resolveSlotDistribution(
  learning: ComputedTasteData['learning'],
  options: { preferenceSlots?: number; explorationSlots?: number }
): { prefLimit: number; exploreLimit: number } {
  if (options.preferenceSlots !== undefined || options.explorationSlots !== undefined) {
    return {
      prefLimit: Math.max(1, Math.min(20, options.preferenceSlots ?? 7)),
      exploreLimit: Math.max(0, Math.min(10, options.explorationSlots ?? 3))
    };
  }
  if (learning.activeAdaptiveWeights) {
    const exploreLimit = Math.max(1, Math.min(4, Math.round(10 * learning.weights.explorationRatio)));
    return { prefLimit: 10 - exploreLimit, exploreLimit };
  }
  return { prefLimit: 7, exploreLimit: 3 };
}

export function listRecommendationSets(store: Store, limit = 12): RecommendationSet[] {
  const rows = store.database
    .prepare('SELECT payload_json FROM recommendation_sets ORDER BY created_at DESC LIMIT ?')
    .all(limit) as { payload_json: string }[];
  return rows.map((r) => JSON.parse(r.payload_json) as RecommendationSet);
}

export function generateRecommendations(
  store: Store,
  options: { preferenceSlots?: number; explorationSlots?: number; now?: Date } = {}
): RecommendationSet {
  const now = options.now ?? new Date();
  const taste = computeTasteData(store, now);
  const { profile, learning } = taste;
  const { prefLimit, exploreLimit } = resolveSlotDistribution(learning, options);
  const eligible = scoreEligibleCandidates(store, taste, now);

  const notes: string[] = [];
  const chosen: RecommendationItem[] = [];
  const usedIds = new Set<string>();
  const usedArtists = new Set<string>();
  const usedGenres = new Set<string>();

  const primaryArtistKey = (album: Album) => splitArtistNorms(album.artist)[0] ?? normalizeIdentity(album.artist);

  // Preference slots: keep heavily penalized candidates out of preference slots
  const prefPool = eligible.filter((c) => c.negativePenalty < 25);
  const prefSorted = [...prefPool].sort((a, b) => {
    if (!profile.coldStart && b.preferenceScore !== a.preferenceScore) return b.preferenceScore - a.preferenceScore;
    if (b.qualifyingSources.length !== a.qualifyingSources.length) return b.qualifyingSources.length - a.qualifyingSources.length;
    if (b.referenceBoost !== a.referenceBoost) return b.referenceBoost - a.referenceBoost;
    return a.album.id.localeCompare(b.album.id);
  });

  for (const c of prefSorted) {
    if (chosen.length >= prefLimit) break;
    const pk = primaryArtistKey(c.album);
    if (usedArtists.has(pk)) continue;
    usedIds.add(c.album.id);
    usedArtists.add(pk);
    for (const g of c.album.genres) usedGenres.add(normalizeIdentity(g));

    const matchIndex = profile.coldStart
      ? Math.min(60, 35 + c.referenceBoost * 2)
      : Math.max(1, Math.min(100, Math.round(c.preferenceScore + (c.album.genres.length > 0 ? 5 : 0))));
    const confidence: RecommendationItem['confidence'] =
      profile.coldStart ||
      (!c.album.genres.length && c.artistAffinity === 0) ||
      (c.artistAffinity === 0 && c.genreOverlap === 0 && c.descriptorAffinity === 0 && !c.isSaved)
        ? 'low'
        : c.artistAffinity >= 12 || (c.artistAffinity + c.genreOverlap + c.descriptorAffinity >= 28 && c.album.genres.length > 0)
          ? 'high'
          : 'medium';

    const reasons: string[] = [];
    if (!profile.coldStart) {
      if (c.matchedArtists.length) reasons.push(`常听 ${c.matchedArtists.join('、')}`);
      if (c.matchedGenres.length) reasons.push(`契合你偏爱的 ${c.matchedGenres.slice(0, 3).join(' / ')}`);
      if (c.matchedDescriptors.length) reasons.push(`贴近你喜欢的 ${c.matchedDescriptors.slice(0, 2).join(' / ')} 听感`);
      if (c.isSaved) reasons.push('已在你的「想听」清单中');
    }
    const scoreLine = formatQualifyingSources(c.album, c.qualifyingSources);
    if (scoreLine) reasons.push(scoreLine);

    chosen.push({
      rank: chosen.length + 1,
      album: c.album,
      slotType: 'preference',
      matchIndex,
      confidence,
      qualifyingSources: c.qualifyingSources,
      reasons,
      breakdown: {
        artistAffinity: c.artistAffinity,
        genreOverlap: c.genreOverlap,
        descriptorAffinity: c.descriptorAffinity,
        referenceBoost: c.referenceBoost,
        explorationBonus: 0,
        negativePenalty: c.negativePenalty,
        exposurePenalty: c.exposurePenalty,
        sourceTrustMultiplier: c.sourceTrustMultiplier,
        totalScore: c.preferenceScore,
        matchedArtists: c.matchedArtists,
        matchedGenres: c.matchedGenres,
        matchedDescriptors: c.matchedDescriptors,
        penalizedFeatures: c.penalizedFeatures
      }
    });
  }

  // Exploration slots: remaining qualified albums offering novel genres / discoveries without strong negative clash
  const remaining = eligible.filter(
    (c) => !usedIds.has(c.album.id) && !usedArtists.has(primaryArtistKey(c.album)) && c.negativePenalty < 35
  );
  const exploreScored = remaining
    .map((c) => {
      const novelGenres = c.album.genres.filter((g) => {
        const gn = normalizeIdentity(g);
        return gn && !usedGenres.has(gn);
      });
      const explorationBonus = Math.min(
        30,
        (novelGenres.length ? 14 : 4) +
          (c.qualifyingSources.length >= 2 ? 6 : 0) +
          (c.album.sources.some((s) => s.bestNewMusic) ? 5 : 0)
      );
      const exploreNet = explorationBonus + c.referenceBoost - Math.round(c.negativePenalty * 0.6) - c.exposurePenalty;
      return { candidate: c, novelGenres, explorationBonus, exploreNet };
    })
    .sort(
      (a, b) =>
        b.exploreNet - a.exploreNet ||
        b.explorationBonus - a.explorationBonus ||
        b.candidate.referenceBoost - a.candidate.referenceBoost ||
        a.candidate.album.id.localeCompare(b.candidate.album.id)
    );

  let exploreAdded = 0;
  for (const e of exploreScored) {
    if (exploreAdded >= exploreLimit || chosen.length >= prefLimit + exploreLimit) break;
    const c = e.candidate;
    const pk = primaryArtistKey(c.album);
    if (usedArtists.has(pk)) continue;
    usedIds.add(c.album.id);
    usedArtists.add(pk);
    exploreAdded++;

    const confidence: RecommendationItem['confidence'] =
      profile.coldStart || !c.album.genres.length ? 'low' : 'medium';
    const matchIndex = Math.max(
      15,
      Math.min(85, e.explorationBonus + Math.round(c.genreOverlap * 0.4) + c.referenceBoost + 20 - Math.round(c.negativePenalty * 0.5))
    );
    const reasons: string[] = [
      e.novelGenres.length ? `拓展尝试 ${e.novelGenres.slice(0, 3).join(' / ')}` : '跨站高口碑新锐之选'
    ];
    const scoreLine = formatQualifyingSources(c.album, c.qualifyingSources);
    if (scoreLine) reasons.push(scoreLine);

    chosen.push({
      rank: chosen.length + 1,
      album: c.album,
      slotType: 'exploration',
      matchIndex,
      confidence,
      qualifyingSources: c.qualifyingSources,
      reasons,
      breakdown: {
        artistAffinity: c.artistAffinity,
        genreOverlap: c.genreOverlap,
        descriptorAffinity: c.descriptorAffinity,
        referenceBoost: c.referenceBoost,
        explorationBonus: e.explorationBonus,
        negativePenalty: c.negativePenalty,
        exposurePenalty: c.exposurePenalty,
        sourceTrustMultiplier: c.sourceTrustMultiplier,
        totalScore: e.exploreNet,
        matchedArtists: c.matchedArtists,
        matchedGenres: c.matchedGenres,
        matchedDescriptors: c.matchedDescriptors,
        penalizedFeatures: c.penalizedFeatures
      }
    });
  }

  const set: RecommendationSet = {
    id: randomUUID(),
    createdAt: now.toISOString(),
    profileRevision: profile.revision,
    coldStart: profile.coldStart,
    preferenceSlots: prefLimit,
    explorationSlots: exploreLimit,
    eligibleCount: eligible.length,
    coverage: profile.coverage,
    notes,
    items: chosen
  };

  store.database
    .prepare('INSERT INTO recommendation_sets(id, created_at, profile_revision, payload_json) VALUES (?, ?, ?, ?)')
    .run(set.id, set.createdAt, set.profileRevision, JSON.stringify(set));
  recordRecommendationImpressions(store, set);

  return set;
}
