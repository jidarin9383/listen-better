import { getSharedSourceLabel } from '../../shared/sources.js';
import { InlineKeyboard } from 'grammy';
import { formatSourceScore } from '../../shared/format.js';
import { parseLongReviewBlocks } from '../../shared/review-evidence.js';
import type { Album, ExtensionReport } from '../../shared/types.js';
import { buildListenLinks, isCanonicalSourceDetailUrl } from '../links.js';
import type { TelegramPatrolHealthSummary } from './service.js';

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formatAlbumScoresLine(album: Album): string {
  const parts: string[] = [];
  for (const s of album.sources) {
    if (s.status !== 'ok') continue;
    const label = getSharedSourceLabel(s.source, 'short');
    if (s.score !== null) {
      const votes = s.votesDisplay ? ` (${s.votesDisplay})` : s.votes ? ` (${s.votes})` : '';
      const bnm = s.bestNewMusic ? ' BNM' : '';
      parts.push(`${label} ${formatSourceScore(s.score, s.scale)}${votes}${bnm}`);
    } else if (s.editorialPick) {
      parts.push(`${label} 编辑推荐`);
    }
  }
  return parts.join(' · ');
}

function truncateSafe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatTelegramAlbumMessage(
  input: {
    album: Album;
    slotType?: 'preference' | 'exploration';
    reasons?: string[];
  },
  options: { maxChars?: number } = {}
): string {
  const { album, slotType, reasons = [] } = input;
  const maxChars = options.maxChars ?? 960;
  const slotTag = slotType === 'exploration' ? '🧭 探索发现' : '🎯 高度契合';
  const datePart = album.releaseDate ? ` · ${escapeHtml(album.releaseDate)}` : '';

  const lines: string[] = [
    `💿 <b>${escapeHtml(album.artist)} — ${escapeHtml(album.title)}</b>`,
    `${slotTag}${datePart}`
  ];

  if (album.genres.length > 0) {
    lines.push(`🏷️ ${escapeHtml(album.genres.slice(0, 4).join(' / '))}`);
  }

  const scoresLine = formatAlbumScoresLine(album);
  if (scoresLine) {
    lines.push(`⭐ ${escapeHtml(scoresLine)}`);
  }

  const personalReason = reasons.find((r) => !/^(?:AOTY|RYM|Pitchfork|P4K|公开口碑)/.test(r)) ?? reasons[0];
  if (personalReason) {
    lines.push(`💡 ${escapeHtml(truncateSafe(personalReason, 120))}`);
  }

  // Strictly gate AI review on evidenceLevel === 'full' (zero-fabrication rule)
  if (album.aiReview?.evidenceLevel === 'full' && album.aiReview.shortReview.trim()) {
    lines.push(`📝 ${escapeHtml(truncateSafe(album.aiReview.shortReview.trim(), 180))}`);
  }

  // Strict platform link priority: NetEase -> Spotify -> YouTube Music
  const links = album.listenLinks ?? buildListenLinks(album);
  const linkRow = [
    `<a href="${escapeHtml(links.netease.url)}">网易云音乐</a>`,
    `<a href="${escapeHtml(links.spotify.url)}">Spotify</a>`,
    `<a href="${escapeHtml(links.youtubeMusic.url)}">YouTube Music</a>`
  ].join(' · ');
  lines.push(`🎧 ${linkRow}`);

  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  // Trim optional AI review / reason cleanly so HTML tags stay valid
  const compact = lines.filter((line) => !line.startsWith('📝 ') && !line.startsWith('💡 ')).join('\n');
  return compact.length <= maxChars ? compact : truncateSafe(compact, maxChars);
}

/** Asks for a verdict on an album the user already played but never rated. */
export function formatTelegramRatingAsk(album: Album): string {
  return [
    `🎧 <b>${escapeHtml(album.artist)} — ${escapeHtml(album.title)}</b>`,
    '你最近在网易云听过这张，好听吗？点一下，后面的推荐会跟着调整。'
  ].join('\n');
}

export function buildRatingAskKeyboard(album: Album): InlineKeyboard {
  return new InlineKeyboard()
    .text('❤️ 好听', `fb:like:${album.id}`)
    .text('😐 一般', `fb:meh:${album.id}`)
    .row()
    .text('👎 不合口味', `fb:dislike:${album.id}`)
    .text('🤷 没认真听', `fb:unsure:${album.id}`);
}

