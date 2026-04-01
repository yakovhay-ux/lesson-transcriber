export const JOB_STATUSES = [
  'uploading',
  'uploaded',
  'queued',
  'chunking',
  'transcribing',
  'raw_extracting',
  'stitching',
  'merging_raw',
  'formatting',
  'processing',
  'completed',
  'error',
  'cancelled',
  'partial_failure',
] as const;

export const CHUNK_STATUSES = [
  'pending',
  'queued',
  'processing',
  'completed',
  'error',
  'skipped',
] as const;

export const JOB_NOTIFICATION_STATES = [
  'pending',
  'sent',
  'failed',
  'skipped',
] as const;

export const CLIENT_PLATFORMS = [
  'web',
  'desktop-pwa',
  'android',
  'system',
] as const;

export const PROVIDER_NAMES = ['gemini'] as const;

export const TRANSCRIPT_ARTIFACT_KINDS = ['raw', 'formatted'] as const;

export const TRANSCRIPT_ARTIFACT_STATUSES = [
  'pending',
  'processing',
  'completed',
  'error',
] as const;

export const STITCHING_WARNING_CODES = [
  'no_confident_overlap_found',
  'ambiguous_overlap_kept',
  'overlap_removed',
  'chunk_sequence_gap_detected',
  'missing_completed_chunk',
  'global_dedup_applied',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobNotificationState = (typeof JOB_NOTIFICATION_STATES)[number];
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export type ChunkStatus = (typeof CHUNK_STATUSES)[number];
export type TranscriptArtifactKind = (typeof TRANSCRIPT_ARTIFACT_KINDS)[number];
export type TranscriptArtifactStatus = (typeof TRANSCRIPT_ARTIFACT_STATUSES)[number];
export type StitchingWarningCode = (typeof STITCHING_WARNING_CODES)[number];

export interface ProcessingLease {
  owner: string;
  stage: 'merge_raw' | 'format_transcript';
  acquiredAt: FirebaseFirestore.Timestamp;
  expiresAt: FirebaseFirestore.Timestamp;
  attemptId: string;
}

export interface ChunkArtifactDescriptor {
  chunkIndex: number;
  storagePath: string;
  fileName: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  overlapLeadSec: number;
  overlapTailSec: number;
  contentType: string;
  sizeBytes?: number;
}

export interface AudioChunkDocument extends ChunkArtifactDescriptor {
  chunkId: string;
  jobId: string;
  uid: string;
  status: ChunkStatus;
  transcriptText?: string;
  rawTranscriptText?: string;
  transcriptModel?: string;
  transcriptPromptVersion?: string;
  rawTextPath?: string;
  cleanTextPath?: string;
  rawWordCount?: number;
  cleanWordCount?: number;
  retryCount?: number;
  validationFlags?: string[];
  errorCode?: string;
  errorMessage?: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  startedAt?: FirebaseFirestore.Timestamp;
  completedAt?: FirebaseFirestore.Timestamp;
  metadata?: Record<string, unknown>;
}

export interface TranscriptArtifactDocument {
  artifactId: string;
  jobId: string;
  uid: string;
  kind: TranscriptArtifactKind;
  status: TranscriptArtifactStatus;
  text?: string;
  storagePath?: string;
  previewText?: string;
  wordCount?: number;
  chunkCount?: number;
  sourceChunkIds?: string[];
  dedupedWordCount?: number;
  warnings?: StitchingWarningCode[];
  processingLease?: ProcessingLease;
  promptVersion?: string;
  model?: string;
  metadata?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  completedAt?: FirebaseFirestore.Timestamp;
}

export interface ChunkingMetadata {
  strategy: 'fixed-window-overlap';
  status: 'pending' | 'processing' | 'completed' | 'error';
  chunkDurationSec: number;
  overlapSec: number;
  totalChunks?: number;
  completedChunks?: number;
  failedChunks?: number;
  sourceDurationSec?: number;
  outputFormat?: string;
  processingVersion?: string;
  startedAt?: FirebaseFirestore.Timestamp;
  completedAt?: FirebaseFirestore.Timestamp;
  errorMessage?: string;
}

export interface UserProfileDocument {
  uid: string;
  displayName?: string;
  email?: string;
  plan?: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  lastSeenAt?: FirebaseFirestore.Timestamp;
  quota?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

export interface TranscriptionJobDocument {
  jobId: string;
  uid: string;
  status: JobStatus;
  title?: string;
  folderId?: string;
  folderName?: string;
  sourceFileName: string;
  sourceContentType: string;
  sourceFileSize: number;
  storagePath: string;
  provider: ProviderName;
  providerModel?: string;
  inputSource?: string;
  transcriptionType?: string;
  language?: string;
  durationSec?: number;
  totalChunks?: number;
  completedChunks?: number;
  failedChunks?: number;
  chunkDurationSec?: number;
  overlapSec?: number;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  uploadedAt?: FirebaseFirestore.Timestamp;
  startedAt?: FirebaseFirestore.Timestamp;
  completedAt?: FirebaseFirestore.Timestamp;
  chunkingStartedAt?: FirebaseFirestore.Timestamp;
  chunkingCompletedAt?: FirebaseFirestore.Timestamp;
  stitchingStartedAt?: FirebaseFirestore.Timestamp;
  stitchingCompletedAt?: FirebaseFirestore.Timestamp;
  formattingStartedAt?: FirebaseFirestore.Timestamp;
  formattingCompletedAt?: FirebaseFirestore.Timestamp;
  resultText?: string;
  resultPreview?: string;
  resultWordCount?: number;
  resultStoragePath?: string;
  rawTranscriptArtifactId?: string;
  formattedTranscriptArtifactId?: string;
  rawTranscriptPreview?: string;
  rawTranscriptWordCount?: number;
  formattedTranscriptPreview?: string;
  formattedTranscriptWordCount?: number;
  rawTranscriptPath?: string;
  finalTranscriptPath?: string;
  stitchingWarnings?: StitchingWarningCode[];
  processingVersion?: string;
  chunking?: ChunkingMetadata;
  errorCode?: string;
  errorMessage?: string;
  retryCount?: number;
  notificationState?: JobNotificationState;
  clientPlatform: ClientPlatform;
  deviceId?: string;
  processingLease?: ProcessingLease;
  processingLeaseOwner?: string;
  processingLeaseExpiresAt?: FirebaseFirestore.Timestamp;
  attemptId?: string;
  metadata?: Record<string, unknown>;
}

export interface DeviceDocument {
  deviceId: string;
  uid: string;
  platform: Exclude<ClientPlatform, 'system'>;
  fcmToken?: string;
  notificationEnabled?: boolean;
  pwaInstalled?: boolean;
  deviceLabel?: string;
  appVersion?: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  lastSeenAt?: FirebaseFirestore.Timestamp;
}

export const JOB_CREATE_TEMPLATE = {
  status: 'uploading',
  provider: 'gemini',
  clientPlatform: 'web',
  notificationState: 'pending',
} as const satisfies Pick<
  TranscriptionJobDocument,
  'status' | 'provider' | 'clientPlatform' | 'notificationState'
>;