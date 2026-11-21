import type { CoreSourceName, PatrolTarget } from '../../shared/types.js';

export interface SourceDefinition {
  id: string;
  label: string;
  name: string;
  role: 'scored' | 'editorial';
  transport: 'extension' | 'rss';
  origin?: string;
  scale?: number;
  defaultThreshold?: { score: number; votes?: number; negative?: number };
  defaultFeedUrl?: string;
  chartPatterns?: RegExp[];
  detailPatterns?: RegExp[];
}

export const CORE_SOURCE_IDS: CoreSourceName[] = ['aoty', 'rym', 'pitchfork'];

export const BUILTIN_SOURCES: SourceDefinition[] = [
  {
    id: 'rym',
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
    label: 'P4K',
    name: 'Pitchfork',
    role: 'scored',
    transport: 'extension',
    origin: 'https://pitchfork.com',
    scale: 10,
    defaultThreshold: { score: 8.0, negative: 7.0 },
    chartPatterns: [/^\/reviews\/(?:best\/)?albums\/?$/],
    detailPatterns: [/^\/reviews\/albums\/[^/]+\/?$/]
  },
  {
    id: 'bandcamp_daily',
    label: 'Bandcamp',
    name: 'Bandcamp Daily',
    role: 'editorial',
    transport: 'rss',
    origin: 'https://daily.bandcamp.com',
    defaultFeedUrl: 'https://daily.bandcamp.com/feed'
  },
  {
    id: 'stereogum',
    label: 'Stereogum',
    name: 'Stereogum Album of the Week',
    role: 'editorial',
    transport: 'rss',
    origin: 'https://stereogum.com',
    defaultFeedUrl: 'https://stereogum.com/category/reviews/album-of-the-week/feed'
  },
  {
    id: 'the_quietus',
    label: 'Quietus',
    name: 'The Quietus',
    role: 'editorial',
    transport: 'rss',
    origin: 'https://thequietus.com',
    defaultFeedUrl: 'https://thequietus.com/feed'
  },
  {
    id: 'sputnikmusic',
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
    id: 'douban',
    label: '豆瓣',
    name: '豆瓣音乐',
    role: 'scored',
    transport: 'extension',
    origin: 'https://music.douban.com',
    scale: 10,
    defaultThreshold: { score: 8.0, negative: 6.5 },
    chartPatterns: [/^\/chart\/?$/, /^\/tag\//, /^\/top250\/?$/],
    detailPatterns: [/^\/subject\/\d+\/?$/]
  }
];

const BY_ID = new Map(BUILTIN_SOURCES.map((s) => [s.id, s]));

export const EXTRA_SOURCE_IDS = BUILTIN_SOURCES.filter((s) => !CORE_SOURCE_IDS.includes(s.id as CoreSourceName)).map((s) => s.id);

export function getSourceDefinition(sourceId: string): SourceDefinition | null {
  return BY_ID.get(sourceId) ?? null;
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
): { sourceId: string; kind: 'chart' | 'detail' } | null {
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
    const defOrigin = new URL(def.origin);
    const sameOrigin =
      u.origin === def.origin ||
      (def.id === 'anydecentmusic' && (normalizedHost === 'anydecentmusic.com' || normalizedHost === 'www.anydecentmusic.com')) ||
      (def.id === 'stereogum' && (normalizedHost === 'stereogum.com' || normalizedHost === 'www.stereogum.com'));
    if (!sameOrigin && defOrigin.hostname !== normalizedHost) continue;

    if (def.transport === 'rss' && def.defaultFeedUrl) {
      if (u.pathname.includes('/feed') || u.pathname.endsWith('.xml') || u.pathname.endsWith('.rss')) {
        return { sourceId: def.id, kind: 'chart' };
      }
    }
    if (def.chartPatterns?.some((p) => p.test(u.pathname))) {
      return { sourceId: def.id, kind: 'chart' };
    }
    if (def.detailPatterns?.some((p) => p.test(u.pathname))) {
      return { sourceId: def.id, kind: 'detail' };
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
    id: 'preset-bandcamp-daily',
    label: 'Bandcamp Daily（RSS）',
    description: '每日专辑推荐与独立厂牌深度乐评，NAS 无人值守直采',
    target: {
      label: 'Bandcamp Daily RSS',
      url: 'https://daily.bandcamp.com/feed',
      sourceId: 'bandcamp_daily',
      transport: 'rss',
      enabled: true,
      cadence: 'daily',
      parserMode: 'rss'
    }
  },
  {
    id: 'preset-stereogum',
    label: 'Stereogum 本周专辑（RSS）',
    description: '每周重点独立新专长评，NAS 无人值守直采',
    target: {
      label: 'Stereogum Album of the Week',
      url: 'https://stereogum.com/category/reviews/album-of-the-week/feed',
      sourceId: 'stereogum',
      transport: 'rss',
      enabled: true,
      cadence: 'daily',
      parserMode: 'rss'
    }
  },
  {
    id: 'preset-the-quietus',
    label: 'The Quietus（RSS）',
    description: '实验、电子、地下与前卫音乐编辑乐评，NAS 无人值守直采',
    target: {
      label: 'The Quietus Feed',
      url: 'https://thequietus.com/feed',
      sourceId: 'the_quietus',
      transport: 'rss',
      enabled: true,
      cadence: 'daily',
      parserMode: 'rss'
    }
  },
  {
    id: 'preset-sputnik',
    label: 'Sputnikmusic Best Albums（扩展）',
    description: '摇滚/金属/独立 5 分制乐迷与编辑榜单',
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
    id: 'preset-adm',
    label: 'AnyDecentMusic?（扩展）',
    description: '全球 50+ 音乐媒体评分聚合近作榜',
    target: {
      label: 'AnyDecentMusic 首页聚合榜',
      url: 'https://anydecentmusic.com/home.aspx',
      sourceId: 'anydecentmusic',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-douban',
    label: '豆瓣音乐（扩展）',
    description: '华语与东亚独立新专中文乐迷口碑榜',
    target: {
      label: '豆瓣音乐排行榜',
      url: 'https://music.douban.com/chart',
      sourceId: 'douban',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  },
  {
    id: 'preset-aoty-critic',
    label: 'AOTY 媒体高分榜（扩展）',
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
    id: 'preset-p4k-bnm',
    label: 'Pitchfork Best New Albums（扩展）',
    description: 'Pitchfork 编辑精选 BNM 专辑列表',
    target: {
      label: 'Pitchfork Best New Albums',
      url: 'https://pitchfork.com/reviews/best/albums/',
      sourceId: 'pitchfork',
      transport: 'extension',
      enabled: true,
      cadence: 'daily',
      parserMode: 'builtin'
    }
  }
];
