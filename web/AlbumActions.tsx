import { useState, type ReactNode } from 'react';
import { ExternalLink, LoaderCircle, MessageSquareQuote, Sparkles } from 'lucide-react';
import { formatSourceScore } from '../shared/format';
import { hasAlbumReviewEvidence, normalizeAiInlineText, parseLongReviewBlocks } from '../shared/review-evidence';
import type { Album, AlbumAiReview, ListenLinks, PlatformLink, SourceName } from '../shared/types';

import { getWebSourceLabel, getWebSourceName } from './sourceMeta';

const SOURCE_ORIGINS: Record<string, string> = {
  aoty: 'https://www.albumoftheyear.org',
  rym: 'https://rateyourmusic.com',
  pitchfork: 'https://pitchfork.com',
  bandcamp_daily: 'https://daily.bandcamp.com',
  stereogum: 'https://stereogum.com',
  the_quietus: 'https://thequietus.com',
  sputnikmusic: 'https://www.sputnikmusic.com',
  anydecentmusic: 'https://anydecentmusic.com',
  douban: 'https://music.douban.com'
};

const SOURCE_DETAIL_PATTERNS: Record<string, RegExp> = {
  rym: /^\/release\/(?:album|ep|comp|single|mixtape|unauth|video|djmix|additional)\/[^/]+\/[^/]+\/?$/,
  aoty: /^\/album\/\d+[^/]*\.php$/,
  pitchfork: /^\/reviews\/albums\/[^/]+\/?$/,
  bandcamp_daily: /^\/album-of-the-day\/[^/]+\/?$/,
  stereogum: /^\/\d{4}\/\d{2}(?:\/\d{2})?\/[^/]+\/?$|^\/\d+\/[^/]+\/reviews\/album-of-the-week\/?$/,
  the_quietus: /^\/(?:columns\/)?quietus-reviews\/(?:album-of-the-week\/)?(?!album-of-the-week\/?$)[^/]+\/?$/,
  sputnikmusic: /^\/(?:review|album)\/\d+\//i,
  anydecentmusic: /^\/album\/[^/]+/i,
  douban: /^\/subject\/\d+\/?$/
};

