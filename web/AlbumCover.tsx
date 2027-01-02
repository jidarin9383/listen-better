import { useState } from 'react';
import { LoaderCircle, Pause, Play } from 'lucide-react';
import type { Album } from '../shared/types';
import { togglePreview, usePreview } from './preview';

/** The cover doubles as the play button for a 30-second excerpt. */
export function AlbumCover({ album }: { album: Album }) {
  const src = album.coverUrl || `/api/albums/${encodeURIComponent(album.id)}/cover`;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const preview = usePreview(album.id);
  const { progress, track } = preview;
  const silent = album.noPreview && preview.status === 'idle';
  const status = silent ? 'missing' : preview.status;
  const active = status === 'loading' || status === 'playing' || status === 'paused';
  const caption = silent ? '' : status === 'missing' ? '没有试听' : status === 'failed' ? '没加载出来' : active ? track : '';
  const label = status === 'missing' ? `《${album.title}》没有试听` : `${status === 'playing' ? '暂停试听' : '试听'}《${album.title}》`;

  return (
    <button
      type="button"
      className={`sleeve-box cover-play ${active ? 'is-active' : ''}`.trim()}
      disabled={status === 'missing'}
      aria-label={label}
      title={caption || (silent ? undefined : '试听 30 秒')}
      onClick={() => togglePreview(album.id)}
    >
      {failedSrc !== src ? (
        <img
          loading="lazy"
          referrerPolicy="no-referrer"
          className="cover-img-fill"
          src={src}
          alt=""
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span className="bespoke-cover" style={{ padding: '10px' }}>
          <span className="bespoke-cover-title" style={{ fontSize: '0.88rem', lineHeight: 1.2 }}>
            {album.artist}
          </span>
        </span>
      )}
      {status !== 'missing' && (
        <span className="cover-play-icon" aria-hidden="true">
          {status === 'loading' ? (
            <LoaderCircle size={15} className="spin" />
          ) : status === 'playing' ? (
            <Pause size={14} fill="currentColor" strokeWidth={0} />
          ) : (
            <Play size={14} fill="currentColor" strokeWidth={0} />
          )}
        </span>
      )}
      {caption && <span className="cover-play-caption">{caption}</span>}
      {active && <span className="cover-play-bar" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />}
    </button>
  );
}
