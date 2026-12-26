import { getEffectiveAlbumDescriptors } from './review-evidence.js';
import type { Album, TagEvidenceLevel } from './types.js';

export const TASTE_VOCAB_VERSION = 'v1';
export const TASTE_SCORING_VERSION = 'v2-vocab-3tier';
export const SONIC_EXTRACTOR_VERSION = 'v1';

export const GENRE_BUCKETS = [
  { id: 'rock', labelZh: '摇滚与独立', labelEn: 'Rock', aliases: ['摇滚', '搖滾', 'Rock & Roll'] },
  { id: 'pop', labelZh: '流行与艺术流行', labelEn: 'Pop', aliases: ['流行', '流行音乐', 'K-Pop', 'J-Pop', 'Mandopop', 'C-Pop', '华语流行'] },
  { id: 'electronic', labelZh: '电子与舞曲', labelEn: 'Electronic', aliases: ['电子', '電子', 'Electronica', 'Electronic Music'] },
  { id: 'hiphop', labelZh: '说唱与节奏蓝调', labelEn: 'Hip Hop', aliases: ['说唱', '嘻哈', 'Rap', 'Hip-Hop/Rap'] },
  { id: 'folk', labelZh: '民谣、乡村与唱作', labelEn: 'Folk', aliases: ['民谣', '民謠', 'Folk Music'] },
  { id: 'jazz', labelZh: '爵士与融合', labelEn: 'Jazz', aliases: ['爵士', '爵士乐'] },
  { id: 'metal', labelZh: '金属与重型', labelEn: 'Metal', aliases: ['金属', '金屬', 'Metalcore', 'Deathcore'] },
  { id: 'classical_world', labelZh: '当代古典与跨文化', labelEn: 'Classical & World', aliases: [] }
];

function style(id: string, bucketId: string, labelZh: string, labelEn: string, ...aliases: string[]) {
  return { id, bucketId, labelZh, labelEn, aliases };
}

