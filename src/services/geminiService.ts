import { GoogleGenAI, HarmCategory, HarmBlockThreshold } from "@google/genai";

// Local type aliases for the Google GenAI SDK to avoid `any`.
type ContentPart =
  | { text: string }
  | { inlineData: { data: string; mimeType: string } };

interface ContentPayload {
  parts: ContentPart[];
}

interface GenerationConfig {
  systemInstruction?: string;
  temperature?: number;
  responseMimeType?: string;
  maxOutputTokens?: number;
  tools?: Record<string, unknown>[];
  safetySettings?: typeof safetySettings;
  /** Custom: human-readable label used only for logging. Stripped before sending. */
  diagnosticLabel?: string;
  /** Custom: ordered list of fallback models to use on retries. Stripped before sending. */
  fallbackModels?: string[];
}

interface StreamChunk {
  text?: string;
  candidates?: { finishReason?: string }[];
}
import * as mammoth from "mammoth";
import { getLocalStorageItem, setLocalStorageItem } from "../utils/storage";

declare global {
  interface Window {
    __reportRuntimeError?: (type: string, msg: string, err?: unknown) => void;
  }
}

const safetySettings = [
  {
    category: HarmCategory.HARM_CATEGORY_HARASSMENT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
];

let customApiKey: string | null = getLocalStorageItem('gemini_api_key');

export function setApiKey(key: string) {
  customApiKey = key;
  setLocalStorageItem('gemini_api_key', key);
}

function getAI() {
  const apiKey = customApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("API Key not found. Please set it in the settings.");
  }
  return new GoogleGenAI({ apiKey });
}

const reportTranscriptionRuntimeError = (type: string, msg: string, err?: unknown) => {
  if (typeof window !== 'undefined' && typeof window.__reportRuntimeError === 'function') {
    window.__reportRuntimeError(type, msg, err);
  }
};

function chunkText(text: string, maxWords: number = 800): string[] {
  const words = text.trim().split(/\s+/);
  const chunks = [];
  for (let i = 0; i < words.length; i += maxWords) {
    chunks.push(words.slice(i, i + maxWords).join(" "));
  }
  return chunks;
}

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.toString();
  }

  if (typeof error === 'object' && error !== null && 'message' in error) {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === 'string') {
      return maybeMessage;
    }
  }

  return typeof error === 'string' ? error : JSON.stringify(error);
}

const RAW_VERBATIM_TRANSCRIPTION_PROMPT = "You are a forensic transcription engine, not a summarizer. Extract the raw spoken transcript exactly as heard. Keep every stutter, false start, repetition, filler word, pause marker, unfinished sentence, side comment, story detail, and self-correction. Never clean up grammar. Never compress content. Never skip low-confidence speech. If a word is unclear, output the closest phonetic rendering instead of omitting it. Summarizing or omitting content is a catastrophic failure. PUNCTUATION BAN: Output raw spoken words only — absolutely no punctuation of any kind: no commas, no periods, no question marks, no exclamation marks, no colons, no semicolons, no quotation marks, no dashes. Words separated by spaces only.";

const RAW_CONTINUATION_PROMPT = "Continue the exact same forensic transcript from the next unheard word. Preserve every stutter, false start, repetition, filler word, hesitation, and digression. If uncertain, write the closest phonetic approximation. Do not summarize, do not clean up, and do not omit anything.";

const RAW_SYSTEM_INSTRUCTION = `${RAW_VERBATIM_TRANSCRIPTION_PROMPT} Dense speech is expected. Prefer noisy-but-complete transcription over neat-but-short transcription. You are a raw audio dump tool — your output must look like an unedited stream of spoken words with zero formatting or punctuation.`;

const RAW_SEGMENT_DURATION_SEC = 2 * 60;
const RAW_SEGMENT_OVERLAP_SEC = 12;
const RAW_MAX_OUTPUT_TOKENS = 16384;
const RAW_SEGMENT_MODEL = "gemini-3.1-pro-preview";
const RAW_SEGMENT_CONCURRENCY = 2;
const RAW_SEGMENT_RETRY_MODELS = [RAW_SEGMENT_MODEL, "gemini-2.5-pro"];
const RAW_SEGMENT_MAX_VALIDATION_ATTEMPTS = 2;
const RAW_SEGMENT_RECOVERY_MIN_DURATION_SEC = 120;
const RAW_SEGMENT_RECOVERY_OVERLAP_SEC = 8;

interface MediaSegmentWindow {
  segmentIndex: number;
  totalDurationSec: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  overlapLeadSec: number;
  overlapTailSec: number;
  requestMode?: 'indexed' | 'explicit';
  debugLabel?: string;
}

interface RawExtractionResult {
  rawText: string;
  completedSegments: number;
  totalSegments: number;
  isComplete: boolean;
}

interface RawSegmentResult {
  window: MediaSegmentWindow;
  rawText: string;
  wordCount: number;
  wordsPerMinute: number;
}

const countTranscriptWords = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).filter(Boolean).length : 0;
};

const normalizeTranscriptWhitespace = (text: string) => text.replace(/\s+/gu, ' ').trim();

const getSegmentLogLabel = (window: MediaSegmentWindow) => window.debugLabel || `chunk ${window.segmentIndex + 1}`;

const getChunkWarningThreshold = (window: MediaSegmentWindow) => Math.max(60, Math.floor((window.durationSec / 60) * 100));

const getChunkRetryThreshold = (window: MediaSegmentWindow) => Math.max(40, Math.floor((window.durationSec / 60) * 80));

const appendRawText = (existingText: string, incomingText: string) => {
  const existing = normalizeTranscriptWhitespace(existingText);
  const incoming = normalizeTranscriptWhitespace(incomingText);

  if (!existing) return incoming;
  if (!incoming) return existing;

  const existingWords = existing.split(' ');
  const incomingWords = incoming.split(' ');
  // At up to 250 WPM, 12-second overlap ≈ 50 words; we allow up to 80 to
  // handle cases where the model transcribes slightly beyond the physical
  // overlap boundary. Requiring at least 7 consecutive matching words
  // guards against false-positive deduplication.
  const maxOverlap = Math.min(80, existingWords.length, incomingWords.length);
  const minOverlap = 7;

  // Build candidate overlap sizes by finding positions in existingWords[-maxOverlap:]
  // where existingWords[i] matches incomingWords[0], then verify the full window.
  // This avoids the O(n²) worst case of the naive descending scan.
  const firstIncoming = incomingWords[0];
  const candidates: number[] = [];
  for (let i = existingWords.length - maxOverlap; i < existingWords.length - minOverlap + 1; i++) {
    if (existingWords[i] === firstIncoming) {
      candidates.push(existingWords.length - i); // overlap size
    }
  }
  // Check from largest to smallest
  candidates.sort((a, b) => b - a);

  for (const overlap of candidates) {
    let matches = true;
    for (let index = 1; index < overlap; index += 1) {
      if (existingWords[existingWords.length - overlap + index] !== incomingWords[index]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const remainder = incomingWords.slice(overlap).join(' ');
      return remainder ? `${existing} ${remainder}` : existing;
    }
  }

  return `${existing} ${incoming}`;
};

const getTranscriptTail = (text: string, maxWords: number = 160) => {
  const normalized = normalizeTranscriptWhitespace(text);
  if (!normalized) {
    return "";
  }

  const words = normalized.split(' ');
  return words.slice(Math.max(0, words.length - maxWords)).join(' ');
};

const buildMediaSegmentWindows = (durationSec: number): MediaSegmentWindow[] => {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return [];
  }

  const stepSec = RAW_SEGMENT_DURATION_SEC - RAW_SEGMENT_OVERLAP_SEC;
  const windows: MediaSegmentWindow[] = [];
  let startSec = 0;
  let segmentIndex = 0;

  // Add an epsilon buffer for floating point comparisons
  const EPSILON = 0.05;

  while (startSec < durationSec - EPSILON) {
    const endSec = Math.min(startSec + RAW_SEGMENT_DURATION_SEC, durationSec);
    const actualDurationSec = Math.max(endSec - startSec, 0);

    if (actualDurationSec <= EPSILON) {
      break;
    }

    windows.push({
      segmentIndex,
      totalDurationSec: durationSec,
      startSec,
      endSec,
      durationSec: actualDurationSec,
      overlapLeadSec: segmentIndex === 0 ? 0 : Math.min(RAW_SEGMENT_OVERLAP_SEC, actualDurationSec),
      overlapTailSec: endSec < durationSec - EPSILON ? Math.min(RAW_SEGMENT_OVERLAP_SEC, actualDurationSec) : 0,
      requestMode: 'indexed',
      debugLabel: `chunk ${segmentIndex + 1}`,
    });

    if (endSec >= durationSec - EPSILON) {
      break;
    }

    startSec += stepSec;
    segmentIndex += 1;
  }

  return windows;
};

