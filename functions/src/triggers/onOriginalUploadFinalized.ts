import { getFunctions } from 'firebase-admin/functions';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { onObjectFinalized } from 'firebase-functions/v2/storage';
import * as logger from 'firebase-functions/logger';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionJobDocRef } from '../lib/firestore';
import type { ChunkAudioTaskPayload } from '../lib/tasks';

const ORIGINAL_UPLOAD_PATH = new RegExp(`^${BACKEND_DEFAULTS.storageRoot}/([^/]+)/([^/]+)/original/(.+)$`);

export const onOriginalUploadFinalized = onObjectFinalized(
  {
    region: BACKEND_DEFAULTS.queueLocation,
    memory: '512MiB',
    timeoutSeconds: 120,
    cpu: 1,
  },
  async (event) => {
    const objectName = event.data.name;

    if (!objectName) {
      logger.warn('Storage finalize event without object name.');
      return;
    }

    const match = objectName.match(ORIGINAL_UPLOAD_PATH);
    if (!match) {
      logger.debug('Ignoring non-original upload object.', { objectName });
      return;
    }

    const [, uid, jobId, sourceFileName] = match;
    const jobRef = transcriptionJobDocRef(uid, jobId);
    const snapshot = await jobRef.get();

    if (!snapshot.exists) {
      logger.error('Job document not found for uploaded source file.', { uid, jobId, objectName });
      return;
    }

    await jobRef.set(
      {
        status: 'uploaded',
        uploadedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
        sourceFileName,
        sourceContentType: event.data.contentType ?? 'application/octet-stream',
        sourceFileSize: Number(event.data.size ?? 0),
        storagePath: objectName,
        totalChunks: 0,
        completedChunks: 0,
        failedChunks: 0,
        chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
        overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
        chunkingStartedAt: FieldValue.delete(),
        chunkingCompletedAt: FieldValue.delete(),
        stitchingStartedAt: FieldValue.delete(),
        stitchingCompletedAt: FieldValue.delete(),
        rawTranscriptPath: FieldValue.delete(),
        finalTranscriptPath: FieldValue.delete(),
        stitchingWarnings: FieldValue.delete(),
        processingVersion: BACKEND_DEFAULTS.processingVersion,
        chunking: {
          strategy: 'fixed-window-overlap',
          status: 'pending',
          chunkDurationSec: BACKEND_DEFAULTS.chunkDurationSec,
          overlapSec: BACKEND_DEFAULTS.chunkOverlapSec,
          outputFormat: BACKEND_DEFAULTS.chunkFormat,
          processingVersion: BACKEND_DEFAULTS.processingVersion,
        },
      },
      { merge: true }
    );

    const payload: ChunkAudioTaskPayload = {
      uid,
      jobId,
      storagePath: objectName,
      sourceFileName,
      attempt: 0,
    };

    await getFunctions().taskQueue('chunkUploadedAudio').enqueue(payload, {
      dispatchDeadlineSeconds: 1800,
      scheduleDelaySeconds: 0,
    });

    logger.info('Queued chunking task for uploaded audio.', { uid, jobId, objectName });
  }
);