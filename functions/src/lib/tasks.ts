import { BACKEND_DEFAULTS } from '../config';

export interface TranscriptionTaskPayload {
  uid: string;
  jobId: string;
  storagePath: string;
  attempt: number;
}

export const getTaskQueueConfig = () => ({
  location: BACKEND_DEFAULTS.queueLocation,
  queueId: BACKEND_DEFAULTS.taskQueueId,
});

export interface ChunkAudioTaskPayload {
  uid: string;
  jobId: string;
  storagePath: string;
  sourceFileName: string;
  attempt: number;
}

export const getChunkTaskQueueConfig = () => ({
  location: BACKEND_DEFAULTS.queueLocation,
  queueId: BACKEND_DEFAULTS.chunkTaskQueueId,
});

export interface TranscribeChunkTaskPayload {
  uid: string;
  jobId: string;
  chunkId: string;
  storagePath: string;
  contentType: string;
  attempt: number;
}

export const getTranscribeChunkTaskQueueConfig = () => ({
  location: BACKEND_DEFAULTS.queueLocation,
  queueId: BACKEND_DEFAULTS.transcribeChunkTaskQueueId,
});

export interface MergeRawTranscriptTaskPayload {
  uid: string;
  jobId: string;
  attemptId: string;
  leaseOwner: string;
  attempt: number;
}

export const getMergeRawTaskQueueConfig = () => ({
  location: BACKEND_DEFAULTS.queueLocation,
  queueId: BACKEND_DEFAULTS.mergeRawTaskQueueId,
});

export interface FormatTranscriptTaskPayload {
  uid: string;
  jobId: string;
  artifactId: string;
  attemptId: string;
  leaseOwner: string;
  attempt: number;
}

export const getFormatTranscriptTaskQueueConfig = () => ({
  location: BACKEND_DEFAULTS.queueLocation,
  queueId: BACKEND_DEFAULTS.formatTranscriptTaskQueueId,
});