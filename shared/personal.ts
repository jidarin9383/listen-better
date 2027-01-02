import type { Album, SourceName } from './types.js';

export type ImportSource = 'netease' | 'spotify' | 'youtube_music' | 'rym_export' | 'generic';
export type ImportRowOutcome = 'accepted' | 'duplicate' | 'unsupported' | 'rejected';
export type FeedbackQueueState = 'unheard' | 'saved' | 'listened' | 'skipped';
export type FeedbackReaction = 'liked' | 'neutral' | 'disliked';
export type FeedbackReasonTag = 'wrong_genre' | 'too_harsh' | 'too_bland' | 'dislike_artist';
export type AvoidanceKind = 'genre' | 'descriptor' | 'artist';

export interface TasteModelWeights {
  wArtist: number;
  wGenre: number;
  wDescriptor: number;
  wQuality: number;
  wNegativePenalty: number;
  sourceTrust: Record<string, number>;
  explorationRatio: number;
}

export interface TasteLearningSummary {
  sampleCount: number;
  likedSamples: number;
  dislikedSamples: number;
  skippedSamples: number;
  activeAdaptiveWeights: boolean;
  weights: TasteModelWeights;
  backtestHitRate: number | null;
  updatedAt: string;
  manualOverrideCount: number;
}

export interface TasteEvaluation {
  /** Which engine currently ranks albums. */
  engine: 'legacy' | 'model';
  welcome: number;
  unwelcome: number;
  requiredPerSide: number;
  legacyAccuracy: number | null;
  modelAccuracy: number | null;
  history: { count: number; legacy: number; model: number }[];
}

export interface TasteModelSummary {
  evaluation: TasteEvaluation;
  samples: { explicit: number; saved: number; played: number; ignored: number; artists: number; calibration: number };
}

export interface ImportBatchSummary {
  id: string;
  source: ImportSource;
  accountAlias: string;
  fileName: string;
  fileSha256: string;
  parserVersion: string;
  status: 'committed' | 'failed';
  totalRows: number;
  acceptedCount: number;
  duplicateCount: number;
  unsupportedCount: number;
  rejectedCount: number;
  listensAdded: number;
  signalsAdded: number;
  notes: string[];
  createdAt: string;
  completedAt: string | null;
  idempotentReplay?: boolean;
}

export interface AffinityEntry {
  key: string;
  name: string;
  score: number;
  listenCount: number;
  recentListenCount: number;
  signalCount: number;
}

export interface MetadataCoverage {
  totalCandidates: number;
  eligibleCandidates: number;
  candidatesWithGenres: number;
  genreCoverageRatio: number;
  listeningEventsCount: number;
  preferenceSignalsCount: number;
  importBatchesCount: number;
  personalArtistsTotal: number;
  personalArtistsWithGenres: number;
  ambiguousArtistsCount: number;
}

export interface ArtistGenreCandidate {
  wikidataId: string;
  mbid?: string;
  label: string;
  genres: string[];
}

export interface ArtistGenreSummary {
  artistNorm: string;
  artistName: string;
  genres: string[];
  source: string;
  status: 'resolved' | 'manual' | 'ambiguous' | 'not_found' | 'pending';
  confidence: 'high' | 'medium' | 'low';
  candidates?: ArtistGenreCandidate[];
  updatedAt: string;
}

export interface EnrichmentResult {
  scannedArtists: number;
  resolvedCount: number;
  ambiguousCount: number;
  notFoundCount: number;
  remainingPendingCount: number;
  profile: TasteProfile;
}

export interface CorroborationItem {
  album: Album;
  qualifyingSources: SourceName[];
  missingSources: SourceName[];
  personalScore: number;
  matchedArtists: string[];
  matchedGenres: string[];
  searchLinks: { source: SourceName; url: string }[];
}

export interface TasteCalibrationConfig {
  version: string;
  updatedAt: string;
  preferredBuckets: string[];
  preferredStyles: string[];
  preferredSonicPoles: string[];
  hardAvoidances: string[];
  albumVotes: Record<string, {
    vote: 'like' | 'dislike' | 'unheard' | 'unsure';
    scope?: 'artist' | 'sound' | 'both';
    votedAt: string;
    artist: string;
    title: string;
    genres?: string[];
    descriptors?: string[];
  }>;
}

export interface TasteProfile {
  vocabVersion?: string;
  scoringVersion?: string;
  calibrationSummary?: { configured: boolean; hardAvoidanceCount: number; albumVoteCount: number; updatedAt: string | null };
  revision: string;
  generatedAt: string;
  coldStart: boolean;
  topArtistsLongTerm: AffinityEntry[];
  topArtistsRecent: AffinityEntry[];
  topGenres: AffinityEntry[];
  topDescriptors?: AffinityEntry[];
  avoidedGenres?: AffinityEntry[];
  avoidedDescriptors?: AffinityEntry[];
  avoidedArtists?: AffinityEntry[];
  likedCount: number;
  dislikedCount: number;
  savedCount: number;
  coverage: MetadataCoverage;
  learning?: TasteLearningSummary;
  model?: TasteModelSummary;
}