export function isCanonicalDetailUrl(source: SourceName, url?: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return false;
    const expectedOrigin = SOURCE_ORIGINS[source];
    if (expectedOrigin) {
      const actualHost = parsed.hostname.toLowerCase();
      const expectedHost = new URL(expectedOrigin).hostname.toLowerCase();
      const wwwAliasMatch =
        ['anydecentmusic', 'stereogum', 'the_quietus'].includes(source) &&
        (actualHost === expectedHost || actualHost === `www.${expectedHost}` || `www.${actualHost}` === expectedHost);
      if (!wwwAliasMatch && actualHost !== expectedHost) return false;
      const pattern = SOURCE_DETAIL_PATTERNS[source];
      return pattern ? pattern.test(parsed.pathname) : false;
    }
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function buildClientSearchUrl(source: SourceName, artist: string, title: string): string {
  const q = encodeURIComponent(`${artist} ${title}`.trim());
  if (source === 'rym') {
    return `https://www.google.com/search?q=${encodeURIComponent(`site:rateyourmusic.com/release/album "${artist}" "${title}"`)}`;
  }
  if (source === 'aoty') return `${SOURCE_ORIGINS.aoty}/search/?q=${q}`;
  if (source === 'pitchfork') return `${SOURCE_ORIGINS.pitchfork}/search/?q=${q}`;
  if (source === 'sputnikmusic') return `${SOURCE_ORIGINS.sputnikmusic}/search_results.php?search_in=Bands&search_text=${q}`;
  if (source === 'anydecentmusic') return `${SOURCE_ORIGINS.anydecentmusic}/search-results.aspx?find=${q}`;
  if (source === 'douban') return `${SOURCE_ORIGINS.douban}/subject_search?search_text=${q}`;
  const origin = SOURCE_ORIGINS[source];
  if (origin) {
    return `https://www.google.com/search?q=${encodeURIComponent(`site:${new URL(origin).hostname} "${artist}" "${title}"`)}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(`${artist} ${title}`)}`;
}

export function buildFallbackListenLinks(album: Album): ListenLinks {
  const q = encodeURIComponent(`${album.artist} ${album.title}`.trim());
  return {
    netease: album.match?.originalId
      ? { url: `https://music.163.com/#/album?id=${album.match.originalId}`, direct: true, source: 'matched' }
      : { url: `https://music.163.com/#/search/m/?s=${q}&type=10`, direct: false, source: 'search' },
    spotify: album.capturedLinks?.spotify
      ? { url: album.capturedLinks.spotify, direct: true, source: 'captured' }
      : { url: `https://open.spotify.com/search/${q}/albums`, direct: false, source: 'search' },
    youtubeMusic: album.capturedLinks?.youtubeMusic
      ? { url: album.capturedLinks.youtubeMusic, direct: true, source: 'captured' }
      : { url: `https://music.youtube.com/search?q=${q}`, direct: false, source: 'search' }
  };
}

export function SourceReviewLinks({
  album,
  compact = false,
  showSearchFallback = false
}: {
  album: Album;
  compact?: boolean;
  showSearchFallback?: boolean;
}) {
  const sources: SourceName[] = [
    'aoty',
    'rym',
    'pitchfork',
    ...album.sources.map((s) => s.source).filter((s) => s !== 'aoty' && s !== 'rym' && s !== 'pitchfork')
  ];
  const uniqueSources = [...new Set(sources)];
  const isDisagreement = album.decision?.status === 'disagreement';
  const highSet = new Set(isDisagreement ? album.decision?.qualifyingSources ?? [] : []);
  const lowSet = new Set(isDisagreement ? album.decision?.negativeSources ?? [] : []);

  const items = uniqueSources
    .map((source) => {
      const obs = album.sources.find((s) => s.source === source);
      const label = getWebSourceLabel(source);
      const name = getWebSourceName(source);
      const hasCanonical = Boolean(obs && isCanonicalDetailUrl(source, obs.url));
      const stanceClass = lowSet.has(source) ? 'is-low' : highSet.has(source) ? 'is-high' : '';
      const stanceMark = lowSet.has(source) ? ' ↓' : highSet.has(source) ? ' ↑' : '';
      if (obs && obs.score === null && obs.editorialPick && obs.url) {
        return (
          <a
            key={source}
            className={`source-review-pill is-direct ${obs.status === 'error' ? 'is-stale' : ''} ${stanceClass}`.trim()}
            href={obs.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={`打开 ${name} 推荐原页`}
          >
            <span>{label} 精选{stanceMark}</span>
            <ExternalLink size={10} />
          </a>
        );
      }
      if (obs && obs.score !== null && hasCanonical) {
        const criticPart = !compact && source === 'aoty' && obs.criticScore != null ? ` · 媒 ${formatSourceScore(obs.criticScore, obs.scale)}` : '';
        const bnmPart = obs.bestNewMusic ? ' BNM' : '';
        return (
          <a
            key={source}
            className={`source-review-pill is-direct ${obs.status === 'error' ? 'is-stale' : ''} ${stanceClass}`.trim()}
            href={obs.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={`打开 ${name} 乐评原页`}
          >
            <span>
              {label} {formatSourceScore(obs.score, obs.scale)}
              {criticPart}
              {bnmPart}
              {stanceMark}
            </span>
            <ExternalLink size={10} />
          </a>
        );
      }
      if (obs && obs.score !== null) {
        return (
          <a
            key={source}
            className={`source-review-pill is-direct ${stanceClass}`.trim()}
            href={buildClientSearchUrl(source, album.artist, album.title)}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={`在 ${name} 查看《${album.title}》`}
          >
            <span>
              {label} {formatSourceScore(obs.score, obs.scale)}
              {obs.bestNewMusic ? ' BNM' : ''}
              {stanceMark}
            </span>
            <ExternalLink size={10} />
          </a>
        );
      }
      if (!compact && showSearchFallback && (source === 'aoty' || source === 'rym' || source === 'pitchfork')) {
        return (
          <a
            key={source}
            className="source-review-pill is-fallback"
            href={buildClientSearchUrl(source, album.artist, album.title)}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={`在 ${name} 搜索《${album.title}》`}
          >
            <span>搜 {label}</span>
            <ExternalLink size={10} />
          </a>
        );
      }
      return null;
    })
    .filter(Boolean);

  if (!items.length) return null;
  return (
    <div className={`source-review-bar ${compact ? 'is-compact' : ''}`} aria-label="来源评分">
      {items}
    </div>
  );
}

export function CrossSourceSpec({ album }: { album: Album }) {
  const coreOrder: Record<string, number> = { aoty: 0, rym: 1, pitchfork: 2 };
  const okSources = album.sources
    .filter((s) => s.status === 'ok')
    .sort((a, b) => (coreOrder[a.source] ?? 9) - (coreOrder[b.source] ?? 9) || a.source.localeCompare(b.source));

  const scoredSources = okSources.filter((s) => s.score !== null && s.scale > 0);
  const editorialSources = okSources.filter((s) => s.score === null && s.editorialPick);

  const highSet = new Set(album.decision?.status === 'disagreement' ? album.decision.qualifyingSources ?? [] : []);
  const lowSet = new Set(album.decision?.status === 'disagreement' ? album.decision.negativeSources ?? [] : []);
  const presentSet = new Set(okSources.map((s) => s.source));
  const missingCore = (['aoty', 'rym', 'pitchfork'] as const).filter((id) => !presentSet.has(id));

  return (
    <div className="od-field" style={{ '--od-gap': '8px' } as React.CSSProperties}>
      {scoredSources.length > 0 && (
        <>
          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
            <span className="field-hint">跨站口碑对比</span>
            <span className="mono-num field-hint">
              {album.format !== 'Unknown' ? album.format : '专辑'} · 已收录 {okSources.length} 站
            </span>
          </div>

          <div className="cross-source-list">
            {scoredSources.map((obs) => {
              const label = getWebSourceLabel(obs.source);
              const pct = Math.max(0, Math.min(100, Math.round((obs.score! / obs.scale) * 100)));
              const tone = lowSet.has(obs.source) ? 'is-low' : highSet.has(obs.source) ? 'is-high' : '';
              const href = isCanonicalDetailUrl(obs.source, obs.url)
                ? obs.url
                : buildClientSearchUrl(obs.source, album.artist, album.title);
              const votesLabel =
                obs.votesDisplay ||
                (obs.votes !== null ? `${obs.votes} 评分` : obs.criticVotes ? `${obs.criticVotes} 乐评` : '已评分');

              return (
                <div className="cross-source-row" key={obs.source}>
                  <strong style={{ whiteSpace: 'nowrap' }}>{label}</strong>
                  <div className="cross-source-bar" title={`换算 ${pct}/100`}>
                    <div className={`cross-source-fill ${tone}`} style={{ width: `${pct}%` }} />
                  </div>
                  <span className="mono-num" style={{ whiteSpace: 'nowrap' }}>
                    <strong>{formatSourceScore(obs.score!, obs.scale)}</strong>/{obs.scale}
                    {obs.bestNewMusic ? ' · BNM' : ''}
                    <span className="field-hint"> · {votesLabel}</span>
                  </span>
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="banner-close"
                    title={`前往 ${label}`}
                    aria-label={`前往 ${label}`}
                  >
                    <ExternalLink size={13} />
                  </a>
                </div>
              );
            })}
          </div>

          {editorialSources.length > 0 && (
            <div className="editorial-sources-inline">
              <span className="field-hint" style={{ fontSize: '11px' }}>
                编辑推荐：
              </span>
              {editorialSources.map((obs) => (
                <a
                  key={obs.source}
                  className="source-review-pill is-direct"
                  href={obs.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>{getWebSourceLabel(obs.source)}</span>
                  <ExternalLink size={10} />
                </a>
              ))}
            </div>
          )}
        </>
      )}

      {scoredSources.length === 0 && editorialSources.length > 1 && (
        <div className="editorial-sources-inline">
          <span className="field-hint" style={{ fontSize: '11px' }}>
            编辑推荐收录：
          </span>
          {editorialSources.map((obs) => (
            <a
              key={obs.source}
              className="source-review-pill is-direct"
              href={obs.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{getWebSourceLabel(obs.source)}</span>
              <ExternalLink size={10} />
            </a>
          ))}
        </div>
      )}

      {missingCore.length > 0 && (
        <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
          <span className="field-hint" style={{ fontSize: '11px' }}>
            {scoredSources.length === 0 ? '暂未收录量化评分 · 补充核验：' : '补充核验：'}
          </span>
          {missingCore.map((src) => (
            <a
              key={src}
              className="source-review-pill is-fallback"
              href={buildClientSearchUrl(src, album.artist, album.title)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>搜 {getWebSourceLabel(src)}</span>
              <ExternalLink size={10} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function NeteaseBrandIcon() {
  return (
    <svg viewBox="0 0 24 24" className="platform-brand-svg" aria-hidden="true">
      <circle cx="12" cy="12" r="11" fill="#E60026" />
      <path
        d="M14.6 7.4c-1.8-.4-3.7.7-4.3 2.5-.5 1.4.2 3.1 1.5 3.6 1 .4 2.1-.1 2.4-1.1.3-.8-.2-1.7-1-1.9-.6-.2-1.2.2-1.4.8"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <path
        d="M13.3 6.2c3.2.5 5.3 3.5 4.7 6.8-.6 3.1-3.5 5.2-6.7 4.7-3.3-.5-5.5-3.6-4.9-6.9.4-2 1.7-3.7 3.5-4.4"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function SpotifyBrandIcon() {
  return (
    <svg viewBox="0 0 24 24" className="platform-brand-svg" aria-hidden="true">
      <circle cx="12" cy="12" r="11" fill="#1DB954" />
      <path
        d="M7.2 9.6c3.2-.9 6.8-.6 9.7.9M8 12.6c2.6-.7 5.5-.5 7.9.8M8.8 15.4c2-.5 4.2-.3 6.1.6"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

function YouTubeMusicBrandIcon() {
  return (
    <svg viewBox="0 0 24 24" className="platform-brand-svg" aria-hidden="true">
      <circle cx="12" cy="12" r="11" fill="#FF0033" />
      <circle cx="12" cy="12" r="6.4" fill="none" stroke="#FFFFFF" strokeWidth="1.4" />
      <polygon points="10.2,9 15.6,12 10.2,15" fill="#FFFFFF" />
    </svg>
  );
}

export function ListenPlatformBar({
  album,
  compact = true
}: {
  album: Album;
  compact?: boolean;
}) {
  const links = album.listenLinks ?? buildFallbackListenLinks(album);

  // Strict platform priority order: 网易云音乐 -> Spotify -> YouTube Music
  const platforms: { key: keyof ListenLinks; label: string; link: PlatformLink; icon: ReactNode }[] = [
    { key: 'netease', label: '网易云音乐', link: links.netease, icon: <NeteaseBrandIcon /> },
    { key: 'spotify', label: 'Spotify', link: links.spotify, icon: <SpotifyBrandIcon /> },
    { key: 'youtubeMusic', label: 'YouTube Music', link: links.youtubeMusic, icon: <YouTubeMusicBrandIcon /> }
  ];

  return (
    <div
      className={`listen-platform-bar ${compact ? 'listen-platform-bar--compact' : ''}`}
      role="group"
      aria-label="在音乐平台收听"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="listen-platform-group">
        {platforms.map(({ key, label, link, icon }) => {
          const actionText = link.direct ? `在 ${label} 直接打开专辑` : `在 ${label} 搜索《${album.title}》`;
          return (
            <a
              key={key}
              className={`listen-icon-btn ${link.direct ? 'is-direct' : 'is-search'} is-${key}`}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              title={actionText}
              aria-label={actionText}
            >
              {icon}
              {link.direct && <span className="listen-direct-badge" aria-hidden="true" />}
            </a>
          );
        })}
      </div>
    </div>
  );
}

export function AlbumAiReviewBlock({
  album,
  aiEnabled = false,
  mode,
  compact = false,
  request,
  onAlbumUpdated
}: {
  album: Album;
  aiEnabled?: boolean;
  mode: 'short' | 'full';
  compact?: boolean;
  request?: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated?: (album: Album) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const review = album.aiReview?.evidenceLevel === 'full' ? album.aiReview : null;
  const hasEvidence = hasAlbumReviewEvidence(album);
  const shortText = review?.shortReview ? normalizeAiInlineText(review.shortReview) : '';
  const audienceSummary = review?.audienceSummary ? normalizeAiInlineText(review.audienceSummary) : '';
  const criticSummary = review?.criticSummary ? normalizeAiInlineText(review.criticSummary) : '';

  if (mode === 'short') {
    if (!shortText) return null;
    return <p className={`clean-ai-quote ${compact ? 'od-clamp-2' : ''}`}>{shortText}</p>;
  }

  const generate = (force: boolean) => {
    if (!request || !hasEvidence) return;
    setBusy(true);
    setError('');
    void request<{ review: AlbumAiReview; album: Album }>(`/albums/${encodeURIComponent(album.id)}/review`, { force })
      .then((res) => onAlbumUpdated?.(res.album))
      .catch((e) => setError(e instanceof Error ? e.message : '生成乐评失败'))
      .finally(() => setBusy(false));
  };

  const blocks = review ? parseLongReviewBlocks(review.longReview) : [];
  const hasDossier = blocks.some((b) => b.label !== null);

  return (
    <div className="ai-critique-panel">
      <div className="ai-critique-header">
        <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
          <h4 className="od-row" style={{ '--od-gap': '6px', fontSize: 'var(--text-sm)' } as React.CSSProperties}>
            <MessageSquareQuote size={14} />
            <span>AI 乐评</span>
          </h4>
          {review && (
            <>
              <span className="model-pill">{review.model}</span>
              <span className="model-pill">基于原页乐评</span>
            </>
          )}
        </div>

        {request && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || !hasEvidence || (!aiEnabled && !review)}
            title={!hasEvidence ? '等待采集到原页乐评素材后生成' : undefined}
            onClick={() => generate(Boolean(review))}
          >
            {busy ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
            <span>{busy ? '生成中…' : review ? '重新生成' : '生成乐评'}</span>
          </button>
        )}
      </div>

      {error && (
        <p className="inline-note" style={{ margin: 0 }}>
          {error}
        </p>
      )}

      {!review ? (
        <p className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
          {!hasEvidence
            ? '等待采集到原页乐评素材后生成。'
            : aiEnabled
              ? '已采集原页乐评素材，点击「生成乐评」基于原页内容提炼档案笔记。'
              : '在「设置 → 连接」启用模型后，可基于原页乐评素材生成中文档案笔记。'}
        </p>
      ) : (
        <>
          {(audienceSummary || criticSummary) && (
            <div className="dual-perspective-grid">
              {audienceSummary && (
                <div className="perspective-card">
                  <div className="perspective-kicker">
                    <span>大众风评</span>
                    <span className="mono-num field-hint">RYM / AOTY</span>
                  </div>
                  <p className="perspective-body">{audienceSummary}</p>
                </div>
              )}
              {criticSummary && (
                <div className="perspective-card">
                  <div className="perspective-kicker">
                    <span>媒体风评</span>
                    <span className="mono-num field-hint">Pitchfork / Press</span>
                  </div>
                  <p className="perspective-body">{criticSummary}</p>
                </div>
              )}
            </div>
          )}
          {hasDossier ? (
            <div className="ai-dossier-list">
              {blocks.map((block, i) => (
                <div className="ai-dossier-item" key={i}>
                  {block.label && <span className="ai-dossier-label">{block.label}</span>}
                  <p className="ai-dossier-body">{block.body}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="ai-long-review">
              {blocks.map((block, i) => (
                <p key={i}>{block.body}</p>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