export const GENRE_STYLES = [
  style('indie_rock', 'rock', '独立摇滚', 'Indie Rock', 'Alternative/Indie Rock', 'Alternative Rock', 'Alt Rock'),
  style('shoegaze', 'rock', '盯鞋', 'Shoegaze', 'Shoegazing', '自赏'),
  style('post_rock', 'rock', '后摇', 'Post-Rock', 'Post-Rock/Experimental'),
  style('punk', 'rock', '朋克', 'Punk Rock', 'Punk', 'Pop Punk', 'Hardcore Punk', '朋克摇滚'),
  style('psychedelic_rock', 'rock', '迷幻摇滚', 'Psychedelic Rock', 'Psych Rock', 'Neo-Psychedelia'),
  style('art_pop', 'pop', '艺术流行', 'Art Pop', 'Chamber Pop', 'Baroque Pop'),
  style('dream_pop', 'pop', '梦幻流行', 'Dream Pop', 'Dream-Pop'),
  style('synth_pop', 'pop', '合成器流行', 'Synth-Pop', 'Electropop', 'Electronic Pop'),
  style('psychedelic_pop', 'pop', '迷幻流行', 'Psychedelic Pop'),
  style('dance_pop', 'pop', '舞曲流行', 'Dance-Pop'),
  style('ambient', 'electronic', '氛围音乐', 'Ambient', 'Dark Ambient', 'Ambient Electronic'),
  style('house', 'electronic', '浩室', 'House', 'Deep House', 'Tech House', 'Garage House'),
  style('techno', 'electronic', '科技舞曲', 'Techno', 'Dub Techno', 'Minimal Techno'),
  style('club_dance', 'electronic', '俱乐部舞曲', 'Club/Dance', 'Dance', 'EDM', 'UK Garage', 'Drum and Bass', 'Drum & Bass'),
  style('idm', 'electronic', '智能舞曲', 'IDM', 'Glitch', 'Intelligent Dance Music', 'Experimental Electronic'),
  style('boom_bap', 'hiphop', '东岸与爵士说唱', 'Boom Bap', 'East Coast Hip Hop', 'Jazz Rap'),
  style('trap', 'hiphop', '陷阱说唱', 'Trap', 'Drill', 'Southern Hip Hop'),
  style('abstract_hiphop', 'hiphop', '抽象说唱', 'Abstract Hip Hop', 'Experimental Hip Hop', 'Alternative Hip Hop', 'Underground Hip Hop'),
  style('rnb_soul', 'hiphop', '节奏蓝调与灵魂', 'R&B/Soul', 'R&B', 'Contemporary R&B', 'Alternative R&B', 'Soul', 'Neo-Soul', 'Rhythm & Blues', '节奏蓝调'),
  style('indie_folk', 'folk', '独立民谣', 'Indie Folk', 'Contemporary Folk', '独立民谣'),
  style('country', 'folk', '乡村与美式根源', 'Country', 'Americana', 'Alt-Country', 'Bluegrass', '乡村音乐'),
  style('singer_songwriter', 'folk', '唱作人', 'Singer/Songwriter', 'Singer-Songwriter', 'Alternative Singer/Songwriter', '唱作'),
  style('traditional_folk', 'folk', '传统民谣', 'Traditional Folk', 'Folk Revival'),
  style('vocal_jazz', 'jazz', '人声爵士', 'Vocal Jazz', 'Jazz Vocals'),
  style('modern_jazz', 'jazz', '现代爵士', 'Modern Jazz', 'Bebop', 'Post-Bop', 'Contemporary Jazz'),
  style('jazz_fusion', 'jazz', '融合爵士', 'Jazz Fusion', 'Fusion', 'Jazz-Funk'),
  style('free_jazz', 'jazz', '自由爵士', 'Free Jazz', 'Avant-Garde Jazz', 'Free Improvisation'),
  style('heavy_metal', 'metal', '传统重金属', 'Heavy Metal', 'Traditional Heavy Metal', 'Power Metal', '重金属'),
  style('black_metal', 'metal', '黑金属', 'Black Metal', 'Atmospheric Black Metal', 'Blackgaze'),
  style('death_metal', 'metal', '死亡金属', 'Death Metal', 'Melodic Death Metal', 'Technical Death Metal'),
  style('doom_metal', 'metal', '厄运金属', 'Doom Metal', 'Sludge Metal', 'Stoner Metal'),
  style('progressive_metal', 'metal', '前卫金属', 'Progressive Metal', 'Post-Metal', 'Avant-Garde Metal', 'Djent'),
  style('thrash_metal', 'metal', '激流金属', 'Thrash Metal', 'Speed Metal'),
  style('contemporary_classical', 'classical_world', '当代古典', 'Contemporary Classical', 'Classical', 'Modern Classical', 'Neoclassical', 'Minimalism', '古典音乐'),
  style('global_traditions', 'classical_world', '世界与传统音乐', 'World Music', 'Regional Music', 'Traditional Music', '世界音乐'),
  style('global_fusion', 'classical_world', '跨文化融合', 'Global Fusion', 'World Fusion', 'Afrobeat', 'Afrobeats', 'MPB', 'Latin', 'Reggae')
];

function pole(id: string, pairId: string, side: 'a' | 'b', labelZh: string, labelEn: string, descriptionZh: string, ...rymAliases: string[]) {
  return { id, pairId, side, labelZh, labelEn, descriptionZh, rymAliases };
}

export const SONIC_POLES = [
  pole('atmospheric', 'texture', 'a', '氛围沉浸', 'Atmospheric', '空间感与氛围突出。', 'dreamy', 'ethereal', 'lush', 'immersive'),
  pole('raw_abrasive', 'texture', 'b', '粗糙失真', 'Raw & Abrasive', '音色粗粝，失真或噪声突出。', 'raw', 'abrasive', 'noisy', 'distorted', 'harsh', 'aggressive'),
  pole('melodic_warm', 'mood', 'a', '旋律温暖', 'Melodic & Warm', '旋律突出，整体听感温暖。', 'melodic', 'warm', 'soothing', 'bittersweet'),
  pole('dark_brooding', 'mood', 'b', '阴郁冷峻', 'Dark & Brooding', '情绪阴暗、压抑或冷峻。', 'dark', 'brooding', 'cold', 'ominous', 'somber', 'melancholic'),
  pole('minimal_sparse', 'density', 'a', '极简私密', 'Minimal & Sparse', '编配留白多，音响亲密。', 'minimalistic', 'minimal', 'sparse', 'intimate', 'stripped-back'),
  pole('dense_maximal', 'density', 'b', '厚重宏大', 'Dense & Maximal', '编配层次密集，动态和规模感突出。', 'dense', 'maximalist', 'epic', 'grandiose', 'wall of sound'),
  pole('acoustic_organic', 'palette', 'a', '原声木质', 'Acoustic & Organic', '原声乐器或自然音色突出。', 'acoustic', 'organic', 'pastoral'),
  pole('synthetic_electronic', 'palette', 'b', '电子合成', 'Synthetic & Electronic', '合成器、采样或电子处理音色突出。', 'synthetic', 'electronic', 'futuristic'),
  pole('groove_rhythmic', 'rhythm', 'a', '强律动舞感', 'Groovy & Rhythmic', '节拍清晰，律动或舞感突出。', 'groovy', 'rhythmic', 'danceable', 'energetic', 'funky'),
  pole('abstract_freeform', 'rhythm', 'b', '自由抽象', 'Abstract & Freeform', '结构自由或节奏打破常规。', 'abstract', 'freeform', 'chaotic', 'improvisation', 'atonal', 'dissonant'),
  pole('vocal_forward', 'focus', 'a', '人声叙事', 'Vocal Forward', '人声表达或歌词叙事居于前景。', 'vocals', 'vocal', 'storytelling', 'lyrical', 'poetic', 'male vocals', 'female vocals'),
  pole('instrumental_textural', 'focus', 'b', '器乐织体', 'Instrumental & Textural', '器乐或层叠音色主导。', 'instrumental', 'textural')
];