export interface RecommendationBreakdown {
  artistAffinity: number;
  genreOverlap: number;
  descriptorAffinity?: number;
  qualityScore?: number;
  referenceBoost: number;
  explorationBonus: number;
  negativePenalty?: number;
  exposurePenalty?: number;
  sourceTrustMultiplier?: number;
  totalScore: number;
  matchedArtists: string[];
  matchedGenres: string[];
  matchedDescriptors?: string[];
  penalizedFeatures?: string[];
}

export interface AlbumFitSummary {
  /** Which engine produced `score`. */
  scoredBy?: 'legacy' | 'model';
  modelScore?: number;
  modelReasons?: string[];
  scoringVersion?: string;
  evidenceConfidence?: 'high' | 'medium' | 'low';
  sparseEvidence?: boolean;
  sourceTrustMultiplier: number;
  score: number;
  tier: 'high' | 'medium' | 'low';
  artistAffinity: number;
  genreOverlap: number;
  descriptorAffinity: number;
  qualityScore: number;
  negativePenalty: number;
  matchedArtists: string[];
  matchedGenres: string[];
  matchedDescriptors: string[];
  penalizedFeatures: string[];
}

export interface RecommendationItem {
  rank: number;
  /** Praised, but by too few sources to be admitted yet. */
  discovery?: boolean;
  album: Album;
  slotType: 'preference' | 'exploration';
  matchIndex: number;
  confidence: 'high' | 'medium' | 'low';
  qualifyingSources: SourceName[];
  reasons: string[];
  breakdown: RecommendationBreakdown;
}

export interface TastePersona {
  profileRevision: string;
  summary: string;
  sonicSignatures: string[];
  preferredGenres: string[];
  avoidances: string[];
  explorationAngles: string[];
  model: string;
  generatedAt: string;
}

export interface RecommendationSet {
  id: string;
  createdAt: string;
  profileRevision: string;
  coldStart: boolean;
  preferenceSlots: number;
  explorationSlots: number;
  eligibleCount: number;
  coverage: MetadataCoverage;
  notes: string[];
  items: RecommendationItem[];
  engine?: 'ai' | 'heuristic';
  model?: string;
  persona?: TastePersona | null;
}

export interface NeteaseAlbumAttribution {
  albumKey: string;
  artist: string;
  title: string;
  candidateId: string | null;
  evidence: 'exposure' | 'positive_favorite' | 'positive_multi_track' | 'positive_cross_day_replay';
  updatedAt: string;
}

export interface NeteaseSyncResult {
  baselineEstablishedAt: string;
  lastSyncAt: string;
  newEventsAdded: number;
  newSignalsAdded: number;
  newConversions: number;
  uniqueMatched: number;
  ambiguous: number;
  unmatched: number;
  streamWarnings: string[];
}

export interface NeteaseSyncStatus {
  baselineEstablishedAt: string | null;
  lastSyncAt: string | null;
  attributions: NeteaseAlbumAttribution[];
  lastSummary: NeteaseSyncResult | null;
}

export interface CalibrationAnchorAlbum {
  id: string;
  artist: string;
  title: string;
  releaseDate?: string;
  coverUrl?: string;
  genres: string[];
  descriptors: string[];
  bucketId?: string;
  sourceHint?: string;
  inLibrary: boolean;
}

export interface TasteCalibrationResponse {
  config: TasteCalibrationConfig;
  anchors: CalibrationAnchorAlbum[];
}

/** One album the user does not care for, or a whole page they want replaced. */
export type DismissReason = 'not_interested' | 'new_page';

export interface DismissResult {
  recommendation: RecommendationSet | null;
  upNext: RecommendationItem[];
  /** Every album whose listening status changed. */
  albums: Album[];
  /** Present when the action can still be taken back. */
  undoToken?: string;
}

export interface PersonalOverview {
  calibration?: TasteCalibrationConfig | null;
  neteaseSync?: NeteaseSyncStatus | null;
  profile: TasteProfile;
  batches: ImportBatchSummary[];
  recommendations: RecommendationSet[];
  /** Unheard albums that come after the current picks. */
  upNext?: RecommendationItem[];
  artistMetadata: ArtistGenreSummary[];
  corroborationQueue: CorroborationItem[];
  persona?: TastePersona | null;
  aiEnabled?: boolean;
  fitScores?: Record<string, AlbumFitSummary>;
}

export interface CorroborationRunResult {
  mergedDuplicates: number;
  datesOrFormatsFilled: number;
  pitchforkMatched: number;
  newlySelectedCount: number;
  archivedOutOfWindowCount: number;
  directUrlsResolved: number;
  overview: PersonalOverview;
}
