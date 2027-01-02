import { useEffect, useRef, type RefObject } from 'react';

const DWELL_MS = 1200;
const reported = new Set<string>();
let waiting: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function send(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const albumIds = waiting;
  waiting = [];
  if (!albumIds.length) return;
  void fetch('/api/albums/seen', {
    method: 'POST', credentials: 'same-origin', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ albumIds })
  }).then((res) => { if (!res.ok) throw new Error(String(res.status)); })
    // Report them again the next time they come into view.
    .catch(() => { for (const id of albumIds) reported.delete(id); });
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', send);

function report(albumId: string): void {
  if (reported.has(albumId)) return;
  reported.add(albumId);
  waiting.push(albumId);
  timer ??= setTimeout(send, 1500);
}

/** Reports an album once it stayed in view long enough to be looked at, so tomorrow's page can move on. */
export function useReportSeen<T extends HTMLElement>(albumId: string, active: boolean): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !active || reported.has(albumId) || typeof IntersectionObserver === 'undefined') return;
    let dwell: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(dwell);
      if (entry!.isIntersecting && document.visibilityState === 'visible') dwell = setTimeout(() => report(albumId), DWELL_MS);
    }, { threshold: 0.6 });
    observer.observe(el);
    return () => {
      clearTimeout(dwell);
      observer.disconnect();
    };
  }, [albumId, active]);
  return ref;
}