const buildRawGenerationConfig = (diagnosticLabel: string, systemInstruction: string) => ({
  systemInstruction,
  temperature: 0.0,
  topP: 1.0,
  maxOutputTokens: RAW_MAX_OUTPUT_TOKENS,
  diagnosticLabel,
  fallbackModels: RAW_SEGMENT_RETRY_MODELS,
});

const buildRawSegmentPrompt = (
  window: MediaSegmentWindow,
  totalSegments: number,
  currentSegmentText: string,
  isContinuationPass: boolean,
  strictnessLevel: number
) => {
  const segmentLabel = `Segment ${window.segmentIndex + 1} of ${totalSegments}`;
  const minimumWords = getChunkRetryThreshold(window);
  const stricterWarning = strictnessLevel > 0
    ? `\n\nCRITICAL FAILURE NOTICE: A previous attempt for this segment produced far too few words. This segment should contain at least ${minimumWords} words unless the audio is mostly silence. Returning a short summary, paraphrase, or compressed excerpt is unacceptable. Output the complete raw transcript.`
    : '';

  if (isContinuationPass) {
    return `${RAW_CONTINUATION_PROMPT}

${segmentLabel}. Continue transcribing this same media segment from the next unheard word.
Do not repeat any words that already appear in the raw segment tail below.
This is a strict raw extraction task. Keep every hesitation and verbal fragment.${stricterWarning}

Current raw segment tail:
---
${getTranscriptTail(currentSegmentText)}
---`;
  }

  return `${segmentLabel}. This recording is chunked into independent ${Math.round(RAW_SEGMENT_DURATION_SEC / 60)}-minute windows with a ${RAW_SEGMENT_OVERLAP_SEC}-second overlap.
Expect dense speech, often well above 100 words per minute.
Transcribe every single spoken token exactly as heard, including stutters, false starts, repeated words, filler words, pauses, digressions, and partial words.
If a word is unclear, write the closest phonetic approximation instead of skipping it.
Do not summarize. Do not paraphrase. Do not compress. Do not omit examples, stories, or repeated explanations.
If overlap speech appears at the beginning or end of this segment, keep it verbatim. It will be deduplicated later during merge.
If the segment begins with intro music, a jingle, or silence before speech starts, output [MUSIC] or [SILENCE] as a placeholder for that portion — then continue transcribing any speech that follows. Never return an empty response; an empty response is always treated as a critical failure.
STRICT FORMAT RULE: Output raw spoken words separated by spaces only. No punctuation of any kind — no commas, no periods, no question marks, no exclamation marks, no colons, no dashes, no quotation marks. Punctuation causes editing bias and must not appear in this phase.
Output only the raw spoken text for this segment. A short answer is almost certainly a failure.${stricterWarning}`;
};

const buildSegmentStatus = (segmentIndex: number, totalSegments: number, detail?: string) => {
  const prefix = `Processing segment ${segmentIndex + 1} of ${totalSegments}...`;
  return detail ? `${prefix} ${detail}` : prefix;
};

const mergeOrderedRawSegmentTexts = (segments: Array<RawSegmentResult | undefined>) => {
  let mergedText = '';

  for (const segment of segments) {
    if (!segment?.rawText) {
      continue;
    }

    mergedText = appendRawText(mergedText, segment.rawText);
  }

  return mergedText;
};

const getContiguousMergedRawText = (segments: Array<RawSegmentResult | undefined>) => {
  const contiguousSegments: RawSegmentResult[] = [];

  for (const segment of segments) {
    if (!segment) {
      break;
    }

    contiguousSegments.push(segment);
  }

  return mergeOrderedRawSegmentTexts(contiguousSegments);
};

const getContiguousCompletedSegmentCount = (segments: Array<RawSegmentResult | undefined>) => {
  let count = 0;

  for (const segment of segments) {
    if (!segment) {
      break;
    }

    count += 1;
  }

  return count;
};

// On localhost → always talk to the local dev server.
// On Firebase (or any other remote host) → use the Railway URL baked in at
// build time via VITE_API_URL. Falls back to same origin if not configured.
const _isLocal = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
const API_BASE_URL = _isLocal
  ? 'http://localhost:3000'
  : ((import.meta.env.VITE_API_URL as string | undefined) || window.location.origin);
const SPLIT_MEDIA_URL = `${API_BASE_URL}/api/split-media`;
const TEMP_CHUNKS_CLEANUP_URL = `${API_BASE_URL}/api/temp-chunks/cleanup`;

const cleanupTempChunks = async () => {
  try {
    await fetch(TEMP_CHUNKS_CLEANUP_URL, {
      method: 'POST',
    });
  } catch (error) {
    console.warn('[Cleanup] temp_chunks cleanup request failed', error);
    reportTranscriptionRuntimeError('TEMP_CHUNKS_CLEANUP_ERROR', 'Failed to cleanup temp_chunks after transcription', error);
  }
};

const fetchMediaSegment = async (file: File, window: MediaSegmentWindow): Promise<Blob> => {
  const formData = new FormData();
  formData.append('file', file);
  if (window.requestMode !== 'explicit') {
    formData.append('chunkIndex', window.segmentIndex.toString());
    formData.append('totalDurationSec', window.totalDurationSec.toString());
  }
  formData.append('startSec', window.startSec.toString());
  formData.append('durationSec', window.durationSec.toString());

  console.log(`[Client] Sending request to ${SPLIT_MEDIA_URL}`);

  const response = await fetch(SPLIT_MEDIA_URL, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    let parsedBody: unknown = errorText;

    try {
      parsedBody = JSON.parse(errorText);
    } catch {
      parsedBody = errorText;
    }

    console.error('[SplitMedia] Server split failed', {
      url: SPLIT_MEDIA_URL,
      status: response.status,
      statusText: response.statusText,
      responseBody: parsedBody,
      rawResponseBody: errorText,
    });
    reportTranscriptionRuntimeError(
      'SPLIT_MEDIA_ERROR',
      `Split media request failed with status ${response.status}: ${response.statusText}`,
      parsedBody
    );
    throw new Error(errorText || 'Failed to create media segment');
  }

  return response.blob();
};