export function buildAlbumInlineKeyboard(
  album: Album,
  options: { feedbackDone?: string; showReasonTags?: boolean } = {}
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const hasFullReview = album.aiReview?.evidenceLevel === 'full';
  const detailSource = album.sources.find((s) => isCanonicalSourceDetailUrl(s.source, s.url));

  if (options.showReasonTags) {
    kb.text('风格不对口', `fbr:wrong_genre:${album.id}`)
      .text('太吵太暗', `fbr:too_harsh:${album.id}`)
      .row()
      .text('太闷无感', `fbr:too_bland:${album.id}`)
      .text('不喜此艺人', `fbr:dislike_artist:${album.id}`)
      .row()
      .text('⏭️ 仅跳过', `fb:skip:${album.id}`)
      .text('✅ 完成', `fbr:done:${album.id}`);
    return kb;
  }

  if (options.feedbackDone) {
    kb.text(`↩️ 撤销（${options.feedbackDone}）`, `fb:undo:${album.id}`);
    if (hasFullReview) kb.text('📖 AI 长乐评', `rv:${album.id}`);
    if (detailSource) kb.url('🌐 原站', detailSource.url);
    return kb;
  }

  kb.text('❤️ 喜欢', `fb:like:${album.id}`)
    .text('✅ 听过', `fb:listened:${album.id}`)
    .text('🔖 想听', `fb:save:${album.id}`)
    .text('👎 不合口味', `fb:dislike:${album.id}`);

  if (hasFullReview || detailSource) {
    kb.row();
    if (hasFullReview) kb.text('📖 AI 长乐评', `rv:${album.id}`);
    if (detailSource) kb.url('🌐 原站详情', detailSource.url);
  }
  return kb;
}

export function formatLongReviewMessages(album: Album): string[] {
  const review = album.aiReview;
  if (!review || review.evidenceLevel !== 'full') {
    return ['暂无基于原页乐评素材生成的 AI 乐评（为避免编造，仅在采集到原页乐评素材后展示）。'];
  }

  const parts: string[] = [
    `📖 <b>${escapeHtml(album.artist)} — ${escapeHtml(album.title)}</b>`,
    `<i>${escapeHtml(review.shortReview)}</i>`
  ];
  if (review.audienceSummary) {
    parts.push(`<b>大众风评</b>：${escapeHtml(review.audienceSummary)}`);
  }
  if (review.criticSummary) {
    parts.push(`<b>媒体风评</b>：${escapeHtml(review.criticSummary)}`);
  }

  const blocks = parseLongReviewBlocks(review.longReview);
  for (const b of blocks) {
    parts.push(b.label ? `<b>【${escapeHtml(b.label)}】</b>\n${escapeHtml(b.body)}` : escapeHtml(b.body));
  }

  const messages: string[] = [];
  let current = '';
  for (const p of parts) {
    const candidate = current ? `${current}\n\n${p}` : p;
    if (candidate.length > 3800) {
      if (current) messages.push(current);
      current = p.slice(0, 3800);
    } else {
      current = candidate;
    }
  }
  if (current) messages.push(current);
  return messages;
}

export function formatChallengeAlert(report: ExtensionReport): string {
  const label = getSharedSourceLabel(report.source, 'short');
  return [
    `⚠️ <b>${escapeHtml(label)} 触发安全验证，自动巡检已暂停该站点</b>`,
    '',
    `请在已配对的 Chrome 浏览器中打开下方页面完成一次人工验证，完成后扩展会自动继续收录：`,
    `<a href="${escapeHtml(report.url)}">${escapeHtml(report.url)}</a>`
  ].join('\n');
}


export function formatPatrolHealthIssues(
  failedToday: TelegramPatrolHealthSummary['failedToday'],
  staleTargets: TelegramPatrolHealthSummary['staleTargets']
): string[] {
  const issues = new Map<string, { label: string; reasons: string[] }>();
  const addIssue = (targetId: string, label: string, reason: string, message?: string) => {
    const issue = issues.get(targetId) ?? { label, reasons: [] };
    issue.reasons.push(message?.trim() ? `${reason}（${truncateSafe(message.trim(), 120)}）` : reason);
    issues.set(targetId, issue);
  };

  for (const target of failedToday) {
    addIssue(target.targetId, target.label, target.state === 'challenge' ? '今日遇到验证' : '今日失败', target.message);
  }
  for (const target of staleTargets) {
    const reason = target.daysSinceSuccess === null ? '从未成功' : `${target.daysSinceSuccess} 天未成功`;
    addIssue(target.targetId, target.label, reason, target.lastMessage);
  }

  const lines = [...issues.values()].slice(0, 5).map(({ label, reasons }) =>
    `• <b>${escapeHtml(truncateSafe(label, 80))}</b>：${escapeHtml(reasons.join('；'))}`
  );
  if (issues.size > 5) lines.push(`• 另有 ${issues.size - 5} 个异常源`);
  return lines;
}

export function formatPatrolHealthAlert(
  summary: TelegramPatrolHealthSummary,
  options: { includeMajority?: boolean; staleTargets?: TelegramPatrolHealthSummary['staleTargets'] } = {}
): string {
  const { includeMajority = summary.majorityFailed, staleTargets = summary.staleTargets } = options;
  const lines = ['⚠️ <b>服务端巡检异常</b>'];
  if (includeMajority) {
    lines.push(`• 今日巡检过半失败：失败 ${summary.failedToday.length} / 到期 ${summary.dueServerTotal}，成功 ${summary.succeededToday}`);
  }
  if (staleTargets.length) lines.push(`• 新发现长期未成功的源：${staleTargets.length} 个`);
  return [...lines, ...formatPatrolHealthIssues(includeMajority ? summary.failedToday : [], staleTargets)].join('\n');
}
