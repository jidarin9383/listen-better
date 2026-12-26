import { getSharedSourceLabel } from '../shared/sources';

export interface WebSourceMeta {
  id: string;
  label: string;
  name: string;
  role: 'scored' | 'editorial';
  transport: 'extension' | 'rss' | 'server';
  scale?: number;
  defaultScore?: number;
  defaultNegative?: number;
  origin?: string;
}

export const EXTRA_WEB_SOURCES: WebSourceMeta[] = [
  {
    id: 'metacritic',
    label: 'MC',
    name: 'Metacritic',
    role: 'scored',
    transport: 'server',
    scale: 100,
    defaultScore: 80,
    defaultNegative: 65,
    origin: 'https://www.metacritic.com'
  },
  {
    id: 'fantano',
    label: 'Fantano',
    name: 'The Needle Drop (Fantano)',
    role: 'scored',
    transport: 'server',
    scale: 10,
    defaultScore: 8,
    defaultNegative: 5,
    origin: 'https://www.youtube.com'
  },
  {
    id: 'angry_metal_guy',
    label: 'AMG',
    name: 'Angry Metal Guy',
    role: 'scored',
    transport: 'server',
    scale: 5,
    defaultScore: 4.0,
    defaultNegative: 2.5,
    origin: 'https://www.angrymetalguy.com'
  },
  {
    id: 'rapreviews',
    label: 'RapReviews',
    name: 'RapReviews',
    role: 'scored',
    transport: 'server',
    scale: 10,
    defaultScore: 8.0,
    defaultNegative: 6.0,
    origin: 'https://www.rapreviews.com'
  },
  {
    id: 'post_trash',
    label: 'Post-Trash',
    name: 'Post-Trash',
    role: 'editorial',
    transport: 'server',
    origin: 'https://post-trash.com'
  },
  {
    id: 'listenbrainz',
    label: '艺人雷达',
    name: 'ListenBrainz 常听艺人雷达',
    role: 'editorial',
    transport: 'server',
    origin: 'https://api.listenbrainz.org'
  },
  {
    id: 'bandcamp_daily',
    label: 'Bandcamp',
    name: 'Bandcamp Daily',
    role: 'editorial',
    transport: 'server',
    origin: 'https://daily.bandcamp.com'
  },
  {
    id: 'stereogum',
    label: 'Stereogum',
    name: 'Stereogum 本周专辑',
    role: 'editorial',
    transport: 'server',
    origin: 'https://stereogum.com'
  },
  {
    id: 'the_quietus',
    label: 'Quietus',
    name: 'The Quietus',
    role: 'editorial',
    transport: 'server',
    origin: 'https://thequietus.com'
  },
  {
    id: 'sputnikmusic',
    label: 'Sputnik',
    name: 'Sputnikmusic',
    role: 'scored',
    transport: 'extension',
    scale: 5,
    defaultScore: 4.0,
    defaultNegative: 3.0,
    origin: 'https://www.sputnikmusic.com'
  },
  {
    id: 'douban',
    label: '豆瓣',
    name: '豆瓣音乐',
    role: 'scored',
    transport: 'server',
    scale: 10,
    defaultScore: 8.0,
    defaultNegative: 6.5,
    origin: 'https://music.douban.com'
  }
];

const sourceDisplay = new Map<string, string>([
  ['aoty', 'Album of the Year'],
  ['rym', 'Rate Your Music'],
  ['pitchfork', 'Pitchfork'],
  ['anydecentmusic', 'AnyDecentMusic?']
]);
const extraById = new Map(EXTRA_WEB_SOURCES.map((source) => [source.id, source]));
for (const source of EXTRA_WEB_SOURCES) {
  sourceDisplay.set(source.id, source.name);
}

export function getWebSourceMeta(sourceId: string): WebSourceMeta | undefined {
  return extraById.get(sourceId);
}

export function getWebSourceLabel(sourceId: string): string {
  return getSharedSourceLabel(sourceId, 'short');
}

export function getWebSourceName(sourceId: string): string {
  return sourceDisplay.get(sourceId) ?? getWebSourceLabel(sourceId);
}