const extractRawSegmentAttempt = async (
  file: File,
  window: MediaSegmentWindow,
  totalSegments: number,
  onStatus?: (status: string) => void,
  abortSignal?: AbortSignal,
  strictnessLevel: number = 0
) => {
  const segmentBlob = await fetchMediaSegment(file, window);
  const base64Data = await fileToBase64(segmentBlob);
  let segmentRawText = '';
  let continuationPass = 0;

  while (continuationPass < 4) {
    let finishReason: string | null = null;
    console.log(`[Phase 1] Sending ${getSegmentLogLabel(window)} to Gemini...`);
    const prompt = buildRawSegmentPrompt(
      window,
      totalSegments,
      segmentRawText,
      continuationPass > 0,
      strictnessLevel
    );

    const generatedText = await generateContentWithRetry(
      RAW_SEGMENT_MODEL,
      {
        parts: [
          {
            inlineData: {
              data: base64Data.split(',')[1],
              mimeType: 'audio/mpeg',
            },
          },
          { text: prompt },
        ],
      },
      buildRawGenerationConfig(
        `raw-file-segment-${window.segmentIndex + 1}${continuationPass > 0 ? `-continue-${continuationPass}` : ''}`,
        RAW_SYSTEM_INSTRUCTION
      ),
      (status) => {
        if (onStatus) {
          onStatus(buildSegmentStatus(window.segmentIndex, totalSegments, status));
        }
      },
      10,
      undefined,
      abortSignal,
      (reason) => {
        finishReason = reason;
      }
    );

    segmentRawText = appendRawText(segmentRawText, generatedText);

    if (finishReason === 'LENGTH') {
      console.info('[TranscriptionDiag] Chunk cut off - triggering auto-continuation', {
        segmentIndex: window.segmentIndex,
        continuationPass,
      });
      continuationPass += 1;
      continue;
    }

    break;
  }

  return segmentRawText;
};

const splitWindowForRecovery = (window: MediaSegmentWindow): MediaSegmentWindow[] => {
  const splitPointSec = window.startSec + (window.durationSec / 2);
  const firstEndSec = Math.min(window.startSec + window.durationSec, splitPointSec + (RAW_SEGMENT_RECOVERY_OVERLAP_SEC / 2));
  const secondStartSec = Math.max(window.startSec, splitPointSec - (RAW_SEGMENT_RECOVERY_OVERLAP_SEC / 2));

  return [
    {
      ...window,
      startSec: window.startSec,
      endSec: firstEndSec,
      durationSec: Math.max(firstEndSec - window.startSec, 0),
      requestMode: 'explicit',
      debugLabel: `${getSegmentLogLabel(window)} / part A`,
    },
    {
      ...window,
      startSec: secondStartSec,
      endSec: window.startSec + window.durationSec,
      durationSec: Math.max((window.startSec + window.durationSec) - secondStartSec, 0),
      requestMode: 'explicit',
      debugLabel: `${getSegmentLogLabel(window)} / part B`,
    },
  ];
};

const buildRawSegmentResult = (window: MediaSegmentWindow, rawText: string): RawSegmentResult => ({
  window,
  rawText,
  wordCount: countTranscriptWords(rawText),
  wordsPerMinute: window.durationSec > 0 ? countTranscriptWords(rawText) / (window.durationSec / 60) : 0,
});

const transcribeRecoveredSplitSegment = async (
  file: File,
  window: MediaSegmentWindow,
  totalSegments: number,
  onStatus?: (status: string) => void,
  abortSignal?: AbortSignal,
  recoveryDepth: number = 0
): Promise<RawSegmentResult> => {
  const recoveryWindows = splitWindowForRecovery(window);
  const recoveryResults: RawSegmentResult[] = [];

  for (const recoveryWindow of recoveryWindows) {
    recoveryResults.push(
      await transcribeSingleMediaSegment(file, recoveryWindow, totalSegments, onStatus, abortSignal, recoveryDepth + 1)
    );
  }

  const mergedRecoveryText = recoveryResults.reduce((mergedText, result) => appendRawText(mergedText, result.rawText), '');
  const recoveredResult = buildRawSegmentResult(window, mergedRecoveryText);
  const mergedRetryThreshold = getChunkRetryThreshold(window);
  const mergedWarningThreshold = getChunkWarningThreshold(window);

  console.warn(`[Phase 1] Recovery split completed for ${getSegmentLogLabel(window)} with ${recoveredResult.wordCount} words (${recoveredResult.wordsPerMinute.toFixed(1)} WPM).`);

  if (recoveredResult.wordCount < mergedWarningThreshold) {
    console.warn(`[Warning] Low word yield detected for merged recovery of ${getSegmentLogLabel(window)}`);
  }

  if (recoveredResult.wordCount < mergedRetryThreshold) {
    reportTranscriptionRuntimeError(
      'RAW_LOW_YIELD_ERROR',
      `${getSegmentLogLabel(window)} remained below the minimum raw transcript threshold after merged recovery.`,
      recoveredResult
    );
    throw new Error(`${getSegmentLogLabel(window)} returned too few words for reliable verbatim extraction.`);
  }

  return recoveredResult;
};

const transcribeSingleMediaSegment = async (
  file: File,
  window: MediaSegmentWindow,
  totalSegments: number,
  onStatus?: (status: string) => void,
  abortSignal?: AbortSignal,
  recoveryDepth: number = 0
): Promise<RawSegmentResult> => {
  let bestResult: RawSegmentResult | null = null;
  const warningThreshold = getChunkWarningThreshold(window);
  const retryThreshold = getChunkRetryThreshold(window);

  for (let attemptIndex = 0; attemptIndex < RAW_SEGMENT_MAX_VALIDATION_ATTEMPTS; attemptIndex += 1) {
    const segmentRawText = await extractRawSegmentAttempt(
      file,
      window,
      totalSegments,
      onStatus,
      abortSignal,
      attemptIndex
    );
    const segmentResult = buildRawSegmentResult(window, segmentRawText);

    if (!bestResult || segmentResult.wordCount > bestResult.wordCount) {
      bestResult = segmentResult;
    }

    console.log(`[Phase 1] ${getSegmentLogLabel(window)} completed with ${segmentResult.wordCount} words (${segmentResult.wordsPerMinute.toFixed(1)} WPM).`);

    if (segmentResult.wordCount < warningThreshold) {
      console.warn(`[Warning] Low word yield detected for ${getSegmentLogLabel(window)}`);
    }

    if (segmentResult.wordCount >= retryThreshold) {
      return segmentResult;
    }

    if (attemptIndex < RAW_SEGMENT_MAX_VALIDATION_ATTEMPTS - 1) {
      console.warn(`[Phase 1] ${getSegmentLogLabel(window)} failed hard validation (${segmentResult.wordCount} words < ${retryThreshold}). Retrying with stricter instructions...`);
    }
  }

  if (recoveryDepth > 0) {
    console.warn(`[Phase 1] ${getSegmentLogLabel(window)} stayed below the retry threshold after direct attempts, deferring validation until merged recovery.`);
    return bestResult as RawSegmentResult;
  }

  if (window.durationSec >= RAW_SEGMENT_RECOVERY_MIN_DURATION_SEC && recoveryDepth === 0) {
    console.warn(`[Phase 1] ${getSegmentLogLabel(window)} remained below the validation floor after retries. Splitting for recovery...`);
    const recoveredResult = await transcribeRecoveredSplitSegment(file, window, totalSegments, onStatus, abortSignal, recoveryDepth);
    return recoveredResult;
  }

  reportTranscriptionRuntimeError(
    'RAW_LOW_YIELD_ERROR',
    `${getSegmentLogLabel(window)} remained below the minimum raw transcript threshold after retries.`,
    bestResult
  );
  throw new Error(`${getSegmentLogLabel(window)} returned too few words for reliable verbatim extraction.`);
};

