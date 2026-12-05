import type { CalibrationAnchorAlbum, TasteCalibrationConfig } from '../../shared/personal.js';
import {
  GENRE_BUCKETS,
  GENRE_STYLES,
  HARD_AVOIDANCE_RULES,
  SONIC_POLES,
  TASTE_VOCAB_VERSION
} from '../../shared/taste-vocab.js';
import { normalizeIdentity } from '../sources/parsers.js';
import type { Store } from '../store.js';
import { readTasteCalibration, TASTE_CALIBRATION_KEY } from './profile.js';

const bucketIds = new Set(GENRE_BUCKETS.map((b) => b.id));
const styleById = new Map(GENRE_STYLES.map((s) => [s.id, s]));
const poleIds = new Set(SONIC_POLES.map((p) => p.id));
const avoidanceIds = new Set(HARD_AVOIDANCE_RULES.map((r) => r.id));

interface ClassicAnchorSeed {
  id: string;
  artist: string;
  title: string;
  releaseDate: string;
  bucketId: string;
  genres: string[];
  descriptors: string[];
}

const CLASSIC_ANCHOR_SEEDS: ClassicAnchorSeed[] = [
  // Rock & Indie
  {
    id: 'anchor:radiohead:ok-computer',
    artist: 'Radiohead',
    title: 'OK Computer',
    releaseDate: '1997',
    bucketId: 'rock',
    genres: ['Indie Rock', 'Art Rock'],
    descriptors: ['atmospheric', 'melancholic', 'dense']
  },
  {
    id: 'anchor:omnipotent-youth-society:self-titled',
    artist: '万能青年旅店',
    title: '万能青年旅店',
    releaseDate: '2010',
    bucketId: 'rock',
    genres: ['Indie Rock', 'Post-Rock'],
    descriptors: ['melancholic', 'dense', 'lyrical']
  },
  {
    id: 'anchor:pink-floyd:dsotm',
    artist: 'Pink Floyd',
    title: 'The Dark Side of the Moon',
    releaseDate: '1973',
    bucketId: 'rock',
    genres: ['Psychedelic Rock', 'Art Rock'],
    descriptors: ['atmospheric', 'lush', 'instrumental']
  },
  {
    id: 'anchor:my-bloody-valentine:loveless',
    artist: 'My Bloody Valentine',
    title: 'Loveless',
    releaseDate: '1991',
    bucketId: 'rock',
    genres: ['Shoegaze', 'Dream Pop'],
    descriptors: ['dreamy', 'ethereal', 'wall of sound']
  },
  {
    id: 'anchor:dou-wei:black-dream',
    artist: '窦唯',
    title: '黑梦',
    releaseDate: '1994',
    bucketId: 'rock',
    genres: ['Post-Rock', 'Psychedelic Rock'],
    descriptors: ['dark', 'atmospheric', 'minimal']
  },
  {
    id: 'anchor:no-party-for-cao-dong:servile',
    artist: '草东没有派对',
    title: '丑奴儿',
    releaseDate: '2016',
    bucketId: 'rock',
    genres: ['Indie Rock', 'Punk'],
    descriptors: ['raw', 'dark', 'vocals']
  },
  // Pop & Art Pop
  {
    id: 'anchor:jay-chou:fantasy',
    artist: '周杰伦',
    title: '范特西',
    releaseDate: '2001',
    bucketId: 'pop',
    genres: ['Pop', 'R&B'],
    descriptors: ['melodic', 'warm', 'groovy']
  },
  {
    id: 'anchor:faye-wong:fuzao',
    artist: '王菲',
    title: '浮躁',
    releaseDate: '1996',
    bucketId: 'pop',
    genres: ['Dream Pop', 'Art Pop'],
    descriptors: ['ethereal', 'dreamy', 'atmospheric']
  },
  {
    id: 'anchor:beach-house:bloom',
    artist: 'Beach House',
    title: 'Bloom',
    releaseDate: '2012',
    bucketId: 'pop',
    genres: ['Dream Pop'],
    descriptors: ['lush', 'ethereal', 'warm']
  },
  {
    id: 'anchor:bjork:homogenic',
    artist: 'Björk',
    title: 'Homogenic',
    releaseDate: '1997',
    bucketId: 'pop',
    genres: ['Art Pop', 'Electronic'],
    descriptors: ['synthetic', 'epic', 'vocals']
  },
  // Electronic & Dance
  {
    id: 'anchor:daft-punk:discovery',
    artist: 'Daft Punk',
    title: 'Discovery',
    releaseDate: '2001',
    bucketId: 'electronic',
    genres: ['House', 'Dance-Pop'],
    descriptors: ['groovy', 'danceable', 'melodic']
  },
  {
    id: 'anchor:aphex-twin:saw-85-92',
    artist: 'Aphex Twin',
    title: 'Selected Ambient Works 85-92',
    releaseDate: '1992',
    bucketId: 'electronic',
    genres: ['Ambient', 'IDM'],
    descriptors: ['atmospheric', 'synthetic', 'instrumental']
  },
  {
    id: 'anchor:massive-attack:mezzanine',
    artist: 'Massive Attack',
    title: 'Mezzanine',
    releaseDate: '1998',
    bucketId: 'electronic',
    genres: ['Electronic', 'Dark Ambient'],
    descriptors: ['dark', 'brooding', 'atmospheric']
  },
  // Hip-Hop & R&B
  {
    id: 'anchor:kendrick-lamar:gkmc',
    artist: 'Kendrick Lamar',
    title: 'good kid, m.A.A.d city',
    releaseDate: '2012',
    bucketId: 'hiphop',
    genres: ['Hip Hop', 'Jazz Rap'],
    descriptors: ['storytelling', 'groovy', 'vocals']
  },
  {
    id: 'anchor:frank-ocean:blonde',
    artist: 'Frank Ocean',
    title: 'Blonde',
    releaseDate: '2016',
    bucketId: 'hiphop',
    genres: ['Alternative R&B', 'Art Pop'],
    descriptors: ['intimate', 'sparse', 'melancholic']
  },
  {
    id: 'anchor:david-tao:black-tangerine',
    artist: '陶喆',
    title: '黑色柳丁',
    releaseDate: '2002',
    bucketId: 'hiphop',
    genres: ['R&B', 'Rock'],
    descriptors: ['melodic', 'warm', 'vocals']
  },
  {
    id: 'anchor:soft-lipa:convergence',
    artist: '蛋堡',
    title: '收敛水',
    releaseDate: '2009',
    bucketId: 'hiphop',
    genres: ['Jazz Rap', 'Boom Bap'],
    descriptors: ['warm', 'groovy', 'lyrical']
  },
  // Folk & Singer-Songwriter
  {
    id: 'anchor:sufjan-stevens:illinois',
    artist: 'Sufjan Stevens',
    title: 'Illinois',
    releaseDate: '2005',
    bucketId: 'folk',
    genres: ['Indie Folk', 'Chamber Pop'],
    descriptors: ['acoustic', 'warm', 'lyrical']
  },
  {
    id: 'anchor:song-dongye:anheqiaobei',
    artist: '宋冬野',
    title: '安和桥北',
    releaseDate: '2013',
    bucketId: 'folk',
    genres: ['Indie Folk', 'Singer-Songwriter'],
    descriptors: ['acoustic', 'intimate', 'storytelling']
  },
  {
    id: 'anchor:bob-dylan:highway-61',
    artist: 'Bob Dylan',
    title: 'Highway 61 Revisited',
    releaseDate: '1965',
    bucketId: 'folk',
    genres: ['Traditional Folk', 'Indie Rock'],
    descriptors: ['acoustic', 'lyrical', 'raw']
  },
  // Jazz
  {
    id: 'anchor:miles-davis:kind-of-blue',
    artist: 'Miles Davis',
    title: 'Kind of Blue',
    releaseDate: '1959',
    bucketId: 'jazz',
    genres: ['Modern Jazz'],
    descriptors: ['acoustic', 'minimal', 'instrumental']
  },
  {
    id: 'anchor:john-coltrane:a-love-supreme',
    artist: 'John Coltrane',
    title: 'A Love Supreme',
    releaseDate: '1965',
    bucketId: 'jazz',
    genres: ['Modern Jazz', 'Free Jazz'],
    descriptors: ['improvisation', 'dense', 'instrumental']
  },
  // Metal
  {
    id: 'anchor:metallica:master-of-puppets',
    artist: 'Metallica',
    title: 'Master of Puppets',
    releaseDate: '1986',
    bucketId: 'metal',
    genres: ['Thrash Metal', 'Heavy Metal'],
    descriptors: ['raw', 'aggressive', 'dense']
  },
  {
    id: 'anchor:deafheaven:sunbather',
    artist: 'Deafheaven',
    title: 'Sunbather',
    releaseDate: '2013',
    bucketId: 'metal',
    genres: ['Blackgaze', 'Black Metal'],
    descriptors: ['abrasive', 'dense', 'lush']
  },
  // Contemporary Classical & World
  {
    id: 'anchor:ryuichi-sakamoto:12',
    artist: '坂本龙一',
    title: '12',
    releaseDate: '2023',
    bucketId: 'classical_world',
    genres: ['Contemporary Classical', 'Ambient'],
    descriptors: ['minimal', 'intimate', 'instrumental']
  },
  {
    id: 'anchor:joe-hisaishi:kikujiro',
    artist: '久石让',
    title: '菊次郎的夏天',
    releaseDate: '1999',
    bucketId: 'classical_world',
    genres: ['Contemporary Classical'],
    descriptors: ['melodic', 'warm', 'acoustic']
  }
];

