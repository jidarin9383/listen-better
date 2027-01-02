import { useCallback, useEffect, useState } from 'react';
import { togglePreview } from './preview';

export function useIsWideDesktop(minWidth = 1120): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(`(min-width: ${minWidth}px)`).matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(`(min-width: ${minWidth}px)`);
    setWide(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setWide(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [minWidth]);

  return wide;
}

interface KeyboardNavOptions {
  albumIds: string[];
  onLike: (id: string) => void;
  onSave: (id: string) => void;
  onListened: (id: string) => void;
  onDismiss: (id: string) => void;
  onInspect: (id: string) => void;
  onEscape?: () => boolean | void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function useAlbumKeyboardNav({
  albumIds,
  onLike,
  onSave,
  onListened,
  onDismiss,
  onInspect,
  onEscape
}: KeyboardNavOptions): { focusedId: string | null; setFocusedId: (id: string | null) => void } {
  const [focusedId, setFocusedId] = useState<string | null>(null);

  useEffect(() => {
    if (focusedId && !albumIds.includes(focusedId)) {
      setFocusedId(null);
    }
  }, [albumIds, focusedId]);

  const focusCard = useCallback((id: string) => {
    setFocusedId(id);
    if (typeof document === 'undefined') return;
    const selector =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? `[data-album-id="${CSS.escape(id)}"]`
        : `[data-album-id="${id.replace(/"/g, '\\"')}"]`;
    const el = document.querySelector(selector);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      const key = e.key;
      if (key === 'Escape') {
        const handled = onEscape?.();
        if (!handled) setFocusedId(null);
        return;
      }

      if (!albumIds.length) return;

      if (key === 'j' || key === 'J' || key === 'ArrowDown') {
        e.preventDefault();
        const curIdx = focusedId ? albumIds.indexOf(focusedId) : -1;
        const nextIdx = curIdx < 0 ? 0 : Math.min(albumIds.length - 1, curIdx + 1);
        focusCard(albumIds[nextIdx]!);
        return;
      }

      if (key === 'k' || key === 'K' || key === 'ArrowUp') {
        e.preventDefault();
        const curIdx = focusedId ? albumIds.indexOf(focusedId) : 0;
        const prevIdx = curIdx <= 0 ? 0 : curIdx - 1;
        focusCard(albumIds[prevIdx]!);
        return;
      }

      const targetId = focusedId ?? albumIds[0];
      if (!targetId) return;

      if (key === 'l' || key === 'L') {
        e.preventDefault();
        onLike(targetId);
      } else if (key === 's' || key === 'S') {
        e.preventDefault();
        onSave(targetId);
      } else if (key === 'e' || key === 'E') {
        e.preventDefault();
        onListened(targetId);
      } else if (key === 'p' || key === 'P') {
        e.preventDefault();
        togglePreview(targetId);
      } else if (key === 'n' || key === 'N') {
        e.preventDefault();
        onDismiss(targetId);
      } else if ((key === 'o' || key === 'O' || (key === 'Enter' && focusedId && e.target === document.body))) {
        e.preventDefault();
        onInspect(targetId);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [albumIds, focusedId, focusCard, onLike, onSave, onListened, onDismiss, onInspect, onEscape]);

  return { focusedId, setFocusedId };
}
