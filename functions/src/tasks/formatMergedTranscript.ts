import { randomUUID } from 'node:crypto';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import * as logger from 'firebase-functions/logger';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { BACKEND_DEFAULTS } from '../config';
import { transcriptArtifactDocRef, transcriptionJobDocRef } from '../lib/firestore';
import {
  buildGeminiFormatPrompt,
  GEMINI_API_KEY,
  GEMINI_FORMAT_PROMPT_VERSION,
  GEMINI_PROVIDER_CONFIG,
  getGeminiClient,
} from '../lib/providers/geminiProvider';
import type { FormatTranscriptTaskPayload } from '../lib/tasks';
import type { TranscriptArtifactDocument } from '../types';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();
const storage = getStorage(adminApp);

const FORMATTING_MAX_ATTEMPTS = 3;
const TARGET_CORE_WORDS = 1500;
const CONTEXT_WORDS_COUNT = 50;

const countWords = (text: string) => text.trim() ? text.trim().split(/\s+/u).filter(Boolean).length : 0;
const getWords = (text: string) => text.trim().split(/\s+/u).filter(Boolean);

interface FormatChunk {
  index: number;
  coreRawText: string;
  previousContext: string;
}

const buildFormatChunks = (fullText: string): FormatChunk[] => {
  const allWords = getWords(fullText);
  const chunks: FormatChunk[] = [];
  let currentIndex = 0;
  let chunkIdx = 0;

  while (currentIndex < allWords.length) {
    const endIdx = Math.min(currentIndex + TARGET_CORE_WORDS, allWords.length);
    const coreWords = allWords.slice(currentIndex, endIdx);
    
    // Previous context: last N words before currentIndex
    const contextStart = Math.max(0, currentIndex - CONTEXT_WORDS_COUNT);
    const contextWords = allWords.slice(contextStart, currentIndex);

    chunks.push({
      index: chunkIdx,
      coreRawText: coreWords.join(' '),
      previousContext: contextWords.join(' '),
    });

    currentIndex = endIdx;
    chunkIdx += 1;
  }
  return chunks;
};

const extractCleanAlphaText = (text: string) => text.replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/gu, ' ').trim();

const validateFormattedOutput = (output: string, coreRawText: string): { isValid: boolean; reason?: string } => {
  const outputClean = extractCleanAlphaText(output);
  const coreClean = extractCleanAlphaText(coreRawText);
  
  const outputWords = getWords(outputClean);
  const coreWords = getWords(coreClean);

  const ratio = coreWords.length > 0 ? Math.round((outputWords.length / coreWords.length) * 100) : 0;
  logger.info(`[Phase 3 Audit] Input: ${coreWords.length}, Output: ${outputWords.length}, Ratio: ${ratio}%`);

  const minWords = Math.floor(coreWords.length * 0.92);
  const maxWords = Math.ceil(coreWords.length * 1.15);

  if (outputWords.length < minWords) {
    return { isValid: false, reason: `Word count too low. Core: ${coreWords.length}, Output: ${outputWords.length}` };
  }
  if (outputWords.length > maxWords) {
    return { isValid: false, reason: `Word count too high. Core: ${coreWords.length}, Output: ${outputWords.length}` };
  }
  
  if (coreWords.length >= 6 && outputWords.length >= 6) {
    const coreStart = coreWords.slice(0, 3).join(' ').toLowerCase();
    const coreEnd = coreWords.slice(-3).join(' ').toLowerCase();
    
    const outputFirstHalf = outputWords.slice(0, 15).join(' ').toLowerCase();
    const outputSecondHalf = outputWords.slice(-15).join(' ').toLowerCase();
    
    if (!outputFirstHalf.includes(coreStart)) {
      return { isValid: false, reason: `Missing start anchor: "${coreStart}"` };
    }
    if (!outputSecondHalf.includes(coreEnd)) {
      return { isValid: false, reason: `Missing end anchor: "${coreEnd}"` };
    }
  }

  const sanityFailures = ['here is the', 'formatted text', 'הנה הטקסט', 'הטקסט המעוצב'];
  const outputLower = output.toLowerCase();
  for (const phrase of sanityFailures) {
    if (outputLower.includes(phrase)) {
      return { isValid: false, reason: `Failed sanity check on phrase: "${phrase}"` };
    }
  }

  return { isValid: true };
};