export function defaultTasteCalibration(now = new Date()): TasteCalibrationConfig {
  return {
    version: TASTE_VOCAB_VERSION,
    updatedAt: now.toISOString(),
    preferredBuckets: [],
    preferredStyles: [],
    preferredSonicPoles: [],
    hardAvoidances: [],
    albumVotes: {}
  };
}

export interface SaveTasteCalibrationInput {
  preferredBuckets?: string[];
  preferredStyles?: string[];
  preferredSonicPoles?: string[];
  hardAvoidances?: string[];
  albumVotes?: TasteCalibrationConfig['albumVotes'];
}

function cleanStrings(list: string[] | undefined): string[] {
  return [...new Set((list ?? []).map((s) => s.trim()).filter(Boolean))];
}

export function saveTasteCalibration(
  store: Store,
  input: SaveTasteCalibrationInput,
  now = new Date()
): TasteCalibrationConfig {
  const nowIso = now.toISOString();
  const existing = readTasteCalibration(store);
  const hardAvoidances = cleanStrings(input.hardAvoidances).filter((id) => avoidanceIds.has(id));
  const avoidedStyleIds = new Set(
    HARD_AVOIDANCE_RULES.filter((r) => hardAvoidances.includes(r.id)).flatMap((r) => r.genreIds ?? [])
  );
  const avoidedSonicIds = new Set(
    HARD_AVOIDANCE_RULES.filter((r) => hardAvoidances.includes(r.id)).flatMap((r) => r.sonicIds ?? [])
  );
  const preferredStyles = cleanStrings(input.preferredStyles).filter((id) => styleById.has(id) && !avoidedStyleIds.has(id));
  const preferredBuckets = cleanStrings(input.preferredBuckets).filter((id) => bucketIds.has(id));
  const preferredSonicPoles = cleanStrings(input.preferredSonicPoles).filter((id) => poleIds.has(id) && !avoidedSonicIds.has(id));

  const albumVotes: TasteCalibrationConfig['albumVotes'] = {};
  for (const [rawId, entry] of Object.entries(input.albumVotes ?? {})) {
    const id = rawId.trim();
    if (!id || !entry) continue;
    const artist = entry.artist?.trim();
    const title = entry.title?.trim();
    if (!artist || !title) continue;
    if (entry.vote !== 'like' && entry.vote !== 'dislike' && entry.vote !== 'unheard' && entry.vote !== 'unsure') {
      continue;
    }
    const prev = existing?.albumVotes[id];
    const votedAt =
      typeof entry.votedAt === 'string' && Number.isFinite(Date.parse(entry.votedAt))
        ? entry.votedAt
        : prev?.vote === entry.vote
          ? prev.votedAt
          : nowIso;
    albumVotes[id] = {
      vote: entry.vote,
      votedAt,
      artist,
      title,
      ...(entry.scope === 'artist' || entry.scope === 'sound' || entry.scope === 'both' ? { scope: entry.scope } : {}),
      ...(entry.genres?.length ? { genres: cleanStrings(entry.genres).slice(0, 8) } : {}),
      ...(entry.descriptors?.length ? { descriptors: cleanStrings(entry.descriptors).slice(0, 8) } : {})
    };
  }

  const next: TasteCalibrationConfig = {
    version: TASTE_VOCAB_VERSION,
    updatedAt: nowIso,
    preferredBuckets,
    preferredStyles,
    preferredSonicPoles,
    hardAvoidances,
    albumVotes
  };
  store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(next));
  return next;
}

