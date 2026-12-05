import type { CoreSourceName, PatrolTarget } from '../../shared/types.js';

export type SourceKind = 'aggregate' | 'critic' | 'editorial' | 'community' | 'personal';

export const DEFAULT_SOURCE_CLUSTERS = {
  metacritic: { kind: 'aggregate', cluster: 'critic_mainstream' },
  pitchfork: { kind: 'critic', cluster: 'critic_mainstream' },
  the_quietus: { kind: 'editorial', cluster: 'critic_mainstream' },
  anydecentmusic: { kind: 'aggregate', cluster: 'critic_mainstream' },
  stereogum: { kind: 'editorial', cluster: 'editorial_indie' },
  bandcamp_daily: { kind: 'editorial', cluster: 'editorial_indie' },
  fantano: { kind: 'critic', cluster: 'critic_indie' },
  rym: { kind: 'community', cluster: 'community_rym' },
  aoty: { kind: 'community', cluster: 'community_aoty' },
  douban: { kind: 'community', cluster: 'community_douban' },
  sputnikmusic: { kind: 'community', cluster: 'community_sputnik' },
  angry_metal_guy: { kind: 'critic', cluster: 'critic_metal' },
  rapreviews: { kind: 'critic', cluster: 'critic_hiphop' },
  post_trash: { kind: 'editorial', cluster: 'editorial_indie' },
  listenbrainz: { kind: 'personal', cluster: 'personal_radar' },
} satisfies Record<string, { kind: SourceKind; cluster: string }>;

export interface SourceDefinition {
  kind: SourceKind;
  cluster: string;
  id: string;
  label: string;
  name: string;
  role: 'scored' | 'editorial';
  transport: PatrolTarget['transport'];
  origin?: string;
  scale?: number;
  defaultThreshold?: { score: number; votes?: number; negative?: number };
  defaultFeedUrl?: string;
  chartPatterns?: RegExp[];
  detailPatterns?: RegExp[];
}

export const CORE_SOURCE_IDS: CoreSourceName[] = ['aoty', 'rym', 'pitchfork'];

const FANTANO_CHANNEL_ID = 'UCt7fwAhXDy3oNFTAzF2o8Pw';
const PHASE_TWO_PATROL_SOURCES = [
  {
    id: 'metacritic',
    label: 'Metacritic 最新专辑',
    url: 'https://backend.metacritic.com/finder/metacritic/web?productType=music&sortBy=-releaseDate&releaseYearMin={year}&limit=50&offset=0',
    description: '按发行日期采集专辑媒体评分'
  },
  {
    id: 'fantano',
    label: 'The Needle Drop (Fantano) 乐评',
    url: `https://www.youtube.com/feeds/videos.xml?channel_id=${FANTANO_CHANNEL_ID}`,
    description: '采集 The Needle Drop 的专辑乐评与评分'
  },
  {
    id: 'angry_metal_guy',
    presetId: 'preset-angry-metal-guy',
    label: 'Angry Metal Guy 专辑乐评',
    url: 'https://www.angrymetalguy.com/category/reviews/feed/',
    description: '采集金属与重型音乐专辑评分'
  },
  {
    id: 'rapreviews',
    presetId: 'preset-rapreviews',
    label: 'RapReviews 专辑乐评',
    url: 'https://www.rapreviews.com/feed/',
    description: '采集嘻哈专辑乐评和评分'
  },
  {
    id: 'post_trash',
    presetId: 'preset-post-trash',
    label: 'Post-Trash 专辑精选',
    url: 'https://post-trash.com/news?format=rss',
    description: '采集地下独立音乐专辑乐评'
  },
  {
    id: 'listenbrainz',
    label: 'ListenBrainz 常听艺人新专雷达',
    url: 'https://api.listenbrainz.org/1/explore/fresh-releases/?days=14&sort=release_date',
    description: '从近 14 天发行中匹配个人偏好的艺人'
  }
];

