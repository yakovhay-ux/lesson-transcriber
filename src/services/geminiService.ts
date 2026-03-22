import { GoogleGenAI, HarmCategory, HarmBlockThreshold } from "@google/genai";
import * as mammoth from "mammoth";
import { getLocalStorageItem, setLocalStorageItem } from "../utils/storage";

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

const RAW_VERBATIM_TRANSCRIPTION_PROMPT = "You are a raw data extraction engine. Transcribe every single word from the audio exactly as spoken. DO NOT correct spelling, DO NOT add punctuation, DO NOT summarize, and DO NOT omit repetitions or stories. Output only the raw, dry text dump.";

const RAW_CONTINUATION_PROMPT = "Continue extracting the raw transcript exactly from the next unheard word. Keep every word exactly as spoken. DO NOT correct spelling, DO NOT add punctuation, DO NOT summarize, and DO NOT omit repetitions or stories. Output only the newly extracted raw words that come after the existing raw transcript.";

const RAW_SYSTEM_INSTRUCTION = `${RAW_VERBATIM_TRANSCRIPTION_PROMPT} If speech is low-volume, distant, muffled, noisy, or uncertain, transcribe it best-effort instead of skipping it. If a word is unclear, output the closest faithful rendering rather than omitting it.`;

const RAW_SEGMENT_DURATION_SEC = 7 * 60;
const RAW_SEGMENT_OVERLAP_SEC = 20;
const RAW_MAX_OUTPUT_TOKENS = 8192;
const RAW_SEGMENT_MODEL = "gemini-3-flash-preview";

interface MediaSegmentWindow {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  overlapLeadSec: number;
  overlapTailSec: number;
}

const countTranscriptWords = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).filter(Boolean).length : 0;
};

const normalizeTranscriptWhitespace = (text: string) => text.replace(/\s+/gu, ' ').trim();

