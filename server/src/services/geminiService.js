import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

let genAIClient = null;
let testOverrides = null;

export const DEFAULT_PER_ATTEMPT_TIMEOUT_MS = 18000;
export const DEFAULT_OVERALL_DEADLINE_MS = 48000;
export const DEFAULT_MAX_RETRIES_PER_MODEL = 2;
export const DEFAULT_BASE_BACKOFF_MS = 1000;
export const DEFAULT_MAX_BACKOFF_MS = 8000;
export const MIN_REMAINING_ATTEMPT_MS = 1000;

export const FALLBACK_MODELS = Object.freeze([
  'gemini-3.5-flash',
  'gemini-2.5-flash',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Configure test overrides (mock client, virtual clock/sleep, timing bounds).
 * Intended exclusively for automated test suites.
 */
export const setGeminiTestOverrides = (overrides = null) => {
  testOverrides = overrides;
};

/**
 * Reset test overrides and cached client state.
 */
export const resetGeminiTestOverrides = () => {
  testOverrides = null;
  genAIClient = null;
};

/**
 * Initialize or get Google GenAI client instance
 */
export const getGeminiClient = () => {
  if (testOverrides?.client) {
    return testOverrides.client;
  }

  const apiKey = env.GEMINI.API_KEY;
  if (!apiKey || apiKey === 'your-gemini-api-key') {
    const err = new Error(
      'AI resume parsing service is not configured. Please contact support.'
    );
    err.statusCode = 500;
    err.code = 'AI_CONFIGURATION_ERROR';
    throw err;
  }

  if (!genAIClient) {
    genAIClient = new GoogleGenAI({ apiKey });
  }

  return genAIClient;
};

const parseHeaderValue = (headers, headerName) => {
  if (!headers) return null;
  const lowerTarget = headerName.toLowerCase();

  if (typeof headers.get === 'function') {
    return headers.get(headerName) ?? headers.get(lowerTarget) ?? null;
  }

  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lowerTarget) {
        return value;
      }
    }
  }

  return null;
};