const processFormatChunk = async (chunk: FormatChunk, uid: string, jobId: string, attemptId: string) => {
  let attempt = 0;
  let lastErrorReason = '';
  
  while (attempt < FORMATTING_MAX_ATTEMPTS) {
    attempt += 1;
    
    const promptText = buildGeminiFormatPrompt(attempt);
    
    const contentText = chunk.previousContext.length > 0 
      ? `[PREVIOUS CONTEXT]\n${chunk.previousContext}\n\n[CORE RAW TEXT]\n${chunk.coreRawText}`
      : `[CORE RAW TEXT]\n${chunk.coreRawText}`;

    try {
      const response = await getGeminiClient().models.generateContent({
        model: GEMINI_PROVIDER_CONFIG.defaultModel,
        contents: [
          { role: 'user', parts: [{ text: promptText }, { text: contentText }] }
        ],
        config: {
          temperature: 0.2, // Small temp for formatting, but mostly verbatim
          topP: 1.0,
          topK: 1,
        }
      });
      
      const formattedText = typeof response.text === 'string' ? response.text.trim() : '';
      
      if (!formattedText) {
        lastErrorReason = 'Empty response from Gemini.';
        continue;
      }
      
      const validation = validateFormattedOutput(formattedText, chunk.coreRawText);
      if (validation.isValid) {
        if (attempt > 1) {
            logger.info('Formatting succeeded on retry.', { uid, jobId, chunkIndex: chunk.index, attempt });
        }
        return formattedText;
      }
      
      lastErrorReason = validation.reason || 'Unknown validation failure';
      logger.warn('Formatting chunk rejected.', { uid, jobId, chunkIndex: chunk.index, attempt, reason: lastErrorReason });
    } catch (err) {
      lastErrorReason = err instanceof Error ? err.message : String(err);
      logger.warn('Gemini API error during formatting.', { uid, jobId, chunkIndex: chunk.index, attempt, reason: lastErrorReason });
    }
  }
  
  throw new Error(`Failed to format chunk ${chunk.index} after ${FORMATTING_MAX_ATTEMPTS} attempts. Last reason: ${lastErrorReason}`);
};

const buildPreviewText = (text: string) => {
  const maxPreviewLength = 500;
  if (text.length <= maxPreviewLength) {
    return text;
  }
  return `${text.slice(0, maxPreviewLength)}...`;
};

