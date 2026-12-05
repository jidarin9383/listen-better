import { useEffect, useState } from 'react';
import { ArrowDownToLine, Check, ChevronRight, Headphones, LoaderCircle, Plus, Radio, RefreshCw, RotateCcw, Sparkles, Upload, X } from 'lucide-react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs';
import type { AvoidanceKind, ImportBatchSummary, ImportSource, NeteaseAlbumAttribution, NeteaseSyncResult, PersonalOverview } from '../shared/personal';
import type { AiSettings, ConnectionStatus, CoreSourceName, Run, RunMode, Settings } from '../shared/types';
import { AiPanel } from './AiPanel';
import { CapturePanel } from './CapturePanel';
import { ExtensionPanel } from './ExtensionPanel';
import { PatrolPanel } from './PatrolPanel';
import { TasteCalibrationPanel } from './TasteCalibrationPanel';
import { TelegramPanel } from './TelegramPanel';
import { getWebSourceMeta, getWebSourceName } from './sourceMeta';
import type { SettingsTab } from './ForYouPage';

interface Props {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  settings: Settings | null;
  connection: ConnectionStatus | null;
  personal: PersonalOverview | null;
  runs: Run[];
  busy: string | null;
  request: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  onSaveSettings: (next: Settings) => Promise<void>;
  onSyncNow: () => void;
  onAiSaved: (settings: AiSettings) => void;
  onPersonalUpdated: () => Promise<void>;
  onDataUpdated: () => Promise<void>;
  setConnection: (c: ConnectionStatus) => void;
  notify: (msg: string) => void;
  reportError: (msg: string) => void;
}

const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'connect', label: '连接与同步' },
  { id: 'taste', label: '口味数据' },
  { id: 'rules', label: '入选门槛' },
  { id: 'advanced', label: 'AI 与高级' }
];

const sourceNames: Record<CoreSourceName, string> = { aoty: 'AOTY', rym: 'RYM', pitchfork: 'Pitchfork' };
const sourceOrder: CoreSourceName[] = ['aoty', 'rym', 'pitchfork'];

const importSourceOptions: { id: ImportSource; label: string; hint: string; placeholder: string }[] = [
  {
    id: 'netease',
    label: '网易云音乐',
    hint: '支持歌单 CSV / JSON，或每行输入「艺人 - 曲目/专辑」。',
    placeholder: 'Radiohead - In Rainbows\nSlowdive - Souvlaki'
  },
  {
    id: 'spotify',
    label: 'Spotify',
    hint: '支持 Exportify / TuneMyMusic 导出的 CSV，以及 Streaming_History_Audio_*.json。',
    placeholder: '粘贴导出的 CSV 或 JSON 内容'
  },
  {
    id: 'youtube_music',
    label: 'YouTube Music',
    hint: '支持 Google Takeout 的 watch-history.json 或播放列表 CSV。',
    placeholder: '粘贴 watch-history.json 或 CSV 内容'
  },
  {
    id: 'rym_export',
    label: 'RYM / AOTY 评分表',
    hint: '支持含 Artist、Title、Rating 列的 CSV 导出文件。',
    placeholder: 'Artist,Title,Rating\nRadiohead,In Rainbows,4.5'
  },
  {
    id: 'generic',
    label: '通用 CSV / JSON',
    hint: '支持含 artist、title/album、genres 等字段的文件。',
    placeholder: 'artist,title,genres\nChat Pile,God\'s Country,Noise Rock'
  }
];

function detectImportSource(fileName: string, content: string): ImportSource | null {
  const name = fileName.toLowerCase();
  const head = content.slice(0, 600).toLowerCase();
  const firstLine = head.split(/\r?\n/, 1)[0] ?? '';
  if (/spotify|streaming_history|yourlibrary/.test(name) || /spotify\s*-\s*id|spotify id|track uri|master_metadata_track_name/.test(head)) {
    return 'spotify';
  }
  if (/watch-history|youtube/.test(name) || /"header"\s*:\s*"youtube music"/i.test(head)) {
    return 'youtube_music';
  }
  if (/\brym\b|\baoty\b/.test(name) || /first name\s*,\s*last name|rym album id/.test(firstLine)) {
    return 'rym_export';
  }
  if (/netease|163|网易/.test(name) || /"playlist"\s*:\s*\{\s*"tracks"/.test(head)) {
    return 'netease';
  }
  return null;
}

const runModeNames: Record<RunMode, string> = {
  auto_sync: '自动同步歌单',
  library_preview: '歌单匹配预览',
  sync: '写入歌单',
  refresh: '来源刷新',
  preview: '全流程预览'
};

const runStateNames: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  waiting_verification: '需要验证',
  partial: '部分完成',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消'
};

const fmtTime = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

function MetadataSettings() {
  return (
    <section className="rules-section" aria-labelledby="metadata-settings-title">
      <div className="section-bar">
        <h2 id="metadata-settings-title" className="cjk-heading">元数据与风格标签补全</h2>
      </div>
      <p>MusicBrainz 默认启用，无需 API Key。补齐首发日和流派标签，并识别重制、现场与合辑等发行版本。</p>
    </section>
  );
}

