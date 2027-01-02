import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertTriangle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Disc3,
  ExternalLink,
  Library,
  ListMusic,
  LoaderCircle,
  LogOut,
  Menu,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X
} from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ToastProvider, toastManager } from '@/components/ui/toast';
import type { AlbumFitSummary, DismissReason, DismissResult, PersonalOverview, RecommendationItem } from '../shared/personal';
import type {
  AiSettings,
  Album,
  ConnectionStatus,
  ExtensionState,
  ListeningStatus,
  MonthlyAiDraft,
  PatrolHealthSummary,
  Playlist,
  Run,
  Settings,
  SourceStatus
} from '../shared/types';
import './style.css';
import { AlbumCard, type StatusUpdateOptions } from './AlbumCard';
import { AlbumInspector } from './AlbumInspector';
import { ForYouPage, type NavPage, type SettingsTab } from './ForYouPage';
import { PlaylistsPage } from './PlaylistsPage';
import { SettingsPage } from './SettingsPage';
import { getWebSourceLabel } from './sourceMeta';
import { useAlbumKeyboardNav, useIsWideDesktop } from './useAlbumKeyboardNav';

const activeRun = (run: Run) => ['queued', 'running'].includes(run.status);

async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data as T;
}

function Spinner({ size = 16 }: { size?: number }) {
  return <LoaderCircle size={size} className="spin" aria-hidden="true" />;
}

function Empty({
  title,
  children,
  action
}: {
  title: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="editorial-panel" style={{ textAlign: 'center', padding: 'var(--sp-10)' }}>
      <div className="od-stack" style={{ '--od-gap': '12px', alignItems: 'center' } as React.CSSProperties}>
        <div
          style={{
            width: '52px',
            height: '52px',
            borderRadius: '50%',
            background: 'var(--bg-subtle)',
            display: 'grid',
            placeItems: 'center',
            color: 'var(--ink-tertiary)'
          }}
        >
          <Disc3 size={24} />
        </div>
        <h3 className="cjk-heading" style={{ fontSize: 'var(--text-h3)' }}>
          {title}
        </h3>
        <p className="field-hint" style={{ maxWidth: '420px', fontSize: 'var(--text-sm)' }}>
          {children}
        </p>
        {action && <div style={{ marginTop: '4px' }}>{action}</div>}
      </div>
    </div>
  );
}

