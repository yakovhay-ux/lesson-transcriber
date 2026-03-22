export const COLLECTIONS = {
  users: 'users',
  transcriptionJobs: 'transcriptionJobs',
  transcriptionChunks: 'chunks',
  transcriptArtifacts: 'transcriptArtifacts',
  devices: 'devices',
  folders: 'folders',
} as const;

export const PROVIDERS = {
  default: 'gemini',
  supported: ['gemini'],
} as const;

export const BACKEND_DEFAULTS = {
  maxUploadBytes: 500 * 1024 * 1024,
  maxInlineResultChars: 950000,
  queueLocation: 'us-central1',
  taskQueueId: 'transcription-jobs',
  chunkTaskQueueId: 'chunk-transcription-jobs',
  transcribeChunkTaskQueueId: 'transcribe-chunk-jobs',
  mergeRawTaskQueueId: 'merge-raw-transcript-jobs',
  formatTranscriptTaskQueueId: 'format-transcript-jobs',
  storageRoot: 'uploads',
  chunkDurationSec: 8 * 60,
  chunkOverlapSec: 30,
  chunkFormat: 'mp3',
  processingVersion: 'phase5-raw-extraction-v1',
  geminiDefaultModel: 'gemini-1.5-flash',
  geminiFallbackModels: ['gemini-3.1-flash-lite-preview', 'gemini-flash-latest'],
} as const;