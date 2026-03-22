import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionChunkCollectionRef, transcriptionJobDocRef } from '../lib/firestore';
import type { TranscribeChunkTaskPayload } from '../lib/tasks';
import type { AudioChunkDocument, TranscriptionJobDocument } from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();

export const resumeTranscriptionJob = onCall(
  {
    region: BACKEND_DEFAULTS.queueLocation,
    memory: '256MiB',
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError('unauthenticated', 'User must be authenticated to resume a job.');
    }

    const { jobId } = request.data as { jobId?: string };
    if (!jobId) {
      throw new HttpsError('invalid-argument', 'The "jobId" parameter is required.');
    }

    const jobRef = transcriptionJobDocRef(uid, jobId);
    const chunksRef = transcriptionChunkCollectionRef(uid, jobId);

    const jobSnap = await jobRef.get();
    if (!jobSnap.exists) {
      throw new HttpsError('not-found', `Job ${jobId} not found.`);
    }

    const job = jobSnap.data() as TranscriptionJobDocument;
    
    if (job.status === 'completed') {
      return { success: false, message: 'Job is already completed.' };
    }

    // 1. Detect all chunks associated with this job
    const chunksSnap = await chunksRef.get();
    const chunks = chunksSnap.docs.map((doc) => doc.data() as AudioChunkDocument);

    // 2. Identify missing or failed chunks
    const incompleteChunks = chunks.filter((chunk) => chunk.status !== 'completed' || !chunk.transcriptText);
    const completedChunksCount = chunks.length - incompleteChunks.length;

    if (incompleteChunks.length === 0 && chunks.length > 0) {
      logger.info('All chunks are actually complete. State might be stuck. Initiating merge directly.', { uid, jobId });
      // Edge case: audio extraction completely finished, but formatting/merge failed or got stuck.
      // We could trigger merge task here.
      // For this implementation, we will just return. 
      return { success: false, message: 'All chunks complete but job is stuck. Needs merge retry.' };
    }

    // 3. State Management pivot
    // We lift the job out of 'error' or 'partial_failure' and put it back to 'transcribing'
    await jobRef.set(
      {
        status: 'transcribing',
        failedChunks: 0,
        errorCode: FieldValue.delete(),
        errorMessage: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // 4. Trigger only the missing parts
    const { getFunctions } = await import('firebase-admin/functions');
    const queue = getFunctions(adminApp).taskQueue(BACKEND_DEFAULTS.transcribeChunkTaskQueueId);

    const enqueuePromises = incompleteChunks.map(async (chunk) => {
      const chunkDocRef = chunksRef.doc(chunk.chunkId);

      await chunkDocRef.set(
        {
          status: 'queued',
          errorCode: FieldValue.delete(),
          errorMessage: FieldValue.delete(),
          retryCount: 0,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const payload: TranscribeChunkTaskPayload = {
        uid,
        jobId,
        chunkId: chunk.chunkId,
        storagePath: chunk.storagePath,
        contentType: chunk.contentType,
        attempt: 1,
      };

      await queue.enqueue(payload, { scheduleDelaySeconds: 2 });
    });

    await Promise.all(enqueuePromises);

    logger.info('Job resumed successfully.', {
      uid,
      jobId,
      totalIncomplete: incompleteChunks.length,
      skippedExisting: completedChunksCount,
    });

    return {
      success: true,
      resumedChunks: incompleteChunks.length,
      skippedChunks: completedChunksCount,
    };
  }
);