import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import * as logger from 'firebase-functions/logger';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionChunkCollectionRef, transcriptionJobDocRef } from '../lib/firestore';
import { chunkMediaFile } from '../lib/chunking';
import type { ChunkAudioTaskPayload } from '../lib/tasks';
import type { AudioChunkDocument } from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();
const storage = getStorage(adminApp);

export const chunkUploadedAudio = onTaskDispatched(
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
  },
  async (request) => {
    const payload = request.data as ChunkAudioTaskPayload;
    const { uid, jobId, storagePath, sourceFileName } = payload;
    const jobRef = transcriptionJobDocRef(uid, jobId);
    const chunkCollectionRef = transcriptionChunkCollectionRef(uid, jobId);
    const snapshot = await jobRef.get();
    const processingStartedAt = Timestamp.now();

    if (!snapshot.exists) {
      logger.error('Chunk worker received a task for a missing job.', { uid, jobId, storagePath });
      return;
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `source-${jobId}-`));
    const localSourcePath = path.join(tempDir, sourceFileName);
    const bucket = storage.bucket();

    try {
      await jobRef.set(
        {
          status: 'chunking',
          updatedAt: processingStartedAt,
          startedAt: snapshot.get('startedAt') ?? processingStartedAt,
          chunkingStartedAt: processingStartedAt,
          chunkingCompletedAt: FieldValue.delete(),
          totalChunks: 0,
          completedChunks: 0,
          failedChunks: 0,
          chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
          overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
          processingVersion: BACKEND_DEFAULTS.processingVersion,
          chunking: {
            strategy: 'fixed-window-overlap',
            status: 'processing',
            chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
            overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
            outputFormat: BACKEND_DEFAULTS.chunkFormat,
            processingVersion: BACKEND_DEFAULTS.processingVersion,
            startedAt: processingStartedAt,
          },
        },
        { merge: true }
      );

      const existingChunks = await chunkCollectionRef.get();
      if (!existingChunks.empty) {
        const deleteBatch = chunkCollectionRef.firestore.batch();
        existingChunks.docs.forEach((doc) => deleteBatch.delete(doc.ref));
        await deleteBatch.commit();
      }

      await bucket.file(storagePath).download({ destination: localSourcePath });

      const { chunks, sourceDurationSec } = await chunkMediaFile(
        localSourcePath,
        uid,
        jobId,
        async (localPath, destinationPath, contentType) => {
          await bucket.upload(localPath, {
            destination: destinationPath,
            metadata: {
              contentType,
            },
          });

          const [metadata] = await bucket.file(destinationPath).getMetadata();
          return Number(metadata.size ?? 0);
        }
      );

      const chunksBatch = chunkCollectionRef.firestore.batch();
      const completedAt = Timestamp.now();

      chunks.forEach((chunk) => {
        const chunkId = `chunk-${String(chunk.chunkIndex + 1).padStart(4, '0')}`;
        const chunkDocument: AudioChunkDocument = {
          chunkId,
          jobId,
          uid,
          chunkIndex: chunk.chunkIndex,
          storagePath: chunk.storagePath,
          fileName: chunk.fileName,
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          durationSec: chunk.durationSec,
          overlapLeadSec: chunk.overlapLeadSec,
          overlapTailSec: chunk.overlapTailSec,
          contentType: chunk.contentType,
          sizeBytes: chunk.sizeBytes,
          status: 'queued',
          createdAt: processingStartedAt,
          updatedAt: completedAt,
          metadata: {
            processingVersion: BACKEND_DEFAULTS.processingVersion,
            stage: 'chunked',
          },
        };

        chunksBatch.set(chunkCollectionRef.doc(chunkId), chunkDocument);
      });

      await chunksBatch.commit();

      await jobRef.set(
        {
          status: 'queued',
          updatedAt: completedAt,
          durationSec: sourceDurationSec,
          totalChunks: chunks.length,
          completedChunks: 0,
          failedChunks: 0,
          chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
          overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
          chunkingStartedAt: processingStartedAt,
          chunkingCompletedAt: completedAt,
          processingVersion: BACKEND_DEFAULTS.processingVersion,
          chunking: {
            strategy: 'fixed-window-overlap',
            status: 'completed',
            chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
            overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
            totalChunks: chunks.length,
            completedChunks: 0,
            failedChunks: 0,
            sourceDurationSec,
            outputFormat: BACKEND_DEFAULTS.chunkFormat,
            processingVersion: BACKEND_DEFAULTS.processingVersion,
            startedAt: processingStartedAt,
            completedAt,
          },
          metadata: {
            ...(snapshot.get('metadata') ?? {}),
            pipelineStage: 'chunked-for-raw-extraction',
          },
        },
        { merge: true }
      );

      logger.info('Audio chunking completed successfully.', {
        uid,
        jobId,
        storagePath,
        totalChunks: chunks.length,
        sourceDurationSec,
        chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
        overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      await jobRef.set(
        {
          status: 'error',
          updatedAt: Timestamp.now(),
          errorCode: 'chunking_failed',
          errorMessage: message,
          failedChunks: FieldValue.increment(1),
          chunking: {
            strategy: 'fixed-window-overlap',
            status: 'error',
            chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
            overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
            outputFormat: BACKEND_DEFAULTS.chunkFormat,
            processingVersion: BACKEND_DEFAULTS.processingVersion,
            errorMessage: message,
            completedAt: Timestamp.now(),
          },
        },
        { merge: true }
      );

      logger.error('Audio chunking failed.', { uid, jobId, storagePath, error: message });
      throw error;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
);