const transcribeRawMediaSegments = async (
  file: File,
  onOriginalText?: (text: string) => void,
  onStatus?: (status: string) => void,
  abortSignal?: AbortSignal
): Promise<RawExtractionResult> => {
  const durationSec = await getMediaDuration(file);
  const windows = buildMediaSegmentWindows(durationSec);

  if (!windows.length) {
    reportTranscriptionRuntimeError('RAW_EXTRACTION_ERROR', 'Unable to detect media duration for pre-chunking.', file.name);
    throw new Error('לא ניתן לזהות את משך הקובץ לצורך חיתוך מקדים.');
  }

  const completedSegmentResults: Array<RawSegmentResult | undefined> = new Array(windows.length).fill(undefined);
  let nextWindowIndex = 0;
  let completedSegments = 0;
  let failedSegments = 0;

  // Each gate resolves when the corresponding segment finishes (success or failure).
  // This enforces chronological ordering: segment N cannot start until segment N-1 has completed.
  const completionGates = windows.map(() => {
    let resolve!: () => void;
    const promise = new Promise<void>(res => { resolve = res; });
    return { promise, resolve };
  });

  const runWorker = async () => {
    while (nextWindowIndex < windows.length) {
      if (abortSignal?.aborted) {
        throw new Error('AbortError');
      }

      const currentIndex = nextWindowIndex;
      nextWindowIndex += 1;
      const window = windows[currentIndex];

      try {
        if (onStatus) {
          onStatus(buildSegmentStatus(window.segmentIndex, windows.length, 'Preparing audio slice...'));
        }

        // Run transcription without waiting on the gate — allows true parallelism.
        try {
          const segmentResult = await transcribeSingleMediaSegment(
            file,
            window,
            windows.length,
            onStatus,
            abortSignal
          );

          completedSegmentResults[currentIndex] = segmentResult;
          completedSegments += 1;
        } catch (err: any) {
          if (err.message === 'AbortError') {
            throw err;
          }
          console.error(`[Phase 1] ${getSegmentLogLabel(window)} failed exhaustively. Skipping segment to allow graceful recovery.`, err);
          completedSegmentResults[currentIndex] = buildRawSegmentResult(window, ` [חסר תמלול למקטע ${currentIndex + 1}] `);
          completedSegments += 1;
          failedSegments += 1;
        }

        // Wait for the previous segment's gate before reporting results, to
        // ensure onOriginalText is called in chronological order.
        if (currentIndex > 0) {
          await completionGates[currentIndex - 1].promise;
        }

        // Re-check abort after potentially waiting on the gate.
        if (abortSignal?.aborted) {
          throw new Error('AbortError');
        }

        const contiguousMergedRawText = getContiguousMergedRawText(completedSegmentResults);
        const mergedPrefixWordCount = countTranscriptWords(contiguousMergedRawText);
        const contiguousCompletedSegmentCount = getContiguousCompletedSegmentCount(completedSegmentResults);

        console.log(`[Phase 1] Merged prefix advanced to ${mergedPrefixWordCount} words across ${contiguousCompletedSegmentCount} sequential chunks.`);

        if (onOriginalText && contiguousMergedRawText) {
          onOriginalText(contiguousMergedRawText);
        }

        if (onStatus) {
          onStatus(buildSegmentStatus(window.segmentIndex, windows.length, `${countTranscriptWords(contiguousMergedRawText)} words extracted`));
        }
      } finally {
        // Always resolve the gate — even on AbortError — so that any worker
        // blocked on this segment's gate can unblock and detect the abort itself.
        completionGates[currentIndex].resolve();
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(RAW_SEGMENT_CONCURRENCY, windows.length) }, () => runWorker())
  );

  const accumulatedRawText = mergeOrderedRawSegmentTexts(completedSegmentResults);

  if (onOriginalText) {
    onOriginalText(accumulatedRawText);
  }

  if (failedSegments > 0) {
    console.warn(`[Phase 1] ${failedSegments} of ${windows.length} segments failed and were replaced with placeholders.`);
  }

  return {
    rawText: accumulatedRawText,
    completedSegments,
    totalSegments: windows.length,
    // isComplete means all segments were attempted (success or graceful placeholder).
    // Individual segment failures are logged above but do not abort the transcription.
    isComplete: completedSegments === windows.length,
  };
};

const buildMetadataContext = (content: string | File, inputType: 'text' | 'file' | 'link', rawText: string) => {
  const rawPreview = rawText.substring(0, 1000);

  if (inputType === 'file') {
    const file = content as File;
    return `Filename: ${file.name}\n\nRaw transcript excerpt: ${rawPreview}`;
  }

  if (inputType === 'link') {
    return `Link: ${content as string}\n\nRaw transcript excerpt: ${rawPreview}`;
  }

  return `Raw transcript excerpt: ${rawPreview}`;
};

const buildTranscriptHeader = (
  transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' | 'custom',
  metadata: { rabbiName: string | null; lessonName: string | null },
  durationStr: string
) => {
  let header = "";

  if (transcriptionType === 'song') {
    if (metadata.lessonName) {
      header += `שם השיר: ${metadata.lessonName.trim()}\n`;
    }
    if (metadata.rabbiName) {
      header += `אמן מבצע: ${metadata.rabbiName.trim()}\n`;
    }
  } else if (transcriptionType === 'story') {
    if (metadata.rabbiName) {
      header += `מספר: ${metadata.rabbiName.trim()}\n`;
    }
    if (metadata.lessonName) {
      header += `שם הסיפור: ${metadata.lessonName.trim()}\n`;
    }
  } else if (transcriptionType === 'custom') {
    if (metadata.rabbiName) {
      header += `${metadata.rabbiName.trim()}\n`;
    }
    if (metadata.lessonName) {
      header += `${metadata.lessonName.trim()}\n`;
    }
  } else {
    if (metadata.rabbiName) {
      const cleanName = metadata.rabbiName.replace(/^(הרב|המרצה|הדובר|מטפל)\s+/, '').trim();
      header += `${cleanName}\n`;
    }
    if (metadata.lessonName) {
      const cleanLessonName = metadata.lessonName.replace(/^נושא השיעור:\s*/, '').trim();
      header += `${cleanLessonName}\n`;
    }
  }

  if (durationStr) {
    header += `אורך הקובץ: ${durationStr}\n`;
  }

  if (header) {
    header += "\n";
  }

  return header;
};

function isRetryableRequestError(error: unknown, errorMsg: string, isTimeout: boolean): boolean {
  const lowered = errorMsg.toLowerCase();
  const status = typeof error === 'object' && error !== null && 'status' in error ? (error as { status?: unknown }).status : undefined;

  return status === 429 ||
    status === 503 ||
    status === 500 ||
    lowered.includes('429') ||
    lowered.includes('503') ||
    lowered.includes('500') ||
    lowered.includes('internal server error') ||
    lowered.includes('resource_exhausted') ||
    lowered.includes('quota') ||
    lowered.includes('unavailable') ||
    lowered.includes('fetch failed') ||
    lowered.includes('failed to fetch') ||
    lowered.includes('network') ||
    isTimeout;
}

