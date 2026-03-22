export const JOB_STATUSES = [
  'uploading',
  'uploaded',
  'queued',
  'chunking',
  'transcribing',
  'stitching',
  'processing',
  'completed',
  'error',
  'cancelled',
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

export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobNotificationState = (typeof JOB_NOTIFICATION_STATES)[number];
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export type ChunkStatus = (typeof CHUNK_STATUSES)[number];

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
  resultText?: string;
  resultPreview?: string;
  resultWordCount?: number;
  resultStoragePath?: string;
  rawTranscriptPath?: string;
  finalTranscriptPath?: string;
  stitchingWarnings?: string[];
  processingVersion?: string;
  chunking?: ChunkingMetadata;
  errorCode?: string;
  errorMessage?: string;
  retryCount?: number;
  notificationState?: JobNotificationState;
  clientPlatform: ClientPlatform;
  deviceId?: string;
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