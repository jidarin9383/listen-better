import type { Album, Settings } from '../shared/types.js';
import { getSourceLabel } from './sources/registry.js';
const sourceLabels: Record<string, string> = { pitchfork: 'Pitchfork', listenbrainz: '艺人雷达' };
const sourceLabel = (source: string): string => sourceLabels[source] ?? getSourceLabel(source);
export function generateDescription(albums: Album[], settings?: Pick<Settings,'playlist'>): string {
  const limit = Math.max(0, Math.min(1000, settings?.playlist.descriptionMaxChars ?? 1000));
  const heading = '新专辑精选｜依据公开评分与已核验来源筛选，非试听评价。';
  const rows = albums.map(a => {
    const decision = a.decision?.status === 'selected' ? a.decision : undefined;
    const qualifying = decision?.qualifyingSources.filter((source) => source !== 'listenbrainz').map(sourceLabel).join('、');
    const evidence = a.sources.filter(s => s.status === 'ok').flatMap(s => {
      const label = sourceLabel(s.source);
      if (s.source === 'listenbrainz') return [`${label} 常听艺人新专`];
      if (s.score === null) return s.editorialPick || a.decision?.qualifyingSources.includes(s.source) ? [`${label} 编辑推荐`] : [];
      const votes = s.source === 'metacritic' ? s.votes ?? s.criticVotes : s.votes;
      const voteLabel = s.source === 'metacritic' ? '评' : '票';
      return [`${label} ${s.score}/${s.scale}${votes != null ? `（${votes}${voteLabel}）` : ''}${s.bestNewMusic ? ' BNM' : ''}`];
    }).join('；');
    const radarReason = decision?.reasons.find((reason) => reason.startsWith('常听艺人新专雷达'));
    const selection = [radarReason, qualifying && `${qualifying} 达标`].filter(Boolean).join('，');
    const reason = selection ? `入选理由：${selection}` : '此前已收录，最新评分待核验';
    return `${a.artist} — ${a.title}${a.genres.length ? `｜${a.genres.join(' / ')}` : ''}｜${reason}｜${evidence || '公开来源信息待补充'}`;
  });
  let result = heading.slice(0, limit);
  for (const row of rows) { if (result.length + row.length + 1 > limit) break; result += `\n${row}`; }
  return result;
}