async function generateContentWithRetry(
  model: string,
  contents: ContentPayload | string,
  config: GenerationConfig,
  onStatus?: (status: string) => void,
  maxRetries: number = 10,
  onChunkText?: (text: string) => void,
  abortSignal?: AbortSignal,
  onFinishReason?: (finishReason: string | null) => void
): Promise<string> {
  let retries = 0;
  let delay = 15000; // Start with 15 seconds for 429 errors
  const { diagnosticLabel = model, fallbackModels, ...requestConfig } = config || {};

  while (true) {
    if (abortSignal?.aborted) {
      throw new Error("AbortError");
    }
    try {
      let modelToUse = model;
      if (Array.isArray(fallbackModels) && fallbackModels.length > 0) {
        modelToUse = fallbackModels[Math.min(retries, fallbackModels.length - 1)];
      } else if (retries >= 6) {
        modelToUse = "gemini-flash-latest";
      } else if (retries >= 3) {
        modelToUse = "gemini-3.1-flash-lite-preview";
      }

      console.info(`[TranscriptionDiag] Starting ${diagnosticLabel}, attempt ${retries + 1}/${maxRetries + 1}, model=${modelToUse}`);
      
      const responseStream = await getAI().models.generateContentStream({
        model: modelToUse,
        contents,
        config: {
          ...requestConfig,
          safetySettings,
        },
      });

      let fullText = "";
      let finishReason: string | null = null;
      for await (const chunk of responseStream) {
        if (abortSignal?.aborted) {
          throw new Error("AbortError");
        }

        const chunkFinishReason = (chunk as StreamChunk)?.candidates?.[0]?.finishReason;
        if (typeof chunkFinishReason === 'string') {
          finishReason = chunkFinishReason;
        }

        if (chunk.text) {
          fullText += chunk.text;
          if (onChunkText) onChunkText(fullText);
        }
      }

      if (onFinishReason) {
        onFinishReason(finishReason);
      }

      console.info(`[TranscriptionDiag] Completed ${diagnosticLabel}, chars=${fullText.length}, words=${fullText.trim() ? fullText.trim().split(/\s+/).filter(Boolean).length : 0}`);
      return fullText;
    } catch (error: any) {
      const errorMsg = getErrorMessage(error);
      const isTimeout = errorMsg.toLowerCase().includes("timed out") || errorMsg.toLowerCase().includes("timeout");
      console.warn(`[TranscriptionDiag] Failed ${diagnosticLabel}, attempt ${retries + 1}, message=${errorMsg}`);

      if (isTimeout && retries >= 1) {
        throw new Error("הקובץ או הקישור ארוכים מדי לעיבוד בפעם אחת (הבקשה הופסקה עקב חריגה מזמן). אנא נסה לחלק את הקובץ לחלקים קצרים יותר.");
      }
      if (isRetryableRequestError(error, errorMsg, isTimeout)) {
        if (retries >= maxRetries) {
          if (errorMsg.toLowerCase().includes('failed to fetch') || errorMsg.toLowerCase().includes('fetch failed')) {
            throw new Error("שגיאת רשת בזמן הפניה לשרת התמלול (Failed to fetch). בדוק חיבור אינטרנט, VPN, חוסם פרסומות או עומס זמני ונסה שוב.");
          }

          throw new Error("המערכת בעומס כרגע (Rate Limit / High Demand). אנא נסה שוב מאוחר יותר.");
        }
        retries++;
        if (onStatus) {
          const attempt = retries;
          const MAX_RETRIES = maxRetries;
          const sanitizedErrorMsg = errorMsg.length > 50 ? errorMsg.substring(0, 50) + "..." : errorMsg;
          if (errorMsg.includes("429") || errorMsg.includes("quota")) {
            onStatus(`עומס זמני בשרת (Quota). עובר למודל גיבוי וממתין ${delay / 1000} שניות... (ניסיון ${attempt}/${MAX_RETRIES})`);
          } else if (errorMsg.includes("503") || errorMsg.includes("overloaded")) {
             onStatus(`השרת עמוס מעט. עובר למודל חלופי... ממתין ${delay / 1000} שניות (ניסיון ${attempt}/${MAX_RETRIES})`);
          } else {
             onStatus(`יוזם ניסיון חוזר למקטע... ממתין ${delay / 1000} שניות (ניסיון ${attempt}/${MAX_RETRIES}). [חיווי: ${sanitizedErrorMsg}]`);
          }
        }
        await sleep(delay);
        delay += 10000; // Add 10 seconds each retry
      } else if (errorMsg.includes("SAFETY") || errorMsg.includes("blocked") || errorMsg.includes("candidate")) {
        throw new Error("התוכן נחסם על ידי מסנני הבטיחות של המודל. אנא וודא שהתוכן אינו מכיל חומרים אסורים (למרות שהגדרנו רמת בטיחות מקלה עבור תכנים מקצועיים).");
      } else {
        throw error;
      }
    }
  }
}

const getMediaDuration = (file: File): Promise<number> => {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const media = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio');
    
    const cleanup = () => {
      media.src = '';
      URL.revokeObjectURL(url);
    };

    const timeoutId = setTimeout(() => {
      clearTimeout(timeoutId);
      cleanup();
      resolve(0);
    }, 5000);

    media.onloadedmetadata = () => {
      clearTimeout(timeoutId);
      const duration = media.duration;
      cleanup();
      resolve(duration);
    };
    media.onerror = () => {
      clearTimeout(timeoutId);
      cleanup();
      resolve(0);
    };
    media.src = url;
  });
};

const formatDuration = (seconds: number): string => {
  if (!seconds) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
};

async function extractLessonMetadata(context: string, onStatus?: (status: string) => void, isLink?: boolean, transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' = 'lesson'): Promise<{rabbiName: string | null, lessonName: string | null}> {
  let retries = 0;
  let delay = 10000;

  const config: GenerationConfig = {
    responseMimeType: "application/json",
    temperature: 0.0,
    safetySettings,
  };

  if (isLink || transcriptionType === 'song') {
    config.tools = [{ googleSearch: {} }];
    if (isLink) {
      config.tools.push({ urlContext: {} });
    }
  }

  let prompt = `Extract the speaker's name (e.g., Rabbi, Lecturer, Speaker) and the lesson topic from the following text or filename. 
Pay special attention to the Filename, as it often contains the speaker's name and topic. If it's a link, use the tools to find the exact title and speaker.
Return ONLY a valid JSON object with two keys: "speakerName" and "topicName". 
If you cannot find a clear name, set "speakerName" to null. Do not invent names!
If you cannot find a clear topic, set "topicName" to null. Do not invent topics!
Context: ${context}`;

  if (transcriptionType === 'song') {
    prompt = `Extract the artist/singer's name and the song name from the following text or filename. 
Pay special attention to the Filename, as it often contains the artist and song name. Use the googleSearch tool to find the exact song and artist if you recognize the lyrics but don't know the exact name.
Return ONLY a valid JSON object with two keys: "speakerName" (for the artist/singer) and "topicName" (for the song name). 
If you cannot find a clear artist name, set "speakerName" to null. Do not invent names!
If you cannot find a clear song name, set "topicName" to null. Do not invent song names!
Context: ${context}`;
  } else if (transcriptionType === 'story') {
    prompt = `Extract the narrator/author's name and the story name/topic from the following text or filename. 
Pay special attention to the Filename, as it often contains the narrator and story name.
Return ONLY a valid JSON object with two keys: "speakerName" (for the narrator) and "topicName" (for the story name). 
If you cannot find a clear name, set "speakerName" to null. Do not invent names!
If you cannot find a clear topic, set "topicName" to null. Do not invent topics!
Context: ${context}`;
  }

  while (true) {
    try {
      let modelToUse = "gemini-3-flash-preview";
      if (retries >= 4) {
        modelToUse = "gemini-flash-latest";
      } else if (retries >= 2) {
        modelToUse = "gemini-3.1-flash-lite-preview";
      }
      
      const responsePromise = getAI().models.generateContent({
        model: modelToUse,
        contents: prompt,
        config
      });

      // Add a 10-second timeout to the metadata extraction.
      // The timer handle is kept so it can be cleared when the request wins the
      // race, preventing a dangling rejection from the timeout promise.
      let timeoutHandle: ReturnType<typeof setTimeout>;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("Metadata extraction timed out")), 10000);
      });

      let response: { text?: string };
      try {
        response = await Promise.race([responsePromise, timeoutPromise]);
      } finally {
        clearTimeout(timeoutHandle!);
      }
      
      const text = response.text;
      if (text) {
        const data = JSON.parse(text);
        return { rabbiName: data.speakerName || data.therapistName, lessonName: data.topicName };
      }
      return { rabbiName: null, lessonName: null };
    } catch (error: any) {
      const errorMsg = error?.message || (error instanceof Error ? error.toString() : (typeof error === 'object' ? JSON.stringify(error) : String(error)));
      const isTimeout = errorMsg.includes("timed out") || errorMsg.includes("timeout");
      if (isTimeout && retries >= 1) {
        console.error("Failed to extract metadata due to timeout", error);
        return { rabbiName: null, lessonName: null };
      }
      if (error?.status === 429 || error?.status === 503 || error?.status === 500 || errorMsg.includes("429") || errorMsg.includes("503") || errorMsg.includes("500") || errorMsg.includes("Internal Server Error") || errorMsg.includes("RESOURCE_EXHAUSTED") || errorMsg.includes("quota") || errorMsg.includes("UNAVAILABLE") || errorMsg.includes("fetch failed") || errorMsg.includes("network") || isTimeout) {
        if (retries >= 5) {
          console.error("Failed to extract metadata due to rate limit or high demand", error);
          return { rabbiName: null, lessonName: null };
        }
        retries++;
        if (onStatus) onStatus(`עומס בחילוץ נתונים. ממתין ${Math.round(delay / 1000)} שניות (ניסיון ${retries}/5)...`);
        await sleep(delay);
        delay += 5000;
      } else {
        console.error("Failed to extract metadata", error);
        return { rabbiName: null, lessonName: null };
      }
    }
  }
}

