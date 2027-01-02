import { RotateCcw } from 'lucide-react';
import type { FeedbackReaction } from '../shared/personal';
import type { Album, ListeningStatus } from '../shared/types';
import type { StatusUpdateOptions } from './AlbumCard';

interface Props {
  album: Album;
  busyKey?: string | null;
  recommendationSetId?: string;
  slotType?: 'preference' | 'exploration';
  onStatus: (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (album: Album) => void;
  onDismiss: (album: Album) => void;
}

const ANSWERS: { id: ListeningStatus; label: string; reaction?: FeedbackReaction }[] = [
  { id: 'liked', label: '喜欢', reaction: 'liked' },
  { id: 'saved', label: '想听' },
  { id: 'listened', label: '已听' }
];

/** Every answer to an album. "Not interested" is the only negative one; what it teaches depends on whether it was heard. */
export function AlbumFeedback({ album, busyKey, recommendationSetId, slotType, onStatus, onToggleExclude, onDismiss }: Props) {
  const status = album.listeningStatus ?? 'unheard';
  const busy = busyKey === `status-${album.id}` || busyKey === `exclude-${album.id}`;
  const origin = { recommendationSetId, slotType };

  if (album.excluded || status === 'skipped' || status === 'disliked') {
    return (
      <div className="listen-pills" role="group" aria-label="收听反馈">
        <button
          type="button"
          className="listen-pill"
          disabled={busy}
          onClick={() => album.excluded ? onToggleExclude(album) : onStatus(album, 'unheard', origin)}
        >
          <span className="od-row" style={{ '--od-gap': '4px' } as React.CSSProperties}>
            <RotateCcw size={11} />
            <span>恢复显示</span>
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="listen-pills" role="group" aria-label="收听反馈">
      {ANSWERS.map(({ id, label, reaction }) => {
        const active = status === id;
        return (
          <button
            key={id}
            type="button"
            className={`listen-pill ${active ? 'is-active' : ''}`.trim()}
            aria-pressed={active}
            disabled={busy}
            onClick={() => onStatus(album, active ? 'unheard' : id, { ...(!active && reaction ? { reaction } : {}), ...origin })}
          >
            {label}
          </button>
        );
      })}
      <button
        type="button"
        className="listen-pill"
        disabled={busy}
        aria-label={`对《${album.title}》不感兴趣，不再显示`}
        title="不再显示这张专辑"
        onClick={() => onDismiss(album)}
      >
        不感兴趣
      </button>
    </div>
  );
}