export function SettingsPage({
  tab,
  onTabChange,
  settings,
  connection,
  personal,
  runs,
  busy,
  request,
  onSaveSettings,
  onSyncNow,
  onAiSaved,
  onPersonalUpdated,
  onDataUpdated,
  setConnection,
  notify,
  reportError
}: Props) {
  const [localBusy, setLocalBusy] = useState('');
  const [appId, setAppId] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [playlistPattern, setPlaylistPattern] = useState(settings?.playlist.namePattern ?? '高分新专辑｜YYYY-MM');
  const [playlistMax, setPlaylistMax] = useState(settings?.playlist.maxAlbumsPerMonth ?? 12);
  const [playlistAiCurated, setPlaylistAiCurated] = useState(settings?.playlist.aiCurated ?? true);
  const [playlistAiDesc, setPlaylistAiDesc] = useState(settings?.playlist.aiDescription ?? true);

  // Rules draft
  const [rulesDraft, setRulesDraft] = useState<Settings | null>(settings);
  useEffect(() => {
    setRulesDraft(settings);
    if (settings) {
      setPlaylistPattern(settings.playlist.namePattern);
      setPlaylistMax(settings.playlist.maxAlbumsPerMonth ?? 12);
      setPlaylistAiCurated(settings.playlist.aiCurated ?? true);
      setPlaylistAiDesc(settings.playlist.aiDescription ?? true);
    }
  }, [settings]);

  // Taste favorite & import states
  const [favArtist, setFavArtist] = useState('');
  const [favGenres, setFavGenres] = useState('');
  const [importSource, setImportSource] = useState<ImportSource>('netease');
  const [accountAlias, setAccountAlias] = useState('');
  const [fileName, setFileName] = useState('netease-favorites.txt');
  const [content, setContent] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);

  useEffect(() => {
    if (content) setPasteOpen(true);
  }, [content]);

  async function runLocal(key: string, fn: () => Promise<void>) {
    setLocalBusy(key);
    reportError('');
    try {
      await fn();
    } catch (e) {
      reportError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setLocalBusy('');
    }
  }

  const profile = personal?.profile;
  const neteaseSync = personal?.neteaseSync ?? null;
  const ambiguousArtists = (personal?.artistMetadata ?? []).filter((m) => m.status === 'ambiguous');
  const activeImportMeta = importSourceOptions.find((o) => o.id === importSource) ?? importSourceOptions[0]!;

  const attributionLabel = (evidence: NeteaseAlbumAttribution['evidence']): string => {
    if (evidence === 'positive_favorite') return '红心收藏';
    if (evidence === 'positive_cross_day_replay') return '跨日回听';
    if (evidence === 'positive_multi_track') return '多曲收听';
    return '已曝光';
  };

  const handleNeteaseTasteSync = () =>
    void runLocal('ncm-taste-sync', async () => {
      const res = await request<{ sync: NeteaseSyncResult; overview: PersonalOverview }>('/personal/netease/sync', {});
      await onPersonalUpdated();
      const s = res.sync;
      notify(
        `网易云同步完成：新增 ${s.newEventsAdded} 条收听、${s.newSignalsAdded} 条口味信号、${s.newConversions} 张推荐转化。`
      );
    });

  return (
    <>
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">设置</h1>
        </div>
      </div>

      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (next) onTabChange(next as SettingsTab);
        }}
        className="mb-6"
      >
        <TabsList aria-label="设置分类" className="max-w-full flex-wrap border border-border bg-muted/80">
          {SETTINGS_TABS.map((item) => (
            <TabsTab key={item.id} value={item.id} className="px-3.5 text-sm font-medium">
              {item.label}
            </TabsTab>
          ))}
        </TabsList>
      </Tabs>

      {/* 1. CONNECT & AUTO SYNC */}
      {tab === 'connect' && (
        <div className="od-stack" style={{ '--od-gap': '24px' } as React.CSSProperties}>
          <section className="rules-section" aria-labelledby="conn-netease-title">
            <div className="section-bar">
              <div className="od-row" style={{ '--od-gap': '12px' } as React.CSSProperties}>
                <div
                  style={{
                    width: '44px',
                    height: '44px',
                    borderRadius: '50%',
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid var(--accent-border)',
                    display: 'grid',
                    placeItems: 'center',
                    flexShrink: 0
                  }}
                >
                  <Headphones size={20} />
                </div>
                <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
                  <h2 id="conn-netease-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                    网易云音乐
                  </h2>
                  <span className={`badge ${connection?.loggedIn ? 'badge-pass' : connection?.configured ? 'badge-watch' : 'badge-excluded'}`}>
                    {connection?.loggedIn ? '已连接' : connection?.configured ? '等待扫码' : '未配置'}
                  </span>
                </div>
              </div>

              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                {connection?.loggedIn && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={!!busy || !!localBusy}
                      onClick={handleNeteaseTasteSync}
                    >
                      {localBusy === 'ncm-taste-sync' ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
                      <span>{localBusy === 'ncm-taste-sync' ? '同步口味中…' : '同步听歌口味'}</span>
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || !!localBusy} onClick={onSyncNow}>
                      <ArrowDownToLine size={14} />
                      <span>立即同步歌单</span>
                    </button>
                  </>
                )}
                {connection?.configured && !connection?.loggedIn && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!!localBusy}
                    onClick={() =>
                      void runLocal('ncm-login', async () => {
                        setConnection(await request<ConnectionStatus>('/connection/login', {}));
                      })
                    }
                  >
                    {localBusy === 'ncm-login' ? <LoaderCircle size={14} className="spin" /> : <Radio size={14} />}
                    <span>扫码登录</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!!localBusy}
                  onClick={() =>
                    void runLocal('ncm-check', async () => {
                      setConnection(await request<ConnectionStatus>('/connection/check', {}));
                    })
                  }
                >
                  检查连接
                </button>
              </div>
            </div>

            {connection?.message && (
              <p style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)', marginBottom: 'var(--sp-4)' }}>
                {connection.message}
              </p>
            )}

            {neteaseSync?.lastSyncAt && (
              <div className="ncm-sync-box" style={{ marginBottom: 'var(--sp-4)' }}>
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                  <span className="field-label">听歌口味同步</span>
                  <span className="field-hint mono-num" style={{ fontSize: 'var(--text-xs)' }}>
                    上次：{new Date(neteaseSync.lastSyncAt).toLocaleString('zh-CN')}
                  </span>
                </div>
                {neteaseSync.lastSummary && (
                  <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                    <span className="clean-genre-chip mono-num">收听 +{neteaseSync.lastSummary.newEventsAdded}</span>
                    <span className="clean-genre-chip mono-num">偏好 +{neteaseSync.lastSummary.newSignalsAdded}</span>
                    <span className="clean-genre-chip mono-num">转化 +{neteaseSync.lastSummary.newConversions}</span>
                  </div>
                )}
                {neteaseSync.lastSummary?.streamWarnings.length ? (
                  <div className="ncm-sync-warnings" role="note">
                    {neteaseSync.lastSummary.streamWarnings.join('；')}
                  </div>
                ) : null}
              </div>
            )}

            {settings && (
              <div style={{ marginBottom: 'var(--sp-4)' }}>
                <ToggleSwitchRow
                  checked={settings.autoSyncPlaylist ?? true}
                  disabled={!!localBusy}
                  onCheckedChange={(checked) => {
                    const next = { ...settings, autoSyncPlaylist: checked };
                    void runLocal('auto-sync-toggle', async () => {
                      await onSaveSettings(next);
                      notify(checked ? '已开启自动同步歌单。' : '已暂停自动同步歌单。');
                    });
                  }}
                  label="有新入选专辑时，自动同步写入当月网易云歌单"
                />
              </div>
            )}

            {connection?.qrCodeUrl && connection.loginState === 'waiting' && (
              <div className="rule-source-box" style={{ marginBottom: 'var(--sp-4)' }}>
                <div className="od-row" style={{ '--od-gap': '20px', flexWrap: 'wrap' } as React.CSSProperties}>
                  <img className="qr-preview-img" src={connection.qrCodeUrl} alt="网易云音乐登录二维码" />
                  <div className="od-stack" style={{ '--od-gap': '6px', flex: '1 1 220px' } as React.CSSProperties}>
                    <strong style={{ fontSize: 'var(--text-body)' }}>用网易云音乐 App 扫码授权</strong>
                    <span className="field-hint">手机确认后会自动完成连接。</span>
                    <div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          void runLocal('ncm-cancel', async () => {
                            setConnection(await request<ConnectionStatus>('/connection/cancel', {}));
                          })
                        }
                      >
                        关闭二维码
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            <Collapsible
              defaultOpen={!connection?.configured}
              style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)' }}
            >
              <CollapsibleTrigger className="group flex w-full cursor-pointer items-center justify-between text-left text-sm font-semibold text-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>歌单命名与开发者凭据</span>
                  <span className="field-hint ml-1.5 font-normal">
                    {connection?.configured ? '已配置' : '首次连接网易云需填写'}
                  </span>
                </span>
              </CollapsibleTrigger>

              <CollapsiblePanel>
                <div className="od-stack" style={{ '--od-gap': '16px', marginTop: 'var(--sp-4)' } as React.CSSProperties}>
                  {settings && (
                    <form
                      className="od-stack"
                      style={{ '--od-gap': '12px' } as React.CSSProperties}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void runLocal('save-pattern', async () => {
                          await onSaveSettings({
                            ...settings,
                            playlist: {
                              ...settings.playlist,
                              namePattern: playlistPattern,
                              maxAlbumsPerMonth: playlistMax,
                              aiCurated: playlistAiCurated,
                              aiDescription: playlistAiDesc
                            }
                          });
                          notify('月度歌单命名与 AI 规则已更新。');
                        });
                      }}
                    >
                      <div className="od-row" style={{ '--od-gap': '10px', flexWrap: 'wrap', alignItems: 'flex-end' } as React.CSSProperties}>
                        <label className="form-field" style={{ flex: '1 1 240px' }}>
                          <span className="field-label">月度歌单名称模板（需包含 YYYY-MM）</span>
                          <input
                            required
                            className="input-control"
                            value={playlistPattern}
                            onChange={(e) => setPlaylistPattern(e.target.value)}
                          />
                        </label>
                        <label className="form-field" style={{ width: '130px' }}>
                          <span className="field-label">单月入单上限（张）</span>
                          <input
                            type="number"
                            min={1}
                            max={50}
                            required
                            className="input-control mono-num"
                            value={playlistMax}
                            onChange={(e) => setPlaylistMax(Number(e.target.value))}
                          />
                        </label>
                        <button type="submit" className="btn btn-secondary btn-sm" disabled={localBusy === 'save-pattern'}>
                          保存歌单设置
                        </button>
                      </div>
                      <div className="od-cluster" style={{ '--od-gap': '16px' } as React.CSSProperties}>
                        <ToggleSwitchRow
                          checked={playlistAiCurated}
                          onCheckedChange={setPlaylistAiCurated}
                          label="由 AI 对达标新专做月度入单把关（避免强塞风格碰撞专辑）"
                        />
                        <ToggleSwitchRow
                          checked={playlistAiDesc}
                          onCheckedChange={setPlaylistAiDesc}
                          label="由 AI 撰写连贯的月度歌单导语（替代流水账罗列）"
                        />
                      </div>
                    </form>
                  )}

                  <form
                    style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)' }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runLocal('configure-ncm', async () => {
                        setConnection(await request<ConnectionStatus>('/connection/configure', { appId, privateKey }));
                        setPrivateKey('');
                        setAppId('');
                        notify('开发者凭据已保存。');
                      });
                    }}
                  >
                    <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '16px', marginBottom: 'var(--sp-4)' } as React.CSSProperties}>
                      <label className="form-field">
                        <span className="field-label">App ID</span>
                        <input
                          required
                          className="input-control mono-num"
                          value={appId}
                          onChange={(e) => setAppId(e.target.value)}
                          autoComplete="off"
                        />
                      </label>
                      <label className="form-field">
                        <span className="field-label">私钥</span>
                        <textarea
                          required
                          className="textarea-control mono-num"
                          value={privateKey}
                          onChange={(e) => setPrivateKey(e.target.value)}
                          placeholder="粘贴开发者私钥"
                          rows={3}
                          autoComplete="off"
                        />
                      </label>
                    </div>
                    <button type="submit" className="btn btn-secondary btn-sm" disabled={localBusy === 'configure-ncm'}>
                      保存凭据
                    </button>
                  </form>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </section>

          <MetadataSettings />
          <PatrolPanel request={request} onTargetsUpdated={onDataUpdated} notify={notify} reportError={reportError} />
          <ExtensionPanel request={request} onChanged={onDataUpdated} notify={notify} reportError={reportError} />
          <TelegramPanel request={request} notify={notify} reportError={reportError} />
        </div>
      )}

      {/* 2. TASTE SOURCES */}
      {tab === 'taste' && (
        <div className="od-stack" style={{ '--od-gap': '24px' } as React.CSSProperties}>
          <TasteCalibrationPanel
            request={request}
            onPersonalUpdated={onPersonalUpdated}
            notify={notify}
            reportError={reportError}
          />

          <section className="rules-section" aria-labelledby="taste-netease-sync-title">
            <div className="section-bar">
              <div className="od-stack" style={{ '--od-gap': '3px' } as React.CSSProperties}>
                <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                  <h2 id="taste-netease-sync-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                    网易云听歌同步
                  </h2>
                  <span className={`badge ${connection?.loggedIn ? 'badge-pass' : 'badge-excluded'}`}>
                    {connection?.loggedIn ? '已连接' : '未连接'}
                  </span>
                </div>
                <p className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                  同步红心、最近播放与歌单，自动更新口味。
                </p>
              </div>
              <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                {connection?.loggedIn ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!!busy || !!localBusy}
                    onClick={handleNeteaseTasteSync}
                  >
                    {localBusy === 'ncm-taste-sync' ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
                    <span>{localBusy === 'ncm-taste-sync' ? '同步中…' : '立即同步'}</span>
                  </button>
                ) : (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onTabChange('connect')}>
                    <span>去连接网易云</span>
                  </button>
                )}
              </div>
            </div>

            {neteaseSync?.lastSyncAt ? (
              <div className="od-stack" style={{ '--od-gap': '12px' } as React.CSSProperties}>
                <div className="learning-metrics-grid">
                  <div className="learning-metric-box">
                    <span className="field-hint">上次同步</span>
                    <strong className="mono-num" style={{ fontSize: '0.84rem' }}>
                      {new Date(neteaseSync.lastSyncAt).toLocaleString('zh-CN')}
                    </strong>
                  </div>
                  <div className="learning-metric-box">
                    <span className="field-hint">新增收听 / 偏好 / 转化</span>
                    <strong className="mono-num">
                      {neteaseSync.lastSummary
                        ? `${neteaseSync.lastSummary.newEventsAdded} / ${neteaseSync.lastSummary.newSignalsAdded} / ${neteaseSync.lastSummary.newConversions}`
                        : '—'}
                    </strong>
                  </div>
                  <div className="learning-metric-box">
                    <span className="field-hint">已识别专辑</span>
                    <strong className="mono-num">{neteaseSync.attributions.length} 张</strong>
                  </div>
                </div>

                {neteaseSync.lastSummary?.streamWarnings.length ? (
                  <div className="ncm-sync-warnings" role="note">
                    {neteaseSync.lastSummary.streamWarnings.join('；')}
                  </div>
                ) : null}

                {neteaseSync.attributions.length > 0 && (
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {neteaseSync.attributions.slice(0, 10).map((att) => (
                      <span
                        key={att.albumKey}
                        className={`badge ${att.evidence === 'exposure' ? 'badge-excluded' : 'badge-pass'}`}
                      >
                        {att.artist}《{att.title}》· {attributionLabel(att.evidence)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>
                尚未同步过，连接网易云后可一键拉取。
              </p>
            )}
          </section>

          <section className="rules-section" aria-labelledby="taste-seeds-title">
            <div className="section-bar">
              <h2 id="taste-seeds-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                常听艺人偏好
              </h2>
            </div>

            <form
              className="seed-form-inline"
              onSubmit={(e) => {
                e.preventDefault();
                if (!favArtist.trim()) return;
                const name = favArtist.trim();
                void runLocal('fav-add', async () => {
                  await request('/personal/favorites', {
                    artist: name,
                    genres: favGenres
                      .split(/[,，/]+/)
                      .map((s) => s.trim())
                      .filter(Boolean)
                  });
                  setFavArtist('');
                  setFavGenres('');
                  await onPersonalUpdated();
                  notify(`已添加「${name}」，正在更新推荐。`);
                });
              }}
            >
              <label className="form-field">
                <span className="field-label">艺人名称 *</span>
                <input
                  required
                  className="input-control"
                  placeholder="如 Radiohead / 窦唯"
                  value={favArtist}
                  onChange={(e) => setFavArtist(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="field-label">风格标签（可选）</span>
                <input
                  className="input-control"
                  placeholder="如 Art Rock, Shoegaze"
                  value={favGenres}
                  onChange={(e) => setFavGenres(e.target.value)}
                />
              </label>
              <button type="submit" className="btn btn-primary" disabled={!!localBusy}>
                <Plus size={14} />
                <span>添加</span>
              </button>
            </form>

            {profile && profile.topArtistsLongTerm.length > 0 && (
              <div className="od-cluster" style={{ '--od-gap': '6px', marginTop: 'var(--sp-4)' } as React.CSSProperties}>
                {profile.topArtistsLongTerm.slice(0, 14).map((a) => (
                  <span className="clean-genre-chip" key={a.key}>
                    {a.name}
                  </span>
                ))}
              </div>
            )}
          </section>

          {profile?.learning && (
            <section className="rules-section" aria-labelledby="taste-learning-title">
              <div className="section-bar">
                <div className="od-cluster" style={{ '--od-gap': '10px' } as React.CSSProperties}>
                  <h2 id="taste-learning-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                    推荐算法学习状态
                  </h2>
                  <span className={`badge ${profile.learning.activeAdaptiveWeights ? 'badge-pass' : 'badge-watch'}`}>
                    {profile.learning.activeAdaptiveWeights
                      ? '自适应权重生效中'
                      : `先验权重（再积累 ${Math.max(0, 5 - profile.learning.sampleCount)} 条明确反馈开启）`}
                  </span>
                </div>

                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={!!localBusy}
                  onClick={() =>
                    void runLocal('learning-reset', async () => {
                      await request('/personal/learning/reset', {});
                      await onPersonalUpdated();
                      notify('已重置算法学习权重与避雷覆盖标记。');
                    })
                  }
                >
                  <RotateCcw size={13} />
                  <span>重置学习权重</span>
                </button>
              </div>

              <div className="learning-metrics-grid">
                <div className="learning-metric-box">
                  <span className="field-hint">已标注专辑（喜欢 / 不合口味）</span>
                  <strong className="mono-num">
                    {profile.learning.likedSamples} / {profile.learning.dislikedSamples}
                    {profile.learning.skippedSamples > 0 ? ` · 跳过 ${profile.learning.skippedSamples}` : ''}
                  </strong>
                </div>
                <div className="learning-metric-box">
                  <span className="field-hint">推荐命中参考率</span>
                  <strong className="mono-num">
                    {profile.learning.backtestHitRate !== null
                      ? `${Math.round(profile.learning.backtestHitRate * 100)}%`
                      : '待更多正负样本'}
                  </strong>
                </div>
                <div className="learning-metric-box">
                  <span className="field-hint">探索推荐占比</span>
                  <strong className="mono-num">{Math.round(profile.learning.weights.explorationRatio * 100)}%</strong>
                </div>
              </div>

              <Collapsible style={{ marginTop: 'var(--sp-3)' }}>
                <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>查看算法权重详情</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="od-stack" style={{ '--od-gap': '10px', marginTop: 'var(--sp-3)' } as React.CSSProperties}>
                    <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                      <span className="clean-genre-chip mono-num">艺人权重 {profile.learning.weights.wArtist.toFixed(2)}</span>
                      <span className="clean-genre-chip mono-num">流派权重 {profile.learning.weights.wGenre.toFixed(2)}</span>
                      <span className="clean-genre-chip mono-num">听感权重 {profile.learning.weights.wDescriptor.toFixed(2)}</span>
                      <span className="clean-genre-chip mono-num">避雷惩罚 {profile.learning.weights.wNegativePenalty.toFixed(2)}</span>
                    </div>
                    {Object.keys(profile.learning.weights.sourceTrust).length > 0 && (
                      <div className="od-cluster" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                        <span className="field-hint" style={{ fontSize: 'var(--text-xs)' }}>站点契合度校准：</span>
                        {Object.entries(profile.learning.weights.sourceTrust).map(([src, trust]) => (
                          <span className="clean-genre-chip mono-num" key={src}>
                            {getWebSourceName(src)}: ×{trust.toFixed(2)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </CollapsiblePanel>
              </Collapsible>

              {(profile.topDescriptors?.length ?? 0) > 0 && (
                <div className="od-stack" style={{ '--od-gap': '6px', marginTop: 'var(--sp-4)' } as React.CSSProperties}>
                  <span className="field-hint">偏爱听感质感</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {profile.topDescriptors!.slice(0, 12).map((d) => (
                      <span className="sonic-chip" key={d.key}>
                        {d.name}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {((profile.avoidedGenres?.length ?? 0) > 0 ||
                (profile.avoidedDescriptors?.length ?? 0) > 0 ||
                (profile.avoidedArtists?.length ?? 0) > 0) && (
                <div className="od-stack" style={{ '--od-gap': '8px', marginTop: 'var(--sp-4)', paddingTop: 'var(--sp-3)', borderTop: '1px solid var(--line-subtle)' } as React.CSSProperties}>
                  <span className="field-hint">已习得的避雷方向（点击 × 可移除误判）</span>
                  <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                    {(
                      [
                        ...(profile.avoidedGenres ?? []).map((x) => ({ kind: 'genre' as AvoidanceKind, prefix: '流派', ...x })),
                        ...(profile.avoidedDescriptors ?? []).map((x) => ({ kind: 'descriptor' as AvoidanceKind, prefix: '质感', ...x })),
                        ...(profile.avoidedArtists ?? []).map((x) => ({ kind: 'artist' as AvoidanceKind, prefix: '艺人', ...x }))
                      ]
                    ).map((item) => (
                      <span className="avoid-chip" key={`${item.kind}:${item.key}`}>
                        <span>
                          {item.prefix} · {item.name}
                        </span>
                        <button
                          type="button"
                          className="avoid-chip-remove"
                          aria-label={`移除避雷 ${item.name}`}
                          disabled={!!localBusy}
                          onClick={() =>
                            void runLocal(`avoid-del-${item.kind}-${item.key}`, async () => {
                              await request(
                                `/personal/avoidances/${item.kind}/${encodeURIComponent(item.key)}`,
                                undefined,
                                'DELETE'
                              );
                              await onPersonalUpdated();
                              notify(`已移除避雷标签「${item.name}」。`);
                            })
                          }
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {ambiguousArtists.length > 0 && (
            <section className="disambig-card" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <strong style={{ fontSize: 'var(--text-sm)', color: 'var(--warn-ink)' }}>
                同名艺人流派确认（{ambiguousArtists.length} 位）
              </strong>
              <div className="od-stack" style={{ '--od-gap': '10px' } as React.CSSProperties}>
                {ambiguousArtists.map((a) => (
                  <div
                    key={a.artistNorm}
                    className="od-row"
                    style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', borderTop: '1px solid var(--warn-border)', paddingTop: '10px' }}
                  >
                    <span style={{ fontSize: 'var(--text-sm)' }}>
                      <strong>{a.artistName}</strong> 请选择匹配的艺人档案：
                    </span>
                    <div className="od-cluster" style={{ '--od-gap': '6px' } as React.CSSProperties}>
                      {(a.candidates ?? []).map((cand) => (
                        <button
                          key={cand.wikidataId}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={!cand.genres.length || localBusy === `manual-${a.artistNorm}`}
                          onClick={() =>
                            void runLocal(`manual-${a.artistNorm}`, async () => {
                              await request(`/personal/artists/${encodeURIComponent(a.artistNorm)}/genres`, {
                                artistName: a.artistName,
                                genres: cand.genres
                              });
                              await onPersonalUpdated();
                              notify(`已确认 ${a.artistName} 风格标签。`);
                            })
                          }
                        >
                          {cand.label}（{cand.genres.slice(0, 3).join(' / ') || '无标签'}）
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="rules-section" aria-labelledby="taste-import-title">
            <div className="section-bar">
              <h2 id="taste-import-title" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                导入听歌历史或歌单
              </h2>
            </div>

            <form
              className="od-stack"
              style={{ '--od-gap': '16px' } as React.CSSProperties}
              onSubmit={(e) => {
                e.preventDefault();
                if (!content.trim()) return;
                void runLocal('import', async () => {
                  const res = await request<{ batch: ImportBatchSummary }>('/personal/imports', {
                    source: importSource,
                    accountAlias: accountAlias.trim() || 'default',
                    fileName: fileName.trim() || `${importSource}-import`,
                    content
                  });
                  setContent('');
                  await onPersonalUpdated();
                  notify(
                    res.batch.idempotentReplay
                      ? '该文件已导入过。'
                      : `已导入 ${res.batch.acceptedCount} 条记录，正在后台更新推荐。`
                  );
                });
              }}
            >
              <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '16px' } as React.CSSProperties}>
                <div className="form-field">
                  <span className="field-label">来源格式</span>
                  <Select
                    value={importSource}
                    onValueChange={(value) => {
                      if (!value) return;
                      const s = value as ImportSource;
                      setImportSource(s);
                      if (!content.trim() || /-import$|-favorites\.txt$/.test(fileName)) {
                        setFileName(`${s}-import`);
                      }
                    }}
                  >
                    <SelectTrigger aria-label="来源格式" className="bg-card">
                      <SelectValue>{activeImportMeta.label}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {importSourceOptions.map((o) => (
                        <SelectItem key={o.id} value={o.id}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <small className="field-hint">{activeImportMeta.hint}</small>
                </div>

                <div className="dropzone-box">
                  <strong>选择本地导出文件</strong>
                  <span className="field-hint">支持 .json / .csv / .txt，自动去重且仅存本机</span>
                  <div style={{ marginTop: '6px' }}>
                    <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
                      <Upload size={14} />
                      <span>{content && fileName ? `已选：${fileName}` : '选择文件'}</span>
                      <input
                        type="file"
                        accept=".json,.csv,.txt"
                        hidden
                        onChange={async (e) => {
                          const inputEl = e.currentTarget;
                          const file = inputEl.files?.[0];
                          if (!file) return;
                          const fileText = await file.text();
                          setFileName(file.name);
                          setContent(fileText);
                          const detected = detectImportSource(file.name, fileText);
                          if (detected) setImportSource(detected);
                          inputEl.value = '';
                        }}
                      />
                    </label>
                  </div>
                </div>
              </div>

              <Collapsible open={pasteOpen} onOpenChange={setPasteOpen}>
                <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>或直接粘贴导出文本 / 歌单列表</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="od-stack" style={{ '--od-gap': '12px', marginTop: 'var(--sp-3)' } as React.CSSProperties}>
                    <textarea
                      rows={4}
                      className="textarea-control mono-num"
                      style={{ fontSize: 'var(--text-xs)' }}
                      placeholder={activeImportMeta.placeholder}
                      value={content}
                      onChange={(e) => setContent(e.target.value)}
                    />
                    <label className="form-field" style={{ maxWidth: '280px' }}>
                      <span className="field-label">账号别名（多账号去重时填写，可留空）</span>
                      <input
                        className="input-control"
                        placeholder="default"
                        value={accountAlias}
                        onChange={(e) => setAccountAlias(e.target.value)}
                      />
                    </label>
                  </div>
                </CollapsiblePanel>
              </Collapsible>

              <div className="od-row" style={{ justifyContent: 'flex-end' }}>
                <button type="submit" className="btn btn-primary btn-sm" disabled={!!localBusy || !content.trim()}>
                  <Upload size={14} />
                  <span>导入记录</span>
                </button>
              </div>
            </form>

            {(personal?.batches.length ?? 0) > 0 && (
              <Collapsible style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)', marginTop: 'var(--sp-4)' }}>
                <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                  <span>已导入批次（{personal!.batches.length} 批）</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="od-stack" style={{ '--od-gap': '8px', marginTop: 'var(--sp-3)' } as React.CSSProperties}>
                    {personal!.batches.map((b) => (
                      <div
                        key={b.id}
                        className="od-row"
                        style={{ justifyContent: 'space-between', flexWrap: 'wrap', padding: '8px 12px', background: 'var(--bg-canvas)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--line-subtle)', fontSize: 'var(--text-xs)' }}
                      >
                        <span className="mono-num">
                          {b.fileName} · {fmtTime(b.createdAt)}
                        </span>
                        <span className="field-hint">新增 {b.acceptedCount} 条</span>
                      </div>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            )}
          </section>
        </div>
      )}

      {/* 3. THRESHOLDS & RULES */}
      {tab === 'rules' && rulesDraft && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runLocal('save-rules', async () => {
              await onSaveSettings(rulesDraft);
              notify('入选门槛已保存，列表已重算。');
            });
          }}
        >
          <section className="rules-section" aria-labelledby="rules-heading">
            <div className="section-bar">
              <h2 id="rules-heading" className="cjk-heading" style={{ fontSize: 'var(--text-h2)' }}>
                筛选门槛
              </h2>
            </div>

            <div style={{ marginBottom: 'var(--sp-5)' }}>
              <ToggleSwitchRow
                checked={rulesDraft.allowSingleSourceAcclaim ?? true}
                onCheckedChange={(checked) => setRulesDraft({ ...rulesDraft, allowSingleSourceAcclaim: checked })}
                label="单站高口碑直接入选（Metacritic ≥ 80 且 ≥ 4 评，Pitchfork BNM / ≥ 8.3，豆瓣 ≥ 8.3 且 ≥ 1000 票，RYM / AOTY 高分高票）"
              />
            </div>

            <div className="rule-source-grid">
              {sourceOrder.map((source) => {
                const t = rulesDraft.thresholds[source];
                const updateThreshold = (key: string, val: number | boolean) =>
                  setRulesDraft({
                    ...rulesDraft,
                    thresholds: { ...rulesDraft.thresholds, [source]: { ...rulesDraft.thresholds[source], [key]: val } }
                  });
                return (
                  <div className="rule-source-box" key={source}>
                    <div className="od-row" style={{ justifyContent: 'space-between' }}>
                      <strong>{sourceNames[source]}</strong>
                      <ToggleSwitchRow
                        checked={rulesDraft.sources[source]}
                        onCheckedChange={(checked) =>
                          setRulesDraft({
                            ...rulesDraft,
                            sources: { ...rulesDraft.sources, [source]: checked }
                          })
                        }
                        label="启用"
                      />
                    </div>

                    <label className="form-field">
                      <span className="field-label">入选分数 ≥</span>
                      <input
                        type="number"
                        className="input-control mono-num"
                        required
                        min={0}
                        max={source === 'aoty' ? 100 : source === 'rym' ? 5 : 10}
                        step={source === 'aoty' ? 1 : 0.1}
                        value={t.score}
                        onChange={(e) => updateThreshold('score', Number(e.target.value))}
                      />
                    </label>

                    {source !== 'pitchfork' ? (
                      <label className="form-field">
                        <span className="field-label">最低票数</span>
                        <input
                          type="number"
                          className="input-control mono-num"
                          required
                          min={0}
                          value={rulesDraft.thresholds[source].votes}
                          onChange={(e) => updateThreshold('votes', Number(e.target.value))}
                        />
                      </label>
                    ) : (
                      <ToggleSwitchRow
                        checked={rulesDraft.thresholds.pitchfork.allowBnm}
                        onCheckedChange={(checked) => updateThreshold('allowBnm', checked)}
                        label="直接入选 Best New Music"
                        className="py-1.5"
                      />
                    )}

                    <label className="form-field">
                      <span className="field-label">评分分歧警告线 &lt;</span>
                      <input
                        type="number"
                        className="input-control mono-num"
                        required
                        min={0}
                        max={source === 'aoty' ? 100 : source === 'rym' ? 5 : 10}
                        step={source === 'aoty' ? 1 : 0.1}
                        value={t.negative}
                        onChange={(e) => updateThreshold('negative', Number(e.target.value))}
                      />
                    </label>
                  </div>
                );
              })}
            </div>

            <div style={{ marginTop: 'var(--sp-5)', marginBottom: 'var(--sp-5)', paddingTop: 'var(--sp-4)', borderTop: '1px solid var(--line-subtle)' }}>
              <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', marginBottom: 'var(--sp-3)', gap: '8px' }}>
                <h3 className="cjk-heading" style={{ fontSize: 'var(--text-base)' }}>
                  服务端与扩展数据源门槛
                </h3>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onTabChange('connect')}>
                  管理巡检站点 <ChevronRight size={13} />
                </button>
              </div>
              <p className="field-hint" style={{ margin: '0 0 var(--sp-3)' }}>
                Metacritic、Fantano、豆瓣音乐、Stereogum、The Quietus 和 ListenBrainz 艺人雷达默认由服务端采集。采集开关在「连接与同步」，这里控制各来源如何参与入选。
              </p>
              {(() => {
                const extraIds = Object.keys(rulesDraft.extraSources ?? {});
                if (!extraIds.length) return null;
                return (
                  <div className="rule-source-grid">
                    {extraIds.map((sourceId) => {
                      const meta = getWebSourceMeta(sourceId);
                      const cur = rulesDraft.extraSources?.[sourceId] ?? { enabled: true };
                      const updateExtra = (patch: Partial<NonNullable<Settings['extraSources']>[string]>) =>
                        setRulesDraft({
                          ...rulesDraft,
                          extraSources: {
                            ...(rulesDraft.extraSources ?? {}),
                            [sourceId]: { ...cur, ...patch }
                          }
                        });
                      const isEditorial = meta?.role === 'editorial' || (!meta && cur.scoreThreshold === undefined);
                      const maxScale = meta?.scale ?? 10;
                      return (
                        <div className="rule-source-box" key={sourceId}>
                          <div className="od-row" style={{ justifyContent: 'space-between', gap: '8px' }}>
                            <strong>{getWebSourceName(sourceId)}</strong>
                            {sourceId !== 'listenbrainz' && (
                              <ToggleSwitchRow
                                checked={cur.enabled}
                                onCheckedChange={(checked) => updateExtra({ enabled: checked })}
                                label="启用"
                              />
                            )}
                          </div>

                          {sourceId === 'listenbrainz' ? (
                            <ToggleSwitchRow
                              checked={cur.enabled}
                              onCheckedChange={(checked) => updateExtra({ enabled: checked })}
                              label="常听艺人新专雷达（命中后需至少一个质量来源印证才入围，遇到偏低评分会标记为分歧）"
                              className="mt-2 text-xs"
                            />
                          ) : isEditorial ? (
                            <ToggleSwitchRow
                              checked={Boolean(cur.countTowardSelection)}
                              onCheckedChange={(checked) => updateExtra({ countTowardSelection: checked })}
                              label="计入跨站入选票数"
                              className="mt-2 text-xs"
                            />
                          ) : (
                            <>
                              <label className="form-field">
                                <span className="field-label">入选分数 ≥（满分 {maxScale}）</span>
                                <input
                                  type="number"
                                  className="input-control mono-num"
                                  min={0}
                                  max={maxScale}
                                  step={maxScale === 100 ? 1 : 0.1}
                                  value={cur.scoreThreshold ?? meta?.defaultScore ?? 8}
                                  onChange={(e) => updateExtra({ scoreThreshold: Number(e.target.value) })}
                                />
                              </label>
                              <label className="form-field">
                                <span className="field-label">分歧警告线 &lt;（0 关闭）</span>
                                <input
                                  type="number"
                                  className="input-control mono-num"
                                  min={0}
                                  max={maxScale}
                                  step={maxScale === 100 ? 1 : 0.1}
                                  value={cur.negativeThreshold ?? meta?.defaultNegative ?? 0}
                                  onChange={(e) => updateExtra({ negativeThreshold: Number(e.target.value) })}
                                />
                              </label>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>

            <div className="od-grid" style={{ '--od-cols': 2, '--od-gap': '16px', marginBottom: 'var(--sp-4)' } as React.CSSProperties}>
              <label className="form-field">
                <span className="field-label">收录时间范围（仅看最近多少天内发行）</span>
                <input
                  type="number"
                  className="input-control mono-num"
                  min={1}
                  max={365}
                  required
                  value={rulesDraft.lookbackDays}
                  onChange={(e) => setRulesDraft({ ...rulesDraft, lookbackDays: Number(e.target.value) })}
                />
              </label>
            </div>

            <Collapsible style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)', marginBottom: 'var(--sp-4)' }}>
              <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-secondary-foreground hover:text-foreground">
                <ChevronRight className="size-3.5 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                <span>更多细项参数</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="od-stack" style={{ '--od-gap': '14px', marginTop: 'var(--sp-4)' } as React.CSSProperties}>
                  <ToggleSwitchRow
                    checked={rulesDraft.allowApproximateVotes ?? true}
                    onCheckedChange={(checked) => setRulesDraft({ ...rulesDraft, allowApproximateVotes: checked })}
                    label="计入估算票数（如 RYM 榜单中的 6k 票）"
                  />
                  <div className="od-grid" style={{ '--od-cols': 3, '--od-gap': '16px' } as React.CSSProperties}>
                    <label className="form-field">
                      <span className="field-label">跨站共识最少达标数</span>
                      <input
                        type="number"
                        className="input-control mono-num"
                        min={1}
                        max={3}
                        required
                        value={rulesDraft.minSources}
                        onChange={(e) => setRulesDraft({ ...rulesDraft, minSources: Number(e.target.value) })}
                      />
                    </label>
                    <label className="form-field">
                      <span className="field-label">发行沉淀天数</span>
                      <input
                        type="number"
                        className="input-control mono-num"
                        min={0}
                        max={365}
                        required
                        value={rulesDraft.minimumAgeDays}
                        onChange={(e) => setRulesDraft({ ...rulesDraft, minimumAgeDays: Number(e.target.value) })}
                      />
                    </label>
                    <label className="form-field">
                      <span className="field-label">抓取限流间隔（毫秒）</span>
                      <input
                        type="number"
                        className="input-control mono-num"
                        min={6000}
                        step={100}
                        required
                        value={rulesDraft.requestDelayMs}
                        onChange={(e) => setRulesDraft({ ...rulesDraft, requestDelayMs: Number(e.target.value) })}
                      />
                    </label>
                  </div>
                </div>
              </CollapsiblePanel>
            </Collapsible>

            <div className="od-row" style={{ justifyContent: 'flex-end' }}>
              <button type="submit" className="btn btn-primary" disabled={localBusy === 'save-rules'}>
                {localBusy === 'save-rules' ? <SpinnerTiny /> : <Check size={15} />}
                <span>保存设置</span>
              </button>
            </div>
          </section>
        </form>
      )}

      {/* 4. AI & ADVANCED TROUBLESHOOTING */}
      {tab === 'advanced' && (
        <div className="od-stack" style={{ '--od-gap': '16px' } as React.CSSProperties}>
          <AiPanel request={request} onSaved={onAiSaved} />

          <Collapsible className="manual-records-disclosure overflow-hidden">
            <CollapsibleTrigger className="manual-records-summary group flex w-full cursor-pointer items-center justify-between text-left">
              <span className="manual-records-title">
                <ChevronRight size={15} className="transition-transform duration-200 group-data-panel-open:rotate-90" aria-hidden="true" />
                <span>手动来源入口与后台记录</span>
              </span>
              <span className="manual-records-meta">
                AOTY · RYM · P4K · {runs.length ? `${runs.length} 条任务记录` : '暂无任务记录'}
              </span>
            </CollapsibleTrigger>

            <CollapsiblePanel>
              <div className="manual-records-body">
                <CapturePanel request={request} onCaptured={onDataUpdated} />

                <div style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--sp-4)' }}>
                  <div className="od-row" style={{ justifyContent: 'space-between', marginBottom: 'var(--sp-3)', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 'var(--text-sm)' }}>最近自动同步与任务记录</strong>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={localBusy === 'trigger-auto'}
                      onClick={() =>
                        void runLocal('trigger-auto', async () => {
                          await request('/automation/run', {});
                          notify('已触发后台流水线更新，稍后可查看结果。');
                        })
                      }
                    >
                      <Sparkles size={12} />
                      <span>立即检查并更新全部结果</span>
                    </button>
                  </div>

                  {runs.length > 0 ? (
                    <div className="od-stack" style={{ '--od-gap': '8px' } as React.CSSProperties}>
                      {runs.slice(0, 8).map((r) => (
                        <Collapsible
                          key={r.id}
                          style={{
                            background: 'var(--bg-surface)',
                            border: '1px solid var(--line-subtle)',
                            borderRadius: 'var(--radius-sm)',
                            padding: '10px 14px'
                          }}
                        >
                          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center justify-between gap-2 text-left text-xs">
                            <span className="inline-flex items-center gap-1.5">
                              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
                              <span>
                                <strong>{runModeNames[r.mode]}</strong> · {runStateNames[r.status] ?? r.status}
                                {r.message ? ` — ${r.message}` : ''}
                              </span>
                            </span>
                            <span className="mono-num field-hint shrink-0">{fmtTime(r.startedAt)}</span>
                          </CollapsibleTrigger>
                          <CollapsiblePanel>
                            <div className="log-console" style={{ marginTop: '8px', maxHeight: '180px' }}>
                              {r.logs.map((log, i) => (
                                <div className="log-line" key={i}>
                                  <span className="log-ts">{new Date(log.at).toLocaleTimeString('zh-CN')}</span>
                                  <span>{log.message}</span>
                                </div>
                              ))}
                            </div>
                          </CollapsiblePanel>
                        </Collapsible>
                      ))}
                    </div>
                  ) : (
                    <p className="field-hint">暂无后台同步记录。</p>
                  )}
                </div>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      )}
    </>
  );
}

function ToggleSwitchRow({
  checked,
  disabled,
  onCheckedChange,
  label,
  className
}: {
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  className?: string;
}) {
  return (
    <label className={`toggle-wrap select-none ${disabled ? 'cursor-not-allowed opacity-65' : ''} ${className ?? ''}`.trim()}>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
      <span>{label}</span>
    </label>
  );
}

function SpinnerTiny() {
  return <LoaderCircle size={14} className="spin" aria-hidden="true" />;
}