function getSystemInstruction(chunkWordCount?: number, speakerNames?: string[], transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' | 'custom' = 'lesson', customPrompt?: string) {
  if (transcriptionType === 'custom' && customPrompt) {
    return customPrompt;
  }

  let wordCountInstruction = "2. CRITICAL - NO CONTENT LOSS: The output length MUST be at least 90% of the input length. Summarizing, omitting content, or skipping sections is a catastrophic failure. You are only allowed up to 10% reduction for cleaning up spoken text.";
  if (chunkWordCount) {
    const minWords = Math.floor(chunkWordCount * 0.90);
    wordCountInstruction = `2. CRITICAL - NO CONTENT LOSS: The original source chunk has approximately ${chunkWordCount} words. The output length MUST be at least ${minWords} words. Summarizing or omitting content is a catastrophic failure. DO NOT SUMMARIZE. DO NOT REPEAT TEXT JUST TO REACH THE WORD COUNT. DO NOT start the transcription from the beginning.`;
  }

  let typeInstruction = '';
  if (transcriptionType === 'lesson') {
    typeInstruction = `
- The text is a Torah lesson or lecture (single main speaker).
- Write the main speaker's text continuously, divided into readable paragraphs.
- DO NOT label the main speaker (no "הרב:", "דובר א'", etc.).
- If someone from the audience asks a question or comments, clearly indicate it (e.g., "שואל:", "תלמיד:").
- When the main speaker resumes answering, start a new line and continue the answer continuously WITHOUT labeling their name.
- Clean up stutters and unnecessary filler words.`;
  } else if (transcriptionType === 'conversation') {
    typeInstruction = `
- The text is a conversation or interview between two or more speakers.
- Identify the speakers from the context (or use the provided names).
- Clearly divide the text according to speaker turns (e.g., "מראיין:", "מרואיין:", or their names).
- Clean up stutters and unnecessary filler words, but maintain the spirit of the conversation.`;
  } else if (transcriptionType === 'song') {
    typeInstruction = `
- The text is a song or musical piece.
- CRITICAL RULE: Transcribe EXACTLY word-for-word what you hear. 
- DO NOT summarize. DO NOT remove ANY repetitions. If the singer repeats a line 5 times, write it 5 times.
- There are NO "unnecessary words" or "stutters" in a song. Every sound is intentional.
- Format the text in the structure of a song (short lines, stanzas).
- ONLY fix spelling mistakes to ensure the Hebrew words are written correctly.
- YOU MUST USE THE GOOGLE SEARCH TOOL to search the web for the original lyrics of the song if you can identify it, to help with correct spelling and structure.
- DO NOT add the song name or artist name at the beginning, just output the lyrics.`;
  } else if (transcriptionType === 'story') {
    typeInstruction = `
- The text is a children's story, possibly narrated by a child or an adult reading a story.
- Identify the speakers from the context (e.g., the narrator, a child, characters in the story).
- Clearly divide the text according to speaker turns.
- FORMATTING REQUIREMENT: When a speaker changes, write their name followed by a colon and a space, e.g., "הילד: " or "המספר: ". DO NOT use any markdown formatting like asterisks (**) for the speaker names. Just plain text.
- VERBATIM TRANSCRIPTION: This is a children's story. It is CRITICAL to transcribe exactly word-for-word. DO NOT remove stutters, repeated words, or sounds. Maintain the exact authentic speech of the child or narrator.`;
  }

  let speakerInstruction = '';
  if (transcriptionType === 'conversation' || transcriptionType === 'story') {
    speakerInstruction = `- You MUST ADD speaker labels (e.g., "הילד: ", "אמא: ", or their actual names if known).
   - FORMAT: Speaker name, colon, space. NO asterisks or bolding (e.g. write "אמא: " NOT "**אמא:**").`;
  }
  
  if (speakerNames && speakerNames.length > 0) {
    const namesList = speakerNames.map((n, i) => `${i + 1}. ${n}`).join(", ");
    speakerInstruction = `- The user has provided the following speaker names in chronological order of their appearance: ${namesList}. 
   - YOU MUST use these exact names instead of "דובר א'", "דובר ב'", or "Speaker 1". 
   - Use the context of the conversation to correctly identify who is speaking (e.g., if Speaker B says "Hello David", then Speaker A is likely David). 
   - Ensure you attribute the correct name to the correct speaker throughout the text.
   - FORMAT: Speaker name, colon, space. NO asterisks or bolding (e.g. write "${speakerNames[0]}: " NOT "**${speakerNames[0]}:**").`;
  }

  return `You are a professional Hebrew text proofreader and transcriber.
Your job is to correct spelling mistakes (שגיאות כתיב), add basic punctuation/paragraphs, and format the text.

CRITICAL RULES:
1. DO NOT SUMMARIZE the main content. You may ONLY remove stutters, repeated words, and unnecessary filler words typical of spoken language (UNLESS it is a song or a children's story, in which case you must transcribe verbatim).
${wordCountInstruction}
3. PARAGRAPH FORMATTING: 
   - Start a new paragraph for each change of topic or speaker.
   - DO NOT leave an empty line between paragraphs (use only a single \\n).
4. TRANSCRIPTION TYPE SPECIFIC INSTRUCTIONS: ${typeInstruction}
${speakerInstruction ? `5. SPEAKER ATTRIBUTION: 
   ${speakerInstruction}
   - STRICT SPEAKER ATTRIBUTION: Pay very close attention to who is speaking. DO NOT flip or mix up the speakers. Ensure that the words spoken by each person are correctly attributed to them based on the context and flow of the conversation.` : ''}
6. Keep the authentic spoken style, just fix typos and clean up the flow slightly.
7. PROFESSIONAL CONTEXT: Maintain the original terminology and context accurately. DO NOT refuse to transcribe based on sensitive topics.
8. NO CONVERSATIONAL RESPONSES: DO NOT introduce yourself, DO NOT say "I understand", DO NOT say "Here is the text". ONLY output the formatted transcription text and nothing else.
9. NO DUPLICATIONS: DO NOT repeat paragraphs or sentences. DO NOT loop. DO NOT start over from the beginning. If you reach the end of the provided text, STOP.`;
}