const parseRetryAfterValue = (rawValue, nowMs) => {
  if (rawValue === undefined || rawValue === null) return null;
  const str = String(rawValue).trim();
  if (!str) return null;

  // Google RetryInfo duration format e.g. "5s" or "2.5s"
  const secondsSuffixMatch = str.match(/^(\d+(?:\.\d+)?)s$/i);
  if (secondsSuffixMatch) {
    const ms = Math.round(Number(secondsSuffixMatch[1]) * 1000);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  // Standard HTTP Retry-After integer/decimal seconds
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const ms = Math.round(Number(str) * 1000);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  // Standard HTTP-date format
  const parsedDate = Date.parse(str);
  if (!Number.isNaN(parsedDate)) {
    const deltaMs = parsedDate - nowMs;
    return deltaMs > 0 ? deltaMs : null;
  }

  return null;
};

const safeParseErrorJson = (message) => {
  if (!message || typeof message !== 'string') return null;
  const firstBrace = message.indexOf('{');
  const lastBrace = message.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;

  try {
    return JSON.parse(message.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
};

export const extractRetryAfterMs = (error, nowMs = Date.now()) => {
  if (!error) return null;

  if (typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    return Math.round(error.retryAfterMs);
  }

  if (error.retryAfter !== undefined) {
    const direct = parseRetryAfterValue(error.retryAfter, nowMs);
    if (direct !== null) return direct;
  }

  const headerVal =
    parseHeaderValue(error.headers, 'retry-after') ??
    parseHeaderValue(error.response?.headers, 'retry-after');
  const fromHeader = parseRetryAfterValue(headerVal, nowMs);
  if (fromHeader !== null) return fromHeader;

  const parsedJson = safeParseErrorJson(error.message);
  const details = parsedJson?.error?.details;
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (detail?.retryDelay) {
        const fromDelay = parseRetryAfterValue(detail.retryDelay, nowMs);
        if (fromDelay !== null) return fromDelay;
      }
    }
  }

  return null;
};

export const classifyGeminiError = (error) => {
  const parsedJson = safeParseErrorJson(error?.message);
  const jsonErr = parsedJson?.error || parsedJson || {};

  const status =
    Number(error?.status ?? error?.statusCode ?? jsonErr?.code) || null;
  const apiStatus = String(error?.apiStatus ?? jsonErr?.status ?? '').toUpperCase();
  const message = String(error?.message || '');
  const code = String(error?.code || '').toUpperCase();
  const name = String(error?.name || '');

  // Explicit non-recoverable auth, permission, or bad request errors
  const isAuthOrConfigError =
    status === 401 ||
    status === 403 ||
    apiStatus === 'UNAUTHENTICATED' ||
    apiStatus === 'PERMISSION_DENIED' ||
    /api[_ ]?key|unauthenticated|permission[_ ]?denied|invalid authentication/i.test(message);

  const isBadRequestError =
    status === 400 ||
    apiStatus === 'INVALID_ARGUMENT' ||
    apiStatus === 'FAILED_PRECONDITION' ||
    /invalid[_ ]?argument|failed[_ ]?precondition/i.test(message);

  if (isAuthOrConfigError || isBadRequestError || code === 'AI_CONFIGURATION_ERROR') {
    return {
      retrySameModel: false,
      shouldFallback: false,
      upstreamUnavailable: false,
      statusCode: isBadRequestError ? 400 : 500,
      errorCode: 'AI_PARSING_FAILED',
      reason: isAuthOrConfigError ? 'auth_or_config' : 'invalid_argument',
    };
  }

  if (status === 404 || apiStatus === 'NOT_FOUND') {
    return {
      retrySameModel: false,
      shouldFallback: true,
      upstreamUnavailable: false,
      statusCode: 503,
      errorCode: 'AI_SERVICE_UNAVAILABLE',
      reason: 'model_not_found',
    };
  }

  const isTimeout =
    Boolean(error?.isTimeout) ||
    code === 'GEMINI_TIMEOUT' ||
    name === 'AbortError' ||
    apiStatus === 'DEADLINE_EXCEEDED' ||
    /timeout|timed out|deadline exceeded/i.test(message);

  const isRateLimitOrUnavailable =
    status === 429 ||
    status === 503 ||
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 504 ||
    apiStatus === 'UNAVAILABLE' ||
    apiStatus === 'RESOURCE_EXHAUSTED' ||
    apiStatus === 'INTERNAL' ||
    apiStatus === 'ABORTED' ||
    /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|rate limit/i.test(message);

  const isTransientNetwork =
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code) ||
    /fetch failed|network|socket hang up|econnreset|etimedout/i.test(message);

  if (isTimeout || isRateLimitOrUnavailable || isTransientNetwork) {
    return {
      retrySameModel: true,
      shouldFallback: true,
      upstreamUnavailable: true,
      statusCode: 503,
      errorCode: 'AI_SERVICE_UNAVAILABLE',
      reason: isTimeout ? 'timeout' : status === 429 || apiStatus === 'RESOURCE_EXHAUSTED' ? 'rate_limit' : 'upstream_unavailable',
    };
  }

  if (
    error?.isMalformedResponse ||
    name === 'SyntaxError' ||
    /empty response/i.test(message)
  ) {
    return {
      retrySameModel: false,
      shouldFallback: true,
      upstreamUnavailable: false,
      statusCode: 503,
      errorCode: 'AI_SERVICE_UNAVAILABLE',
      reason: 'malformed_response',
    };
  }

  return {
    retrySameModel: false,
    shouldFallback: false,
    upstreamUnavailable: false,
    statusCode: 500,
    errorCode: 'AI_PARSING_FAILED',
    reason: 'unknown_non_recoverable',
  };
};

export const computeBackoffDelayMs = ({
  retryIndex,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  randomFn = Math.random,
  retryAfterMs = null,
}) => {
  const expMs = Math.min(maxBackoffMs, baseBackoffMs * (2 ** retryIndex));
  const jitterFactor = 0.5 + randomFn() * 0.5;
  const jitteredMs = Math.max(0, Math.round(expMs * jitterFactor));

  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(jitteredMs, Math.round(retryAfterMs));
  }

  return jitteredMs;
};