interface HardAvoidanceRule {
  id: string;
  labelZh: string;
  descriptionZh: string;
  genreIds?: string[];
  sonicIds?: string[];
  rawTerms?: string[];
}

export const HARD_AVOIDANCE_RULES: HardAvoidanceRule[] = [
  { id: 'extreme_metal', labelZh: '极端金属', descriptionZh: '黑金属、死亡金属与激流金属。', genreIds: ['black_metal', 'death_metal', 'thrash_metal'] },
  { id: 'harsh_noise', labelZh: '粗粝噪声', descriptionZh: '粗糙失真明显或明确标为噪音音乐。', sonicIds: ['raw_abrasive'], rawTerms: ['Noise', 'Harsh Noise'] },
  { id: 'dark_sounds', labelZh: '阴郁冷峻', descriptionZh: '情绪阴暗、压抑或冷峻。', sonicIds: ['dark_brooding'] },
  { id: 'club_music', labelZh: '俱乐部舞曲', descriptionZh: '浩室、科技舞曲与俱乐部舞曲。', genreIds: ['house', 'techno', 'club_dance'] },
  { id: 'freeform_music', labelZh: '自由抽象', descriptionZh: '自由爵士或自由抽象的听感。', genreIds: ['free_jazz'], sonicIds: ['abstract_freeform'] }
];

export function normalizeTasteTerm(raw: string): string {
  return raw.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\s*&\s*|\s+\/\s+/g, ' and ').replace(/[^\p{L}\p{N}]/gu, '');
}

const genreAliases = new Map<string, Set<string>>();
const genreAliasKey = (raw: string) => normalizeTasteTerm(raw.replace(/\s*[/／]\s*/gu, '/'));
const styleById = new Map(GENRE_STYLES.map((entry) => [entry.id, entry]));
function indexGenre(alias: string, ids: string[]) {
  const key = genreAliasKey(alias);
  genreAliases.set(key, new Set([...(genreAliases.get(key) ?? []), ...ids]));
}
for (const entry of [...GENRE_BUCKETS, ...GENRE_STYLES]) {
  for (const alias of [entry.id, entry.labelEn, entry.labelZh, ...entry.aliases]) indexGenre(alias, [entry.id]);
}
indexGenre('Pop/R&B', ['pop', 'rnb_soul']);
indexGenre('Folk/Country', ['folk', 'country']);
indexGenre('Pop/Rock', ['pop', 'rock']);

const sonicAliases = new Map(SONIC_POLES.flatMap((entry) =>
  [entry.id, entry.labelEn, entry.labelZh, ...entry.rymAliases].map((alias) => [normalizeTasteTerm(alias), entry.id] as const)
));

function splitTags(raw: string): string[] {
  return raw.split(/[,;，；]/u).map((tag) => tag.trim()).filter(Boolean);
}

export function isExperimentalGenre(raw: string): boolean {
  return /\bexperimental\b/i.test(raw.normalize('NFKC')) || /实验|實驗/u.test(raw);
}