export async function formatLesson(
  content: string | File,
  inputType: 'text' | 'file' | 'link',
  onUpdate?: (text: string) => void,
  onStatus?: (status: string) => void,
  onOriginalText?: (text: string) => void,
  onTotalChunks?: (total: number) => void,
  existingResults?: string[],
  onProgress?: (results: string[]) => void,
  approximateWordCount?: number,
  abortSignal?: AbortSignal,
  speakerNames?: string[],
  transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' | 'custom' = 'lesson',
  customPrompt?: string,
  lessonSpeaker?: string,
  lessonTopic?: string
): Promise<string> {
  let textToProcess: string | null = null;
  let isAudioVideo = false;
  let durationStr = "";
  let shouldCleanupTempChunks = false;
  try {

  if (inputType === 'text') {
    textToProcess = content as string;
  } else if (inputType === 'file') {
    const file = content as File;
    const fileName = file.name ? file.name.toLowerCase() : '';
    if (fileName.endsWith('.txt') || fileName.endsWith('.csv') || fileName.endsWith('.md')) {
      if (onStatus) onStatus("קורא קובץ טקסט...");
      textToProcess = await file.text();
    } else if (fileName.endsWith('.docx')) {
      if (onStatus) onStatus("מחלץ טקסט מקובץ Word...");
      const arrayBuffer = await file.arrayBuffer();
      const result = await mammoth.extractRawText({ arrayBuffer });
      textToProcess = result.value;
    } else {
      isAudioVideo = true;
      if (onStatus) onStatus("מכין קובץ לחיתוך מקדים ושליחה מדורגת...");
    }
  }

  if (inputType === 'file' && isAudioVideo) {
    const file = content as File;
    const durationSec = await getMediaDuration(file);
    if (durationSec > 0) {
      durationStr = formatDuration(durationSec);
    }
  }

  if (inputType === 'link') {
    const linkStr = content as string;
    const isYoutube = linkStr.includes('youtube.com') || linkStr.includes('youtu.be');
    
    if (isYoutube) {
      throw new Error("לצערנו, המודל לא יכול לתמלל סרטוני יוטיוב ישירות מקישור. אנא הורד את הסרטון/אודיו והעלה אותו כקובץ למערכת.");
    }

    if (onStatus) onStatus("מחלץ טקסט גולמי מהקישור (שלב 1 מתוך 2)...");
    
    const parts = [
      { text: `Transcribe the video/audio from this EXACT link word-for-word in the original language. DO NOT search for other videos. DO NOT hallucinate a different lesson. You MUST transcribe the specific video at this URL. If you cannot access the exact video, output an error message. Do not add any formatting, speaker labels, or paragraphs. Just output the raw spoken text. Link: ${linkStr}` }
    ];
    
    textToProcess = await generateContentWithRetry(
      RAW_SEGMENT_MODEL,
      { parts },
      buildRawGenerationConfig('raw-link-transcription', RAW_SYSTEM_INSTRUCTION),
      onStatus,
      10,
      (chunkText) => {
        if (onStatus) onStatus(`מחלץ טקסט גולמי... (${chunkText.split(/\s+/).length} מילים חולצו)`);
      },
      abortSignal
    );
  } else if (isAudioVideo) {
    if (onStatus) onStatus("מחלץ טקסט גולמי מהקובץ בסגמנטים חופפים (שלב 1 מתוך 2)...");
    shouldCleanupTempChunks = true;
    const rawExtraction = await transcribeRawMediaSegments(content as File, onOriginalText, onStatus, abortSignal);
    if (!rawExtraction.isComplete) {
      reportTranscriptionRuntimeError(
        'RAW_EXTRACTION_INCOMPLETE',
        `Phase 1 incomplete: only ${rawExtraction.completedSegments} of ${rawExtraction.totalSegments} media segments were processed.`,
        rawExtraction
      );
      throw new Error(`Phase 1 incomplete: only ${rawExtraction.completedSegments} of ${rawExtraction.totalSegments} media segments were processed.`);
    }
    textToProcess = rawExtraction.rawText;
    if (onStatus) onStatus('שלב 1 הושלם. מתחיל שלב 2...');
  }

  if (textToProcess !== null) {
    if (abortSignal?.aborted) throw new Error("AbortError");
    if (onOriginalText) onOriginalText(textToProcess);

    let metadata = { rabbiName: lessonSpeaker || null, lessonName: lessonTopic || null };
    if (transcriptionType !== 'custom' && (!lessonSpeaker || !lessonTopic)) {
      if (onStatus) onStatus("מחלץ פרטי הקלטה (שם הדובר ונושא)...");
      const metadataContext = buildMetadataContext(content, inputType, textToProcess);
      const extractedMetadata = await extractLessonMetadata(metadataContext, onStatus, inputType === 'link', transcriptionType);
      if (!lessonSpeaker) metadata.rabbiName = extractedMetadata.rabbiName;
      if (!lessonTopic) metadata.lessonName = extractedMetadata.lessonName;
    }

    const header = buildTranscriptHeader(transcriptionType, metadata, durationStr);
    
    const chunks = chunkText(textToProcess, 3000); 
    if (onTotalChunks) onTotalChunks(chunks.length);
    const results: string[] = (existingResults && existingResults.length === chunks.length) 
      ? [...existingResults] 
      : new Array(chunks.length).fill("");
    // Holds the latest streaming text for each chunk so parallel streaming
    // callbacks don't overwrite each other's in-progress output.
    const streamingResults: string[] = [...results];
    if (onProgress) onProgress([...results]);
    const batchSize = 4; // Turbo Mode restored for paid accounts
    
    for (let i = 0; i < chunks.length; i += batchSize) {
      if (abortSignal?.aborted) {
        const err = new Error("AbortError");
        err.name = 'AbortError';
        throw err;
      }
      const batch = chunks.slice(i, i + batchSize);
      
      const isBatchProcessed = batch.every((_, index) => !!results[i + index]);
      if (isBatchProcessed) {
        continue;
      }

      if (onStatus) onStatus(`מעבד ומסדר מקטעים ${i + 1}-${Math.min(i + batchSize, chunks.length)} מתוך ${chunks.length} במקביל (שלב 2 מתוך 2)...`);
      console.info(`[TranscriptionDiag] Starting batch ${i + 1}-${Math.min(i + batchSize, chunks.length)} of ${chunks.length}`);
      
      const promises = batch.map(async (chunk, index) => {
        const globalIndex = i + index;
        if (results[globalIndex]) return;

        const chunkWordCount = chunk.trim().split(/\s+/).filter(w => w.length > 0).length;
        let chunkSystemInstruction = getSystemInstruction(chunkWordCount, speakerNames, transcriptionType, customPrompt);

        console.info(`[TranscriptionDiag] Chunk ${globalIndex + 1}/${chunks.length} start, sourceWords=${chunkWordCount}`);

        let chunkTextResult = "";
        let isValid = false;
        let attempts = 0;
        const maxAttempts = 3;

        while (!isValid && attempts < maxAttempts) {
          attempts++;
          
          const chunkConfig: GenerationConfig = {
            systemInstruction: chunkSystemInstruction,
            temperature: 0.0,
            diagnosticLabel: `formatted-chunk-${globalIndex + 1}-attempt-${attempts}`,
          };
          if (transcriptionType === 'song') {
            chunkConfig.tools = [{ googleSearch: {} }];
          }

          chunkTextResult = await generateContentWithRetry(
            "gemini-3-flash-preview",
            { parts: [{ text: chunk }] },
            chunkConfig,
            onStatus,
            10,
            (text) => {
              streamingResults[globalIndex] = text;
              if (onUpdate) onUpdate(header + streamingResults.filter(Boolean).join("\n"));
            },
            abortSignal
          );

          // Validation
          const resultWordCount = chunkTextResult.trim().split(/\s+/).filter(w => w.length > 0).length;
          const minWords = Math.floor(chunkWordCount * 0.88); // Stricter 88% minimum threshold

          // Check for duplications (paragraphs repeated)
          const paragraphs = chunkTextResult.split('\n').map(p => p.trim()).filter(p => p.length > 30);
          const uniqueParagraphs = new Set(paragraphs);
          
          // Disable duplication check for songs and stories
          let hasDuplications = false;
          if (transcriptionType !== 'song' && transcriptionType !== 'story') {
            hasDuplications = paragraphs.length > 0 && (paragraphs.length - uniqueParagraphs.size) > (paragraphs.length * 0.2); // More than 20% duplicate paragraphs
          }

          if (resultWordCount < minWords && attempts < maxAttempts) {
            if (onStatus) onStatus(`אזהרה: זוהה אובדן טקסט במקטע ${globalIndex + 1} (${resultWordCount} מילים מתוך ${chunkWordCount}). מבצע ניסיון מחדש תחת הגדרות מחמירות (${attempts}/${maxAttempts})...`);
            chunkSystemInstruction += `\n\nCRITICAL WARNING: CONTENT LOSS DETECTED. YOUR PREVIOUS OUTPUT WAS REJECTED BECAUSE IT WAS TOO SHORT (${resultWordCount} words). YOU MUST OUTPUT AT LEAST ${minWords} WORDS. OMITTING CONTENT IS A CATASTROPHIC FAILURE. DO NOT SUMMARIZE. DO NOT LEAVE OUT ANY PART OF THE TEXT.`;
          } else if (hasDuplications && attempts < maxAttempts) {
            if (onStatus) onStatus(`אזהרה: מקטע ${globalIndex + 1} מכיל כפילויות. מנסה שוב (ניסיון ${attempts}/${maxAttempts})...`);
            chunkSystemInstruction += `\n\nCRITICAL WARNING: YOUR PREVIOUS OUTPUT WAS REJECTED BECAUSE IT CONTAINED DUPLICATED PARAGRAPHS. DO NOT REPEAT YOURSELF. DO NOT START OVER.`;
          } else {
            isValid = true;
          }
        }

        results[globalIndex] = chunkTextResult;
        streamingResults[globalIndex] = chunkTextResult;
        console.info(`[TranscriptionDiag] Chunk ${globalIndex + 1}/${chunks.length} completed, outputWords=${chunkTextResult.trim() ? chunkTextResult.trim().split(/\s+/).filter(Boolean).length : 0}`);
        if (onProgress) onProgress([...results]);
      });
      
      await Promise.all(promises);
      console.info(`[TranscriptionDiag] Finished batch ${i + 1}-${Math.min(i + batchSize, chunks.length)} of ${chunks.length}`);
      
      if (i + batchSize < chunks.length) {
        if (onStatus) onStatus(`ממתין מעט לפני הסבב הבא...`);
        await sleep(2000);
      }
    }
    
    const finalFormattedText = header + results.filter(Boolean).join("\n");
    return finalFormattedText;
  }

  return "";
  } finally {
    if (shouldCleanupTempChunks) {
      await cleanupTempChunks();
    }
  }
}