export function resetTasteCalibration(store: Store, now = new Date()): TasteCalibrationConfig {
  store.deleteValue(TASTE_CALIBRATION_KEY);
  return defaultTasteCalibration(now);
}

export function buildCalibrationAnchors(
  _store: Store,
  config: TasteCalibrationConfig | null,
  _covers?: Record<string, string>,
  limit = 24
): CalibrationAnchorAlbum[] {
  const preferredBucketSet = new Set([
    ...(config?.preferredBuckets ?? []),
    ...(config?.preferredStyles ?? []).map((id) => styleById.get(id)?.bucketId).filter((x): x is string => Boolean(x))
  ]);
  const votedIds = new Set(Object.keys(config?.albumVotes ?? {}));

  const picked: CalibrationAnchorAlbum[] = [];
  const usedIds = new Set<string>();
  const usedIdentity = new Set<string>();

  const pushAnchor = (anchor: CalibrationAnchorAlbum) => {
    const ident = `${normalizeIdentity(anchor.artist)}:${normalizeIdentity(anchor.title)}`;
    if (usedIds.has(anchor.id) || usedIdentity.has(ident)) return false;
    usedIds.add(anchor.id);
    usedIdentity.add(ident);
    picked.push(anchor);
    return true;
  };

  // Interleave classics round-robin across all 8 buckets (user-preferred buckets first) so every page of 8-12 is balanced & recognizable
  const byBucket = new Map<string, ClassicAnchorSeed[]>();
  for (const seed of CLASSIC_ANCHOR_SEEDS) {
    const list = byBucket.get(seed.bucketId) ?? [];
    list.push(seed);
    byBucket.set(seed.bucketId, list);
  }
  for (const list of byBucket.values()) {
    list.sort((a, b) => Number(votedIds.has(b.id)) - Number(votedIds.has(a.id)));
  }

  const bucketOrder = [...GENRE_BUCKETS.map((b) => b.id)].sort((a, b) => {
    const aPref = preferredBucketSet.has(a) ? 1 : 0;
    const bPref = preferredBucketSet.has(b) ? 1 : 0;
    return bPref - aPref;
  });

  let addedInRound = true;
  let round = 0;
  while (addedInRound && picked.length < limit) {
    addedInRound = false;
    for (const bucketId of bucketOrder) {
      if (picked.length >= limit) break;
      const seed = byBucket.get(bucketId)?.[round];
      if (!seed) continue;
      addedInRound = true;
      pushAnchor({
        id: seed.id,
        artist: seed.artist,
        title: seed.title,
        releaseDate: seed.releaseDate,
        genres: seed.genres,
        descriptors: seed.descriptors,
        bucketId: seed.bucketId,
        inLibrary: false
      });
    }
    round++;
  }

  // Keep any previously voted custom albums visible
  for (const [id, vote] of Object.entries(config?.albumVotes ?? {})) {
    if (usedIds.has(id)) continue;
    pushAnchor({
      id,
      artist: vote.artist,
      title: vote.title,
      genres: vote.genres ?? [],
      descriptors: vote.descriptors ?? [],
      inLibrary: false
    });
  }

  return picked;
}
