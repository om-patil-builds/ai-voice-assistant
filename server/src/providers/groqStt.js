import { Groq, toFile } from 'groq-sdk';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { ValidationError, RateLimitError, STTError, AppError } from '../lib/errors.js';
import { normalizeTechTerms, normalizeMarathiTranscript } from '../modules/voice/techTermNormalizer.js';

import { normalizeLanguageCode, isLikelyMarathiSpeech } from '../modules/voice/languageDetector.js';

let groqClient = null;

function getGroqClient() {
  if (!config.groqApiKey) {
    throw new AppError(
      'GROQ_API_KEY is not configured on the server. Please add your GROQ_API_KEY in server/.env.',
      500,
      'MISSING_GROQ_API_KEY'
    );
  }
  if (!groqClient) {
    groqClient = new Groq({ apiKey: config.groqApiKey, maxRetries: 0 });
  }
  return groqClient;
}

/**
 * Sanitizes prompt to ensure it strictly stays under Groq Whisper's 896-byte limit.
 * Multi-byte UTF-8 characters (like Devanagari) can expand beyond string length, so
 * we measure and clamp by UTF-8 byte length with a safety margin (800 bytes).
 *
 * @param {string} prompt
 * @param {number} maxBytes
 * @returns {string|undefined}
 */
export function sanitizeSttPrompt(prompt, maxBytes = 800) {
  if (!prompt || typeof prompt !== 'string') return undefined;
  if (Buffer.byteLength(prompt, 'utf8') <= maxBytes) return prompt;

  let truncated = prompt;
  while (Buffer.byteLength(truncated, 'utf8') > maxBytes && truncated.length > 0) {
    truncated = truncated.slice(0, -5);
  }
  return truncated.trim();
}

/**
 * Contextual prompt for Whisper STT technical vocabulary biasing.
 * Providing clean, domain-appropriate vocabulary guides Whisper's decoder
 * without confusing multi-script labels or prompting hallucinations.
 * Kept strictly under Groq's 896 UTF-8 byte limit.
 */
export const STT_VOCABULARY_PROMPT = sanitizeSttPrompt(
  'MERN stack, MongoDB, Express.js, React.js, Node.js, JavaScript, TypeScript, REST API, GraphQL, full-stack web development.'
);

/**
 * Marathi-only decoder prompt used exclusively when Marathi speech is detected
 * (keeps English and Hindi STT completely unaffected). Strictly < 800 UTF-8 bytes.
 */
export const MARATHI_STT_PROMPT = sanitizeSttPrompt(
  'मराठी संभाषण: मला सांग, भारताचा पंतप्रधान कोण आहे? तुला हरकत नसेल तर आपण मराठी बोलू शकतो का? तुला मराठी समजते का? हो, मला मराठी समजते. मर्न स्टॅक, मोंगोडीबी, एक्सप्रेस, रिॲक्ट, नोड जेएस.'
);

const HALLUCINATION_PHRASES = [
  'thanks for watching',
  'thank you for watching',
  'subtitles by',
  'viewers like you',
  'subscribe to my channel',
  'amara.org',
  'субтитры',
  'dimatorzok',
  'продолжение следует',
  'подписывайтесь',
];

function cleanWhisperTranscript(response, peak) {
  let rawText = (response?.text || '').trim();
  const cleanLower = rawText.replace(/[.,!?;:]+/g, '').trim().toLowerCase();
  const segments = Array.isArray(response?.segments) ? response.segments : [];
  const allHighNoSpeech =
    segments.length > 0 && segments.every((s) => typeof s.no_speech_prob === 'number' && s.no_speech_prob >= 0.9);
  const isHallucination =
    HALLUCINATION_PHRASES.some((h) => cleanLower.includes(h)) ||
    (cleanLower === 'thank you' && peak < 0.045) ||
    (allHighNoSpeech && peak < 0.06);

  if (isHallucination) {
    logger.debug('Filtered Whisper silence hallucination:', rawText);
    return '';
  }
  if (cleanLower === 'y') {
    return 'Hey';
  }
  return rawText;
}

async function runGroqTranscription(client, audioBuffer, filename, mimetype, params, signal) {
  try {
    const file = await toFile(audioBuffer, filename, { type: mimetype });
    return await client.audio.transcriptions.create(
      {
        file,
        response_format: 'verbose_json',
        temperature: 0.0,
        ...params,
      },
      { signal }
    );
  } catch (err) {
    const isRateLimit = err.status === 429 || err?.error?.code === 'rate_limit_exceeded';
    const fallbackModel = params.model === 'whisper-large-v3-turbo'
      ? 'whisper-large-v3'
      : params.model === 'whisper-large-v3'
      ? 'whisper-large-v3-turbo'
      : null;

    if (isRateLimit && fallbackModel && !signal?.aborted) {
      logger.warn(`Groq STT rate limit (429) on ${params.model}; falling back to ${fallbackModel}`);
      const retryFile = await toFile(audioBuffer, filename, { type: mimetype });
      return client.audio.transcriptions.create(
        {
          file: retryFile,
          response_format: 'verbose_json',
          temperature: 0.0,
          ...params,
          model: fallbackModel,
        },
        { signal }
      );
    }
    throw err;
  }
}


/**
 * Check if a 16-bit PCM WAV buffer is pure silence or low-energy ambient noise
 * @param {Buffer} buffer
 * @returns {{ isSilence: boolean, rms: number, peak: number }}
 */
