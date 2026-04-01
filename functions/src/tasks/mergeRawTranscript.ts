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

// ─── Inter-chunk seam parameters ──────────────────────────────────────────────
// MIN: minimum run length to count as a valid overlap (was 8 — too strict,
//      missed short overlaps at chunk edges).
const MIN_OVERLAP_MATCH_WORDS = 5;
// MAX: how far back from the end of previousText to search for the anchor
//      (was 180 — the model sometimes re-transcribes far more than the audio
//      overlap zone, so we need a much larger window).
const MAX_OVERLAP_SEARCH_WORDS = 500;
// THRESHOLD: fraction of words that must match for a window to qualify as overlap
//            (was 0.7 — too strict for Hebrew ASR which regularly produces
//            phonetic variants and mis-splits of the same word).
const FUZZY_MATCH_THRESHOLD = 0.55;
// SLIDING: how many words from the START of nextText to skip when looking for
//          where the overlap actually begins (was 50 — models often prepend
//          filler or re-state the previous sentence before the real overlap).
const SLIDING_NEXT_PREFIX_MAX_WORDS = 150;

// ─── Post-merge global deduplication parameters ───────────────────────────────
// After all chunks are merged, a second pass finds duplicate passages that the
// per-seam detector missed (e.g. model looped within one chunk, or the seam
// detector failed to match across a large fuzz gap).
// ANCHOR: number of consecutive matching words required to confirm a duplicate.
const DEDUP_ANCHOR_WORDS = 7;
// MAX_DISTANCE: how far ahead of the anchor to look for its repeat.
const DEDUP_MAX_DISTANCE_WORDS = 800;
// THRESHOLD: fraction of anchor words that must agree (allows 1-2 ASR errors).
const DEDUP_MATCH_THRESHOLD = 0.75;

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

// Normalises a word for fuzzy overlap comparison.
// • Strips Hebrew niqqud/cantillation (U+05B0–U+05C7) — rare in modern ASR
//   output but present in some models.
// • Strips punctuation and ASCII case-folds.
// Hebrew grammatical prefixes (ו/ה/ב/כ/ל/מ/ש) are kept: stripping them
// risks false-positive merges between words that happen to share a root.
// The lower FUZZY_MATCH_THRESHOLD (0.55) absorbs prefix-mismatch noise.
const normalizeWordForFuzzy = (word: string): string =>
  word
    .replace(/[\u05B0-\u05C7]/gu, '')
    .replace(/[.,;:!?"״"''()\[\]{}*–—\-«»]/gu, '')
    .toLowerCase();

/**
 * Aligns the tail of previousText to a run inside the first ~50 words of nextText (sliding window).
 * ASR often prepends filler ("אז", "ובכן") so overlap is not flush at word 0 of the next chunk.
 * Returns total leading words to drop from nextText: startOffset + matchedLength, or 0 if none.
 * Chooses the longest qualifying overlap; ties favor a smaller startOffset (less risk to real speech).
 */