export const BUILTIN_SOURCES: SourceDefinition[] = [
  {
    id: 'rym',
    ...DEFAULT_SOURCE_CLUSTERS.rym,
    label: 'RYM',
    name: 'Rate Your Music',
    role: 'scored',
    transport: 'extension',
    origin: 'https://rateyourmusic.com',
    scale: 5,
    defaultThreshold: { score: 3.5, votes: 100, negative: 3.0 },
    chartPatterns: [/^\/charts\/(top|popular|esoteric)\/album\//],
    detailPatterns: [/^\/release\/(?:album|ep|comp|single|mixtape|unauth|video|djmix|additional)\/[^/]+\/[^/]+\/?$/]
  },
  {
    id: 'aoty',
    ...DEFAULT_SOURCE_CLUSTERS.aoty,
    label: 'AOTY',
    name: 'Album of the Year',
    role: 'scored',
    transport: 'extension',
    origin: 'https://www.albumoftheyear.org',
    scale: 100,
    defaultThreshold: { score: 80, votes: 100, negative: 70 },
    chartPatterns: [/^\/ratings\/(?:user-highest-rated|6-highest-rated)\//, /^\/must-hear\/?/, /^\/genre\/[^/]+\/?/],
    detailPatterns: [/^\/album\/\d+[^/]*\.php$/]
  },
  {
    id: 'pitchfork',
    ...DEFAULT_SOURCE_CLUSTERS.pitchfork,
    label: 'P4K',
    name: 'Pitchfork',
    role: 'scored',
    transport: 'server',
    origin: 'https://pitchfork.com',
    scale: 10,
    defaultThreshold: { score: 8.0, negative: 7.0 },
    chartPatterns: [/^\/reviews\/(?:best\/)?albums\/?$/],
    detailPatterns: [/^\/reviews\/albums\/[^/]+\/?$/]
  },
  {
    id: 'bandcamp_daily',
    ...DEFAULT_SOURCE_CLUSTERS.bandcamp_daily,
    label: 'Bandcamp',
    name: 'Bandcamp Daily',
    role: 'editorial',
    transport: 'server',
    origin: 'https://daily.bandcamp.com',
    defaultFeedUrl: 'https://daily.bandcamp.com/feed',
    chartPatterns: [/^\/album-of-the-day\/?$/],
    detailPatterns: [/^\/album-of-the-day\/[^/]+\/?$/]
  },
  {
    id: 'stereogum',
    ...DEFAULT_SOURCE_CLUSTERS.stereogum,
    label: 'Stereogum',
    name: 'Stereogum Album of the Week',
    role: 'editorial',
    transport: 'server',
    origin: 'https://stereogum.com',
    defaultFeedUrl: 'https://stereogum.com/category/reviews/album-of-the-week/feed',
    chartPatterns: [/^\/category\/reviews\/album-of-the-week(?:\/page\/\d+)?\/?$/],
    detailPatterns: [
      /^\/\d{4}\/\d{2}(?:\/\d{2})?\/[^/]+\/?$/,
      /^\/\d+\/[^/]+\/reviews\/album-of-the-week\/?$/
    ]
  },
  {
    id: 'the_quietus',
    ...DEFAULT_SOURCE_CLUSTERS.the_quietus,
    label: 'Quietus',
    name: 'The Quietus',
    role: 'editorial',
    transport: 'server',
    origin: 'https://thequietus.com',
    defaultFeedUrl: 'https://thequietus.com/feed',
    chartPatterns: [
      /^\/columns\/quietus-reviews\/album-of-the-week(?:\/page\/\d+)?\/?$/,
      /^\/quietus-reviews\/?$/
    ],
    detailPatterns: [
      /^\/quietus-reviews\/(?!album-of-the-week\/?$)[^/]+\/?$/,
      /^\/quietus-reviews\/album-of-the-week\/[^/]+\/?$/,
      /^\/columns\/quietus-reviews\/album-of-the-week\/[^/]+\/?$/
    ]
  },
  {
    id: 'sputnikmusic',
    ...DEFAULT_SOURCE_CLUSTERS.sputnikmusic,
    label: 'Sputnik',
    name: 'Sputnikmusic',
    role: 'scored',
    transport: 'extension',
    origin: 'https://www.sputnikmusic.com',
    scale: 5,
    defaultThreshold: { score: 4.0, negative: 3.0 },
    chartPatterns: [/^\/best\/albums\//, /^\/reviews\.php/, /^\/album-reviews\.php/],
    detailPatterns: [/^\/review\/\d+\//, /^\/album\/\d+\//]
  },
  {
    id: 'anydecentmusic',
    ...DEFAULT_SOURCE_CLUSTERS.anydecentmusic,
    label: 'ADM',
    name: 'AnyDecentMusic?',
    role: 'scored',
    transport: 'extension',
    origin: 'https://anydecentmusic.com',
    scale: 10,
    defaultThreshold: { score: 7.8, negative: 6.5 },
    chartPatterns: [/^\/(?:home\.aspx|chart\.aspx|recent\.aspx)?$/i, /^\/charts\//i],
    detailPatterns: [/^\/album\/[^/]+/i]
  },
  {
    id: 'metacritic',
    ...DEFAULT_SOURCE_CLUSTERS.metacritic,
    label: 'Metacritic',
    name: 'Metacritic Music',
    role: 'scored',
    transport: 'server',
    origin: 'https://backend.metacritic.com',
    scale: 100,
    defaultThreshold: { score: 80, votes: 4, negative: 65 },
    chartPatterns: [/^\/finder\/metacritic\/web\/?$/],
    detailPatterns: [/^\/music\/[^/]+(?:\/[^/]+)?\/?$/]
  },
  {
    id: 'fantano',
    ...DEFAULT_SOURCE_CLUSTERS.fantano,
    label: 'Fantano',
    name: 'The Needle Drop',
    role: 'scored',
    transport: 'server',
    origin: 'https://www.youtube.com',
    scale: 10,
    defaultThreshold: { score: 8, negative: 5 },
    chartPatterns: [/^\/feeds\/videos\.xml$/]
  },
  {
    id: 'angry_metal_guy',
    ...DEFAULT_SOURCE_CLUSTERS.angry_metal_guy,
    label: 'AMG',
    name: 'Angry Metal Guy',
    role: 'scored',
    transport: 'server',
    origin: 'https://www.angrymetalguy.com',
    scale: 5,
    defaultThreshold: { score: 4.0, negative: 2.5 },
    chartPatterns: [/^\/category\/reviews\/feed\/?$/],
    detailPatterns: [/^\/[^/]+-review\/?$/]
  },
  {
    id: 'rapreviews',
    ...DEFAULT_SOURCE_CLUSTERS.rapreviews,
    label: 'RapReviews',
    name: 'RapReviews',
    role: 'scored',
    transport: 'server',
    origin: 'https://www.rapreviews.com',
    scale: 10,
    defaultThreshold: { score: 8.0, negative: 6.0 },
    chartPatterns: [/^\/feed\/?$/],
    detailPatterns: [/^\/\d{4}\/\d{1,2}\/(?:\d{1,2}\/)?[^/]+\/?$/]
  },
  {
    id: 'post_trash',
    ...DEFAULT_SOURCE_CLUSTERS.post_trash,
    label: 'Post-Trash',
    name: 'Post-Trash',
    role: 'editorial',
    transport: 'server',
    origin: 'https://post-trash.com',
    chartPatterns: [/^\/news\/?$/],
    detailPatterns: [/^\/news\/\d{4}\/\d{1,2}\/\d{1,2}\/[^/]+\/?$/]
  },
  {
    id: 'listenbrainz',
    ...DEFAULT_SOURCE_CLUSTERS.listenbrainz,
    label: 'ListenBrainz',
    name: 'ListenBrainz',
    role: 'editorial',
    transport: 'server',
    origin: 'https://api.listenbrainz.org',
    chartPatterns: [/^\/1\/explore\/fresh-releases\/?$/]
  },
  {
    id: 'douban',
    ...DEFAULT_SOURCE_CLUSTERS.douban,
    label: '豆瓣',
    name: '豆瓣音乐',
    role: 'scored',
    transport: 'server',
    origin: 'https://music.douban.com',
    scale: 10,
    defaultThreshold: { score: 8.0, negative: 6.5 },
    chartPatterns: [/^\/chart\/?$/, /^\/tag\//, /^\/top250\/?$/],
    detailPatterns: [/^\/subject\/\d+\/?$/]
  }
];

const SPECIALIST_SOURCE_IDS = new Set(['angry_metal_guy', 'rapreviews', 'post_trash']);

const BY_ID = new Map(BUILTIN_SOURCES.map((s) => [s.id, s]));

export const EXTRA_SOURCE_IDS = BUILTIN_SOURCES.filter((s) => !CORE_SOURCE_IDS.includes(s.id as CoreSourceName)).map((s) => s.id);

export function getSourceDefinition(sourceId: string): SourceDefinition | null {
  return BY_ID.get(sourceId) ?? null;
}

export function getSourceKind(sourceId: string): SourceKind {
  return BY_ID.get(sourceId)?.kind ?? 'editorial';
}

export function getSourceCluster(sourceId: string): string {
  return BY_ID.get(sourceId)?.cluster ?? (sourceId.startsWith('custom:') ? 'custom' : sourceId);
}

export function getSourceLabel(sourceId: string): string {
  const def = BY_ID.get(sourceId);
  if (def) return def.label;
  if (sourceId.startsWith('custom:')) {
    return sourceId.slice('custom:'.length).replace(/^www\./, '');
  }
  return sourceId.toUpperCase();
}

export function customSourceIdForUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9.-]/g, '');
  return `custom:${host || 'site'}`;
}

export function matchBuiltInSourceByUrl(
  rawUrl: string
): { sourceId: string; kind: 'chart' | 'detail' | 'rss' } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.username || u.password || u.protocol !== 'https:') return null;
  const normalizedHost = u.hostname.toLowerCase();

  for (const def of BUILTIN_SOURCES) {
    if (!def.origin) continue;
    if (def.id === 'fantano' && u.searchParams.get('channel_id') !== FANTANO_CHANNEL_ID) continue;
    const defOrigin = new URL(def.origin);
    const isSpecialist = SPECIALIST_SOURCE_IDS.has(def.id);
    if (isSpecialist && u.port) continue;
    const sameOrigin =
      u.origin === def.origin ||
      (isSpecialist && normalizedHost.replace(/^www\./, '') === defOrigin.hostname.replace(/^www\./, '')) ||
      (def.id === 'metacritic' && (normalizedHost === 'metacritic.com' || normalizedHost === 'www.metacritic.com')) ||
      (def.id === 'fantano' && normalizedHost === 'youtube.com') ||
      (def.id === 'anydecentmusic' && (normalizedHost === 'anydecentmusic.com' || normalizedHost === 'www.anydecentmusic.com')) ||
      (def.id === 'stereogum' && (normalizedHost === 'stereogum.com' || normalizedHost === 'www.stereogum.com')) ||
      (def.id === 'the_quietus' && (normalizedHost === 'thequietus.com' || normalizedHost === 'www.thequietus.com'));
    if (!sameOrigin && defOrigin.hostname !== normalizedHost) continue;

    if ((def.id !== 'post_trash' || u.searchParams.get('format') === 'rss') &&
        def.chartPatterns?.some((p) => p.test(u.pathname))) {
      return { sourceId: def.id, kind: 'chart' };
    }
    if (def.detailPatterns?.some((p) => p.test(u.pathname))) {
      return { sourceId: def.id, kind: 'detail' };
    }
    if (def.defaultFeedUrl && (u.pathname.includes('/feed') || u.pathname.endsWith('.xml') || u.pathname.endsWith('.rss'))) {
      return { sourceId: def.id, kind: 'rss' };
    }
  }
  return null;
}

export interface PatrolPreset {
  id: string;
  label: string;
  description: string;
  target: Omit<PatrolTarget, 'id' | 'lastCapturedAt' | 'lastState' | 'lastMessage'>;
}

export const BUILTIN_PATROL_PRESETS: PatrolPreset[] = [
  {
    id: 'preset-pitchfork-albums',
    label: 'Pitchfork 最新乐评',
    description: 'Pitchfork 最新专辑评分与乐评',
    target: {
      label: 'Pitchfork 最新乐评',
      url: 'https://pitchfork.com/reviews/albums/',
      sourceId: 'pitchfork',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-pitchfork-bnm',
    label: 'Pitchfork Best New Albums',
    description: 'Pitchfork 编辑精选 BNM 专辑列表',
    target: {
      label: 'Pitchfork Best New Albums',
      url: 'https://pitchfork.com/reviews/best/albums/',
      sourceId: 'pitchfork',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-bandcamp-daily',
    label: 'Bandcamp Daily 每日专辑',
    description: 'Album of the Day 专辑推荐专栏，零新闻杂讯直采',
    target: {
      label: 'Bandcamp Daily 每日专辑',
      url: 'https://daily.bandcamp.com/album-of-the-day',
      sourceId: 'bandcamp_daily',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-stereogum',
    label: 'Stereogum 本周专辑',
    description: '每周重点独立新专长评，自动提取发行时间与乐评',
    target: {
      label: 'Stereogum 本周专辑',
      url: 'https://stereogum.com/category/reviews/album-of-the-week/',
      sourceId: 'stereogum',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-the-quietus',
    label: 'The Quietus 本周推荐',
    description: '实验、电子、前卫与地下音乐编辑精选长评',
    target: {
      label: 'The Quietus 本周推荐',
      url: 'https://thequietus.com/columns/quietus-reviews/album-of-the-week/',
      sourceId: 'the_quietus',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-sputnik',
    label: 'Sputnikmusic 年度高分榜',
    description: '摇滚 / 金属 / 独立 5 分制乐迷与编辑榜单',
    target: {
      label: 'Sputnikmusic 年度榜',
      url: 'https://www.sputnikmusic.com/best/albums/{year}/',
      sourceId: 'sputnikmusic',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-douban',
    label: '豆瓣音乐排行榜',
    description: '华语与东亚独立新专榜单（详情页补抓自动获取 10 分制评分）',
    target: {
      label: '豆瓣音乐排行榜',
      url: 'https://music.douban.com/chart',
      sourceId: 'douban',
      transport: 'server',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  ...PHASE_TWO_PATROL_SOURCES.map(({ id, presetId, label, url, description }): PatrolPreset => ({
    id: presetId ?? `preset-${id}`,
    label,
    description,
    target: { label, url, sourceId: id, transport: 'server', enabled: true, cadence: 'daily', parserMode: 'builtin' }
  })),
  {
    id: 'preset-aoty-critic',
    label: 'AOTY 媒体高分榜',
    description: 'Album of the Year 媒体乐评评分聚合榜',
    target: {
      label: 'AOTY 媒体高分榜',
      url: 'https://www.albumoftheyear.org/ratings/6-highest-rated/{year}/1',
      sourceId: 'aoty',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-rym-recent',
    label: 'RYM 近期新专高分榜（45天）',
    description: '按近 45 天动态日期范围抓取 RYM 最新高分专辑，避免年度总榜滞后',
    target: {
      label: 'RYM 近期新专高分榜',
      url: 'https://rateyourmusic.com/charts/top/album/{recent45d}/',
      sourceId: 'rym',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-aoty-must-hear',
    label: 'AOTY Must Hear 近期精选',
    description: 'AOTY 近期高分必听专辑，新发高分专辑可第一时间入榜',
    target: {
      label: 'AOTY Must Hear',
      url: 'https://www.albumoftheyear.org/must-hear/',
      sourceId: 'aoty',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  }
];

export const DEFAULT_SERVER_PATROL_TARGETS: PatrolTarget[] = BUILTIN_PATROL_PRESETS
  .filter(({ target }) => target.transport === 'server')
  .map(({ id, target }) => ({ id, ...target }));
