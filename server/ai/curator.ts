import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getEffectiveAlbumDescriptors } from '../../shared/review-evidence.js';
import type { RecommendationItem, RecommendationSet, TastePersona } from '../../shared/personal.js';
import type { Album } from '../../shared/types.js';
import type { Store } from '../store.js';
import { countIndependentClusters } from '../policy.js';
import { normalizeIdentity } from '../sources/parsers.js';
import { computeTasteData, splitArtistNorms, type ComputedTasteData } from '../personal/profile.js';
import {
  compareScoredCandidates,
  formatQualifyingSources,
  generateRecommendations,
  getIsoWeekKey,
  getIsoWeekStart,
  listRecommendationSets,
  rankRecommendations,
  rankWithDeliveryPriority,
  readPriorWeekDeliveredAlbumIds,
  recordRecommendationImpressions,
  resolveSlotDistribution,
  scoreEligibleCandidates,
  type RecommendationOptions,
  type ScoredCandidate
} from '../recommendations/ranker.js';
import { getAiApiKey, getAiSettings, type LlmClient } from './client.js';
import { readAiReviewsMap } from './reviews.js';

const personaResponseSchema = z.object({
  summary: z.string().trim().min(10).max(500),
  sonicSignatures: z.array(z.string().trim().min(1).max(60)).min(1).max(8),
  preferredGenres: z.array(z.string().trim().min(1).max(60)).min(1).max(10),
  avoidances: z.array(z.string().trim().min(1).max(60)).max(8),
  explorationAngles: z.array(z.string().trim().min(1).max(80)).min(1).max(6)
});

const curatorResponseSchema = z.object({
  items: z.array(
    z.object({
      albumId: z.string().min(1),
      slotType: z.enum(['preference', 'exploration', 'hold']),
      matchIndex: z.number().finite().min(0).max(100),
      confidence: z.enum(['high', 'medium', 'low']),
      reasons: z.array(z.string().trim().min(3).max(180)).min(1).max(3)
    })
  )
});

export function readLatestPersona(store: Store, profileRevision?: string): TastePersona | null {
  const row = (profileRevision === undefined
    ? store.database.prepare('SELECT payload_json FROM ai_taste_personas ORDER BY generated_at DESC LIMIT 1').get()
    : store.database.prepare('SELECT payload_json FROM ai_taste_personas WHERE profile_revision = ?').get(profileRevision)
  ) as { payload_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as TastePersona;
  } catch {
    return null;
  }
}

function collectDescriptors(album: Album): string[] {
  return getEffectiveAlbumDescriptors(album).slice(0, 10);
}

