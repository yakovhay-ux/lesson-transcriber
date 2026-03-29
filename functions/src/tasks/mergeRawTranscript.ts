import { randomUUID } from 'node:crypto';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import * as logger from 'firebase-functions/logger';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { BACKEND_DEFAULTS } from '../config';
import {
  transcriptArtifactDocRef,
  transcriptionChunkCollectionRef,
  transcriptionJobDocRef,
} from '../lib/firestore';
import type { FormatTranscriptTaskPayload, MergeRawTranscriptTaskPayload } from '../lib/tasks';
import type {
  AudioChunkDocument,
  ProcessingLease,
  StitchingWarningCode,
  TranscriptArtifactDocument,
} from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();
const storage = getStorage(adminApp);

const MIN_OVERLAP_MATCH_WORDS = 8;
const MAX_OVERLAP_SEARCH_WORDS = 180;
const FUZZY_MATCH_THRESHOLD = 0.8;
const RAW_ARTIFACT_ID_PREFIX = 'raw';

const normalizeWhitespace = (text: string) => text.replace(/\s+/gu, ' ').trim();

const toWords = (text: string) => {
  const normalized = normalizeWhitespace(text);
  return normalized ? normalized.split(' ') : [];
};

const countWords = (text: string) => toWords(text).length;

