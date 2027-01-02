import { useEffect, useSyncExternalStore } from 'react';

export interface PreviewState {
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'failed' | 'missing';
  /** Part already played, 0 to 1. */
  progress: number;
  track: string;
}

const IDLE: PreviewState = { status: 'idle', progress: 0, track: '' };
const FAILED: PreviewState = { ...IDLE, status: 'failed' };
const MISSING: PreviewState = { ...IDLE, status: 'missing' };

/** One player for the whole page: starting an album stops the one before it. */
let audio: HTMLAudioElement | null = null;
let currentId: string | null = null;
let current = IDLE;
/** Albums whose excerpt did not work out. */
const refused = new Map<string, PreviewState>();
const shownCovers = new Map<string, number>();
const listeners = new Set<() => void>();

const previewPath = (albumId: string) => `/api/albums/${encodeURIComponent(albumId)}/preview`;

function update(next: Partial<PreviewState>): void {
  current = { ...current, ...next };
  for (const listener of listeners) listener();
}

function reset(): void {
  currentId = null;
  update(IDLE);
}

function player(): HTMLAudioElement {
  if (audio) return audio;
  const el = new Audio();
  el.addEventListener('playing', () => update({ status: 'playing' }));
  el.addEventListener('waiting', () => update({ status: 'loading' }));
  el.addEventListener('pause', () => { if (current.status === 'playing') update({ status: 'paused' }); });
  el.addEventListener('timeupdate', () => {
    if (el.duration > 0) update({ progress: el.currentTime / el.duration });
  });
  el.addEventListener('ended', reset);
  el.addEventListener('error', () => {
    const albumId = currentId;
    if (!albumId) return;
    refused.set(albumId, FAILED);
    reset();
    // The audio element does not say why, but "there is none" and "try again" are different answers.
    void fetch(previewPath(albumId), { credentials: 'same-origin' }).then(({ status }) => {
      if (status !== 404 || !refused.has(albumId)) return;
      refused.set(albumId, MISSING);
      update({});
    }).catch(() => {});
  });
  return audio = el;
}

export function togglePreview(albumId: string): void {
  if (refused.get(albumId) === MISSING) return;
  const el = player();
  if (currentId === albumId) {
    if (current.status === 'paused') void el.play().catch(() => {});
    else if (current.status === 'playing') el.pause();
    else stopPreview();
    return;
  }
  refused.delete(albumId);
  currentId = albumId;
  update({ ...IDLE, status: 'loading' });
  el.src = `${previewPath(albumId)}/audio`;
  void el.play().catch((e: Error) => {
    // The browser wants another click first.
    if (e.name === 'NotAllowedError' && currentId === albumId) update({ status: 'paused' });
  });
  void fetch(previewPath(albumId), { credentials: 'same-origin' })
    .then((res) => res.ok ? res.json() as Promise<{ track: string }> : null)
    .then((found) => { if (found && currentId === albumId) update({ track: found.track }); })
    .catch(() => {});
}

function stopPreview(): void {
  if (!audio || !currentId) return;
  reset();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The state of one album's excerpt. Music stops once no cover of the album is on the page any more. */
export function usePreview(albumId: string): PreviewState {
  useEffect(() => {
    shownCovers.set(albumId, (shownCovers.get(albumId) ?? 0) + 1);
    return () => {
      const left = shownCovers.get(albumId)! - 1;
      if (left) shownCovers.set(albumId, left);
      else shownCovers.delete(albumId);
      if (!left && currentId === albumId) stopPreview();
    };
  }, [albumId]);
  return useSyncExternalStore(subscribe, () => currentId === albumId ? current : refused.get(albumId) ?? IDLE);
}
