import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import * as logger from 'firebase-functions/logger';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionChunkDocRef, transcriptionJobDocRef } from '../lib/firestore';
import {
  GEMINI_API_KEY,
  GEMINI_PROVIDER_CONFIG,
  GEMINI_SAFETY_SETTINGS,
  GEMINI_TRANSCRIPTION_PROMPT,
  GEMINI_TRANSCRIPTION_PROMPT_VERSION,
  getGeminiClient,
} from '../lib/providers/geminiProvider';
import type { TranscribeChunkTaskPayload } from '../lib/tasks';
import type { AudioChunkDocument } from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();
const storage = getStorage(adminApp);

const countWords = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).filter(Boolean).length : 0;
};

export const transcribeChunkAudio = onTaskDispatched(
  {
    region: BACKEND_DEFAULTS.queueLocation,
    retryConfig: {
      maxAttempts: 5,
      minBackoffSeconds: 30,
      maxBackoffSeconds: 300,
      maxDoublings: 5,
    },
    rateLimits: {
      maxConcurrentDispatches: 2,
      maxDispatchesPerSecond: 1,
    },
    memory: '2GiB',
    timeoutSeconds: 1800,
    cpu: 2,
    secrets: [GEMINI_API_KEY],
  },
  async (request) => {
    const payload = request.data as TranscribeChunkTaskPayload;
    const { uid, jobId, chunkId, storagePath, contentType } = payload;
    const chunkRef = transcriptionChunkDocRef(uid, jobId, chunkId);
    const jobRef = transcriptionJobDocRef(uid, jobId);
    const startedAt = Timestamp.now();
    const chunkSnapshot = await chunkRef.get();

    if (!chunkSnapshot.exists) {
      logger.error('Chunk transcription task received a missing chunk.', { uid, jobId, chunkId, storagePath });
      return;
    }

    const chunk = chunkSnapshot.data() as AudioChunkDocument;
    if (chunk.status === 'completed' && chunk.transcriptText) {
      logger.info('Chunk already transcribed; skipping duplicate task.', { uid, jobId, chunkId });
      return;
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `chunk-audio-${chunkId}-`));
    const localChunkPath = path.join(tempDir, chunk.fileName);

    try {
      await chunkRef.set(
        {
          status: 'processing',
          startedAt,
          updatedAt: startedAt,
          retryCount: FieldValue.increment(1),
          metadata: {
            ...(chunk.metadata ?? {}),
            stage: 'transcribing',
            processingVersion: BACKEND_DEFAULTS.processingVersion,
          },
        },
        { merge: true }
      );

      await jobRef.set(
        {
          status: 'transcribing',
          updatedAt: startedAt,
          metadata: {
            pipelineStage: 'transcribing-chunks',
          },
        },
        { merge: true }
      );

      await storage.bucket().file(storagePath).download({ destination: localChunkPath });
      const audioBase64 = await fs.readFile(localChunkPath, { encoding: 'base64' });

      const response = await getGeminiClient().models.generateContent({
        model: GEMINI_PROVIDER_CONFIG.defaultModel,
        contents: [
          {
            role: 'user',
            parts: [
              { text: GEMINI_TRANSCRIPTION_PROMPT },
              {
                inlineData: {
                  mimeType: contentType,
                  data: audioBase64,
                },
              },
            ],
          },
        ],
        config: {
          temperature: 0.1,
          topP: 0.95,
          topK: 32,
          safetySettings: [...GEMINI_SAFETY_SETTINGS],
        },
      });

      const transcriptText = typeof response.text === 'string' ? response.text.trim() : '';
      if (!transcriptText) {
        throw new Error('Gemini returned an empty transcript for this chunk.');
      }

      const completedAt = Timestamp.now();
      const transcriptWordCount = countWords(transcriptText);
      const jobSnapshot = await jobRef.get();
      const nextCompletedChunks = Number(jobSnapshot.get('completedChunks') ?? 0) + 1;
      const totalChunks = Number(jobSnapshot.get('totalChunks') ?? 0);

      await chunkRef.set(
        {
          status: 'completed',
          transcriptText,
          transcriptModel: GEMINI_PROVIDER_CONFIG.defaultModel,
          transcriptPromptVersion: GEMINI_TRANSCRIPTION_PROMPT_VERSION,
          cleanWordCount: transcriptWordCount,
          updatedAt: completedAt,
          completedAt,
          errorCode: FieldValue.delete(),
          errorMessage: FieldValue.delete(),
          metadata: {
            ...(chunk.metadata ?? {}),
            stage: 'transcribed',
            processingVersion: BACKEND_DEFAULTS.processingVersion,
          },
        },
        { merge: true }
      );

      await jobRef.set(
        {
          status: 'transcribing',
          updatedAt: completedAt,
          completedChunks: nextCompletedChunks,
          metadata: {
            pipelineStage: nextCompletedChunks >= totalChunks && totalChunks > 0 ? 'chunks-transcribed' : 'transcribing-chunks',
          },
        },
        { merge: true }
      );

      logger.info('Gemini transcribed chunk successfully.', {
        uid,
        jobId,
        chunkId,
        model: GEMINI_PROVIDER_CONFIG.defaultModel,
        transcriptWordCount,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedAt = Timestamp.now();

      await chunkRef.set(
        {
          status: 'error',
          updatedAt: failedAt,
          completedAt: failedAt,
          errorCode: 'chunk_transcription_failed',
          errorMessage: message,
          metadata: {
            ...(chunk.metadata ?? {}),
            stage: 'transcription-error',
            processingVersion: BACKEND_DEFAULTS.processingVersion,
          },
        },
        { merge: true }
      );

      await jobRef.set(
        {
          status: 'error',
          updatedAt: failedAt,
          failedChunks: FieldValue.increment(1),
          errorCode: 'chunk_transcription_failed',
          errorMessage: message,
          metadata: {
            pipelineStage: 'transcribing-chunks',
          },
        },
        { merge: true }
      );

      logger.error('Gemini chunk transcription failed.', { uid, jobId, chunkId, error: message });
      throw error;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
);