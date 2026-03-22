import { getFunctions } from 'firebase-admin/functions';
import { Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptionJobDocRef } from '../lib/firestore';
import type { TranscribeChunkTaskPayload } from '../lib/tasks';
import type { AudioChunkDocument } from '../types';

export const onChunkCreated = onDocumentCreated(
  {
    document: 'users/{userId}/transcriptionJobs/{jobId}/chunks/{chunkId}',
    region: BACKEND_DEFAULTS.queueLocation,
    memory: '512MiB',
    timeoutSeconds: 120,
    cpu: 1,
  },
  async (event) => {
    const chunk = event.data?.data() as AudioChunkDocument | undefined;
    if (!chunk) {
      logger.warn('Chunk trigger received no document data.', { params: event.params });
      return;
    }

    const { userId, jobId, chunkId } = event.params;
    const payload: TranscribeChunkTaskPayload = {
      uid: userId,
      jobId,
      chunkId,
      storagePath: chunk.storagePath,
      contentType: chunk.contentType,
      attempt: 0,
    };

    await transcriptionJobDocRef(userId, jobId).set(
      {
        status: 'transcribing',
        updatedAt: Timestamp.now(),
        metadata: {
          pipelineStage: 'transcribing-chunks',
        },
      },
      { merge: true }
    );

    await getFunctions().taskQueue('transcribeChunkAudio').enqueue(payload, {
      dispatchDeadlineSeconds: 1800,
      scheduleDelaySeconds: 0,
    });

    logger.info('Queued Gemini transcription for chunk.', {
      userId,
      jobId,
      chunkId,
      storagePath: chunk.storagePath,
    });
  }
);