function BrandEmblem() {
  return (
    <svg className="brand-emblem" width="36" height="36" viewBox="0 0 36 36" fill="none" role="img" aria-label="听点好的标志">
      <rect width="36" height="36" rx="7" fill="#121316" />
      <circle cx="18" cy="18" r="12.5" stroke="#F5F5F3" strokeOpacity="0.26" strokeWidth="1" />
      <circle cx="18" cy="18" r="9.5" stroke="#F5F5F3" strokeOpacity="0.5" strokeWidth="1" strokeDasharray="3 2" />
      <circle cx="18" cy="18" r="5.2" fill="#D6361F" />
      <circle cx="18" cy="18" r="1.7" fill="#F6F6F4" />
      <path d="M27.5 8.5L23 16" stroke="#F5F5F3" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function App() {
  const [session, setSession] = useState<{ authenticated: boolean; setupRequired: boolean; env?: 'production' | 'staging' } | null>(null);
  const [page, setPage] = useState<NavPage>('foryou');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('connect');

  const [albums, setAlbums] = useState<Album[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus | null>(null);
  const [sourceStatuses, setSourceStatuses] = useState<SourceStatus[]>([]);
  const [extensionState, setExtensionState] = useState<ExtensionState | null>(null);
  const [patrolHealth, setPatrolHealth] = useState<PatrolHealthSummary | null>(null);
  const [personal, setPersonal] = useState<PersonalOverview | null>(null);
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const [monthlyDraft, setMonthlyDraft] = useState<MonthlyAiDraft | null>(null);

  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);

  const authenticatedRef = useRef(false);
  authenticatedRef.current = Boolean(session?.authenticated);
  const errorToastIdRef = useRef<string | null>(null);

  const notify = useCallback((msg: string) => {
    if (!msg) return;
    toastManager.add({ title: msg, type: 'success', timeout: 3500 });
  }, []);

  const reportError = useCallback((msg: string) => {
    if (!msg) {
      setError('');
      if (errorToastIdRef.current) {
        toastManager.close(errorToastIdRef.current);
        errorToastIdRef.current = null;
      }
      return;
    }
    if (!authenticatedRef.current) {
      setError(msg);
      return;
    }
    if (errorToastIdRef.current) {
      toastManager.close(errorToastIdRef.current);
    }
    errorToastIdRef.current = toastManager.add({
      title: msg,
      type: 'error',
      timeout: 6000
    });
  }, []);

  const pendingBackgroundRefreshRef = useRef(false);
  const backgroundRefreshTimerRef = useRef<number | null>(null);

  const clearBackgroundRefreshTimer = useCallback(() => {
    if (backgroundRefreshTimerRef.current !== null) {
      window.clearTimeout(backgroundRefreshTimerRef.current);
      backgroundRefreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearBackgroundRefreshTimer(), [clearBackgroundRefreshTimer]);

  // Counts dismissals, so that an answer requested before one cannot bring the albums back.
  const dismissalsRef = useRef(0);
  const [leavingIds, setLeavingIds] = useState<ReadonlySet<string>>(new Set());

  const loadPersonal = useCallback(async () => {
    for (;;) {
      const startedAt = dismissalsRef.current;
      const p = await api<PersonalOverview>('/personal/overview');
      if (startedAt !== dismissalsRef.current) continue;
      setPersonal(p);
      return;
    }
  }, []);

  const lastLoadAtRef = useRef(0);

  const refreshBackground = useCallback(async () => {
    try {
      const [a, r, p, ss, ext, pers, draftRes, health] = await Promise.all([
        api<Album[]>('/albums'),
        api<Run[]>('/runs'),
        api<Playlist[]>('/playlists'),
        api<SourceStatus[]>('/sources'),
        api<ExtensionState>('/extension'),
        api<PersonalOverview>('/personal/overview'),
        api<{ draft: MonthlyAiDraft | null }>('/playlists/draft'),
        api<{ status: string; patrol?: PatrolHealthSummary }>('/health').catch(() => null)
      ]);
      lastLoadAtRef.current = Date.now();
      setAlbums(a);
      setRuns(r);
      setPlaylists(p);
      setSourceStatuses(ss);
      setExtensionState(ext);
      setPatrolHealth(health?.patrol ?? null);
      setPersonal(pers);
      setMonthlyDraft(draftRes.draft);
    } catch (e) {
      reportError((e as Error).message);
    }
  }, [reportError]);

  const scheduleBackgroundRefresh = useCallback(
    (delayMs = 2500) => {
      if (!authenticatedRef.current) return;
      pendingBackgroundRefreshRef.current = true;
      clearBackgroundRefreshTimer();
      const boundedDelay = Math.max(500, Math.min(delayMs, 30000));
      backgroundRefreshTimerRef.current = window.setTimeout(() => {
        backgroundRefreshTimerRef.current = null;
        pendingBackgroundRefreshRef.current = false;
        if (authenticatedRef.current) {
          void refreshBackground();
        }
      }, boundedDelay);
    },
    [clearBackgroundRefreshTimer, refreshBackground]
  );

  const navigate = useCallback(
    (nextPage: NavPage, nextTab?: SettingsTab) => {
      setPage(nextPage);
      if (nextTab) setSettingsTab(nextTab);
      setMobileMenu(false);
      if (pendingBackgroundRefreshRef.current) {
        pendingBackgroundRefreshRef.current = false;
        clearBackgroundRefreshTimer();
        void refreshBackground();
      }
    },
    [clearBackgroundRefreshTimer, refreshBackground]
  );

  const refreshSources = useCallback(async () => {
    await Promise.all([
      api<Album[]>('/albums').then(setAlbums),
      api<SourceStatus[]>('/sources').then(setSourceStatuses),
      api<ExtensionState>('/extension').then(setExtensionState),
      api<{ status: string; patrol?: PatrolHealthSummary }>('/health')
        .catch(() => null)
        .then((health) => setPatrolHealth(health?.patrol ?? null)),
      loadPersonal()
    ]);
  }, [loadPersonal]);

  const saveSettings = async (next: Settings) => {
    const saved = await api<Settings>('/settings', next, 'PUT');
    setSettings(saved);
    await refreshSources();
    scheduleBackgroundRefresh(2500);
  };

  const refreshPlaylists = async () => {
    await Promise.all([
      api<Album[]>('/albums').then(setAlbums),
      api<Playlist[]>('/playlists').then(setPlaylists),
      api<Run[]>('/runs').then(setRuns),
      api<{ draft: MonthlyAiDraft | null }>('/playlists/draft')
        .then(({ draft }) => setMonthlyDraft(draft))
    ]);
  };

  const load = useCallback(async () => {
    lastLoadAtRef.current = Date.now();
    setLoading(true);
    const startedAt = dismissalsRef.current;
    try {
      const [a, s, r, p, c, ss, ext, pers, aiRes, draftRes, health] = await Promise.all([
        api<Album[]>('/albums'),
        api<Settings>('/settings'),
        api<Run[]>('/runs'),
        api<Playlist[]>('/playlists'),
        api<ConnectionStatus>('/connection'),
        api<SourceStatus[]>('/sources'),
        api<ExtensionState>('/extension'),
        api<PersonalOverview>('/personal/overview'),
        api<{ settings: AiSettings }>('/ai'),
        api<{ draft: MonthlyAiDraft | null }>('/playlists/draft'),
        api<{ status: string; patrol?: PatrolHealthSummary }>('/health').catch(() => null)
      ]);
      lastLoadAtRef.current = Date.now();
      const isCurrent = startedAt === dismissalsRef.current;
      if (isCurrent) setAlbums(a);
      setSettings(s);
      setRuns(r);
      setPlaylists(p);
      setConnection(c);
      setSourceStatuses(ss);
      setExtensionState(ext);
      setPatrolHealth(health?.patrol ?? null);
      if (isCurrent) setPersonal(pers);
      setAiSettings(aiRes.settings);
      setMonthlyDraft(draftRes.draft);
    } catch (e) {
      reportError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [reportError]);

  const updateAlbumInState = useCallback((updated: Album) => {
    setAlbums((current) => current.map((a) => (a.id === updated.id ? updated : a)));
  }, []);

  useEffect(() => {
    api<{ authenticated: boolean; setupRequired: boolean; env?: 'production' | 'staging' }>('/session')
      .then((s) => {
        setSession(s);
        if (s.env === 'staging') {
          document.title = '[测试] 听点好的 · Listen Better';
        }
      })
      .catch((e) => reportError((e as Error).message));
  }, [reportError]);

  useEffect(() => {
    if (!session?.authenticated) return;
    void load();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoadAtRef.current >= 15000) {
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [session?.authenticated, load]);

  const running = runs.find(activeRun);
  useEffect(() => {
    if (!session?.authenticated || !running) return;
    let disposed = false;
    let checking = false;
    const timer = window.setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const next = await api<Run>(`/runs/${running.id}`);
        if (disposed) return;
        setRuns((current) => current.map((r) => (r.id === next.id ? next : r)));
        if (!activeRun(next)) {
          window.clearInterval(timer);
          void load();
          if (next.mode === 'auto_sync' && next.status === 'succeeded') {
            notify(next.message || '当月歌单已同步。');
          }
        }
      } catch (e) {
        if (!disposed) reportError((e as Error).message);
      } finally {
        checking = false;
      }
    }, 3000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [session?.authenticated, running?.id, load, notify, reportError]);

  useEffect(() => {
    if (connection?.loginState !== 'waiting') return;
    const timer = window.setInterval(() => {
      api<ConnectionStatus>('/connection/check', {})
        .then(setConnection)
        .catch((e) => reportError((e as Error).message));
    }, 3000);
    return () => clearInterval(timer);
  }, [connection?.loginState, reportError]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    reportError('');
    try {
      await fn();
    } catch (e) {
      reportError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleStatus = (album: Album, listeningStatus: ListeningStatus, opts?: StatusUpdateOptions) => {
    void runAction(`status-${album.id}`, async () => {
      const updated = await api<Album>(`/albums/${encodeURIComponent(album.id)}/status`, {
        listeningStatus,
        ...(opts?.reaction ? { reaction: opts.reaction } : {}),
        ...(opts?.recommendationSetId ? { recommendationSetId: opts.recommendationSetId } : {}),
        ...(opts?.slotType ? { slotType: opts.slotType } : {})
      });
      updateAlbumInState(updated);
      void loadPersonal();
    });
  };

  /** Puts new albums into the gaps, so that the ones still on the page stay where they are. */
  const keepPlaces = (shown: RecommendationItem[], next: RecommendationItem[]) => {
    const nextById = new Map(next.map((item) => [item.album.id, item]));
    const added = next.filter(({ album }) => !shown.some((item) => item.album.id === album.id));
    return [...shown.flatMap((item) => nextById.get(item.album.id) ?? added.shift() ?? []), ...added];
  };

  const applyDismissal = (res: DismissResult) => {
    const changed = new Map(res.albums.map((a) => [a.id, a]));
    setAlbums((current) => current.map((a) => changed.get(a.id) ?? a));
    setPersonal((current) => current && {
      ...current,
      upNext: keepPlaces(current.upNext ?? [], res.upNext),
      recommendations: res.recommendation
        ? [res.recommendation, ...current.recommendations.filter((set) => set.id !== res.recommendation!.id)]
        : current.recommendations
    });
  };

  const undoToastIdRef = useRef<string | null>(null);

  const handleUndoDismiss = async (undoToken: string) => {
    if (undoToastIdRef.current) toastManager.close(undoToastIdRef.current);
    dismissalsRef.current++;
    try {
      applyDismissal(await api<DismissResult>('/recommendations/dismiss/undo', { undoToken }));
    } catch (e) {
      reportError((e as Error).message);
    } finally {
      dismissalsRef.current++;
    }
  };

  const handleDismiss = async (targets: Album[], reason: DismissReason) => {
    const ids = targets.map((a) => a.id);
    if (!ids.length) return;
    dismissalsRef.current++;
    setLeavingIds((current) => new Set([...current, ...ids]));
    reportError('');
    try {
      const res = await api<DismissResult>('/recommendations/dismiss', { albumIds: ids, reason });
      applyDismissal(res);
      // Only the latest action can be taken back, so an older offer to do so must go.
      if (undoToastIdRef.current) toastManager.close(undoToastIdRef.current);
      undoToastIdRef.current = res.undoToken
        ? toastManager.add({
            title: reason === 'new_page' ? `换掉了 ${res.albums.length} 张，不会再出现` : `不再显示《${targets[0]!.title}》`,
            type: 'success',
            timeout: 8000,
            actionProps: { children: '撤销', onClick: () => void handleUndoDismiss(res.undoToken!) }
          })
        : null;
    } catch (e) {
      reportError((e as Error).message);
    } finally {
      dismissalsRef.current++;
      setLeavingIds((current) => new Set([...current].filter((id) => !ids.includes(id))));
    }
  };

  const handleToggleExclude = (album: Album) => {
    void runAction(`exclude-${album.id}`, async () => {
      const updated = await api<Album>(`/albums/${encodeURIComponent(album.id)}/exclude`, {
        excluded: !album.excluded
      });
      updateAlbumInState(updated);
      void loadPersonal();
    });
  };

  const handleBatchExclude = async (albumIds: string[]) => {
    await runAction('batch-exclude', async () => {
      const res = await api<{ updatedCount: number; albums: Album[] }>('/albums/batch-exclude', {
        albumIds,
        excluded: true
      });
      setAlbums(res.albums);
      notify(`已隐藏 ${res.updatedCount} 张专辑，可在「已隐藏」列表中随时恢复。`);
      void loadPersonal();
    });
  };

  const handleSyncNow = () => {
    void runAction('auto_sync', async () => {
      const run = await api<Run>('/runs', { mode: 'auto_sync' });
      setRuns((current) => [run, ...current.filter((r) => r.id !== run.id)]);
      notify('已开始同步当月网易云歌单，请稍候…');
      if (!activeRun(run)) await refreshPlaylists();
    });
  };

  const handlePreviewMonthlyAi = () => {
    void runAction('preview-monthly-ai', async () => {
      const res = await api<{ draft: MonthlyAiDraft }>('/playlists/preview-ai', {});
      setMonthlyDraft(res.draft);
      notify('已生成本月 AI 选单把关与连贯简介预览（尚未写入网易云）。');
    });
  };

  const attributions = personal?.neteaseSync?.attributions;
  const playedIds = useMemo(
    () => new Set((attributions ?? []).flatMap((a) => a.candidateId && a.evidence !== 'exposure' ? [a.candidateId] : [])),
    [attributions]
  );
  const newCount = albums.filter((a) => isNewAlbum(a, playedIds) && a.decision?.status === 'selected').length;
  const blockedSources = sourceStatuses.filter((s) => s.status === 'blocked');
  const blockedChallenges = extensionState?.reports.filter((r) => r.state === 'challenge') ?? [];

  const mainNav = [
    { id: 'foryou', label: '为你推荐', icon: Sparkles, count: undefined },
    { id: 'albums', label: '全部新专', icon: Library, count: newCount || undefined },
    { id: 'playlists', label: '月度歌单', icon: ListMusic, count: playlists.length || undefined }
  ] as const;

  const pageLabels: Record<NavPage, string> = {
    foryou: '为你推荐',
    albums: '全部新专',
    playlists: '月度歌单',
    settings: '设置'
  };

  if (!session || !session.authenticated) {
    return (
      <Auth
        session={session}
        error={error}
        onSuccess={() => {
          setError('');
          void api<{ authenticated: boolean; setupRequired: boolean }>('/session').then(setSession);
        }}
      />
    );
  }

  return (
    <div className={`app-shell ${railCollapsed ? 'is-rail-collapsed' : ''}`}>
      <a href="#main-workspace" className="skip-link">
        跳至主内容
      </a>

      {mobileMenu && <div className="mobile-scrim" aria-hidden="true" onClick={() => setMobileMenu(false)} />}

      <aside className={`nav-rail ${mobileMenu ? 'is-mobile-open' : ''}`} aria-label="主导航">
        <div className="rail-brand">
          <a
            className="brand-lockup"
            href="#foryou"
            onClick={(e) => {
              e.preventDefault();
              navigate('foryou');
            }}
          >
            <BrandEmblem />
            <div className="brand-titles">
              <strong className="brand-cn">听点好的</strong>
              <span className="brand-en">LISTEN BETTER</span>
              {session.env === 'staging' && <span className="staging-rail-badge">测试环境 · STAGING</span>}
            </div>
          </a>
          <button
            type="button"
            className="rail-collapse-btn"
            aria-label={railCollapsed ? '展开导航' : '收起导航'}
            title={railCollapsed ? '展开导航' : '收起导航'}
            onClick={() => setRailCollapsed((v) => !v)}
          >
            {railCollapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          </button>
        </div>

        <ul className="nav-list">
          {mainNav.map((item) => {
            const isSelected = page === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={`nav-btn ${isSelected ? 'is-active' : ''}`}
                  aria-current={isSelected ? 'page' : undefined}
                  onClick={() => navigate(item.id)}
                >
                  <span className="nav-btn-main">
                    <item.icon size={17} />
                    <span className="nav-btn-label">{item.label}</span>
                  </span>
                  {item.count !== undefined && <span className="nav-count">{item.count}</span>}
                </button>
              </li>
            );
          })}
        </ul>

        <div className="rail-footer">
          <button
            type="button"
            className={`nav-btn ${page === 'settings' ? 'is-active' : ''}`}
            aria-current={page === 'settings' ? 'page' : undefined}
            onClick={() => navigate('settings')}
          >
            <span className="nav-btn-main">
              <SlidersHorizontal size={17} />
              <span className="nav-btn-label">设置</span>
            </span>
          </button>

          <div className="rail-status-stack" aria-label="系统连接状态">
            <button
              type="button"
              className={`rail-status-pill ${connection?.loggedIn ? '' : 'is-muted-pill'}`}
              title={connection?.loggedIn ? '网易云音乐已连接 · 点击管理同步设置' : '网易云音乐未连接 · 点击前往「连接」'}
              onClick={() => navigate('settings', 'connect')}
            >
              <span className={`status-dot ${connection?.loggedIn ? '' : 'is-offline'}`} aria-hidden="true" />
              <span className="rail-status-copy">
                <span className="rail-status-primary">{connection?.loggedIn ? '网易云已连接' : '网易云未连接'}</span>
              </span>
            </button>

            <button
              type="button"
              className={`rail-status-pill ${aiSettings?.enabled ? 'is-current-surface' : 'is-muted-pill'}`}
              title={
                aiSettings?.enabled
                  ? `AI 引擎运行中：${aiSettings.provider === 'gemini' ? 'Google Gemini' : aiSettings.provider === 'ollama' ? 'oMLX 本地' : 'OpenAI 兼容'} · ${aiSettings.model}`
                  : 'AI 策展与乐评当前未启用 · 点击前往配置'
              }
              onClick={() => navigate('settings', 'connect')}
            >
              <span className={`status-dot ${aiSettings?.enabled ? '' : 'is-idle'}`} aria-hidden="true" />
              <span className="rail-status-copy">
                {aiSettings?.enabled ? (
                  <>
                    <span className="rail-status-primary">
                      {aiSettings.provider === 'gemini' ? 'Gemini' : aiSettings.provider === 'ollama' ? 'oMLX' : 'OpenAI'}
                    </span>
                    <span className="rail-status-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="rail-status-model">{aiSettings.model}</span>
                  </>
                ) : (
                  <span className="rail-status-primary">AI 乐评未启用</span>
                )}
              </span>
            </button>
          </div>

          <button
            type="button"
            className="rail-logout-btn"
            onClick={() =>
              void runAction('logout', async () => {
                pendingBackgroundRefreshRef.current = false;
                clearBackgroundRefreshTimer();
                await api('/logout', {});
                setSession({ authenticated: false, setupRequired: false });
              })
            }
          >
            <LogOut size={15} />
            <span className="logout-label">退出登录</span>
          </button>
        </div>
      </aside>

      <div className="workspace-main">
        <header className="mobile-top-bar">
          <button
            type="button"
            className="mobile-menu-btn"
            aria-label="打开导航"
            onClick={() => setMobileMenu(!mobileMenu)}
          >
            <Menu size={18} />
          </button>
          <span className="breadcrumb-current">{pageLabels[page]}</span>
        </header>

        <main id="main-workspace" className="page-content" tabIndex={-1}>
          {session.env === 'staging' && (
            <div className="staging-env-banner" role="status">
              <span className="badge badge-watch">测试环境 · STAGING</span>
              <span>当前为独立测试环境（数据与端口隔离，已默认关闭自动写入网易云与消息推送）。</span>
            </div>
          )}

          {(blockedSources.length > 0 || blockedChallenges.length > 0) && (
            <div className="challenge-strip" role="alert">
              <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              <span style={{ flex: '1 1 auto' }}>
                {(blockedChallenges.length > 0 ? blockedChallenges : blockedSources)
                  .map((s) => `${getWebSourceLabel(s.source)} 需要完成一次验证`)
                  .join(' · ')}
              </span>
              {blockedChallenges[0]?.url ? (
                <a className="btn btn-secondary btn-sm" href={blockedChallenges[0].url} target="_blank" rel="noreferrer">
                  前往验证 <ExternalLink size={12} />
                </a>
              ) : (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('settings', 'sources')}>
                  查看详情
                </button>
              )}
            </div>
          )}

          {loading && !albums.length && !personal ? (
            <div className="page-loading">
              <Spinner />
              <span>正在加载…</span>
            </div>
          ) : (
            <>
              {page === 'foryou' && (
                <ForYouPage
                  albums={albums}
                  playlists={playlists}
                  connection={connection}
                  extensionPaired={Boolean(extensionState?.paired)}
                  weeklyCheckup={extensionState?.weeklyCheckup}
                  patrolHealth={patrolHealth}
                  personal={personal}
                  busy={busy}
                  request={api}
                  onAlbumUpdated={updateAlbumInState}
                  onStatus={handleStatus}
                  onToggleExclude={handleToggleExclude}
                  onDismiss={handleDismiss}
                  leavingIds={leavingIds}
                  onPersonalUpdated={loadPersonal}
                  go={navigate}
                />
              )}

              {page === 'albums' && (
                <AlbumsPage
                  albums={albums}
                  fitScores={personal?.fitScores}
                  aiEnabled={Boolean(personal?.aiEnabled)}
                  busy={busy}
                  request={api}
                  onAlbumUpdated={updateAlbumInState}
                  onStatus={handleStatus}
                  onToggleExclude={handleToggleExclude}
                  onDismiss={handleDismiss}
                  leavingIds={leavingIds}
                  playedIds={playedIds}
                  onBatchExclude={handleBatchExclude}
                />
              )}

              {page === 'playlists' && (
                <PlaylistsPage
                  playlists={playlists}
                  albums={albums}
                  fitScores={personal?.fitScores}
                  settings={settings}
                  aiSettings={aiSettings}
                  draft={monthlyDraft}
                  loggedIn={Boolean(connection?.loggedIn)}
                  busy={busy === 'auto_sync' || Boolean(running)}
                  previewBusy={busy === 'preview-monthly-ai'}
                  request={api}
                  onSaveSettings={saveSettings}
                  onDraftChange={setMonthlyDraft}
                  onDataUpdated={refreshPlaylists}
                  onPreviewAi={handlePreviewMonthlyAi}
                  onSyncNow={handleSyncNow}
                  notify={(msg) => {
                    reportError('');
                    notify(msg);
                  }}
                  reportError={reportError}
                  goSettings={(tab) => navigate('settings', tab)}
                />
              )}

              {page === 'settings' && (
                <SettingsPage
                  tab={settingsTab}
                  onTabChange={setSettingsTab}
                  settings={settings}
                  connection={connection}
                  personal={personal}
                  runs={runs}
                  busy={busy}
                  request={api}
                  onSaveSettings={saveSettings}
                  onOpenPlaylists={() => navigate('playlists')}
                  extensionState={extensionState}
                  onExtensionUpdated={setExtensionState}
                  onAiSaved={(nextAi) => {
                    setAiSettings(nextAi);
                    setPersonal((cur) => (cur ? { ...cur, aiEnabled: nextAi.enabled } : cur));
                  }}
                  onPersonalUpdated={loadPersonal}
                  onDataUpdated={refreshSources}
                  onBackgroundQueued={scheduleBackgroundRefresh}
                  setConnection={setConnection}
                  notify={(msg) => {
                    reportError('');
                    notify(msg);
                  }}
                  reportError={reportError}
                />
              )}
            </>
          )}

          <footer className="page-footer">
            <span>听点好的 · Listen Better</span>
            <span>不迎合热歌榜，给挑剔耳朵的严肃新专策展。</span>
          </footer>
        </main>
      </div>
    </div>
  );
}

function Auth({
  session,
  error: initialError,
  onSuccess
}: {
  session: { authenticated: boolean; setupRequired: boolean } | null;
  error: string;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isSetup = Boolean(session?.setupRequired);

  return (
    <section className="auth-split-screen" aria-label="登录与初始化">
      <div className="auth-hero-pane">
        <div className="od-field" style={{ '--od-gap': '4px' } as React.CSSProperties}>
          <span className="eyebrow" style={{ color: 'var(--ink-on-dark-muted)' }}>
            听点好的 · LISTEN BETTER
          </span>
        </div>

        <div className="auth-turntable-wrap">
          <div className="hero-vinyl-platter" role="img" aria-label="黑胶唱片视觉">
            <div className="hero-vinyl-label">
              <span className="vinyl-label-rpm">33⅓ RPM · STEREO</span>
              <strong style={{ fontFamily: 'var(--font-serif)', fontSize: '0.95rem', letterSpacing: '0.03em', lineHeight: 1.1 }}>
                LISTEN
                <br />
                BETTER
              </strong>
            </div>
          </div>
        </div>

        <div className="od-stack" style={{ '--od-gap': '10px' } as React.CSSProperties}>
          <h1 className="auth-tagline-cn">不迎合热歌，只听点好的</h1>
          <p style={{ color: 'var(--ink-on-dark-muted)', fontSize: 'var(--text-body)' }}>
            聚合 AOTY、RYM 与 Pitchfork 严肃乐评，结合 AI 与你的个人品味筛选独立新专，自动同步网易云月度歌单。
          </p>
        </div>
      </div>

      <div className="auth-form-pane">
        <div />
        <div className="auth-card">
          <form
            className="od-stack"
            style={{ '--od-gap': '18px' } as React.CSSProperties}
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError('');
              try {
                await api(isSetup ? '/setup' : '/login', { password });
                onSuccess();
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="od-stack" style={{ '--od-gap': '8px' } as React.CSSProperties}>
              <h2 className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                {isSetup ? '初始化「听点好的」' : '欢迎回到「听点好的」'}
              </h2>
              <p className="field-hint" style={{ fontSize: 'var(--text-sm)' }}>
                {isSetup ? '设置至少 12 位管理员密码，开始自动收录与精选。' : '输入管理员密码，查看你的最新高分推荐。'}
              </p>
            </div>

            {(error || initialError) && (
              <div className="banner error" role="alert" style={{ marginBottom: 0 }}>
                <span>{error || initialError}</span>
              </div>
            )}

            <label className="form-field" htmlFor="password">
              <span className="field-label">{isSetup ? '管理员密码' : '密码'}</span>
              <input
                id="password"
                type="password"
                className="input-control"
                autoComplete={isSetup ? 'new-password' : 'current-password'}
                minLength={isSetup ? 12 : 1}
                placeholder={isSetup ? '至少 12 个字符' : '输入密码'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>

            <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy || !session}>
              {busy && <Spinner size={15} />}
              <span>{isSetup ? '完成初始化' : '进入「听点好的」'}</span>
              <ArrowRight size={16} />
            </button>

            <div
              style={{
                paddingTop: '14px',
                borderTop: '1px solid var(--line-subtle)',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                color: 'var(--ink-tertiary)',
                fontSize: 'var(--text-xs)'
              }}
            >
              <ShieldCheck size={15} />
              <span>自托管 · 本地存储 · 数据归你</span>
            </div>
          </form>
        </div>

        <div className="od-row" style={{ justifyContent: 'space-between', fontSize: 'var(--text-xs)', color: 'var(--ink-tertiary)' }}>
          <span>听点好的 · Listen Better</span>
        </div>
      </div>
    </section>
  );
}

const isHiddenAlbum = (a: Album) =>
  a.excluded || a.listeningStatus === 'disliked' || a.listeningStatus === 'skipped';

const isNewAlbum = (a: Album, playedIds: ReadonlySet<string>) =>
  !isHiddenAlbum(a) && (a.listeningStatus ?? 'unheard') === 'unheard' && !playedIds.has(a.id);

function AlbumsPage({
  albums,
  fitScores,
  aiEnabled,
  busy,
  request,
  onAlbumUpdated,
  onStatus,
  onToggleExclude,
  onDismiss,
  leavingIds,
  playedIds,
  onBatchExclude
}: {
  albums: Album[];
  fitScores?: Record<string, AlbumFitSummary>;
  aiEnabled: boolean;
  busy: string | null;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onAlbumUpdated: (a: Album) => void;
  onStatus: (a: Album, s: ListeningStatus, opts?: StatusUpdateOptions) => void;
  onToggleExclude: (a: Album) => void;
  onDismiss: (albums: Album[], reason: DismissReason) => Promise<void>;
  leavingIds: ReadonlySet<string>;
  /** Albums NetEase reports as really played. */
  playedIds: ReadonlySet<string>;
  onBatchExclude: (ids: string[]) => Promise<void>;
}) {
  const PAGE_SIZE = 36;
  const [filter, setFilter] = useState<'selected' | 'pending' | 'saved' | 'heard' | 'disagreement' | 'hidden'>('selected');
  // Albums answered in this view stay put until the view changes, so a click never makes one vanish.
  const [answeredHere, setAnsweredHere] = useState<ReadonlySet<string>>(new Set());
  const [sourceFilter, setSourceFilter] = useState('all');
  const [genreFilter, setGenreFilter] = useState('all');
  const [sortBy, setSortBy] = useState<'releaseDate' | 'fit' | 'topScore' | 'sourceCount'>('releaseDate');
  const [query, setQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [batchConfirm, setBatchConfirm] = useState(false);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const isWide = useIsWideDesktop(1120);

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
    setBatchConfirm(false);
    setAnsweredHere(new Set());
  }, [filter, sourceFilter, genreFilter, sortBy, query]);

  const availableSources = useMemo(() => {
    const coreRank: Record<string, number> = { aoty: 0, rym: 1, pitchfork: 2 };
    const seen = new Set<string>();
    for (const a of albums) {
      for (const s of a.sources) {
        if (s.status === 'ok') seen.add(s.source);
      }
    }
    return [...seen].sort((a, b) => (coreRank[a] ?? 9) - (coreRank[b] ?? 9) || a.localeCompare(b));
  }, [albums]);

  const availableGenres = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of albums) {
      for (const g of a.genres) {
        counts.set(g, (counts.get(g) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 30)
      .map(([g]) => g);
  }, [albums]);

  const isNew = (a: Album) => isNewAlbum(a, playedIds);
  const isHeard = (a: Album) =>
    a.listeningStatus === 'liked' || a.listeningStatus === 'listened' ||
    ((a.listeningStatus ?? 'unheard') === 'unheard' && playedIds.has(a.id));

  const answer = useCallback(
    (album: Album, status: ListeningStatus, opts?: StatusUpdateOptions) => {
      setAnsweredHere((current) => new Set([...current, album.id]));
      onStatus(album, status, opts);
    },
    [onStatus]
  );

  const normalizedMaxScore = (a: Album): number => {
    const scores = a.sources
      .filter((s) => s.status === 'ok' && s.score !== null && s.scale > 0)
      .map((s) => (s.score! / s.scale) * 100);
    return scores.length ? Math.max(...scores) : 0;
  };

  const matchesBaseFilters = (a: Album): boolean => {
    const q = query.trim().toLowerCase();
    if (
      q &&
      !`${a.artist} ${a.title} ${a.genres.join(' ')} ${a.aiReview?.shortReview ?? ''}`
        .toLowerCase()
        .includes(q)
    ) {
      return false;
    }
    if (sourceFilter !== 'all' && !a.sources.some((s) => s.source === sourceFilter && s.status === 'ok')) {
      return false;
    }
    if (genreFilter !== 'all' && !a.genres.includes(genreFilter)) {
      return false;
    }
    return true;
  };

  const pendingMatchingCount = albums.filter(
    (a) => isNew(a) && a.decision?.status === 'pending' && matchesBaseFilters(a)
  ).length;
  const totalPendingCount = albums.filter((a) => isNew(a) && a.decision?.status === 'pending').length;
  const newCount = albums.filter((a) => isNew(a) && a.decision?.status === 'selected').length;

  const filtered = albums.filter((a) => {
    if (!matchesBaseFilters(a) || leavingIds.has(a.id)) return false;
    if (filter === 'hidden') return isHiddenAlbum(a);
    const stays = answeredHere.has(a.id) && !a.excluded && a.listeningStatus !== 'skipped';
    if (isHiddenAlbum(a) && !stays) return false;
    if (filter === 'saved') return a.listeningStatus === 'saved' || stays;
    if (filter === 'heard') return isHeard(a) || stays;
    if (filter === 'disagreement') return a.decision?.status === 'disagreement';
    return a.decision?.status === filter && (isNew(a) || stays);
  });

  // Albums looked at on an earlier day without an answer follow the ones not seen yet.
  const splitsSeen = filter === 'selected' || filter === 'pending';
  const visible = useMemo(() => {
    return [...filtered].sort((a, b) => {
      if (splitsSeen && a.seenBefore !== b.seenBefore) return a.seenBefore ? 1 : -1;
      if (sortBy === 'fit') {
        const diff = (fitScores?.[b.id]?.score ?? 0) - (fitScores?.[a.id]?.score ?? 0);
        if (diff !== 0) return diff;
      } else if (sortBy === 'topScore') {
        const diff = normalizedMaxScore(b) - normalizedMaxScore(a);
        if (diff !== 0) return diff;
      } else if (sortBy === 'sourceCount') {
        const cntA = a.sources.filter((s) => s.status === 'ok').length;
        const cntB = b.sources.filter((s) => s.status === 'ok').length;
        if (cntB !== cntA) return cntB - cntA;
      }
      const dateA = a.releaseDate || '';
      const dateB = b.releaseDate || '';
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      return `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`);
    });
  }, [filtered, sortBy, fitScores, splitsSeen]);
  const firstSeenId = splitsSeen ? visible.find((a) => a.seenBefore)?.id : undefined;

  const paginated = useMemo(() => visible.slice(0, visibleLimit), [visible, visibleLimit]);
  const paginatedMap = useMemo(() => new Map(paginated.map((a) => [a.id, a])), [paginated]);
  const paginatedIds = useMemo(() => paginated.map((a) => a.id), [paginated]);

  const toggleQuickStatus = useCallback(
    (id: string, target: 'liked' | 'saved' | 'listened') => {
      const alb = paginatedMap.get(id);
      if (!alb) return;
      const cur = alb.listeningStatus ?? 'unheard';
      const next: ListeningStatus = cur === target ? 'unheard' : target;
      answer(alb, next, {
        ...(next === 'liked' ? { reaction: 'liked' as const } : {})
      });
    },
    [paginatedMap, answer]
  );

  const handleInspectById = useCallback(
    (id: string) => {
      if (isWide) {
        setInspectedId((cur) => (cur === id ? null : id));
      } else {
        const card = document.querySelector(`[data-album-id="${id.replace(/"/g, '\\"')}"] .clean-card-footer .btn-ghost`);
        if (card instanceof HTMLElement) card.click();
      }
    },
    [isWide]
  );

  const { focusedId, setFocusedId } = useAlbumKeyboardNav({
    albumIds: paginatedIds,
    onLike: (id) => toggleQuickStatus(id, 'liked'),
    onSave: (id) => toggleQuickStatus(id, 'saved'),
    onListened: (id) => toggleQuickStatus(id, 'listened'),
    onDismiss: (id) => {
      const album = paginatedMap.get(id);
      if (album) dismissOne(album);
    },
    onInspect: handleInspectById,
    onEscape: () => {
      if (inspectedId) {
        setInspectedId(null);
        return true;
      }
      return false;
    }
  });

  useEffect(() => {
    if (inspectedId) setFocusedId(inspectedId);
  }, [inspectedId, setFocusedId]);

  function dismissOne(album: Album) {
    const idx = visible.findIndex((a) => a.id === album.id);
    setInspectedId((cur) => (cur === album.id ? (visible[idx + 1] ?? visible[idx - 1])?.id ?? null : cur));
    void onDismiss([album], 'not_interested');
  }

  const unanswered = paginated.filter(isNew);
  // Passing on the last of the admitted albums would leave an empty page, so go on to the pool.
  const continuesInPool = filter === 'selected' && visible.length <= paginated.length && pendingMatchingCount > 0;
  const inspectedIdx = inspectedId ? visible.findIndex((a) => a.id === inspectedId) : -1;
  const inspectedAlbum = inspectedIdx >= 0 ? visible[inspectedIdx] : undefined;

  const hiddenCount = albums.filter(isHiddenAlbum).length;
  const tabs = [
    ['selected', newCount > 0 ? `没听过 (${newCount})` : '没听过'],
    ['pending', totalPendingCount > 0 ? `发现池 (${totalPendingCount})` : '发现池'],
    ['saved', '想听'],
    ['heard', '听过与喜欢'],
    ['disagreement', '评分分歧']
  ] as const;

  const hasExtraFilters = sourceFilter !== 'all' || genreFilter !== 'all' || sortBy !== 'releaseDate';

  return (
    <>
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">全部新专</h1>
        </div>
        {paginated.length > 0 && (
          <span className="kb-hint-bar" aria-hidden="true">
            快捷键：J / K 切换 · P 试听 · L 喜欢 · S 想听 · E 已听 · N 不感兴趣 · Enter 详情
          </span>
        )}
      </div>

      <div className="filter-toolbar">
        <div className="filter-toolbar-row">
          <div className="segmented-tabs" role="group" aria-label="专辑筛选" style={{ flexWrap: 'wrap' }}>
            {tabs.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`seg-tab ${filter === id ? 'is-active' : ''}`}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="od-row" style={{ '--od-gap': '8px' } as React.CSSProperties}>
            <Search size={14} style={{ color: 'var(--ink-tertiary)' }} />
            <input
              id="lib-search-input"
              type="search"
              className="input-control"
              style={{ width: '200px', padding: '6px 10px', fontSize: 'var(--text-sm)' }}
              aria-label="搜索专辑、艺人或流派"
              placeholder="搜索专辑、艺人或流派…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setQuery('')}>
                清空
              </button>
            )}
          </div>
        </div>

        <div className="albums-toolbar-sub">
          <div className="albums-filter-row">
            <Select
              value={sourceFilter}
              onValueChange={(value) => {
                if (value) setSourceFilter(value);
              }}
            >
              <SelectTrigger size="sm" aria-label="按来源筛选" className="w-auto min-w-[124px] bg-card font-medium">
                <SelectValue>
                  {sourceFilter === 'all' ? '全部来源' : `来源：${getWebSourceLabel(sourceFilter)}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">全部来源</SelectItem>
                {availableSources.map((src) => (
                  <SelectItem key={src} value={src}>
                    来源：{getWebSourceLabel(src)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={genreFilter}
              onValueChange={(value) => {
                if (value) setGenreFilter(value);
              }}
            >
              <SelectTrigger size="sm" aria-label="按流派筛选" className="w-auto min-w-[132px] max-w-[220px] bg-card font-medium">
                <SelectValue>
                  {genreFilter === 'all' ? '全部流派' : genreFilter}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">全部流派</SelectItem>
                {availableGenres.map((genre) => (
                  <SelectItem key={genre} value={genre}>
                    {genre}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={sortBy}
              onValueChange={(value) => {
                if (value) setSortBy(value as 'releaseDate' | 'fit' | 'topScore' | 'sourceCount');
              }}
            >
              <SelectTrigger size="sm" aria-label="排序方式" className="w-auto min-w-[124px] bg-card font-medium">
                <SelectValue>
                  {sortBy === 'fit' ? '按契合度' : sortBy === 'releaseDate' ? '按发行日期' : sortBy === 'topScore' ? '按最高评分' : '按来源数量'}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="fit">按契合度</SelectItem>
                <SelectItem value="releaseDate">按发行日期</SelectItem>
                <SelectItem value="topScore">按最高评分</SelectItem>
                <SelectItem value="sourceCount">按来源数量</SelectItem>
              </SelectPopup>
            </Select>

            {hasExtraFilters && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setSourceFilter('all');
                  setGenreFilter('all');
                  setSortBy('releaseDate');
                }}
              >
                重置筛选
              </button>
            )}
          </div>

          <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
            {filter === 'pending' && visible.length > 0 && (
              !batchConfirm ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy === 'batch-exclude'}
                  onClick={() => setBatchConfirm(true)}
                >
                  批量隐藏当前 {visible.length} 张
                </button>
              ) : (
                <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy === 'batch-exclude'}
                    onClick={() => {
                      setBatchConfirm(false);
                      void onBatchExclude(visible.slice(0, 200).map((a) => a.id));
                    }}
                  >
                    {busy === 'batch-exclude' ? <Spinner size={12} /> : null}
                    <span>确认隐藏 {Math.min(200, visible.length)} 张</span>
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBatchConfirm(false)}>
                    取消
                  </button>
                </div>
              )
            )}

            {hiddenCount > 0 && (
              <button
                type="button"
                className={`listen-pill ${filter === 'hidden' ? 'is-active' : ''}`}
                onClick={() => setFilter(filter === 'hidden' ? 'selected' : 'hidden')}
              >
                已隐藏 ({hiddenCount})
              </button>
            )}
          </div>
        </div>
      </div>

      {paginated.length > 0 ? (
        <>
          <div className="clean-card-grid">
            {paginated.map((album) => (
              <React.Fragment key={album.id}>
                {album.id === firstSeenId && (
                  <h2 className="clean-grid-divider">之前看过、还没表态（{visible.filter((a) => a.seenBefore).length} 张）</h2>
                )}
                <AlbumCard
                  album={album}
                  fitScore={fitScores?.[album.id]?.score}
                  fitTier={fitScores?.[album.id]?.tier}
                  aiEnabled={aiEnabled}
                  busyKey={busy}
                  isFocused={focusedId === album.id}
                  isInspected={isWide && inspectedId === album.id}
                  onInspect={isWide ? (a) => setInspectedId((cur) => (cur === a.id ? null : a.id)) : undefined}
                  request={request}
                  onAlbumUpdated={onAlbumUpdated}
                  onStatus={answer}
                  onToggleExclude={onToggleExclude}
                  onDismiss={dismissOne}
                />
              </React.Fragment>
            ))}
          </div>

          <div className="load-more-bar">
            {(filter === 'selected' || filter === 'pending') && unanswered.length > 0 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                title="上面没表态的专辑不再出现"
                onClick={() => {
                  setInspectedId(null);
                  setAnsweredHere(new Set());
                  setVisibleLimit(PAGE_SIZE);
                  void onDismiss(unanswered, 'new_page');
                  if (continuesInPool) setFilter('pending');
                  window.scrollTo({ top: 0 });
                }}
              >
                {continuesInPool ? '都不感兴趣，接着看发现池' : '都不感兴趣，换一批'}（{unanswered.length} 张）
              </button>
            )}
            {visible.length > paginated.length && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setVisibleLimit((n) => n + PAGE_SIZE)}
                >
                  加载更多（剩余 {visible.length - paginated.length} 张）
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setVisibleLimit(visible.length)}
                >
                  全部展开（{visible.length}）
                </button>
              </>
            )}
          </div>
        </>
      ) : (
        <Empty
          title={query || hasExtraFilters ? '当前筛选下没有匹配的专辑' : filter === 'selected' ? '暂时没有新入选的专辑' : '当前分类暂无专辑'}
          action={
            <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
              {filter !== 'pending' && pendingMatchingCount > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setFilter('pending')}
                >
                  查看 {pendingMatchingCount} 张发现池专辑
                </button>
              )}
              {(query || filter !== 'selected' || hasExtraFilters) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setQuery('');
                    setFilter('selected');
                    setSourceFilter('all');
                    setGenreFilter('all');
                    setSortBy('releaseDate');
                  }}
                >
                  返回没听过的新专
                </button>
              )}
            </div>
          }
        >
          {filter === 'selected' && pendingMatchingCount > 0
            ? '「发现池」里还有未听过的新专，仅评价较少。'
            : query || hasExtraFilters
              ? '试试放宽来源、流派筛选或更换搜索词。'
              : '打开 Chrome 浏览音乐榜单或等待每日自动巡检后，专辑会自动出现在这里。'}
        </Empty>
      )}

      {isWide && inspectedAlbum && (
        <AlbumInspector
          album={inspectedAlbum}
          index={inspectedIdx}
          total={visible.length}
          fitScore={fitScores?.[inspectedAlbum.id]?.score}
          fitSummary={fitScores?.[inspectedAlbum.id]}
          aiEnabled={aiEnabled}
          busyKey={busy}
          request={request}
          onAlbumUpdated={onAlbumUpdated}
          onStatus={answer}
          onToggleExclude={onToggleExclude}
          onDismiss={dismissOne}
          onPrev={() => inspectedIdx > 0 && setInspectedId(visible[inspectedIdx - 1]!.id)}
          onNext={() => {
            if (inspectedIdx < visible.length - 1) {
              const nextIdx = inspectedIdx + 1;
              if (nextIdx >= visibleLimit) setVisibleLimit((n) => n + PAGE_SIZE);
              setInspectedId(visible[nextIdx]!.id);
            }
          }}
          onClose={() => setInspectedId(null)}
        />
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ToastProvider position="bottom-right">
      <App />
    </ToastProvider>
  </React.StrictMode>
);