export async function getOrCreateTastePersona(
  store: Store,
  taste: ComputedTasteData,
  client: LlmClient
): Promise<TastePersona> {
  const existing = readLatestPersona(store, taste.profile.revision);
  if (existing) return existing;

  const settings = getAiSettings(store);
  const albums = store.albums();
  const reviewsMap = readAiReviewsMap(store);

  const likedAlbums = albums.filter((a) => {
    const st = taste.candidateStates.get(a.id);
    return st?.reaction === 'liked' || a.listeningStatus === 'liked';
  });
  const dislikedOrSkipped = albums.filter((a) => {
    const st = taste.candidateStates.get(a.id);
    return (
      st?.reaction === 'disliked' ||
      st?.queueState === 'skipped' ||
      a.listeningStatus === 'disliked' ||
      a.listeningStatus === 'skipped'
    );
  });

  const evidence = {
    topArtistsLongTerm: taste.profile.topArtistsLongTerm.slice(0, 25).map((a) => ({
      name: a.name,
      score: a.score,
      listenCount: a.listenCount
    })),
    topArtistsRecent: taste.profile.topArtistsRecent.slice(0, 15).map((a) => ({
      name: a.name,
      score: a.score,
      recentListenCount: a.recentListenCount
    })),
    topGenres: taste.profile.topGenres.slice(0, 20).map((g) => ({ name: g.name, score: g.score })),
    topDescriptors: (taste.profile.topDescriptors ?? []).slice(0, 15).map((d) => ({ name: d.name, score: d.score })),
    avoidedGenres: (taste.profile.avoidedGenres ?? []).slice(0, 12).map((g) => ({ name: g.name, penalty: Math.abs(g.score) })),
    avoidedDescriptors: (taste.profile.avoidedDescriptors ?? []).slice(0, 12).map((d) => ({ name: d.name, penalty: Math.abs(d.score) })),
    avoidedArtists: (taste.profile.avoidedArtists ?? []).slice(0, 10).map((a) => ({ name: a.name, penalty: Math.abs(a.score) })),
    sourceTrust: taste.learning.weights.sourceTrust,
    likedAlbums: likedAlbums.slice(0, 12).map((a) => ({
      artist: a.artist,
      title: a.title,
      genres: a.genres,
      descriptors: collectDescriptors(a),
      shortReview: reviewsMap.get(a.id)?.shortReview ?? null
    })),
    dislikedOrSkippedAlbums: dislikedOrSkipped.slice(0, 12).map((a) => {
      const st = taste.candidateStates.get(a.id);
      return {
        artist: a.artist,
        title: a.title,
        genres: a.genres,
        descriptors: collectDescriptors(a),
        reasonTags: st?.reasonTags ?? []
      };
    })
  };

  const system = [
    '你是一位深谙全球独立音乐、流派谱系与制作美学的私人音乐品味顾问。',
    '请根据用户的历史收听艺人、收藏和站内正负反馈（含不合口味原因与避雷流派/声音描述词），结合你自身的音乐百科知识，提炼出用户的听觉审美画像，输出严格 JSON：',
    '- summary: 60–140 字中文画像总结，描述核心听觉偏爱、声音质感偏好、排斥雷区与涉猎宽度。',
    '- sonicSignatures: 3–6 个核心声音/氛围特征词（中文或英文标准术语，如「合成器氛围」「细腻器乐编曲」「低保真吉他」）。',
    '- preferredGenres: 3–8 个核心偏爱流派标签。',
    '- avoidances: 0–6 个明确排斥或不建议强塞入偏好位的方向（优先体现用户真实负面反馈出的流派/声音特征）。',
    '- explorationAngles: 2–4 个有审美延展价值、适合推荐到「探索位」的新鲜方向。'
  ].join('\n');

  const parsed = await client.completeJson({
    settings,
    apiKey: getAiApiKey(store),
    system,
    user: JSON.stringify(evidence),
    schema: personaResponseSchema
  });

  const persona: TastePersona = {
    profileRevision: taste.profile.revision,
    summary: parsed.summary,
    sonicSignatures: parsed.sonicSignatures,
    preferredGenres: parsed.preferredGenres,
    avoidances: parsed.avoidances,
    explorationAngles: parsed.explorationAngles,
    model: settings.model,
    generatedAt: new Date().toISOString()
  };

  store.database
    .prepare(
      `INSERT INTO ai_taste_personas(profile_revision, payload_json, model, generated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_revision) DO UPDATE SET
         payload_json = excluded.payload_json,
         model = excluded.model,
         generated_at = excluded.generated_at`
    )
    .run(persona.profileRevision, JSON.stringify(persona), persona.model, persona.generatedAt);

  return persona;
}

function selectAiCandidateWindow(eligible: ScoredCandidate[]): ScoredCandidate[] {
  const byPref = [...eligible].sort(compareScoredCandidates);
  if (byPref.length <= 26) return byPref;

  const topPref = byPref.filter((c) => c.negativePenalty < 25).slice(0, 18);
  const pickedIds = new Set(topPref.map((c) => c.album.id));
  const explorePool = byPref
    .filter((c) => !pickedIds.has(c.album.id) && c.negativePenalty < 35)
    .sort((a, b) => {
      const scoreA = countIndependentClusters(a.qualifyingSources) * 6 + a.qualityScore - a.negativePenalty;
      const scoreB = countIndependentClusters(b.qualifyingSources) * 6 + b.qualityScore - b.negativePenalty;
      return scoreB - scoreA || b.fitScore - a.fitScore;
    })
    .slice(0, 8);

  return [...topPref, ...explorePool];
}

/**
 * Generates personalized recommendations using the configured Ollama / Gemini / OpenAI-compatible Curator Agent
 * when enabled and past cold start, falling back transparently to the adaptive heuristic ranker on error or cold start.
 */
