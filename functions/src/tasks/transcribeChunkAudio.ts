import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import * as logger from 'firebase-functions/logger';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionChunkDocRef, transcriptionJobDocRef } from '../lib/firestore';
import {
  buildGeminiRawExtractionPrompt,
  GEMINI_API_KEY,
  GEMINI_PROVIDER_CONFIG,
  GEMINI_RAW_EXTRACTION_PROMPT_VERSION,
  GEMINI_SAFETY_SETTINGS,
  getGeminiClient,
} from '../lib/providers/geminiProvider';
import type { MergeRawTranscriptTaskPayload, TranscribeChunkTaskPayload } from '../lib/tasks';
import type { AudioChunkDocument, TranscriptionJobDocument } from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();
const storage = getStorage(adminApp);

const countWords = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).filter(Boolean).length : 0;
};

const RAW_WARNING_WPM_THRESHOLD = 90;
const RAW_REJECTION_WPM_THRESHOLD = 70;
const RAW_EXTRACTION_MAX_ATTEMPTS = 3;

const getDurationMinutes = (durationSec: number) => Math.max(durationSec / 60, 0.5);

const getWordsPerMinute = (wordCount: number, durationSec: number) => {
  return Math.round(wordCount / getDurationMinutes(durationSec));
};

const getMinimumWordThreshold = (durationSec: number) => {
  return Math.max(40, Math.floor(getDurationMinutes(durationSec) * RAW_REJECTION_WPM_THRESHOLD));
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
            stage: 'raw-extracting',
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
            pipelineStage: 'raw-extracting-chunks',
          },
        },
        { merge: true }
      );

      await storage.bucket().file(storagePath).download({ destination: localChunkPath });
      const audioBase64 = await fs.readFile(localChunkPath, { encoding: 'base64' });

      const minimumWordThreshold = getMinimumWordThreshold(chunk.durationSec);
      let rawTranscriptText = '';
      let transcriptWordCount = 0;
      let transcriptWordsPerMinute = 0;
      let extractionAttempts = 0;

      while (extractionAttempts < RAW_EXTRACTION_MAX_ATTEMPTS) {
        extractionAttempts += 1;

        const response = await getGeminiClient().models.generateContent({
          model: GEMINI_PROVIDER_CONFIG.defaultModel,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: buildGeminiRawExtractionPrompt({
                    attempt: extractionAttempts,
                    minimumWords: minimumWordThreshold,
                    durationSec: chunk.durationSec,
                    warningThresholdWpm: RAW_WARNING_WPM_THRESHOLD,
                    rejectionThresholdWpm: RAW_REJECTION_WPM_THRESHOLD,
                  }),
                },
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
            temperature: 0.0,
            topP: 1.0,
            topK: 1,
            safetySettings: [...GEMINI_SAFETY_SETTINGS],
          },
        });

        rawTranscriptText = typeof response.text === 'string' ? response.text.trim() : '';
        transcriptWordCount = countWords(rawTranscriptText);
        transcriptWordsPerMinute = getWordsPerMinute(transcriptWordCount, chunk.durationSec);

        if (!rawTranscriptText) {
          if (extractionAttempts >= RAW_EXTRACTION_MAX_ATTEMPTS) {
            throw new Error('Gemini returned an empty raw transcript for this chunk.');
          }

          logger.warn('Raw extraction attempt returned empty content; retrying.', {
            uid,
            jobId,
            chunkId,
            extractionAttempts,
          });
          continue;
        }

        if (transcriptWordsPerMinute >= RAW_REJECTION_WPM_THRESHOLD && transcriptWordCount >= minimumWordThreshold) {
          break;
        }

        const rejectionMessage = `Raw extraction attempt ${extractionAttempts} rejected: ${transcriptWordCount} words (${transcriptWordsPerMinute} WPM) is below the minimum fidelity threshold of ${RAW_REJECTION_WPM_THRESHOLD} WPM for this chunk.`;

        if (extractionAttempts >= RAW_EXTRACTION_MAX_ATTEMPTS) {
          throw new Error(rejectionMessage);
        }

        logger.warn('Rejecting low-fidelity raw extraction attempt and retrying.', {
          uid,
          jobId,
          chunkId,
          extractionAttempts,
          transcriptWordCount,
          transcriptWordsPerMinute,
          minimumWordThreshold,
          rejectionThresholdWpm: RAW_REJECTION_WPM_THRESHOLD,
        });
      }

      if (transcriptWordsPerMinute < RAW_WARNING_WPM_THRESHOLD) {
        logger.warn('Raw extraction completed below the warning WPM threshold.', {
          uid,
          jobId,
          chunkId,
          transcriptWordCount,
          transcriptWordsPerMinute,
          warningThresholdWpm: RAW_WARNING_WPM_THRESHOLD,
        });
      }

      const completedAt = Timestamp.now();
      const firestore = getFirestore(adminApp);
      
      let shouldEnqueueMerge = false;
      let attemptId = '';

      await firestore.runTransaction(async (transaction) => {
        const jobDoc = await transaction.get(jobRef);
        if (!jobDoc.exists) {
          throw new Error(`Job ${jobId} not found during chunk completion.`);
        }

        const job = jobDoc.data() as Partial<TranscriptionJobDocument>;
        const currentCompletedChunks = Number(job.completedChunks ?? 0);
        const totalChunks = Number(job.totalChunks ?? 0);
        const nextCompletedChunks = currentCompletedChunks + 1;
        const isLastChunk = nextCompletedChunks >= totalChunks && totalChunks > 0;

        transaction.set(
          chunkRef,
          {
            status: 'completed',
            transcriptText: rawTranscriptText,
            transcriptModel: GEMINI_PROVIDER_CONFIG.defaultModel,
            transcriptPromptVersion: GEMINI_RAW_EXTRACTION_PROMPT_VERSION,
            cleanWordCount: transcriptWordCount,
            updatedAt: completedAt,
            completedAt,
            errorCode: FieldValue.delete(),
            errorMessage: FieldValue.delete(),
            metadata: {
              ...(chunk.metadata ?? {}),
              stage: 'raw-extracted',
              extractionAttempts,
              transcriptWordsPerMinute,
              warningThresholdWpm: RAW_WARNING_WPM_THRESHOLD,
              rejectionThresholdWpm: RAW_REJECTION_WPM_THRESHOLD,
              processingVersion: BACKEND_DEFAULTS.processingVersion,
            },
          },
          { merge: true }
        );

        const jobUpdates: Partial<TranscriptionJobDocument> = {
          status: 'transcribing',
          updatedAt: completedAt,
          completedChunks: nextCompletedChunks,
          metadata: {
            ...(job.metadata ?? {}),
            pipelineStage: isLastChunk ? 'raw-chunks-extracted' : 'raw-extracting-chunks',
          },
        };

        if (isLastChunk) {
          const nowMs = Timestamp.now().toMillis();
          const activeLease = job.processingLease;
          const hasActiveMergeLease =
            activeLease &&
            activeLease.stage === 'merge_raw' &&
            activeLease.expiresAt.toMillis() > nowMs;

          if (!hasActiveMergeLease) {
            shouldEnqueueMerge = true;
            attemptId = `${jobId}-merge-${Date.now()}`;
            jobUpdates.processingLease = {
              owner: `chunk-${chunkId}`,
              attemptId,
              stage: 'merge_raw',
              acquiredAt: Timestamp.now(),
              expiresAt: Timestamp.fromMillis(nowMs + 5 * 60 * 1000), // 5 minutes
            };
            jobUpdates.status = 'merging_raw';
            jobUpdates.metadata = {
              ...jobUpdates.metadata,
              pipelineStage: 'merging-raw-transcript',
            };
          }
        }

        transaction.set(jobRef, jobUpdates, { merge: true });
      });

      if (shouldEnqueueMerge) {
        const payload: MergeRawTranscriptTaskPayload = {
          uid,
          jobId,
          attemptId,
          leaseOwner: `chunk-${chunkId}`,
          attempt: 1,
        };
        const { getFunctions } = await import('firebase-admin/functions');
        await getFunctions(adminApp)
          .taskQueue(BACKEND_DEFAULTS.mergeRawTaskQueueId)
          .enqueue(payload, {
            scheduleDelaySeconds: 5,
          });
        logger.info('Enqueued mergeRawTranscript task.', { uid, jobId, attemptId, chunkId });
      }

      logger.info('Gemini raw extraction completed successfully.', {
        uid,
        jobId,
        chunkId,
        model: GEMINI_PROVIDER_CONFIG.defaultModel,
        transcriptWordCount,
        transcriptWordsPerMinute,
        extractionAttempts,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedAt = Timestamp.now();
      const firestore = getFirestore(adminApp);

      await firestore.runTransaction(async (transaction) => {
        const jobDoc = await transaction.get(jobRef);
        if (!jobDoc.exists) return;

        const job = jobDoc.data() as Partial<TranscriptionJobDocument>;
        const currentCompleted = Number(job.completedChunks ?? 0);
        const currentFailed = Number(job.failedChunks ?? 0) + 1;
        const totalChunks = Number(job.totalChunks ?? 0);

        const isPipelineDone = (currentCompleted + currentFailed) >= totalChunks && totalChunks > 0;

        transaction.set(
          chunkRef,
          {
            status: 'error',
            updatedAt: failedAt,
            completedAt: failedAt,
            errorCode: 'chunk_raw_extraction_failed',
            errorMessage: message,
            metadata: {
              ...(job.metadata ?? {}),
              stage: 'raw-extraction-error',
              processingVersion: BACKEND_DEFAULTS.processingVersion,
            },
          },
          { merge: true }
        );

        transaction.set(
          jobRef,
          {
            // Do not fail the whole job immediately. Just mark it partial_failure if it was the last chunk trying.
            status: isPipelineDone ? 'partial_failure' : 'transcribing',
            updatedAt: failedAt,
            failedChunks: currentFailed,
            metadata: {
              ...(job.metadata ?? {}),
              pipelineStage: 'raw-extracting-chunks',
            },
          },
          { merge: true }
        );
      });

      logger.error('Gemini raw chunk extraction failed.', { uid, jobId, chunkId, error: message });
      throw error;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
);