/**
 * Parse raw resume plaintext into structured JSON matching the Profile schema.
 * Uses Gemini models via official @google/genai SDK with per-attempt AbortSignal cancellation,
 * bounded jittered retries, Retry-After support, model fallback, and an overall deadline.
 *
 * @param {string} rawText - Extracted resume plaintext
 * @param {Object} [options] - Optional execution overrides (primarily for testing)
 * @returns {Promise<Object>} Structured candidate JSON
 */
export const parseResumeWithGemini = async (rawText, options = {}) => {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    const err = new Error('Valid resume text is required for Gemini parsing');
    err.statusCode = 400;
    err.code = 'INVALID_RESUME_TEXT';
    throw err;
  }

  const effectiveOpts = { ...(testOverrides || {}), ...options };
  const ai = effectiveOpts.client || getGeminiClient();
  const sleepFn = effectiveOpts.sleep || defaultSleep;
  const nowFn = effectiveOpts.now || Date.now;
  const randomFn = effectiveOpts.random || Math.random;

  const perAttemptTimeoutMs = effectiveOpts.perAttemptTimeoutMs ?? DEFAULT_PER_ATTEMPT_TIMEOUT_MS;
  const overallDeadlineMs = effectiveOpts.overallDeadlineMs ?? DEFAULT_OVERALL_DEADLINE_MS;
  const maxRetriesPerModel = effectiveOpts.maxRetriesPerModel ?? DEFAULT_MAX_RETRIES_PER_MODEL;
  const baseBackoffMs = effectiveOpts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = effectiveOpts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const minRemainingAttemptMs = effectiveOpts.minRemainingAttemptMs ?? MIN_REMAINING_ATTEMPT_MS;

  const primaryModel = effectiveOpts.primaryModel || env.GEMINI.MODEL || 'gemini-3.5-flash';
  const candidateModels = Array.from(
    new Set(effectiveOpts.models || [primaryModel, ...FALLBACK_MODELS])
  ).filter(Boolean);

  // Bound raw text to 15,000 characters to optimize token size while preserving all qualifications
  const boundedText = rawText.trim().slice(0, 15000);

  const systemInstruction = `You are an expert AI resume parsing engine.
Your sole job is to extract factual candidate details from the provided resume text into a strictly formatted JSON object matching the requested schema.

STRICT ACCURACY RULES:
1. Do NOT invent, assume, or extrapolate any qualifications, degrees, skills, or dates not explicitly written in the resume.
2. If any field or category is not mentioned or unknown, set it to "" (empty string), null, or [] (empty array).
3. Do not include markdown code blocks or explanations. Return ONLY valid, parseable JSON.
4. Normalize skills as a clean array of strings (e.g. ["JavaScript", "React", "Node.js"]).
5. Dates should follow ISO 8601 strings (YYYY-MM-DD or YYYY-MM) or YYYY if only year is present, or null if missing.`;

  const prompt = `Parse the following raw resume text into this exact JSON structure:
{
  "personal": {
    "name": "Candidate full name, or empty string",
    "email": "Email address, or empty string",
    "phone": "Phone number, or empty string",
    "location": "City, State/Country, or empty string",
    "portfolioUrl": "Personal website or portfolio URL, or empty string",
    "linkedinUrl": "LinkedIn profile URL, or empty string",
    "githubUrl": "GitHub profile URL, or empty string"
  },
  "summary": "Professional summary or objective text, or empty string",
  "skills": ["Skill 1", "Skill 2"],
  "education": [
    {
      "institution": "University / College / School name",
      "degree": "Degree title (e.g., Bachelor of Science)",
      "fieldOfStudy": "Major or field of study",
      "startDate": "YYYY-MM-DD or null",
      "endDate": "YYYY-MM-DD or null",
      "current": false,
      "gpa": "GPA if explicitly mentioned, or empty string"
    }
  ],
  "experience": [
    {
      "company": "Company or organization name",
      "role": "Job title or role",
      "location": "Job location, or empty string",
      "startDate": "YYYY-MM-DD or null",
      "endDate": "YYYY-MM-DD or null",
      "current": false,
      "highlights": ["Key responsibility or accomplishment bullet point"],
      "technologies": ["Technologies or tools explicitly used in this role"]
    }
  ],
  "projects": [
    {
      "title": "Project title",
      "description": "Project overview",
      "liveUrl": "Live demo URL, or empty string",
      "githubUrl": "Repository URL, or empty string",
      "technologies": ["Technology used"]
    }
  ],
  "certifications": [
    {
      "name": "Certification title",
      "issuer": "Issuing organization",
      "issueDate": "YYYY-MM-DD or null",
      "expiryDate": "YYYY-MM-DD or null",
      "credentialId": "Credential ID, or empty string",
      "url": "Certificate verification URL, or empty string"
    }
  ]
}

RESUME PLAINTEXT:
${boundedText}
`;

  const effectiveMinRemainingAttemptMs =
    effectiveOpts.minRemainingAttemptMs ??
    Math.min(MIN_REMAINING_ATTEMPT_MS, Math.max(1, Math.floor(perAttemptTimeoutMs * 0.25)));

  const startTimeMs = nowFn();
  const deadlineAtMs = startTimeMs + overallDeadlineMs;

  let lastError = null;
  let lastClassification = null;
  let deadlineExceeded = false;
  let stopAllModels = false;
  let totalAttempts = 0;

  for (const modelName of candidateModels) {
    if (stopAllModels) break;

    for (let retryIndex = 0; retryIndex <= maxRetriesPerModel; retryIndex += 1) {
      const remainingBeforeAttemptMs = deadlineAtMs - nowFn();
      if (remainingBeforeAttemptMs < effectiveMinRemainingAttemptMs) {
        deadlineExceeded = true;
        stopAllModels = true;
        break;
      }

      const effectiveTimeoutMs = Math.max(
        1,
        Math.min(perAttemptTimeoutMs, remainingBeforeAttemptMs)
      );
      const callStart = nowFn();
      const attemptController = new AbortController();
      let timerId = null;
      totalAttempts += 1;

      try {
        logger.info(
          `Invoking Gemini (${modelName}) for resume parsing (attempt ${retryIndex + 1}/${maxRetriesPerModel + 1}, timeout ${effectiveTimeoutMs}ms)...`
        );

        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            const timeoutErr = new Error(
              `Gemini request timeout after ${effectiveTimeoutMs}ms for model ${modelName}`
            );
            timeoutErr.isTimeout = true;
            timeoutErr.code = 'GEMINI_TIMEOUT';
            attemptController.abort(timeoutErr);
            reject(timeoutErr);
          }, effectiveTimeoutMs);
        });

        const responsePromise = Promise.resolve().then(() =>
          ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              abortSignal: attemptController.signal,
              httpOptions: {
                timeout: effectiveTimeoutMs,
              },
            },
          })
        );
        // Ensure a late rejection from an aborted SDK/fetch call never becomes an unhandled rejection
        responsePromise.catch(() => {});

        const response = await Promise.race([responsePromise, timeoutPromise]);
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }

        const responseText = (response?.text || '').trim();

        if (!responseText) {
          const emptyErr = new Error('Gemini returned an empty response during resume parsing');
          emptyErr.isMalformedResponse = true;
          throw emptyErr;
        }

        // Clean markdown code blocks and extract valid JSON boundary
        let cleanedJsonText = responseText.trim();
        if (cleanedJsonText.startsWith('```')) {
          cleanedJsonText = cleanedJsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        }
        const firstBrace = cleanedJsonText.indexOf('{');
        const lastBrace = cleanedJsonText.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
          cleanedJsonText = cleanedJsonText.slice(firstBrace, lastBrace + 1);
        }

        // Parse JSON safely
        const parsedData = JSON.parse(cleanedJsonText);

        // Sanitize structure ensuring all top-level keys exist
        const sanitized = {
          personal: {
            name: parsedData.personal?.name || '',
            email: parsedData.personal?.email || '',
            phone: parsedData.personal?.phone || '',
            location: parsedData.personal?.location || '',
            portfolioUrl: parsedData.personal?.portfolioUrl || '',
            linkedinUrl: parsedData.personal?.linkedinUrl || '',
            githubUrl: parsedData.personal?.githubUrl || '',
          },
          summary: parsedData.summary || '',
          skills: Array.isArray(parsedData.skills) ? parsedData.skills : [],
          education: Array.isArray(parsedData.education) ? parsedData.education : [],
          experience: Array.isArray(parsedData.experience) ? parsedData.experience : [],
          projects: Array.isArray(parsedData.projects) ? parsedData.projects : [],
          certifications: Array.isArray(parsedData.certifications) ? parsedData.certifications : [],
        };

        const durationMs = nowFn() - callStart;
        logger.info(
          `Gemini parsing complete using ${modelName} in ${durationMs}ms: ${sanitized.skills.length} skills, ${sanitized.experience.length} experiences, ${sanitized.education.length} education entries extracted.`
        );

        return sanitized;
      } catch (error) {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }

        lastError = error;
        const durationMs = nowFn() - callStart;
        const classification = classifyGeminiError(error);
        lastClassification = classification;

        logger.warn(
          `Gemini parsing attempt with model ${modelName} failed in ${durationMs}ms (${classification.reason}):`,
          error.message
        );

        // Non-recoverable errors (invalid API key, bad request, auth failure) stop immediately
        if (!classification.shouldFallback) {
          stopAllModels = true;
          break;
        }

        const hasRetriesRemaining = retryIndex < maxRetriesPerModel;
        if (!classification.retrySameModel || !hasRetriesRemaining) {
          // Move to next fallback model (if any) without retrying the current model further
          break;
        }

        const currentNowMs = nowFn();
        const remainingAfterFailureMs = deadlineAtMs - currentNowMs;
        if (remainingAfterFailureMs <= effectiveMinRemainingAttemptMs) {
          deadlineExceeded = true;
          stopAllModels = true;
          break;
        }

        const retryAfterMs = extractRetryAfterMs(error, currentNowMs);
        const delayMs = computeBackoffDelayMs({
          retryIndex,
          baseBackoffMs,
          maxBackoffMs,
          randomFn,
          retryAfterMs,
        });

        // Respect overall deadline: if waiting would leave insufficient budget for another attempt, stop retrying
        if (delayMs > remainingAfterFailureMs - effectiveMinRemainingAttemptMs) {
          if (retryAfterMs !== null && retryAfterMs > remainingAfterFailureMs - effectiveMinRemainingAttemptMs) {
            // Retry-After for this model exceeds overall budget; move immediately to fallback model if budget permits
            break;
          }
          deadlineExceeded = true;
          stopAllModels = true;
          break;
        }

        if (delayMs > 0) {
          await sleepFn(delayMs);
        }

        if (deadlineAtMs - nowFn() < effectiveMinRemainingAttemptMs) {
          deadlineExceeded = true;
          stopAllModels = true;
          break;
        }
      }
    }
  }

  logger.error('All Gemini model parsing attempts failed', {
    reason: lastClassification?.reason || (deadlineExceeded ? 'overall_deadline_exceeded' : 'unknown'),
    attempts: totalAttempts,
    deadlineExceeded,
    lastErrorMessage: lastError?.message,
  });

  if (lastClassification && !lastClassification.shouldFallback && !deadlineExceeded) {
    const nonRecoverableError = new Error(
      lastClassification.statusCode === 400
        ? 'Resume parsing request was rejected due to invalid resume content or formatting.'
        : 'AI resume parsing service failed due to a configuration error.'
    );
    nonRecoverableError.statusCode = lastClassification.statusCode;
    nonRecoverableError.code = lastClassification.errorCode;
    throw nonRecoverableError;
  }

  const unavailableError = new Error(
    'AI resume parsing service is temporarily unavailable. Your resume has been saved—please try again shortly.'
  );
  unavailableError.statusCode = 503;
  unavailableError.code = 'AI_SERVICE_UNAVAILABLE';
  throw unavailableError;
};

export default {
  getGeminiClient,
  parseResumeWithGemini,
  setGeminiTestOverrides,
  resetGeminiTestOverrides,
};