export const formatMergedTranscript = onTaskDispatched(
  {
    region: BACKEND_DEFAULTS.queueLocation,
    retryConfig: {
      maxAttempts: 3,
      minBackoffSeconds: 30,
    },
    rateLimits: {
      maxConcurrentDispatches: 2,
    },
    memory: '2GiB',
    timeoutSeconds: 1800, // 30 minutes max (Firebase Functions v2 limit)
    cpu: 2,
    secrets: [GEMINI_API_KEY],
  },
  async (request) => {
    const payload = request.data as FormatTranscriptTaskPayload;
    // ... rest of data
    const { uid, jobId, artifactId: rawArtifactId, attemptId } = payload;
    const jobRef = transcriptionJobDocRef(uid, jobId);
    const rawArtifactRef = transcriptArtifactDocRef(uid, jobId, rawArtifactId);
    
    logger.info('Starting formatMergedTranscript task', { uid, jobId, rawArtifactId });
    
    const jobSnap = await jobRef.get();
    if (!jobSnap.exists) {
      logger.error('Job doc not found during formatting.', { uid, jobId });
      return;
    }
    
    const activeLeaseAttemptId = jobSnap.get('processingLease.attemptId');
    if (activeLeaseAttemptId && activeLeaseAttemptId !== attemptId) {
      logger.info('Lease superseded, exiting formatting task.', { uid, jobId, activeLeaseAttemptId, attemptId });
      return;
    }

    const rawArtifactSnap = await rawArtifactRef.get();
    if (!rawArtifactSnap.exists) {
      logger.error('Raw artifact not found.', { uid, jobId, rawArtifactId });
      return;
    }
    const rawArtifact = rawArtifactSnap.data() as TranscriptArtifactDocument;
    
    let fullRawText = rawArtifact.text;
    if (!fullRawText && rawArtifact.storagePath) {
      const dbFile = storage.bucket().file(rawArtifact.storagePath);
      const [buffer] = await dbFile.download();
      fullRawText = buffer.toString('utf-8');
    }
    
    if (!fullRawText) {
      logger.error('Raw text is empty or missing.', { uid, jobId, rawArtifactId });
      return;
    }

    try {
      const formatChunks = buildFormatChunks(fullRawText);
      const formattedPieces: string[] = [];
      
      for (const chunk of formatChunks) {
        const piece = await processFormatChunk(chunk, uid, jobId, attemptId);
        formattedPieces.push(piece);
      }
      
      const finalFormattedText = formattedPieces.join('\n\n');
      const finalWordCount = countWords(finalFormattedText);
      
      const formattedArtifactId = `formatted-${randomUUID()}`;
      const formattedArtifactRef = transcriptArtifactDocRef(uid, jobId, formattedArtifactId);
      const completedAt = Timestamp.now();
      
      let storagePath: string | undefined;
      let inlineText: string | undefined;

      if (finalFormattedText.length > BACKEND_DEFAULTS.maxInlineResultChars) {
        storagePath = `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/transcripts/${formattedArtifactId}.txt`;
        await storage.bucket().file(storagePath).save(finalFormattedText, {
          contentType: 'text/plain; charset=utf-8',
        });
      } else {
        inlineText = finalFormattedText;
      }
      
      await formattedArtifactRef.set({
        artifactId: formattedArtifactId,
        jobId,
        uid,
        kind: 'formatted',
        status: 'completed',
        text: inlineText ?? FieldValue.delete(),
        storagePath: storagePath ?? FieldValue.delete(),
        previewText: buildPreviewText(finalFormattedText),
        wordCount: finalWordCount,
        promptVersion: GEMINI_FORMAT_PROMPT_VERSION,
        model: GEMINI_PROVIDER_CONFIG.defaultModel,
        metadata: {
          attemptId,
          processingVersion: BACKEND_DEFAULTS.processingVersion,
          sourceArtifactId: rawArtifactId,
        },
        updatedAt: completedAt,
        completedAt,
        errorCode: FieldValue.delete(),
        errorMessage: FieldValue.delete(),
      }, { merge: true });
      
      await jobRef.set({
        status: 'completed',
        updatedAt: completedAt,
        formattingCompletedAt: completedAt,
        completedAt,
        formattedTranscriptArtifactId: formattedArtifactId,
        formattedTranscriptPreview: buildPreviewText(finalFormattedText),
        formattedTranscriptWordCount: finalWordCount,
        finalTranscriptPath: storagePath ?? FieldValue.delete(),
        resultText: inlineText ?? FieldValue.delete(),
        resultPreview: buildPreviewText(finalFormattedText),
        resultWordCount: finalWordCount,
        resultStoragePath: storagePath ?? FieldValue.delete(),
        processingLease: FieldValue.delete(),
        processingLeaseOwner: FieldValue.delete(),
        processingLeaseExpiresAt: FieldValue.delete(),
        attemptId: FieldValue.delete(),
        metadata: {
          ...(jobSnap.get('metadata') ?? {}),
          pipelineStage: 'completed',
        }
      }, { merge: true });
      
      logger.info('Formatting complete.', { uid, jobId, formattedArtifactId, finalWordCount });
    } catch (error) {
       const message = error instanceof Error ? error.message : String(error);
       const failedAt = Timestamp.now();
       
       await jobRef.set({
          status: 'error',
          updatedAt: failedAt,
          errorCode: 'formatting_failed',
          errorMessage: message,
          processingLease: FieldValue.delete(),
          processingLeaseOwner: FieldValue.delete(),
          processingLeaseExpiresAt: FieldValue.delete(),
          metadata: {
            ...(jobSnap.get('metadata') ?? {}),
            pipelineStage: 'formatting-error',
          },
       }, { merge: true });
       logger.error('Failed formatting transcript', { uid, jobId, error: message });
       throw error;
    }
  }
);