function analyzeWavEnergy(buffer) {
  // Standard WAV header is 44 bytes
  if (!buffer || buffer.length <= 44) {
    return { isSilence: true, rms: 0, peak: 0 };
  }

  // Check if buffer starts with 'RIFF' and has 'WAVE'
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return { isSilence: false, rms: 0.1, peak: 0.5 };
  }

  let sumSquares = 0;
  let sampleCount = 0;
  let peak = 0;

  for (let i = 44; i < buffer.length - 1; i += 2) {
    const sample = buffer.readInt16LE(i) / 32768.0;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    sumSquares += sample * sample;
    sampleCount++;
  }

  const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
  // If peak amplitude < 0.025 and RMS < 0.007, audio is ambient room silence / breath
  const isSilence = peak < 0.025 && rms < 0.007;

  return { isSilence, rms, peak };
}

/**
 * Transcribe audio buffer using Groq Whisper STT (whisper-large-v3-turbo)
 * Supports automatic language detection for English, Marathi, and Hindi.
 *
 * @param {Buffer} audioBuffer
 * @param {Object} [options]
 * @param {string} [options.filename='speech.wav']
 * @param {string} [options.mimetype='audio/wav']
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ transcript: string, duration?: number, language?: string }>}
 */
export async function transcribeAudio(audioBuffer, options = {}) {
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new ValidationError('Audio data is empty or invalid.');
  }

  const maxBytes = config.maxAudioSizeMb * 1024 * 1024;
  if (audioBuffer.length > maxBytes) {
    throw new ValidationError(`Audio file exceeds maximum size limit of ${config.maxAudioSizeMb} MB.`);
  }

  const filename = options.filename || 'speech.wav';
  const mimetype = options.mimetype || 'audio/wav';

  // Fast pre-check: if audio is pure digital silence or low-energy room noise,
  // skip STT API call to avoid Whisper's known silence hallucinations ("Thank you.")
  const { isSilence, peak } = analyzeWavEnergy(audioBuffer);
  if (isSilence) {
    logger.debug('Skipping STT for silent audio buffer');
    return {
      transcript: '',
      duration: 0,
      language: config.groqSttLanguage ? normalizeLanguageCode(config.groqSttLanguage) : 'en',
    };
  }

  const client = getGroqClient();

  try {
    const startTime = Date.now();
    const explicitLang = options.language && options.language !== 'auto'
      ? normalizeLanguageCode(options.language)
      : null;
    const forcedLang = explicitLang || (config.groqSttLanguage && config.groqSttLanguage !== 'auto'
      ? config.groqSttLanguage
      : null);

    const marathiModel = config.groqSttModel.includes('whisper-large-v3')
      ? 'whisper-large-v3'
      : config.groqSttModel;

    const baseParams = forcedLang === 'mr'
      ? {
          model: marathiModel,
          language: 'mr',
          prompt: sanitizeSttPrompt(options.prompt || MARATHI_STT_PROMPT),
        }
      : {
          model: config.groqSttModel,
          prompt: sanitizeSttPrompt(options.prompt || STT_VOCABULARY_PROMPT),
          ...(forcedLang ? { language: forcedLang } : {}),
        };

    let response = await runGroqTranscription(
      client,
      audioBuffer,
      filename,
      mimetype,
      baseParams,
      options.signal
    );

    let rawText = cleanWhisperTranscript(response, peak);
    let detectedLang = forcedLang
      ? normalizeLanguageCode(forcedLang)
      : normalizeLanguageCode(response.language || 'en');

    // Conditional Marathi refinement pass: Whisper auto-detect frequently labels Marathi as Hindi/Gujarati
    // or transliterates it; re-transcribing with language='mr' + Marathi prompt fixes it
    // without touching English or Hindi utterances.
    if (!forcedLang && rawText && isLikelyMarathiSpeech(rawText, response.language)) {
      try {
        const mrResponse = await runGroqTranscription(
          client,
          audioBuffer,
          filename,
          mimetype,
          {
            model: marathiModel,
            language: 'mr',
            prompt: MARATHI_STT_PROMPT,
          },
          options.signal
        );
        const refinedText = cleanWhisperTranscript(mrResponse, peak);
        if (refinedText) {
          logger.info(
            `[STT Marathi Refinement] "${rawText}" -> "${refinedText}" (model=${marathiModel})`
          );
          rawText = refinedText;
          response = mrResponse;
          detectedLang = 'mr';
        }
      } catch (mrErr) {
        if (mrErr.name === 'AbortError' || mrErr.name === 'APIUserAbortError' || options.signal?.aborted) {
          throw mrErr;
        }
        logger.warn('Marathi STT refinement pass failed, keeping initial transcript:', mrErr.message);
      }
    }

    const elapsedMs = Date.now() - startTime;

    // Normalize technical terms, frameworks, and (for Marathi) Marathi-specific spellings
    if (rawText) {
      rawText = normalizeTechTerms(rawText);
      if (detectedLang === 'mr') {
        rawText = normalizeMarathiTranscript(rawText);
      }
    }

    logger.info(
      `[STT Groq Whisper] Completed in ${elapsedMs}ms | Audio Size: ${audioBuffer.length} bytes | Recording Duration: ${response.duration || 0}s | Transcript: "${rawText}" | Language: ${detectedLang}`
    );

    return {
      transcript: rawText,
      duration: response.duration,
      language: detectedLang,
    };
  } catch (err) {
    if (
      err.name === 'AbortError' ||
      err.name === 'APIUserAbortError' ||
      err.code === 'ERR_ABORTED' ||
      err.message?.toLowerCase().includes('aborted')
    ) {
      logger.debug('STT transcription aborted');
      const abortErr = new Error('Transcription aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (err.status === 429 || err?.error?.code === 'rate_limit_exceeded') {
      logger.warn('Groq STT rate limit exceeded (429)');
      throw new RateLimitError('Speech transcription rate limit exceeded. Please wait a moment.');
    }

    logger.error('Groq STT transcription error', err);
    throw new STTError(`Transcription failed: ${err.message}`, err);
  }
}