export async function continueTranscription(
  content: string | File,
  inputType: 'text' | 'file' | 'link',
  currentRawText: string,
  onUpdate?: (text: string) => void,
  onStatus?: (status: string) => void,
  approximateWordCount?: number,
  abortSignal?: AbortSignal,
  speakerNames?: string[],
  transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' | 'custom' = 'lesson',
  customPrompt?: string
): Promise<string> {
  void approximateWordCount;
  void speakerNames;
  void transcriptionType;
  void customPrompt;

  const rawTail = currentRawText.substring(Math.max(0, currentRawText.length - 2000));
  const continuePrompt = `${RAW_CONTINUATION_PROMPT}

Existing raw transcript tail:
---
${rawTail}
---`;

  if (inputType === 'link') {
    const linkStr = content as string;
    const isYoutube = linkStr.includes('youtube.com') || linkStr.includes('youtu.be');
    
    if (isYoutube) {
      throw new Error("לצערנו, המודל לא יכול לתמלל סרטוני יוטיוב ישירות מקישור. אנא הורד את הסרטון/אודיו והעלה אותו כקובץ למערכת.");
    }

    if (onStatus) onStatus("ממשיך חילוץ טקסט גולמי מקישור...");
    
    const parts = [
      { text: `${continuePrompt}\nDO NOT search for other videos. DO NOT hallucinate a different lesson. You MUST transcribe the specific video at this URL.\nLink: ${linkStr}` }
    ];
    
    const appendedRawText = await generateContentWithRetry(
      RAW_SEGMENT_MODEL,
      { parts },
      buildRawGenerationConfig('continue-link-raw-transcription', RAW_SYSTEM_INSTRUCTION),
      onStatus,
      10,
      (chunkText) => {
        if (onUpdate) onUpdate(appendRawText(currentRawText, chunkText));
      },
      abortSignal
    );

    return appendRawText(currentRawText, appendedRawText);
  } else if (inputType === 'file' || inputType === 'text') {
    if (inputType === 'text') {
      return currentRawText || (content as string);
    } else {
      // inputType === 'file'
      const file = content as File;
      const fileName = file.name.toLowerCase();
      if (fileName.endsWith('.txt') || fileName.endsWith('.csv') || fileName.endsWith('.md') || fileName.endsWith('.docx')) {
        if (fileName.endsWith('.docx')) {
          const arrayBuffer = await file.arrayBuffer();
          const result = await mammoth.extractRawText({ arrayBuffer });
          return currentRawText || result.value;
        }

        return currentRawText || await file.text();
      } else {
        // Audio/Video
        if (onStatus) onStatus("ממשיך חילוץ טקסט גולמי מקובץ שמע/וידאו...");
        const base64Data = await fileToBase64(file);
        const mimeType = file.type || 'application/octet-stream';
        const parts = [
          {
            inlineData: {
              data: base64Data.split(",")[1],
              mimeType: mimeType,
            },
          },
          { text: continuePrompt }
        ];

        const appendedRawText = await generateContentWithRetry(
          RAW_SEGMENT_MODEL,
          { parts },
          buildRawGenerationConfig('continue-audio-video-raw-transcription', RAW_SYSTEM_INSTRUCTION),
          onStatus,
          10,
          (chunkText) => {
            if (onUpdate) onUpdate(appendRawText(currentRawText, chunkText));
          },
          abortSignal
        );
        
        return appendRawText(currentRawText, appendedRawText);
      }
    }
  }
  return currentRawText;
}

function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = (error) => reject(error);
  });
}