const findFuzzyOverlapWordCount = (previousText: string, nextText: string): number => {
  const previousWords = toWords(previousText);
  const nextWords = toWords(nextText);

  if (previousWords.length < MIN_OVERLAP_MATCH_WORDS || nextWords.length < MIN_OVERLAP_MATCH_WORDS) {
    return 0;
  }

  const maxStartOffset = Math.min(
    SLIDING_NEXT_PREFIX_MAX_WORDS,
    nextWords.length - MIN_OVERLAP_MATCH_WORDS
  );

  let bestWordCount = 0;
  let bestStartOffset = 0;

  for (let startOffset = 0; startOffset <= maxStartOffset; startOffset += 1) {
    const nextAvailable = nextWords.length - startOffset;
    const maxComparableWords = Math.min(MAX_OVERLAP_SEARCH_WORDS, previousWords.length, nextAvailable);

    for (let wordCount = maxComparableWords; wordCount >= MIN_OVERLAP_MATCH_WORDS; wordCount -= 1) {
      let matchCount = 0;

      for (let index = 0; index < wordCount; index += 1) {
        const prevWord = normalizeWordForFuzzy(previousWords[previousWords.length - wordCount + index]);
        const nextWord = normalizeWordForFuzzy(nextWords[startOffset + index]);
        if (prevWord.length > 0 && prevWord === nextWord) {
          matchCount += 1;
        }
      }

      if (matchCount / wordCount >= FUZZY_MATCH_THRESHOLD) {
        if (
          wordCount > bestWordCount ||
          (wordCount === bestWordCount && startOffset < bestStartOffset)
        ) {
          bestWordCount = wordCount;
          bestStartOffset = startOffset;
        }
        break;
      }
    }
  }

  if (bestWordCount === 0) {
    return 0;
  }

  return bestStartOffset + bestWordCount;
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

/**
 * Post-merge global deduplication pass.
 *
 * Scans the fully merged text left-to-right and removes any passage that
 * appears more than once within DEDUP_MAX_DISTANCE_WORDS words of its first
 * occurrence. This catches two failure modes that the per-seam overlap
 * detector cannot fix:
 *
 *  1. The per-seam fuzzy match failed (e.g. the fuzz gap was too large) and
 *     an overlap block was concatenated instead of removed.
 *  2. The model looped within a single chunk, producing the same paragraph
 *     2-3 times before continuing; those loops survive the seam merge
 *     unchanged.
 *
 * Algorithm: O(n × DEDUP_MAX_DISTANCE_WORDS) — fast even for long lectures.
 * For each kept word at position i, we look forward for a run of at least
 * DEDUP_ANCHOR_WORDS words that match at DEDUP_MATCH_THRESHOLD or better.
 * When found, the full extent of the matching run is marked for removal.
 * Only the SECOND occurrence is removed; the first is always kept.
 */
const removeRepeatedPassages = (
  text: string
): { cleanedText: string; removedPassageCount: number } => {
  const words = toWords(text);
  if (words.length < DEDUP_ANCHOR_WORDS * 3) {
    return { cleanedText: text, removedPassageCount: 0 };
  }

  const norm = words.map(normalizeWordForFuzzy);
  const keep = new Array<boolean>(words.length).fill(true);
  let removedPassageCount = 0;

  for (let i = 0; i < words.length - DEDUP_ANCHOR_WORDS; i += 1) {
    if (!keep[i] || norm[i].length === 0) continue;

    const jMax = Math.min(
      i + DEDUP_ANCHOR_WORDS + DEDUP_MAX_DISTANCE_WORDS,
      words.length - DEDUP_ANCHOR_WORDS
    );

    for (let j = i + DEDUP_ANCHOR_WORDS; j < jMax; j += 1) {
      if (!keep[j] || norm[j] !== norm[i]) continue;

      // Verify the full anchor window.
      const anchorLen = Math.min(DEDUP_ANCHOR_WORDS, words.length - j);
      let anchorMatches = 0;
      for (let k = 0; k < anchorLen; k += 1) {
        if (
          keep[j + k] &&
          norm[i + k].length > 0 &&
          norm[i + k] === norm[j + k]
        ) {
          anchorMatches += 1;
        }
      }
      if (anchorMatches / anchorLen < DEDUP_MATCH_THRESHOLD) continue;

      // Extend the match as far as consecutive words agree.
      let dupLen = 0;
      while (
        i + dupLen < words.length &&
        j + dupLen < words.length &&
        keep[j + dupLen] &&
        norm[i + dupLen].length > 0 &&
        norm[i + dupLen] === norm[j + dupLen]
      ) {
        dupLen += 1;
      }

      if (dupLen < DEDUP_ANCHOR_WORDS) continue;

      // Mark the second occurrence for removal.
      for (let k = 0; k < dupLen; k += 1) {
        keep[j + k] = false;
      }
      removedPassageCount += 1;
      break; // One duplicate removed per anchor; move to i+1.
    }
  }

  const cleanedText = normalizeWhitespace(
    words.filter((_, idx) => keep[idx]).join(' ')
  );
  return { cleanedText, removedPassageCount };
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
        fuzzyThreshold: FUZZY_MATCH_THRESHOLD,
        slidePrefixMaxWords: SLIDING_NEXT_PREFIX_MAX_WORDS,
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

  // ── Global deduplication pass ───────────────────────────────────────────
  // Remove any duplicate passages that the per-seam detector missed.
  const { cleanedText: dedupedText, removedPassageCount } = removeRepeatedPassages(
    normalizeWhitespace(mergedText)
  );

  if (removedPassageCount > 0) {
    warnings.add('global_dedup_applied');
    logger.warn(`Global dedup removed ${removedPassageCount} duplicate passage(s) from merged transcript.`, {
      removedPassageCount,
    });
  }

  return {
    mergedText: dedupedText,
    sourceChunkIds,
    warnings: Array.from(warnings),
    totalRemovedWords,
    removedPassageCount,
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
          mergeStrategy: 'fuzzy-overlap-slide-v2',
          minOverlapMatchWords: MIN_OVERLAP_MATCH_WORDS,
          maxOverlapSearchWords: MAX_OVERLAP_SEARCH_WORDS,
          fuzzyMatchThreshold: FUZZY_MATCH_THRESHOLD,
          slidePrefixMaxWords: SLIDING_NEXT_PREFIX_MAX_WORDS,
          dedupAnchorWords: DEDUP_ANCHOR_WORDS,
          dedupMaxDistanceWords: DEDUP_MAX_DISTANCE_WORDS,
          dedupMatchThreshold: DEDUP_MATCH_THRESHOLD,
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
        removedPassageCount,
        overlapDiagnostics,
      } = mergeRawChunkTexts(chunks);

      const wordCount = countWords(mergedText);
      const previewText = buildPreviewText(mergedText);

      logger.info('RAW_MERGED_FULL_TEXT_BEFORE_FORMAT', {
        uid,
        jobId,
        wordCount,
        chunkCount: chunks.length,
        removedOverlapWords: totalRemovedWords,
        removedDuplicatePassages: removedPassageCount,
        fullRawText: mergedText,
      });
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
            mergeStrategy: 'fuzzy-overlap-slide-v2',
            minOverlapMatchWords: MIN_OVERLAP_MATCH_WORDS,
            maxOverlapSearchWords: MAX_OVERLAP_SEARCH_WORDS,
            fuzzyMatchThreshold: FUZZY_MATCH_THRESHOLD,
            slidePrefixMaxWords: SLIDING_NEXT_PREFIX_MAX_WORDS,
            dedupAnchorWords: DEDUP_ANCHOR_WORDS,
            dedupMaxDistanceWords: DEDUP_MAX_DISTANCE_WORDS,
            dedupMatchThreshold: DEDUP_MATCH_THRESHOLD,
            removedDuplicatePassages: removedPassageCount,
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
        removedDuplicatePassages: removedPassageCount,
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