export async function generateRecommendationsSmart(
  store: Store,
  options: RecommendationOptions,
  client: LlmClient
): Promise<RecommendationSet> {
  const aiSettings = getAiSettings(store);
  const now = options.now ?? new Date();
  const taste = computeTasteData(store, now);

  if (!aiSettings.enabled || taste.profile.coldStart) {
    return generateRecommendations(store, { ...options, now });
  }

  const { prefLimit, exploreLimit } = resolveSlotDistribution(taste.learning, options);
  const eligible = scoreEligibleCandidates(store, taste, now);

  if (!eligible.length) {
    return generateRecommendations(store, { ...options, now });
  }

  try {
    const persona = await getOrCreateTastePersona(store, taste, client);
    const reviewsMap = readAiReviewsMap(store);
    const undelivered = eligible.filter(({ album }) => !options.deprioritizedIds?.has(album.id));
    const candidateWindow = selectAiCandidateWindow(undelivered.length ? undelivered : eligible);

    const candidatePackets = candidateWindow.map((c) => {
      const review = reviewsMap.get(c.album.id);
      const descriptors = collectDescriptors(c.album);
      const editorialSummary = c.album.sources.find((s) => s.editorialSummary)?.editorialSummary;
      return {
        albumId: c.album.id,
        artist: c.album.artist,
        title: c.album.title,
        genres: c.album.genres,
        descriptors,
        scores: formatQualifyingSources(c.album, c.qualifyingSources),
        fitScore: c.fitScore,
        adaptiveScore: c.preferenceScore,
        negativePenalty: c.negativePenalty,
        matchedArtists: c.matchedArtists,
        matchedGenres: c.matchedGenres,
        matchedDescriptors: c.matchedDescriptors,
        penalizedFeatures: c.penalizedFeatures,
        summary: review?.shortReview || editorialSummary || null
      };
    });

    const system = [
      '你是一位私人唱片策展 Agent，任务是从「已通过公开口碑门槛的候选专辑池」中，结合用户的听觉审美画像（TastePersona）与算法反馈信号挑选最值得听的本周推荐。',
      `请最多选出 ${prefLimit} 张 preference（审美高度契合）和最多 ${exploreLimit} 张 exploration（跨出舒适区但质感可共鸣的探索发现）。`,
      '核心原则：',
      '1. 宁缺毋滥与严格避雷：若候选专辑流派/听感与用户画像或 avoidedGenres/avoidedDescriptors 明显背道而驰，或 negativePenalty >= 20，请标记为 hold，绝不硬塞进 preference！',
      '2. 参考算法契合度（fitScore）：优先挑选最可能合用户口味的新候选；matchIndex（0–100 整数）代表综合契合度，请让最喜欢、最契合的专辑分值最高并排在前面。',
      '3. 只能使用候选列表中真实存在的 albumId，严禁编造专辑。',
      '4. 同一主艺人最多出现一次。',
      '5. 输出严格 JSON：{ "items": [ { "albumId": "...", "slotType": "preference" | "exploration" | "hold", "matchIndex": 0-100整数, "confidence": "high" | "medium" | "low", "reasons": ["结合用户过往具体艺人、审美画像或声音质感解释为什么适合听这张"] } ] }。'
    ].join('\n');

    const aiDecision = await client.completeJson({
      settings: aiSettings,
      apiKey: getAiApiKey(store),
      system,
      user: JSON.stringify({
        persona,
        avoidedGenres: (taste.profile.avoidedGenres ?? []).map((g) => g.name),
        avoidedDescriptors: (taste.profile.avoidedDescriptors ?? []).map((d) => d.name),
        limits: { preferenceSlots: prefLimit, explorationSlots: exploreLimit },
        candidates: candidatePackets
      }),
      schema: curatorResponseSchema
    });

    const byId = new Map(candidateWindow.map((c) => [c.album.id, c]));
    // Feedback and avoidance settings may have changed while awaiting the model.
    const latestTaste = computeTasteData(store, now);
    const latestEligible = scoreEligibleCandidates(store, latestTaste, now);
    const latestEligibleIds = new Set(latestEligible.map(({ album }) => album.id));
    const primaryArtistKey = (album: Album) => splitArtistNorms(album.artist)[0] ?? normalizeIdentity(album.artist);
    const usedIds = new Set<string>();
    const usedArtists = new Set<string>();
    const prefItems: RecommendationItem[] = [];
    const exploreItems: RecommendationItem[] = [];

    for (const dec of aiDecision.items) {
      if (dec.slotType === 'hold') continue;
      const cand = byId.get(dec.albumId);
      if (!cand || !latestEligibleIds.has(dec.albumId)) continue;
      // Hard post-LLM guardrail: never force heavily penalized albums into preference slots.
      if (dec.slotType === 'preference' && cand.negativePenalty >= 25) continue;
      if (cand.negativePenalty >= 35) continue;

      const pk = primaryArtistKey(cand.album);
      if (usedIds.has(cand.album.id) || usedArtists.has(pk)) continue;
      if (dec.slotType === 'preference' && prefItems.length >= prefLimit) continue;
      if (dec.slotType === 'exploration' && exploreItems.length >= exploreLimit) continue;

      usedIds.add(cand.album.id);
      usedArtists.add(pk);

      const calibratedMatch = Math.max(
        1,
        Math.min(
          99,
          Math.round(dec.matchIndex * 0.65 + cand.fitScore * 0.35 - Math.round(cand.negativePenalty * 0.35))
        )
      );

      const item: RecommendationItem = {
        rank: 0,
        album: cand.album,
        slotType: dec.slotType,
        matchIndex: calibratedMatch,
        confidence: dec.confidence,
        qualifyingSources: cand.qualifyingSources,
        reasons: [...dec.reasons],
        breakdown: {
          artistAffinity: cand.artistAffinity,
          genreOverlap: cand.genreOverlap,
          descriptorAffinity: cand.descriptorAffinity,
          qualityScore: cand.qualityScore,
          referenceBoost: cand.referenceBoost,
          explorationBonus: dec.slotType === 'exploration' ? Math.max(0, Math.round(calibratedMatch * 0.25)) : 0,
          negativePenalty: cand.negativePenalty,
          exposurePenalty: cand.exposurePenalty,
          sourceTrustMultiplier: cand.sourceTrustMultiplier,
          totalScore: calibratedMatch,
          matchedArtists: cand.matchedArtists,
          matchedGenres: cand.matchedGenres,
          matchedDescriptors: cand.matchedDescriptors,
          penalizedFeatures: cand.penalizedFeatures
        }
      };
      if (dec.slotType === 'preference') prefItems.push(item);
      else exploreItems.push(item);
    }

    const byMatchDesc = (a: RecommendationItem, b: RecommendationItem) =>
      b.matchIndex - a.matchIndex ||
      (b.breakdown.qualityScore ?? 0) - (a.breakdown.qualityScore ?? 0) ||
      countIndependentClusters(b.qualifyingSources) - countIndependentClusters(a.qualifyingSources) ||
      a.album.id.localeCompare(b.album.id);
    prefItems.sort(byMatchDesc);
    exploreItems.sort(byMatchDesc);

    let chosen = [...prefItems, ...exploreItems].map((item, idx) => ({ ...item, rank: idx + 1 }));
    if (undelivered.length && undelivered.length < eligible.length && chosen.length < prefLimit + exploreLimit) {
      const freshCapacity = rankRecommendations(store, taste, now, options, {
        eligible: undelivered, retained: [], fillVacancies: false
      }).items.length;
      if (freshCapacity < prefLimit + exploreLimit) {
        chosen = rankWithDeliveryPriority(store, latestTaste, now, options, latestEligible, chosen).items;
      }
    }
    const notes: string[] = [];

    const set: RecommendationSet = {
      id: randomUUID(),
      createdAt: now.toISOString(),
      profileRevision: taste.profile.revision,
      coldStart: taste.profile.coldStart,
      preferenceSlots: prefLimit,
      explorationSlots: exploreLimit,
      eligibleCount: eligible.length,
      coverage: taste.profile.coverage,
      notes,
      items: chosen,
      engine: 'ai',
      model: aiSettings.model,
      persona
    };

    store.database
      .prepare('INSERT INTO recommendation_sets(id, created_at, profile_revision, payload_json) VALUES (?, ?, ?, ?)')
      .run(set.id, set.createdAt, set.profileRevision, JSON.stringify(set));
    recordRecommendationImpressions(store, set);

    return set;
  } catch (err) {
    const fallback = generateRecommendations(store, { ...options, now });
    const reason = err instanceof Error ? err.message : '未知错误';
    const warning = `AI 策展模型暂不可用（${reason}），本次已自动回退为本地规则推荐。`;
    const updatedSet: RecommendationSet = {
      ...fallback,
      engine: 'heuristic',
      notes: [warning, ...fallback.notes]
    };
    store.database
      .prepare('UPDATE recommendation_sets SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify(updatedSet), updatedSet.id);
    return updatedSet;
  }
}

const weeklyGenerations = new WeakMap<Store, Promise<RecommendationSet>>();

export async function maintainWeeklyRecommendations(
  store: Store,
  options: RecommendationOptions & { forceRegenerate?: boolean },
  client: LlmClient
): Promise<RecommendationSet> {
  const now = options.now ?? new Date();
  const pending = weeklyGenerations.get(store);
  if (pending) {
    await pending.catch(() => undefined);
    return maintainWeeklyRecommendations(store, { ...options, now }, client);
  }
  const timezone = store.settings().schedule.timezone;
  const latest = listRecommendationSets(store, 1)[0];
  const sameWeek = latest && getIsoWeekKey(new Date(latest.createdAt), timezone) === getIsoWeekKey(now, timezone);
  if (!latest || !sameWeek || options.forceRegenerate) {
    const deprioritizedIds = readPriorWeekDeliveredAlbumIds(store, getIsoWeekStart(now, timezone));
    const generation = generateRecommendationsSmart(store, { ...options, now, deprioritizedIds }, client);
    weeklyGenerations.set(store, generation);
    try {
      return await generation;
    } finally {
      weeklyGenerations.delete(store);
    }
  }

  const taste = computeTasteData(store, now);
  const refillOptions = {
    ...options,
    preferenceSlots: options.preferenceSlots ?? latest.preferenceSlots,
    explorationSlots: options.explorationSlots ?? latest.explorationSlots
  };
  const { prefLimit, exploreLimit } = resolveSlotDistribution(taste.learning, refillOptions);
  const eligible = scoreEligibleCandidates(store, taste, now);
  const eligibleMap = new Map(eligible.map((candidate) => [candidate.album.id, candidate]));
  const retained = latest.items.filter(({ album }) => eligibleMap.has(album.id));
  const retainedIds = new Set(retained.map(({ album }) => album.id));
  const removedCount = latest.items.length - retained.length;
  const capacity = prefLimit + exploreLimit;
  const hadNoCandidates = latest.items.length === 0 && latest.eligibleCount === 0;
  const refillCount = hadNoCandidates ? capacity : removedCount;
  const maxItems = Math.min(capacity, retained.length + refillCount);
  let items = retained;
  if (retained.length < maxItems && eligible.length > retained.length) {
    const deprioritizedIds = readPriorWeekDeliveredAlbumIds(store, new Date(now.getTime() + 1).toISOString());
    const ranked = rankWithDeliveryPriority(
      store, taste, now, { ...refillOptions, deprioritizedIds }, eligible, retained, true
    );
    items = ranked.items.slice(0, maxItems);
  }
  const updated = {
    ...latest,
    profileRevision: taste.profile.revision,
    eligibleCount: eligible.length,
    items: items.map((item, index) => ({
      ...item,
      rank: index + 1,
      breakdown: { ...item.breakdown, exposurePenalty: 0 }
    }))
  };
  store.database
    .prepare('UPDATE recommendation_sets SET payload_json = ?, profile_revision = ? WHERE id = ?')
    .run(JSON.stringify(updated), updated.profileRevision, updated.id);
  const addedItems = updated.items.filter((i) => !retainedIds.has(i.album.id));
  if (addedItems.length > 0) {
    recordRecommendationImpressions(store, {
      ...updated,
      createdAt: now.toISOString(),
      items: addedItems
    });
  }
  return updated;
}