const buildPreviewText = (text: string, maxChars: number = 500) => {
  const normalized = normalizeWhitespace(text);
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars)}...`;
};

// Strips punctuation and lowercases a word for fuzzy comparison.
// Hebrew prefixes (ו/ה/ב/כ/ל/מ/ש) are intentionally preserved to avoid
// corrupting valid words — the 80% threshold handles minor prefix variations.
const normalizeWordForFuzzy = (word: string): string =>
  word.replace(/[.,;:!?"״"''()\[\]{}*–—\-«»]/gu, '').toLowerCase();

// Finds the largest sliding window [MAX_OVERLAP_SEARCH_WORDS → MIN_OVERLAP_MATCH_WORDS]
// where ≥80% of words in the tail of previousText fuzzy-match the head of nextText.
// Returns the word count to remove from nextText, or 0 if no confident overlap found.
const findFuzzyOverlapWordCount = (previousText: string, nextText: string): number => {
  const previousWords = toWords(previousText);
  const nextWords = toWords(nextText);
  const maxComparableWords = Math.min(MAX_OVERLAP_SEARCH_WORDS, previousWords.length, nextWords.length);

  for (let wordCount = maxComparableWords; wordCount >= MIN_OVERLAP_MATCH_WORDS; wordCount -= 1) {
    let matchCount = 0;

    for (let index = 0; index < wordCount; index += 1) {
      const prevWord = normalizeWordForFuzzy(previousWords[previousWords.length - wordCount + index]);
      const nextWord = normalizeWordForFuzzy(nextWords[index]);
      if (prevWord.length > 0 && prevWord === nextWord) {
        matchCount += 1;
      }
    }

    if (matchCount / wordCount >= FUZZY_MATCH_THRESHOLD) {
      return wordCount;
    }
  }

  return 0;
};

const findPartialOverlapWordCount = (previousText: string, nextText: string) => {
  const previousWords = toWords(previousText);
  const nextWords = toWords(nextText);
  const maxComparableWords = Math.min(MAX_OVERLAP_SEARCH_WORDS, previousWords.length, nextWords.length, MIN_OVERLAP_MATCH_WORDS - 1);

  for (let wordCount = maxComparableWords; wordCount >= 1; wordCount -= 1) {
    let isMatch = true;

    for (let index = 0; index < wordCount; index += 1) {
      if (previousWords[previousWords.length - wordCount + index] !== nextWords[index]) {
        isMatch = false;
        break;
      }
    }

    if (isMatch) {
      return wordCount;
    }
  }

  return 0;
};

const removeLeadingWords = (text: string, wordCount: number) => {
  if (wordCount <= 0) {
    return normalizeWhitespace(text);
  }

  const words = toWords(text);
  return words.slice(wordCount).join(' ');
};

const mergeRawChunkTexts = (chunks: AudioChunkDocument[]) => {
  const warnings = new Set<StitchingWarningCode>();
  const sourceChunkIds: string[] = [];
  const overlapDiagnostics: Array<Record<string, unknown>> = [];
  let totalRemovedWords = 0;
  let mergedText = '';

  chunks.forEach((chunk, index) => {
    let chunkText = normalizeWhitespace(chunk.rawTranscriptText || chunk.transcriptText || '');

    if (!chunkText) {
      warnings.add('missing_completed_chunk');
      logger.warn(`Chunk ${chunk.chunkId} is missing raw transcript text. Recovering gracefully.`);
      chunkText = ` [חסר תמלול למקטע ${chunk.chunkIndex + 1}] `;
    }

    sourceChunkIds.push(chunk.chunkId);

    if (index === 0) {
      mergedText = chunkText;
      return;
    }

    const expectedChunkIndex = chunks[index - 1].chunkIndex + 1;
    if (chunk.chunkIndex !== expectedChunkIndex) {
      warnings.add('chunk_sequence_gap_detected');
      overlapDiagnostics.push({
        type: 'chunk-sequence-gap',
        previousChunkId: chunks[index - 1].chunkId,
        currentChunkId: chunk.chunkId,
        previousChunkIndex: chunks[index - 1].chunkIndex,
        currentChunkIndex: chunk.chunkIndex,
      });
    }

    const fuzzyOverlapWords = findFuzzyOverlapWordCount(mergedText, chunkText);
    if (fuzzyOverlapWords >= MIN_OVERLAP_MATCH_WORDS) {
      warnings.add('overlap_removed');
      totalRemovedWords += fuzzyOverlapWords;
      overlapDiagnostics.push({
        type: 'fuzzy-overlap-removed',
        previousChunkId: chunks[index - 1].chunkId,
        currentChunkId: chunk.chunkId,
        removedWords: fuzzyOverlapWords,
      });

      const trimmedChunkText = removeLeadingWords(chunkText, fuzzyOverlapWords);
      mergedText = trimmedChunkText ? `${mergedText} ${trimmedChunkText}` : mergedText;
      return;
    }

    const partialOverlapWords = findPartialOverlapWordCount(mergedText, chunkText);
    if (partialOverlapWords > 0) {
      warnings.add('ambiguous_overlap_kept');
      overlapDiagnostics.push({
        type: 'ambiguous-overlap-kept',
        previousChunkId: chunks[index - 1].chunkId,
        currentChunkId: chunk.chunkId,
        matchedWords: partialOverlapWords,
      });
    } else {
      warnings.add('no_confident_overlap_found');
      overlapDiagnostics.push({
        type: 'no-overlap-found',
        previousChunkId: chunks[index - 1].chunkId,
        currentChunkId: chunk.chunkId,
      });
    }

    mergedText = `${mergedText} ${chunkText}`;
  });

  return {
    mergedText: normalizeWhitespace(mergedText),
    sourceChunkIds,
    warnings: Array.from(warnings),
    totalRemovedWords,
    overlapDiagnostics,
  };
};

const isLeaseValidForAttempt = (lease: ProcessingLease | undefined, payload: MergeRawTranscriptTaskPayload) => {
  if (!lease) {
    return false;
  }

  return lease.stage === 'merge_raw' && lease.owner === payload.leaseOwner && lease.attemptId === payload.attemptId;
};

export const mergeRawTranscript = onTaskDispatched(
  {
    region: BACKEND_DEFAULTS.queueLocation,
    retryConfig: {
      maxAttempts: 3,
      minBackoffSeconds: 30,
      maxBackoffSeconds: 300,
      maxDoublings: 4,
    },
    rateLimits: {
      maxConcurrentDispatches: 1,
      maxDispatchesPerSecond: 1,
    },
    memory: '1GiB',
    timeoutSeconds: 900,
    cpu: 1,
  },
  async (request) => {
    const payload = request.data as MergeRawTranscriptTaskPayload;
    const { uid, jobId, attemptId, leaseOwner } = payload;
    const jobRef = transcriptionJobDocRef(uid, jobId);
    const artifactId = `${RAW_ARTIFACT_ID_PREFIX}-${attemptId}`;
    const artifactRef = transcriptArtifactDocRef(uid, jobId, artifactId);
    const startedAt = Timestamp.now();

    const jobSnapshot = await jobRef.get();
    if (!jobSnapshot.exists) {
      logger.error('Merge task received a missing job.', { uid, jobId, attemptId });
      return;
    }

    const lease = jobSnapshot.get('processingLease') as ProcessingLease | undefined;
    if (!isLeaseValidForAttempt(lease, payload)) {
      logger.warn('Skipping merge task because the lease is missing or no longer owned by this attempt.', {
        uid,
        jobId,
        attemptId,
        leaseOwner,
      });
      return;
    }

    await jobRef.set(
      {
        status: 'merging_raw',
        updatedAt: startedAt,
        stitchingStartedAt: jobSnapshot.get('stitchingStartedAt') ?? startedAt,
        metadata: {
          ...(jobSnapshot.get('metadata') ?? {}),
          pipelineStage: 'merging-raw-transcript',
        },
      },
      { merge: true }
    );

    await artifactRef.set(
      {
        artifactId,
        jobId,
        uid,
        kind: 'raw',
        status: 'processing',
        processingLease: lease,
        createdAt: startedAt,
        updatedAt: startedAt,
        metadata: {
          attemptId,
          leaseOwner,
          mergeStrategy: 'exact-word-overlap',
          minOverlapMatchWords: MIN_OVERLAP_MATCH_WORDS,
          maxOverlapSearchWords: MAX_OVERLAP_SEARCH_WORDS,
          processingVersion: BACKEND_DEFAULTS.processingVersion,
        },
      } satisfies TranscriptArtifactDocument,
      { merge: true }
    );

    try {
      const chunkSnapshots = await transcriptionChunkCollectionRef(uid, jobId).orderBy('chunkIndex', 'asc').get();
      const chunks = chunkSnapshots.docs.map((doc) => doc.data() as AudioChunkDocument);

      if (chunks.length === 0) {
        throw new Error('Cannot merge raw transcript because no chunks were found.');
      }

      const incompleteChunk = chunks.find((chunk) => chunk.status !== 'completed' || !(chunk.rawTranscriptText || chunk.transcriptText));
      if (incompleteChunk) {
        logger.warn(`Job has incomplete chunk ${incompleteChunk.chunkId}. Proceeding gracefully with missing segments as placeholders.`);
      }

      const {
        mergedText,
        sourceChunkIds,
        warnings,
        totalRemovedWords,
        overlapDiagnostics,
      } = mergeRawChunkTexts(chunks);

      const wordCount = countWords(mergedText);
      const previewText = buildPreviewText(mergedText);
      const completedAt = Timestamp.now();
      let storagePath: string | undefined;
      let inlineText: string | undefined;

      if (mergedText.length > BACKEND_DEFAULTS.maxInlineResultChars) {
        storagePath = `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/transcripts/raw-${attemptId}.txt`;
        await storage.bucket().file(storagePath).save(mergedText, {
          contentType: 'text/plain; charset=utf-8',
        });
      } else {
        inlineText = mergedText;
      }

      await artifactRef.set(
        {
          artifactId,
          jobId,
          uid,
          kind: 'raw',
          status: 'completed',
          text: inlineText,
          storagePath: storagePath ?? FieldValue.delete(),
          previewText,
          wordCount,
          chunkCount: chunks.length,
          sourceChunkIds,
          dedupedWordCount: totalRemovedWords,
          warnings,
          processingLease: lease,
          metadata: {
            attemptId,
            leaseOwner,
            mergeStrategy: 'exact-word-overlap',
            minOverlapMatchWords: MIN_OVERLAP_MATCH_WORDS,
            maxOverlapSearchWords: MAX_OVERLAP_SEARCH_WORDS,
            overlapDiagnostics,
            processingVersion: BACKEND_DEFAULTS.processingVersion,
          },
          updatedAt: completedAt,
          completedAt,
          errorCode: FieldValue.delete(),
          errorMessage: FieldValue.delete(),
        },
        { merge: true }
      );

      const formatAttemptId = `${jobId}-format-${Date.now()}`;
      const nowMs = Timestamp.now().toMillis();
      const nextLease: ProcessingLease = {
        owner: `merge-${artifactId}`,
        attemptId: formatAttemptId,
        stage: 'format_transcript',
        acquiredAt: Timestamp.now(),
        expiresAt: Timestamp.fromMillis(nowMs + 10 * 60 * 1000), // 10 minutes
      };

      await jobRef.set(
        {
          status: 'formatting',
          updatedAt: completedAt,
          stitchingCompletedAt: completedAt,
          formattingStartedAt: completedAt,
          rawTranscriptArtifactId: artifactId,
          rawTranscriptPreview: previewText,
          rawTranscriptWordCount: wordCount,
          rawTranscriptPath: storagePath ?? FieldValue.delete(),
          stitchingWarnings: warnings,
          processingLease: nextLease,
          processingLeaseOwner: nextLease.owner,
          processingLeaseExpiresAt: nextLease.expiresAt,
          attemptId: formatAttemptId,
          metadata: {
            ...(jobSnapshot.get('metadata') ?? {}),
            pipelineStage: 'formatting-transcript',
            rawMergeArtifactId: artifactId,
            rawMergeRemovedOverlapWords: totalRemovedWords,
            rawMergeWarningCount: warnings.length,
          },
        },
        { merge: true }
      );

      const formatPayload: FormatTranscriptTaskPayload = {
        uid,
        jobId,
        artifactId,
        attemptId: formatAttemptId,
        leaseOwner: nextLease.owner,
        attempt: 1,
      };

      const { getFunctions } = await import('firebase-admin/functions');
      await getFunctions(adminApp)
        .taskQueue(BACKEND_DEFAULTS.formatTranscriptTaskQueueId)
        .enqueue(formatPayload, { scheduleDelaySeconds: 5 });

      logger.info('Merged raw transcript successfully and enqueued formatting task.', {
        uid,
        jobId,
        artifactId,
        wordCount,
        chunkCount: chunks.length,
        removedOverlapWords: totalRemovedWords,
        warnings,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedAt = Timestamp.now();

      await artifactRef.set(
        {
          artifactId,
          jobId,
          uid,
          kind: 'raw',
          status: 'error',
          updatedAt: failedAt,
          errorCode: 'raw_merge_failed',
          errorMessage: message,
        },
        { merge: true }
      );

      await jobRef.set(
        {
          status: 'error',
          updatedAt: failedAt,
          errorCode: 'raw_merge_failed',
          errorMessage: message,
          processingLease: FieldValue.delete(),
          processingLeaseOwner: FieldValue.delete(),
          processingLeaseExpiresAt: FieldValue.delete(),
          metadata: {
            ...(jobSnapshot.get('metadata') ?? {}),
            pipelineStage: 'raw-merge-error',
          },
        },
        { merge: true }
      );

      logger.error('Failed to merge raw transcript.', { uid, jobId, attemptId, error: message });
      throw error;
    }
  }
);