export function resolveGenreTokens(raw: string): { styleIds: string[]; bucketIds: string[]; experimental: boolean; unknown: boolean } {
  const tags = genreAliases.has(genreAliasKey(raw)) ? [raw.trim()] : splitTags(raw);
  const ids = new Set<string>();
  let unknown = false;
  for (const tag of tags) {
    const matches = genreAliases.get(genreAliasKey(tag));
    if (matches) for (const id of matches) ids.add(id);
    else if (!/^(experimental|实验|實驗)$/iu.test(tag.normalize('NFKC'))) unknown = true;
  }
  const styleIds = [...ids].filter((id) => styleById.has(id));
  const parents = new Set(styleIds.map((id) => styleById.get(id)!.bucketId));
  return {
    styleIds,
    bucketIds: [...ids].filter((id) => !styleById.has(id) && !parents.has(id)),
    experimental: isExperimentalGenre(raw),
    unknown
  };
}

export function resolveSonicPoleIds(raw: string): string[] {
  return [...new Set(splitTags(raw).flatMap((tag) => sonicAliases.get(normalizeTasteTerm(tag)) ?? []))];
}

export type EvidenceTier = 'strong' | 'medium' | 'weak';

export interface VocabEvidence {
  tier: EvidenceTier;
  sources: { source: string; raw: string; tier: EvidenceTier; level?: TagEvidenceLevel }[];
}

export interface AlbumVocabEvidence {
  styles: Map<string, VocabEvidence>;
  buckets: Map<string, VocabEvidence>;
  sonicPoles: Map<string, VocabEvidence>;
  rawGenres: Map<string, VocabEvidence>;
  experimentalGenres: string[];
}

const tierRank: Record<EvidenceTier, number> = { weak: 0, medium: 1, strong: 2 };

function channelTier(source: string, level?: TagEvidenceLevel, enrichment = false): EvidenceTier {
  if (source === 'ai_review_extract' || level === 'media-prior') return 'weak';
  if (level === 'artist') return 'medium';
  if (level === 'album' && (source === 'rym' || source === 'aoty' || (enrichment && source === 'musicbrainz_release_group'))) return 'strong';
  if (['rapreviews', 'angry_metal_guy', 'post_trash'].includes(source)) return 'weak';
  return 'medium';
}

