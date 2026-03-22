export const COLLECTIONS = {
  users: 'users',
  transcriptionJobs: 'transcriptionJobs',
  transcriptionChunks: 'chunks',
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
  storageRoot: 'uploads',
  chunkDurationSec: 5 * 60,
  chunkOverlapSec: 15,
  chunkFormat: 'mp3',
  processingVersion: 'phase4-transcription-v1',
  geminiDefaultModel: 'gemini-1.5-flash',
  geminiFallbackModels: ['gemini-3.1-flash-lite-preview', 'gemini-flash-latest'],
} as const;