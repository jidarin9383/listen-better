export interface WebSourceMeta {
  id: string;
  label: string;
  name: string;
  role: 'scored' | 'editorial';
  transport: 'extension' | 'rss';
  scale?: number;
  defaultScore?: number;
  defaultNegative?: number;
  origin?: string;
}

export const EXTRA_WEB_SOURCES: WebSourceMeta[] = [
  {
    id: 'bandcamp_daily',
    label: 'Bandcamp',
    name: 'Bandcamp Daily',
    role: 'editorial',
    transport: 'extension',
    origin: 'https://daily.bandcamp.com'
  },
  {
    id: 'stereogum',
    label: 'Stereogum',
    name: 'Stereogum 本周专辑',
    role: 'editorial',
    transport: 'extension',
    origin: 'https://stereogum.com'
  },
  {
    id: 'the_quietus',
    label: 'Quietus',
    name: 'The Quietus',
    role: 'editorial',
    transport: 'extension',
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
    transport: 'extension',
    scale: 10,
    defaultScore: 8.0,
    defaultNegative: 6.5,
    origin: 'https://music.douban.com'
  }
];

const CORE_LABELS: Record<string, string> = {
  aoty: 'AOTY',
  rym: 'RYM',
  pitchfork: 'P4K'
};

const LEGACY_LABELS: Record<string, string> = {
  anydecentmusic: 'ADM'
};

const CORE_NAMES: Record<string, string> = {
  aoty: 'Album of the Year',
  rym: 'Rate Your Music',
  pitchfork: 'Pitchfork'
};

const LEGACY_NAMES: Record<string, string> = {
  anydecentmusic: 'AnyDecentMusic?'
};

const EXTRA_MAP = new Map(EXTRA_WEB_SOURCES.map((s) => [s.id, s]));

export function getWebSourceMeta(sourceId: string): WebSourceMeta | undefined {
  return EXTRA_MAP.get(sourceId);
}

export function getWebSourceLabel(sourceId: string): string {
  if (CORE_LABELS[sourceId]) return CORE_LABELS[sourceId]!;
  if (LEGACY_LABELS[sourceId]) return LEGACY_LABELS[sourceId]!;
  const extra = EXTRA_MAP.get(sourceId);
  if (extra) return extra.label;
  if (sourceId.startsWith('custom:')) {
    return sourceId.slice('custom:'.length).replace(/^www\./, '');
  }
  return sourceId.toUpperCase();
}

export function getWebSourceName(sourceId: string): string {
  if (CORE_NAMES[sourceId]) return CORE_NAMES[sourceId]!;
  if (LEGACY_NAMES[sourceId]) return LEGACY_NAMES[sourceId]!;
  const extra = EXTRA_MAP.get(sourceId);
  if (extra) return extra.name;
  return getWebSourceLabel(sourceId);
}