export function resolveAlbumVocabEvidence(album: Album, extraWeakSonicIds: string[] = []): AlbumVocabEvidence {
  const evidence: AlbumVocabEvidence = {
    styles: new Map(), buckets: new Map(), sonicPoles: new Map(), rawGenres: new Map(), experimentalGenres: []
  };
  const coveredGenres = new Set<string>();
  const coveredSonic = new Set<string>();
  const add = (map: Map<string, VocabEvidence>, key: string, fact: VocabEvidence['sources'][number]) => {
    if (!key) return;
    const entry = map.get(key) ?? { tier: fact.tier, sources: [] };
    if (tierRank[fact.tier] > tierRank[entry.tier]) entry.tier = fact.tier;
    if (!entry.sources.some((item) => item.source === fact.source && item.raw === fact.raw && item.level === fact.level && item.tier === fact.tier)) {
      entry.sources.push(fact);
    }
    map.set(key, entry);
  };
  const addGenres = (rawTags: string[], source: string, level?: TagEvidenceLevel, enrichment = false) => {
    const tags = rawTags.flatMap((raw) => genreAliases.has(genreAliasKey(raw)) ? [raw.trim()] : splitTags(raw))
      .map((raw) => ({ raw, ...resolveGenreTokens(raw) }));
    const childBuckets = new Set(tags.flatMap(({ styleIds }) => styleIds.map((id) => styleById.get(id)!.bucketId)));
    for (const { raw, styleIds, bucketIds, experimental } of tags) {
      const key = normalizeTasteTerm(raw);
      const tier = source === 'angry_metal_guy' && level === 'album' && key !== 'metal'
        ? 'strong' : channelTier(source, level, enrichment);
      const fact = { source, raw, tier, level };
      if (source !== 'unknown' || !coveredGenres.has(key)) add(evidence.rawGenres, key, fact);
      if (experimental && !evidence.experimentalGenres.includes(raw)) evidence.experimentalGenres.push(raw);
      if (source !== 'unknown') {
        for (const id of [key, ...styleIds, ...bucketIds]) coveredGenres.add(id);
        for (const id of styleIds) coveredGenres.add(styleById.get(id)!.bucketId);
      }
      for (const id of styleIds) {
        if (source !== 'unknown' || !coveredGenres.has(id)) add(evidence.styles, id, fact);
      }
      for (const id of bucketIds) {
        if (!childBuckets.has(id) && (source !== 'unknown' || !coveredGenres.has(id))) add(evidence.buckets, id, fact);
      }
    }
  };
  const addSonic = (rawTags: string[], source: string, level?: TagEvidenceLevel, enrichment = false) => {
    for (const raw of rawTags.flatMap(splitTags)) {
      for (const id of resolveSonicPoleIds(raw)) {
        if (source === 'unknown' && coveredSonic.has(id)) continue;
        add(evidence.sonicPoles, id, { source, raw, level, tier: channelTier(source, level, enrichment) });
        if (source !== 'unknown') coveredSonic.add(id);
      }
    }
  };
  for (const observation of album.sources ?? []) {
    if (observation.status !== 'ok') continue;
    addGenres(observation.rawGenres ?? [], observation.source, observation.genreEvidenceLevel ?? observation.tagEvidenceLevel);
    const hasRawDescriptors = Boolean(observation.rawDescriptors?.length);
    const descriptors = hasRawDescriptors ? observation.rawDescriptors! : (observation.descriptors ?? []);
    const fallbackDescLevel = observation.tagEvidenceLevel === 'media-prior'
      ? 'media-prior'
      : (!observation.rawGenres?.length && observation.tagEvidenceLevel === 'artist' ? 'artist' : undefined);
    const descriptorLevel = observation.descriptorEvidenceLevel ?? (hasRawDescriptors ? observation.tagEvidenceLevel : fallbackDescLevel);
    addSonic(descriptors, observation.source, descriptorLevel);
  }
  for (const tag of album.enrichmentTags ?? []) {
    addGenres(tag.rawGenres ?? [], tag.source, tag.level, true);
    addSonic(tag.rawDescriptors ?? [], tag.source, tag.level, true);
  }
  addGenres(album.genres ?? [], 'unknown');
  addSonic(getEffectiveAlbumDescriptors(album), 'unknown');
  addSonic(extraWeakSonicIds, 'ai_review_extract');
  return evidence;
}

interface AvoidanceMatch {
  avoidanceId: string;
  tier: EvidenceTier;
  evidence: VocabEvidence['sources'];
}

export interface HardAvoidanceResult {
  excluded: boolean;
  matches: AvoidanceMatch[];
  softWarnings: AvoidanceMatch[];
}

export function evaluateHardAvoidance(album: Album, avoidanceIds: string[], extraAvoidedGenreNorms: string[] = []): HardAvoidanceResult {
  const evidence = resolveAlbumVocabEvidence(album);
  const result: HardAvoidanceResult = { excluded: false, matches: [], softWarnings: [] };
  const checks = HARD_AVOIDANCE_RULES.filter((rule) => avoidanceIds.includes(rule.id));
  for (const raw of new Set(extraAvoidedGenreNorms)) {
    const { styleIds, bucketIds } = resolveGenreTokens(raw);
    checks.push({ id: raw, labelZh: raw, descriptionZh: '', genreIds: [...styleIds, ...bucketIds], rawTerms: [raw] });
  }
  for (const rule of checks) {
    const facts = [
      ...[...evidence.styles].filter(([id]) => rule.genreIds?.includes(id) || rule.genreIds?.includes(styleById.get(id)!.bucketId)).map(([, entry]) => entry),
      ...(rule.genreIds ?? []).flatMap((id) => evidence.buckets.get(id) ?? []),
      ...(rule.sonicIds ?? []).flatMap((id) => evidence.sonicPoles.get(id) ?? []),
      ...(rule.rawTerms ?? []).flatMap((raw) => evidence.rawGenres.get(normalizeTasteTerm(raw)) ?? [])
    ].flatMap((entry) => entry.sources);
    const unique = [...new Set(facts)];
    const tier = unique.reduce<EvidenceTier>((best, fact) => tierRank[fact.tier] > tierRank[best] ? fact.tier : best, 'weak');
    if (!unique.length) continue;
    const match = { avoidanceId: rule.id, tier, evidence: unique };
    if (tier === 'strong') {
      result.excluded = true;
      result.matches.push(match);
    } else {
      result.softWarnings.push(match);
    }
  }
  return result;
}
