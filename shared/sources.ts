const sourceLabels: Readonly<Record<string, { shortLabel: string; displayLabel: string }>> = {
  aoty: { shortLabel: 'AOTY', displayLabel: 'AOTY' },
  rym: { shortLabel: 'RYM', displayLabel: 'RYM' },
  pitchfork: { shortLabel: 'P4K', displayLabel: 'Pitchfork' },
  metacritic: { shortLabel: 'MC', displayLabel: 'Metacritic' },
  fantano: { shortLabel: 'Fantano', displayLabel: 'Fantano' },
  angry_metal_guy: { shortLabel: 'AMG', displayLabel: 'Angry Metal Guy' },
  rapreviews: { shortLabel: 'RapReviews', displayLabel: 'RapReviews' },
  post_trash: { shortLabel: 'Post-Trash', displayLabel: 'Post-Trash' },
  listenbrainz: { shortLabel: '艺人雷达', displayLabel: '艺人雷达' },
  bandcamp_daily: { shortLabel: 'Bandcamp', displayLabel: 'Bandcamp Daily' },
  stereogum: { shortLabel: 'Stereogum', displayLabel: 'Stereogum' },
  the_quietus: { shortLabel: 'Quietus', displayLabel: 'The Quietus' },
  sputnikmusic: { shortLabel: 'Sputnik', displayLabel: 'Sputnikmusic' },
  anydecentmusic: { shortLabel: 'AnyDecentMusic', displayLabel: 'AnyDecentMusic' },
  douban: { shortLabel: '豆瓣', displayLabel: '豆瓣音乐' }
};

export function getSharedSourceLabel(sourceId: string, style: 'short' | 'display' = 'display'): string {
  if (Object.hasOwn(sourceLabels, sourceId)) {
    const labels = sourceLabels[sourceId]!;
    return style === 'short' ? labels.shortLabel : labels.displayLabel;
  }
  if (sourceId.startsWith('custom:')) {
    const host = sourceId.slice('custom:'.length).trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    if (host) return host;
  }
  return sourceId.toUpperCase();
}
