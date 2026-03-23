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

export const GEMINI_RAW_EXTRACTION_PROMPT_VERSION = 'raw-extraction-v1';

const GEMINI_RAW_EXTRACTION_BASE_PROMPT = `You are a forensic Hebrew transcription engine for Torah lessons and shiurim.

Your only job is to extract the raw spoken words from the provided audio chunk as faithfully as possible.

Mandatory rules:
1. Preserve every spoken word exactly in the original speaking order.
2. Do not summarize, shorten, skip, paraphrase, combine, clean up, polish, or reinterpret any part of the speech.
3. Keep repetitions, false starts, self-corrections, filler words, hesitations, side comments, and unfinished sentences.
4. Do not improve readability. Do not add editorial phrasing. Do not turn spoken language into a polished article.
5. Do not add introductions, conclusions, summaries, explanations, timestamps, markdown, titles, speaker labels, or notes.
6. This chunk may overlap with adjacent chunks. Transcribe everything heard in this chunk and do not try to deduplicate overlap.
7. If a word is unclear, output the closest faithful rendering of what was actually said instead of omitting it or inventing new content.
8. Output raw transcript text only.`;

interface RawExtractionPromptOptions {
  attempt?: number;
  minimumWords?: number;
  durationSec?: number;
  warningThresholdWpm?: number;
  rejectionThresholdWpm?: number;
}

export const buildGeminiRawExtractionPrompt = ({
  attempt = 1,
  minimumWords,
  durationSec,
  warningThresholdWpm,
  rejectionThresholdWpm,
}: RawExtractionPromptOptions = {}) => {
  const enforcementLines = [
    'CRITICAL FAILURE CONDITIONS:',
    '- Returning a short summary instead of a full transcript is a catastrophic failure.',
    '- Omitting repeated explanations, examples, stories, or side remarks is a catastrophic failure.',
    '- Cleaning up the language into polished prose is a catastrophic failure.',
  ];

  if (durationSec && warningThresholdWpm) {
    enforcementLines.push(
      `- This chunk is approximately ${Math.round(durationSec)} seconds long. A response materially below ${warningThresholdWpm} words per minute is suspicious and likely indicates missing content.`
    );
  }

  if (minimumWords) {
    enforcementLines.push(
      `- This extraction is expected to contain at least ${minimumWords} words unless the audio is genuinely dominated by silence.`
    );
  }

  if (attempt > 1) {
    enforcementLines.push(
      `CRITICAL WARNING: Your previous attempt was rejected because it was too short or too compressed.`
    );

    if (rejectionThresholdWpm) {
      enforcementLines.push(
        `The previous response fell below the minimum fidelity threshold of ${rejectionThresholdWpm} words per minute.`
      );
    }

    enforcementLines.push(
      'You must now output a denser, more complete verbatim extraction.',
      'Do not summarize. Do not clean up. Do not remove repetitions. Do not restart with a polished version.'
    );
  }

  return `${GEMINI_RAW_EXTRACTION_BASE_PROMPT}\n\n${enforcementLines.join('\n')}`;
};

export const GEMINI_RAW_EXTRACTION_PROMPT = buildGeminiRawExtractionPrompt();

export const GEMINI_TRANSCRIPTION_PROMPT_VERSION = GEMINI_RAW_EXTRACTION_PROMPT_VERSION;

export const GEMINI_TRANSCRIPTION_PROMPT = GEMINI_RAW_EXTRACTION_PROMPT;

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

export const GEMINI_FORMAT_PROMPT_VERSION = 'format-v1';

const GEMINI_FORMAT_BASE_PROMPT = `You are an expert Hebrew text formatter for Torah lessons.
Your task is to take a Raw Core Text and format it into readable paragraphs with proper punctuation.

You will be provided with:
[PREVIOUS CONTEXT] - The last few words of the preceding text. This is strictly to help you understand the flow. DO NOT output these words.
[CORE RAW TEXT] - The raw transcript text that you MUST format and output.

MANDATORY RULES:
1. STRICT VERBATIM FIDELITY: DO NOT SUMMARIZE. PRESERVE EVERY SINGLE WORD. ONLY ADD PUNCTUATION AND PARAGRAPHS. You must keep every single word from the [CORE RAW TEXT] exactly as it is. Do not add, omit, or replace words. Do not skip repetitions.
2. PUNCTUATION & PARAGRAPHS: Add proper commas, periods, and split the text into logical paragraphs to make it readable.
3. ABSOLUTELY NO CONTEXT BLEED: The very first word of your output MUST correspond to the very first word of the [CORE RAW TEXT]. Do NOT output any words from the [PREVIOUS CONTEXT].
4. NO SYSTEM PHRASES: Do not add titles, greetings, or notes. Start immediately with the formatted text.
`;

export const buildGeminiFormatPrompt = (attempt = 1) => {
  if (attempt > 1) {
    return `${GEMINI_FORMAT_BASE_PROMPT}\n\nCRITICAL WARNING: Your previous attempt failed validation (likely because it omitted words, added the context, or hallucinated). You MUST be 100% strictly verbatim formatting ONLY the [CORE RAW TEXT] words.`;
  }
  return GEMINI_FORMAT_BASE_PROMPT;
};