const appendRawText = (existingText: string, incomingText: string) => {
  const existing = normalizeTranscriptWhitespace(existingText);
  const incoming = normalizeTranscriptWhitespace(incomingText);

  if (!existing) {
    return incoming;
  }

  if (!incoming) {
    return existing;
  }

  const existingWords = existing.split(' ');
  const incomingWords = incoming.split(' ');
  const maxOverlap = Math.min(160, existingWords.length, incomingWords.length);

  for (let overlap = maxOverlap; overlap >= 12; overlap -= 1) {
    let matches = true;

    for (let index = 0; index < overlap; index += 1) {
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

  while (startSec < durationSec) {
    const endSec = Math.min(startSec + RAW_SEGMENT_DURATION_SEC, durationSec);
    const actualDurationSec = Math.max(endSec - startSec, 0);

    windows.push({
      segmentIndex,
      startSec,
      endSec,
      durationSec: actualDurationSec,
      overlapLeadSec: segmentIndex === 0 ? 0 : RAW_SEGMENT_OVERLAP_SEC,
      overlapTailSec: endSec < durationSec ? Math.min(RAW_SEGMENT_OVERLAP_SEC, actualDurationSec) : 0,
    });

    if (endSec >= durationSec) {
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
});

const buildRawSegmentPrompt = (
  window: MediaSegmentWindow,
  totalSegments: number,
  existingRawText: string,
  currentSegmentText: string,
  isContinuationPass: boolean
) => {
  const segmentLabel = `Segment ${window.segmentIndex + 1} of ${totalSegments}`;

  if (isContinuationPass) {
    return `${RAW_CONTINUATION_PROMPT}

${segmentLabel}. Continue transcribing this same media segment from the next unheard word.
Do not repeat any words that already appear in the raw segment tail below.

Current raw segment tail:
---
${getTranscriptTail(currentSegmentText)}
---`;
  }

  if (window.segmentIndex === 0 || !existingRawText.trim()) {
    return `${segmentLabel}. Transcribe this media segment exactly as spoken in the original language. Output only the raw spoken text.`;
  }

  return `${segmentLabel}. Media segments overlap by ${RAW_SEGMENT_OVERLAP_SEC} seconds.
The existing raw transcript tail below is already transcribed from previous segments.
Use it only as reference so you do not repeat the overlapped opening of this segment.
Output only the NEW raw words that come after the existing raw transcript tail.

Existing raw transcript tail:
---
${getTranscriptTail(existingRawText)}
---`;
};

const buildSegmentStatus = (segmentIndex: number, totalSegments: number, detail?: string) => {
  const prefix = `Processing segment ${segmentIndex + 1} of ${totalSegments}...`;
  return detail ? `${prefix} ${detail}` : prefix;
};

const fetchMediaSegment = async (file: File, window: MediaSegmentWindow): Promise<Blob> => {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('startSec', window.startSec.toString());
  formData.append('durationSec', window.durationSec.toString());

  const response = await fetch('/api/split-media', {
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
      url: '/api/split-media',
      status: response.status,
      statusText: response.statusText,
      responseBody: parsedBody,
      rawResponseBody: errorText,
    });
    throw new Error(errorText || 'Failed to create media segment');
  }

  return response.blob();
};

const transcribeRawMediaSegments = async (
  file: File,
  onOriginalText?: (text: string) => void,
  onStatus?: (status: string) => void,
  abortSignal?: AbortSignal
) => {
  const durationSec = await getMediaDuration(file);
  const windows = buildMediaSegmentWindows(durationSec);

  if (!windows.length) {
    throw new Error('לא ניתן לזהות את משך הקובץ לצורך חיתוך מקדים.');
  }

  let accumulatedRawText = '';

  for (const window of windows) {
    if (abortSignal?.aborted) {
      throw new Error('AbortError');
    }

    if (onStatus) {
      onStatus(buildSegmentStatus(window.segmentIndex, windows.length, 'Preparing audio slice...'));
    }

    const segmentBlob = await fetchMediaSegment(file, window);
    const base64Data = await fileToBase64(segmentBlob);
    let segmentRawText = '';
    let continuationPass = 0;

    while (continuationPass < 4) {
      let finishReason: string | null = null;
      const prompt = buildRawSegmentPrompt(
        window,
        windows.length,
        accumulatedRawText,
        segmentRawText,
        continuationPass > 0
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
            onStatus(buildSegmentStatus(window.segmentIndex, windows.length, status));
          }
        },
        10,
        (partialText) => {
          const combinedSegmentText = appendRawText(segmentRawText, partialText);
          const combinedRawText = appendRawText(accumulatedRawText, combinedSegmentText);
          if (onOriginalText) {
            onOriginalText(combinedRawText);
          }
          if (onStatus) {
            onStatus(buildSegmentStatus(window.segmentIndex, windows.length, `${countTranscriptWords(combinedRawText)} words extracted`));
          }
        },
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

    accumulatedRawText = appendRawText(accumulatedRawText, segmentRawText);
    if (onOriginalText) {
      onOriginalText(accumulatedRawText);
    }
    if (onStatus) {
      onStatus(buildSegmentStatus(window.segmentIndex, windows.length, `${countTranscriptWords(accumulatedRawText)} words extracted`));
    }
  }

  return accumulatedRawText;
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
  contents: any,
  config: any,
  onStatus?: (status: string) => void,
  maxRetries: number = 10,
  onChunkText?: (text: string) => void,
  abortSignal?: AbortSignal,
  onFinishReason?: (finishReason: string | null) => void
): Promise<string> {
  let retries = 0;
  let delay = 15000; // Start with 15 seconds for 429 errors
  const { diagnosticLabel = model, ...requestConfig } = config || {};

  while (true) {
    if (abortSignal?.aborted) {
      throw new Error("AbortError");
    }
    try {
      let modelToUse = model;
      if (retries >= 6) {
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

        const chunkFinishReason = (chunk as any)?.candidates?.[0]?.finishReason;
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
          onStatus(`תקלה זמנית מול שרת התמלול. ממתין ${delay / 1000} שניות (ניסיון ${attempt} מתוך ${MAX_RETRIES}). שגיאה: ${errorMsg}`);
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
    
    // Set a timeout to prevent hanging
    const timeoutId = setTimeout(() => {
      resolve(0);
      URL.revokeObjectURL(url);
    }, 5000); // 5 seconds timeout

    media.onloadedmetadata = () => {
      clearTimeout(timeoutId);
      resolve(media.duration);
      URL.revokeObjectURL(url);
    };
    media.onerror = () => {
      clearTimeout(timeoutId);
      resolve(0);
      URL.revokeObjectURL(url);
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

  const config: any = {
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

      // Add a 10-second timeout to the metadata extraction
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Metadata extraction timed out")), 10000);
      });

      const response = await Promise.race([responsePromise, timeoutPromise]) as any;
      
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

function getSystemInstruction(chunkWordCount?: number, speakerNames?: string[], transcriptionType: 'lesson' | 'conversation' | 'song' | 'story' | 'custom' = 'lesson', isFirstChunk: boolean = true, customPrompt?: string) {
  if (transcriptionType === 'custom' && customPrompt) {
    return customPrompt;
  }

  let wordCountInstruction = "2. The output length MUST be at least 87% of the input length (up to 13% reduction is allowed for cleaning up spoken text).";
  if (chunkWordCount) {
    const minWords = Math.floor(chunkWordCount * 0.87);
    wordCountInstruction = `2. The original source chunk has approximately ${chunkWordCount} words. The output length MUST be at least ${minWords} words (up to 13% reduction is allowed for cleaning up spoken text). DO NOT SUMMARIZE. DO NOT REPEAT TEXT JUST TO REACH THE WORD COUNT. DO NOT start the transcription from the beginning.`;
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
    textToProcess = await transcribeRawMediaSegments(content as File, onOriginalText, onStatus, abortSignal);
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
        const isFirstChunk = globalIndex === 0;
        let chunkSystemInstruction = getSystemInstruction(chunkWordCount, speakerNames, transcriptionType, isFirstChunk);

        console.info(`[TranscriptionDiag] Chunk ${globalIndex + 1}/${chunks.length} start, sourceWords=${chunkWordCount}`);

        let chunkTextResult = "";
        let isValid = false;
        let attempts = 0;
        const maxAttempts = 3;

        while (!isValid && attempts < maxAttempts) {
          attempts++;
          
          const chunkConfig: any = {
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
              const tempResults = [...results];
              tempResults[globalIndex] = text;
              if (onUpdate) onUpdate(header + tempResults.filter(Boolean).join("\n"));
            },
            abortSignal
          );

          // Validation
          const resultWordCount = chunkTextResult.trim().split(/\s+/).filter(w => w.length > 0).length;
          const minWords = Math.floor(chunkWordCount * 0.80); // 80% leeway
          
          // Check for duplications (paragraphs repeated)
          const paragraphs = chunkTextResult.split('\n').map(p => p.trim()).filter(p => p.length > 30);
          const uniqueParagraphs = new Set(paragraphs);
          
          // Disable duplication check for songs and stories
          let hasDuplications = false;
          if (transcriptionType !== 'song' && transcriptionType !== 'story') {
            hasDuplications = paragraphs.length > 0 && (paragraphs.length - uniqueParagraphs.size) > (paragraphs.length * 0.2); // More than 20% duplicate paragraphs
          }

          if (resultWordCount < minWords && attempts < maxAttempts) {
            if (onStatus) onStatus(`אזהרה: מקטע ${globalIndex + 1} קצר מדי (${resultWordCount} מילים מתוך ${chunkWordCount}). מנסה שוב (ניסיון ${attempts}/${maxAttempts})...`);
            chunkSystemInstruction += `\n\nCRITICAL WARNING: YOUR PREVIOUS OUTPUT WAS REJECTED BECAUSE IT WAS TOO SHORT (${resultWordCount} words). YOU MUST OUTPUT AT LEAST ${minWords} WORDS. DO NOT SUMMARIZE.`;
          } else if (hasDuplications && attempts < maxAttempts) {
            if (onStatus) onStatus(`אזהרה: מקטע ${globalIndex + 1} מכיל כפילויות. מנסה שוב (ניסיון ${attempts}/${maxAttempts})...`);
            chunkSystemInstruction += `\n\nCRITICAL WARNING: YOUR PREVIOUS OUTPUT WAS REJECTED BECAUSE IT CONTAINED DUPLICATED PARAGRAPHS. DO NOT REPEAT YOURSELF. DO NOT START OVER.`;
          } else {
            isValid = true;
          }
        }

        results[globalIndex] = chunkTextResult;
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
    
    return header + results.filter(Boolean).join("\n");
  }

  return "";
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
