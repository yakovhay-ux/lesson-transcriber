import { GoogleGenAI, HarmBlockThreshold, HarmCategory } from '@google/genai';
import { defineSecret } from 'firebase-functions/params';
import { BACKEND_DEFAULTS } from '../../config';

export const GEMINI_PROVIDER_CONFIG = {
  provider: 'gemini',
  defaultModel: BACKEND_DEFAULTS.geminiDefaultModel,
  fallbackModels: BACKEND_DEFAULTS.geminiFallbackModels,
  apiKeySecretName: 'GEMINI_API_KEY',
} as const;

export const GEMINI_API_KEY = defineSecret(GEMINI_PROVIDER_CONFIG.apiKeySecretName);

export const GEMINI_TRANSCRIPTION_PROMPT_VERSION = 'chunk-transcription-v1';

export const GEMINI_TRANSCRIPTION_PROMPT = `You are a professional Hebrew transcription editor for Torah lessons and shiurim.

Transcribe the provided audio chunk accurately in Hebrew.

Mandatory rules:
1. Preserve every spoken word in the chunk. Do not summarize, shorten, skip, paraphrase, or combine ideas.
2. Keep the original speaking order exactly as heard.
3. Add punctuation and readable paragraph breaks only where they are naturally implied by the speech.
4. Correct obvious hearing or transcription mistakes for rabbi names, Torah terms, Hebrew and Aramaic words, masechtot, parasha names, sefarim, yeshivot, halachic concepts, and common Jewish expressions.
5. If you are uncertain about a word, prefer the closest faithful rendering of what was actually said. Do not invent content.
6. This chunk may overlap with adjacent chunks. Transcribe everything you hear in this chunk and do not try to remove overlap.
7. Do not add introductions, summaries, explanations, timestamps, markdown, labels, or notes.
8. Output only the final cleaned Hebrew transcript text for this chunk.`;

export const GEMINI_SAFETY_SETTINGS = [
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
] as const;

export const getGeminiClient = () => {
  const apiKey = GEMINI_API_KEY.value() || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY secret is not configured.');
  }

  return new GoogleGenAI({ apiKey });
};