import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  parseResumeWithGemini,
  setGeminiTestOverrides,
  resetGeminiTestOverrides,
  DEFAULT_PER_ATTEMPT_TIMEOUT_MS,
  DEFAULT_OVERALL_DEADLINE_MS,
  FALLBACK_MODELS,
} from '../src/services/geminiService.js';
import { extractResumeData, saveResume } from '../src/controllers/resumeController.js';
import { createOrUpdateResume } from '../src/services/resumeService.js';
import User from '../src/models/User.js';
import Resume from '../src/models/Resume.js';
import Profile from '../src/models/Profile.js';

const SAMPLE_RESUME_TEXT =
  'Sanjana Tiwari\nsanjana@example.com\nSoftware Engineer with Node.js, React, and MongoDB experience.';

/**
 * Build a minimal valid single-page PDF containing readable text for pdf-parse.
 */
const buildMinimalPdfBuffer = (text) => {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
};

const VALID_GEMINI_JSON = JSON.stringify({
  personal: {
    name: 'Sanjana Tiwari',
    email: 'sanjana@example.com',
    phone: '+91-9876543210',
    location: 'Bengaluru, India',
    portfolioUrl: '',
    linkedinUrl: 'https://linkedin.com/in/sanjana',
    githubUrl: 'https://github.com/sanjana',
  },
  summary: 'Full-stack MERN developer.',
  skills: ['JavaScript', 'Node.js', 'React', 'MongoDB'],
  education: [
    {
      institution: 'Example Institute',
      degree: 'B.Tech',
      fieldOfStudy: 'Computer Science',
      startDate: '2021-08',
      endDate: '2025-05',
      current: false,
      gpa: '8.9',
    },
  ],
  experience: [
    {
      company: 'Tech Corp',
      role: 'Software Engineering Intern',
      location: 'Remote',
      startDate: '2024-05',
      endDate: '2024-08',
      current: false,
      highlights: ['Built REST APIs in Express'],
      technologies: ['Node.js', 'MongoDB'],
    },
  ],
  projects: [],
  certifications: [],
});

const createMockReqRes = (user = { uid: 'fb-uid-1', email: 'sanjana@example.com' }) => {
  let statusCode = 200;
  let jsonPayload = null;

  const req = { user, body: {} };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      jsonPayload = data;
      return this;
    },
  };

  return {
    req,
    res,
    getStatus: () => statusCode,
    getJson: () => jsonPayload,
  };
};

describe('Gemini resume parsing reliability (Phase 1)', () => {
  const originalUserFindOne = User.findOne;
  const originalUserFindById = User.findById;
  const originalUserFindByIdAndUpdate = User.findByIdAndUpdate;
  const originalResumeFindOne = Resume.findOne;
  const originalResumeCreate = Resume.create;
  const originalResumeUpdateOne = Resume.updateOne;
  const originalResumeFindOneAndUpdate = Resume.findOneAndUpdate;
  const originalProfileFindOne = Profile.findOne;
  const originalProfileCreate = Profile.create;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    resetGeminiTestOverrides();
    User.findOne = originalUserFindOne;
    User.findById = originalUserFindById;
    User.findByIdAndUpdate = originalUserFindByIdAndUpdate;
    Resume.findOne = originalResumeFindOne;
    Resume.create = originalResumeCreate;
    Resume.updateOne = originalResumeUpdateOne;
    Resume.findOneAndUpdate = originalResumeFindOneAndUpdate;
    Profile.findOne = originalProfileFindOne;
    Profile.create = originalProfileCreate;
    globalThis.fetch = originalFetch;
  });

  test('1. Successful Gemini parsing returns sanitized structure and wires AbortSignal + SDK timeout', async () => {
    const capturedCalls = [];
    const mockClient = {
      models: {
        generateContent: async (params) => {
          capturedCalls.push(params);
          return { text: `\`\`\`json\n${VALID_GEMINI_JSON}\n\`\`\`` };
        },
      },
    };

    const result = await parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
      client: mockClient,
      models: ['gemini-3.5-flash'],
    });

    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].model, 'gemini-3.5-flash');
    assert.ok(capturedCalls[0].config.abortSignal instanceof AbortSignal);
    assert.equal(capturedCalls[0].config.abortSignal.aborted, false);
    assert.equal(capturedCalls[0].config.httpOptions.timeout, DEFAULT_PER_ATTEMPT_TIMEOUT_MS);
    assert.equal(DEFAULT_PER_ATTEMPT_TIMEOUT_MS, 18000);
    assert.equal(DEFAULT_OVERALL_DEADLINE_MS, 48000);

    assert.equal(result.personal.name, 'Sanjana Tiwari');
    assert.equal(result.personal.email, 'sanjana@example.com');
    assert.deepEqual(result.skills, ['JavaScript', 'Node.js', 'React', 'MongoDB']);
    assert.equal(result.experience.length, 1);
    assert.equal(result.education.length, 1);
    assert.deepEqual(result.projects, []);
    assert.deepEqual(result.certifications, []);
  });

  test('2. Timeout triggers AbortController cancellation cleanly with zero unhandled rejections', async () => {
    const signals = [];
    let attemptCount = 0;

    const mockClient = {
      models: {
        generateContent: async ({ config }) => {
          attemptCount += 1;
          signals.push(config.abortSignal);
          // First attempt hangs until aborted, then rejects with AbortError after timeoutPromise wins
          if (attemptCount === 1) {
            return await new Promise((_, reject) => {
              config.abortSignal.addEventListener('abort', () => {
                // Reject slightly after abort so Promise.race timeout already resolved/rejected
                setTimeout(() => {
                  const abortErr = new Error('The operation was aborted');
                  abortErr.name = 'AbortError';
                  reject(abortErr);
                }, 5);
              });
            });
          }
          return { text: VALID_GEMINI_JSON };
        },
      },
    };

    const result = await parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
      client: mockClient,
      models: ['gemini-3.5-flash'],
      perAttemptTimeoutMs: 25,
      overallDeadlineMs: 2000,
      maxRetriesPerModel: 1,
      baseBackoffMs: 1,
      maxBackoffMs: 2,
      sleep: async () => {},
    });

    // Wait briefly so deferred abort rejection settles without causing unhandledRejection
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(attemptCount, 2);
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[1].aborted, false);
    assert.equal(result.personal.name, 'Sanjana Tiwari');
  });

  test('3. Recoverable 503 UNAVAILABLE errors retry within bounds and succeed', async () => {
    let calls = 0;
    const sleepCalls = [];
    let now = 0;

    const mockClient = {
      models: {
        generateContent: async () => {
          calls += 1;
          if (calls <= 2) {
            const err = new Error(
              '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
            );
            err.status = 503;
            throw err;
          }
          return { text: VALID_GEMINI_JSON };
        },
      },
    };

    const result = await parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
      client: mockClient,
      models: ['gemini-3.5-flash'],
      maxRetriesPerModel: 2,
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
      random: () => 0.5, // jitterFactor = 0.75
      now: () => now,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        now += ms;
      },
    });

    assert.equal(calls, 3);
    assert.equal(sleepCalls.length, 2);
    assert.equal(result.personal.name, 'Sanjana Tiwari');
  });

  test('4. 429 rate-limit respects Retry-After header without exceeding overall deadline', async () => {
    let now = 1000;
    const sleepCalls = [];
    const attemptedModels = [];

    const mockClient = {
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          if (model === 'gemini-3.5-flash' && attemptedModels.length === 1) {
            const err = new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
            err.status = 429;
            err.headers = new Headers({ 'Retry-After': '4' }); // 4000ms
            throw err;
          }
          if (model === 'gemini-3.5-flash') {
            // Second attempt on first model asks for Retry-After: 120s (far beyond remaining 48s deadline)
            const err = new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
            err.status = 429;
            err.headers = { 'retry-after': '120' };
            throw err;
          }
          return { text: VALID_GEMINI_JSON };
        },
      },
    };

    const result = await parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
      client: mockClient,
      models: ['gemini-3.5-flash', 'gemini-2.5-flash'],
      overallDeadlineMs: 48000,
      maxRetriesPerModel: 2,
      baseBackoffMs: 500,
      maxBackoffMs: 2000,
      random: () => 0.5,
      now: () => now,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        now += ms;
      },
    });

    // First 429 waited Retry-After (4000ms > jittered 375ms), second 429 had Retry-After 120s (> deadline) so skipped sleeping & moved to fallback!
    assert.deepEqual(sleepCalls, [4000]);
    assert.deepEqual(attemptedModels, ['gemini-3.5-flash', 'gemini-3.5-flash', 'gemini-2.5-flash']);
    assert.equal(result.personal.email, 'sanjana@example.com');
  });

  test('5. Exponential backoff with jitter and bounded attempts per model', async () => {
    let now = 0;
    const sleepCalls = [];
    const modelsCalled = [];

    const mockClient = {
      models: {
        generateContent: async ({ model }) => {
          modelsCalled.push(model);
          const err = new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
          err.status = 503;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
          client: mockClient,
          models: ['gemini-3.5-flash'],
          maxRetriesPerModel: 2,
          baseBackoffMs: 1000,
          maxBackoffMs: 8000,
          overallDeadlineMs: 48000,
          random: () => 0.5, // multiplier = 0.75
          now: () => now,
          sleep: async (ms) => {
            sleepCalls.push(ms);
            now += ms;
          },
        }),
      (err) => err.statusCode === 503 && err.code === 'AI_SERVICE_UNAVAILABLE'
    );

    // 1 initial + 2 retries = 3 bounded attempts, 2 exponential backoff sleeps: 1000*0.75=750, 2000*0.75=1500
    assert.equal(modelsCalled.length, 3);
    assert.deepEqual(sleepCalls, [750, 1500]);
  });

  test('6. Fallback model list includes gemini-2.5-flash, deduplicates models, and succeeds on fallback', async () => {
    assert.ok(FALLBACK_MODELS.includes('gemini-2.5-flash'));

    let now = 0;
    const calledModels = [];

    const mockClient = {
      models: {
        generateContent: async ({ model }) => {
          calledModels.push(model);
          if (model === 'gemini-2.5-flash') {
            return { text: VALID_GEMINI_JSON };
          }
          const err = new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
          err.status = 503;
          throw err;
        },
      },
    };

    const result = await parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
      client: mockClient,
      primaryModel: 'gemini-3.5-flash', // should be deduplicated against FALLBACK_MODELS
      maxRetriesPerModel: 1,
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    assert.equal(result.personal.name, 'Sanjana Tiwari');
    // gemini-3.5-flash tried 2 times (initial + 1 retry), then fell back once to gemini-2.5-flash (no duplicate gemini-3.5-flash pass)
    assert.deepEqual(calledModels, ['gemini-3.5-flash', 'gemini-3.5-flash', 'gemini-2.5-flash']);
  });

  test('7. Non-recoverable errors (400 invalid argument / 401-403 invalid API key) stop immediately with zero retries/fallback', async () => {
    const authCalls = [];
    const authClient = {
      models: {
        generateContent: async ({ model }) => {
          authCalls.push(model);
          const err = new Error('{"error":{"code":403,"message":"API key not valid: AIzaSecretMockKey","status":"PERMISSION_DENIED"}}');
          err.status = 403;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
          client: authClient,
          models: ['gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-flash-latest'],
          maxRetriesPerModel: 2,
          sleep: async () => {
            throw new Error('sleep must not be called for non-recoverable errors');
          },
        }),
      (err) => {
        assert.equal(err.code, 'AI_PARSING_FAILED');
        assert.equal(err.statusCode, 500);
        assert.ok(!err.message.includes('AIzaSecretMockKey'));
        return true;
      }
    );
    assert.deepEqual(authCalls, ['gemini-3.5-flash']);

    const badArgCalls = [];
    const badArgClient = {
      models: {
        generateContent: async ({ model }) => {
          badArgCalls.push(model);
          const err = new Error('{"error":{"code":400,"message":"Invalid argument in request","status":"INVALID_ARGUMENT"}}');
          err.status = 400;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
          client: badArgClient,
          models: ['gemini-3.5-flash', 'gemini-2.5-flash'],
          maxRetriesPerModel: 2,
          sleep: async () => {
            throw new Error('sleep must not be called for 400 errors');
          },
        }),
      (err) => err.code === 'AI_PARSING_FAILED' && err.statusCode === 400
    );
    assert.deepEqual(badArgCalls, ['gemini-3.5-flash']);
  });

  test('8. Overall deadline caps total elapsed time, clamps final attempt timeout, and stops retries/fallbacks when budget exhausted', async () => {
    let now = 0;
    let calls = 0;
    const attemptTimeouts = [];

    const mockClient = {
      models: {
        generateContent: async ({ config }) => {
          calls += 1;
          const attemptTimeoutMs = config?.httpOptions?.timeout;
          attemptTimeouts.push(attemptTimeoutMs);

          // Simulate exact clamped attempt timeout elapsing up to 18,000 ms
          const simulatedElapsedMs = Math.min(18000, attemptTimeoutMs);
          now += simulatedElapsedMs;

          const err = new Error(`Gemini request timeout after ${simulatedElapsedMs}ms`);
          err.isTimeout = true;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        parseResumeWithGemini(SAMPLE_RESUME_TEXT, {
          client: mockClient,
          models: ['gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-3.8-flash'],
          perAttemptTimeoutMs: 18000,
          overallDeadlineMs: 48000,
          maxRetriesPerModel: 2,
          baseBackoffMs: 1000,
          maxBackoffMs: 8000,
          random: () => 0.5,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        }),
      (err) => err.statusCode === 503 && err.code === 'AI_SERVICE_UNAVAILABLE'
    );

    // Attempt 1: 18000 -> backoff 750 -> Attempt 2: 18000 (now=36750) -> backoff 1500 (now=38250) -> Attempt 3 clamped: 9750 (now=48000)
    assert.equal(calls, 3);
    assert.deepEqual(attemptTimeouts, [18000, 18000, 9750]);
    assert.ok(now <= 48000);
  });

  test('9 & 10. extractResumeData preserves storageUrl and rawText, sets parsingStatus failed, and returns HTTP 503 AI_SERVICE_UNAVAILABLE', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const resumeDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: mockUserId,
      version: 1,
      fileName: 'resume.pdf',
      fileType: 'pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/test.pdf',
      publicId: 'resumes/test.pdf',
      parsed: {
        rawText: SAMPLE_RESUME_TEXT,
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-1',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => resumeDoc,
    });

    const updateOneCalls = [];
    Resume.updateOne = async (filter, update) => {
      updateOneCalls.push({ filter, update });
      if (update?.$set?.['parsed.parsingStatus']) {
        resumeDoc.parsed.parsingStatus = update.$set['parsed.parsingStatus'];
      }
      return { modifiedCount: 1 };
    };

    const findOneAndUpdateCalls = [];
    Resume.findOneAndUpdate = async (filter, update, opts) => {
      findOneAndUpdateCalls.push({ filter, update, opts });
      if (update?.$set?.['parsed.parsingStatus']) {
        resumeDoc.parsed.parsingStatus = update.$set['parsed.parsingStatus'];
      }
      return resumeDoc;
    };

    let geminiAttempts = 0;
    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            geminiAttempts += 1;
            const err = new Error(
              '{"error":{"code":503,"message":"Secret upstream spike info","status":"UNAVAILABLE"}}'
            );
            err.status = 503;
            throw err;
          },
        },
      },
      models: ['gemini-3.5-flash', 'gemini-2.5-flash'],
      maxRetriesPerModel: 1,
      baseBackoffMs: 1,
      maxBackoffMs: 2,
      overallDeadlineMs: 5000,
      sleep: async () => {},
    });

    const { req, res, getStatus, getJson } = createMockReqRes();
    await extractResumeData(req, res);

    // HTTP 503 with clean AI_SERVICE_UNAVAILABLE response (no raw provider JSON leaked)
    assert.equal(getStatus(), 503);
    const payload = getJson();
    assert.equal(payload.success, false);
    assert.equal(payload.error, 'AI_SERVICE_UNAVAILABLE');
    assert.ok(!payload.message.includes('{"error"'));
    assert.match(payload.message, /temporarily unavailable/i);

    // Bounded retries + fallback occurred
    assert.equal(geminiAttempts, 4);

    // Resume metadata & rawText preserved; parsingStatus set to 'failed' cleanly via $set
    assert.equal(
      resumeDoc.storageUrl,
      'https://res.cloudinary.com/demo/raw/upload/v1/resumes/test.pdf'
    );
    assert.equal(resumeDoc.parsed.rawText, SAMPLE_RESUME_TEXT);
    assert.equal(resumeDoc.parsed.parsingStatus, 'failed');
    assert.equal(updateOneCalls.length, 1);
    assert.deepEqual(updateOneCalls[0].update, {
      $set: { 'parsed.parsingStatus': 'processing' },
    });
    assert.equal(findOneAndUpdateCalls.length, 1);
    assert.deepEqual(findOneAndUpdateCalls[0].update, {
      $set: { 'parsed.parsingStatus': 'failed' },
    });
  });

  test('11. Uncached rawText is downloaded, extracted, and persisted before Gemini is called, and preserved on failure', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const callOrder = [];
    const expectedText = 'Sanjana Tiwari Node.js Backend Engineer';
    const pdfBuffer = buildMinimalPdfBuffer(expectedText);

    const resumeDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: mockUserId,
      version: 1,
      fileName: 'uncached-resume.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/uncached.pdf',
      publicId: 'resumes/uncached.pdf',
      parsed: {
        rawText: '',
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-11',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => resumeDoc,
    });

    globalThis.fetch = async () => {
      callOrder.push('fetch');
      return new Response(pdfBuffer, { status: 200 });
    };

    const updateOneCalls = [];
    Resume.updateOne = async (filter, update) => {
      callOrder.push('Resume.updateOne');
      updateOneCalls.push({ filter, update });
      if (update?.$set?.['parsed.rawText'] !== undefined) {
        resumeDoc.parsed.rawText = update.$set['parsed.rawText'];
      }
      if (update?.$set?.['parsed.parsingStatus']) {
        resumeDoc.parsed.parsingStatus = update.$set['parsed.parsingStatus'];
      }
      return { modifiedCount: 1 };
    };

    Resume.findOneAndUpdate = async (filter, update) => {
      callOrder.push('Resume.findOneAndUpdate');
      if (update?.$set?.['parsed.parsingStatus']) {
        resumeDoc.parsed.parsingStatus = update.$set['parsed.parsingStatus'];
      }
      return resumeDoc;
    };

    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            callOrder.push('gemini.generateContent');
            // Verify rawText was already persisted in MongoDB before Gemini ran
            assert.match(resumeDoc.parsed.rawText, /Sanjana Tiwari/);
            const err = new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
            err.status = 503;
            throw err;
          },
        },
      },
      models: ['gemini-3.5-flash'],
      maxRetriesPerModel: 0,
      overallDeadlineMs: 5000,
      sleep: async () => {},
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-11',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(getStatus(), 503);
    assert.equal(getJson().error, 'AI_SERVICE_UNAVAILABLE');
    assert.deepEqual(callOrder, [
      'fetch',
      'Resume.updateOne',
      'gemini.generateContent',
      'Resume.findOneAndUpdate',
    ]);
    assert.equal(updateOneCalls.length, 1);
    assert.equal(updateOneCalls[0].update.$set['parsed.parsingStatus'], 'processing');
    assert.match(updateOneCalls[0].update.$set['parsed.rawText'], /Sanjana Tiwari/);

    assert.equal(
      resumeDoc.storageUrl,
      'https://res.cloudinary.com/demo/raw/upload/v1/resumes/uncached.pdf'
    );
    assert.equal(resumeDoc.publicId, 'resumes/uncached.pdf');
    assert.match(resumeDoc.parsed.rawText, /Sanjana Tiwari/);
    assert.equal(resumeDoc.parsed.parsingStatus, 'failed');
  });

  test('12. Database write failure persisting uncached rawText stops parsing before Gemini is called', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const pdfBuffer = buildMinimalPdfBuffer('Sanjana Tiwari Backend Engineer');

    const resumeDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: mockUserId,
      version: 1,
      fileName: 'uncached-db-fail.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/db-fail.pdf',
      publicId: 'resumes/db-fail.pdf',
      parsed: {
        rawText: '',
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-12',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => resumeDoc,
    });

    globalThis.fetch = async () => new Response(pdfBuffer, { status: 200 });

    Resume.updateOne = async () => {
      throw new Error('MongoDB write failure during rawText persistence');
    };

    const findOneAndUpdateCalls = [];
    Resume.findOneAndUpdate = async (filter, update) => {
      findOneAndUpdateCalls.push({ filter, update });
      return resumeDoc;
    };

    let geminiCalled = 0;
    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            geminiCalled += 1;
            return { text: VALID_GEMINI_JSON };
          },
        },
      },
      models: ['gemini-3.5-flash'],
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-12',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(geminiCalled, 0);
    assert.equal(getStatus(), 500);
    const payload = getJson();
    assert.equal(payload.success, false);
    assert.equal(payload.error, 'EXTRACTION_FAILED');
    assert.equal(
      resumeDoc.storageUrl,
      'https://res.cloudinary.com/demo/raw/upload/v1/resumes/db-fail.pdf'
    );
    assert.equal(resumeDoc.publicId, 'resumes/db-fail.pdf');
    assert.equal(findOneAndUpdateCalls.length, 1);
  });

  test('13. Successful extractResumeData conditionally saves version-matched resume, sets parsingStatus success, syncs profile, and returns HTTP 200', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const mockProfileId = new mongoose.Types.ObjectId();
    const conditionalUpdates = [];
    let profileCreatePayload = null;
    let userProfileLinkUpdate = null;

    const resumeDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: mockUserId,
      version: 1,
      fileName: 'resume.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/success.pdf',
      publicId: `resumes/${mockUserId}/success.pdf`,
      parsed: {
        rawText: SAMPLE_RESUME_TEXT,
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-13',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    User.findByIdAndUpdate = async (id, update) => {
      userProfileLinkUpdate = { id, update };
      return { _id: id, ...update };
    };

    Resume.findOne = () => ({
      sort: async () => resumeDoc,
    });

    Resume.updateOne = async () => ({ modifiedCount: 1 });

    Resume.findOneAndUpdate = async (filter, update, opts) => {
      conditionalUpdates.push({ filter, update, opts });
      if (
        String(filter._id) === String(resumeDoc._id) &&
        filter.version === resumeDoc.version
      ) {
        resumeDoc.parsed = update.$set.parsed;
        return resumeDoc;
      }
      return null;
    };

    Profile.findOne = async () => null;
    Profile.create = async (data) => {
      profileCreatePayload = data;
      return {
        _id: mockProfileId,
        ...data,
      };
    };

    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => ({ text: VALID_GEMINI_JSON }),
        },
      },
      models: ['gemini-3.5-flash'],
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-13',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(getStatus(), 200);
    const payload = getJson();
    assert.equal(payload.success, true);
    assert.equal(conditionalUpdates.length, 1);
    assert.equal(String(conditionalUpdates[0].filter._id), String(resumeDoc._id));
    assert.equal(conditionalUpdates[0].filter.version, 1);
    assert.equal(resumeDoc.parsed.parsingStatus, 'success');
    assert.equal(resumeDoc.parsed.rawText, SAMPLE_RESUME_TEXT);
    assert.equal(resumeDoc.parsed.extractedData.personal.name, 'Sanjana Tiwari');
    assert.ok(profileCreatePayload);
    assert.equal(String(profileCreatePayload.userId), String(mockUserId));
    assert.deepEqual(profileCreatePayload.skills, ['JavaScript', 'Node.js', 'React', 'MongoDB']);
    assert.deepEqual(userProfileLinkUpdate.update, { profileId: mockProfileId });
    assert.equal(payload.data.resume.parsed.parsingStatus, 'success');
    assert.equal(String(payload.data.profile._id), String(mockProfileId));
    assert.equal(payload.data.extractedData.personal.email, 'sanjana@example.com');
  });

  test('14. Concurrent upload/version change prevents stale extraction from overwriting newer resume or updating profile', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const resumeId = new mongoose.Types.ObjectId();
    let profileTouches = 0;

    // Simulate live DB state that gets updated from v1 to v2 during Gemini execution
    const dbResume = {
      _id: resumeId,
      userId: mockUserId,
      version: 1,
      fileName: 'v1.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/v1.pdf',
      publicId: `resumes/${mockUserId}/v1.pdf`,
      parsed: {
        rawText: 'Old v1 resume text',
        extractedData: null,
        parsingStatus: 'pending',
      },
    };

    const initialSnapshot = {
      ...dbResume,
      parsed: { ...dbResume.parsed },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-14',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    User.findByIdAndUpdate = async () => {
      profileTouches += 1;
    };

    Profile.findOne = async () => {
      profileTouches += 1;
      return null;
    };
    Profile.create = async () => {
      profileTouches += 1;
      return {};
    };

    Resume.findOne = () => ({
      sort: async () => initialSnapshot,
    });

    Resume.updateOne = async () => ({ modifiedCount: 1 });

    const findOneAndUpdateCalls = [];
    Resume.findOneAndUpdate = async (filter, update) => {
      findOneAndUpdateCalls.push({ filter, update });
      // Conditional check fails once dbResume has advanced to version 2
      if (filter.version !== dbResume.version) {
        return null;
      }
      return dbResume;
    };

    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            // Concurrent upload replaces resume cleanly in DB to version 2 while Gemini runs on v1
            dbResume.version = 2;
            dbResume.fileName = 'v2.pdf';
            dbResume.storageUrl = 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf';
            dbResume.publicId = `resumes/${mockUserId}/v2.pdf`;
            dbResume.parsed = {
              rawText: 'New v2 resume text',
              extractedData: null,
              parsingStatus: 'pending',
            };
            return { text: VALID_GEMINI_JSON };
          },
        },
      },
      models: ['gemini-3.5-flash'],
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-14',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(getStatus(), 409);
    const payload = getJson();
    assert.equal(payload.success, false);
    assert.equal(payload.error, 'RESUME_VERSION_CONFLICT');

    // Only the conditional version check ran; no failed-status overwrite ran on v2
    assert.equal(findOneAndUpdateCalls.length, 1);
    assert.equal(findOneAndUpdateCalls[0].filter.version, 1);

    // Newer v2 resume & metadata remain completely untouched, and Profile was never updated with v1 data
    assert.equal(profileTouches, 0);
    assert.equal(dbResume.version, 2);
    assert.equal(dbResume.fileName, 'v2.pdf');
    assert.equal(dbResume.storageUrl, 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf');
    assert.equal(dbResume.publicId, `resumes/${mockUserId}/v2.pdf`);
    assert.equal(dbResume.parsed.rawText, 'New v2 resume text');
    assert.equal(dbResume.parsed.parsingStatus, 'pending');
    assert.equal(dbResume.parsed.extractedData, null);
  });

  test('15. Concurrent callers sharing a failed extraction do not cause duplicate failure-status DB writes', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const resumeDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: mockUserId,
      version: 3,
      fileName: 'shared.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v3/resumes/shared.pdf',
      publicId: `resumes/${mockUserId}/shared.pdf`,
      parsed: {
        rawText: SAMPLE_RESUME_TEXT,
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-15',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => resumeDoc,
    });

    Resume.updateOne = async () => ({ modifiedCount: 1 });

    const failedStatusWrites = [];
    Resume.findOneAndUpdate = async (filter, update) => {
      failedStatusWrites.push({ filter, update });
      if (update?.$set?.['parsed.parsingStatus']) {
        resumeDoc.parsed.parsingStatus = update.$set['parsed.parsingStatus'];
      }
      return resumeDoc;
    };

    let geminiCalls = 0;
    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            const err = new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
            err.status = 503;
            throw err;
          },
        },
      },
      models: ['gemini-3.5-flash'],
      maxRetriesPerModel: 0,
      sleep: async () => {},
    });

    const caller1 = createMockReqRes({ uid: 'fb-uid-15', email: 'sanjana@example.com' });
    const caller2 = createMockReqRes({ uid: 'fb-uid-15', email: 'sanjana@example.com' });
    const caller3 = createMockReqRes({ uid: 'fb-uid-15', email: 'sanjana@example.com' });

    await Promise.all([
      extractResumeData(caller1.req, caller1.res),
      extractResumeData(caller2.req, caller2.res),
      extractResumeData(caller3.req, caller3.res),
    ]);

    assert.equal(geminiCalls, 1);
    assert.equal(caller1.getStatus(), 503);
    assert.equal(caller2.getStatus(), 503);
    assert.equal(caller3.getStatus(), 503);
    assert.equal(caller1.getJson().error, 'AI_SERVICE_UNAVAILABLE');
    assert.equal(caller2.getJson().error, 'AI_SERVICE_UNAVAILABLE');
    assert.equal(caller3.getJson().error, 'AI_SERVICE_UNAVAILABLE');

    // Only the owner execution wrote the failed status update
    assert.equal(failedStatusWrites.length, 1);
    assert.deepEqual(failedStatusWrites[0].update, { $set: { 'parsed.parsingStatus': 'failed' } });
    assert.equal(failedStatusWrites[0].filter.version, 3);
    assert.equal(resumeDoc.parsed.parsingStatus, 'failed');
  });

  test('16. saveResume rejects publicId belonging to another user or path traversal with 403 FORBIDDEN_PUBLIC_ID', async () => {
    const authUserId = new mongoose.Types.ObjectId();
    const otherUserId = new mongoose.Types.ObjectId();
    let createOrUpdateCalled = false;

    User.findOne = async () => ({
      _id: authUserId,
      firebaseUid: 'fb-uid-16',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    User.findById = async () => {
      createOrUpdateCalled = true;
      return null;
    };

    const crossUserAttempt = createMockReqRes(
      { uid: 'fb-uid-16', email: 'sanjana@example.com' },
    );
    crossUserAttempt.req.body = {
      userId: otherUserId.toString(), // spoofed client userId must be ignored
      fileName: 'stolen.pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/other.pdf',
      publicId: `resumes/${otherUserId}/other_resume.pdf`,
    };

    await saveResume(crossUserAttempt.req, crossUserAttempt.res);
    assert.equal(crossUserAttempt.getStatus(), 403);
    assert.equal(crossUserAttempt.getJson().error, 'FORBIDDEN_PUBLIC_ID');
    assert.equal(createOrUpdateCalled, false);

    const traversalAttempt = createMockReqRes(
      { uid: 'fb-uid-16', email: 'sanjana@example.com' },
    );
    traversalAttempt.req.body = {
      fileName: 'traversal.pdf',
      publicId: `resumes/${authUserId}/../${otherUserId}/other.pdf`,
    };

    await saveResume(traversalAttempt.req, traversalAttempt.res);
    assert.equal(traversalAttempt.getStatus(), 403);
    assert.equal(traversalAttempt.getJson().error, 'FORBIDDEN_PUBLIC_ID');
    assert.equal(createOrUpdateCalled, false);
  });

  test('17. saveResume accepts valid user-scoped publicId and rejects spoofed client userId', async () => {
    const authUserId = new mongoose.Types.ObjectId();
    const spoofedUserId = new mongoose.Types.ObjectId();
    let createdPayload = null;

    User.findOne = async () => ({
      _id: authUserId,
      firebaseUid: 'fb-uid-17',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    User.findById = async (id) => ({ _id: id });
    Resume.findOne = () => ({ sort: async () => null });
    Resume.create = async (doc) => {
      createdPayload = doc;
      return { _id: new mongoose.Types.ObjectId(), ...doc };
    };

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-17',
      email: 'sanjana@example.com',
    });
    req.body = {
      userId: spoofedUserId.toString(),
      fileName: 'my_resume.pdf',
      fileSize: 2048,
      storageUrl: `https://res.cloudinary.com/demo/raw/upload/v1/resumes/${authUserId}/my_resume.pdf`,
      publicId: `resumes/${authUserId}/my_resume.pdf`,
    };

    await saveResume(req, res);

    assert.equal(getStatus(), 201);
    assert.equal(getJson().success, true);
    assert.ok(createdPayload);
    assert.equal(String(createdPayload.userId), String(authUserId));
    assert.equal(createdPayload.publicId, `resumes/${authUserId}/my_resume.pdf`);
  });

  test('18. createOrUpdateResume does not reuse stale publicId when storageUrl changes without a new publicId', async () => {
    const authUserId = new mongoose.Types.ObjectId();
    const existingDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: authUserId,
      version: 1,
      fileName: 'old.pdf',
      fileType: 'application/pdf',
      fileSize: 1000,
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/old.pdf',
      publicId: `resumes/${authUserId}/old.pdf`,
      parsed: { rawText: 'old', extractedData: null, parsingStatus: 'success' },
      save: async () => existingDoc,
    };

    User.findById = async (id) => ({ _id: id });
    Resume.findOne = () => ({ sort: async () => existingDoc });

    const updated = await createOrUpdateResume({
      userId: authUserId,
      fileName: 'external.pdf',
      storageUrl: 'https://storage.example.com/new-external.pdf',
      publicId: '',
    });

    assert.equal(updated.storageUrl, 'https://storage.example.com/new-external.pdf');
    assert.equal(updated.publicId, '');
  });

  test('19. Uncached rawText: version change before processing update stops immediately without calling Gemini or marking v2 failed', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const resumeId = new mongoose.Types.ObjectId();
    const pdfBuffer = buildMinimalPdfBuffer('Sanjana Tiwari Uncached v1');

    const dbResume = {
      _id: resumeId,
      userId: mockUserId,
      version: 1,
      fileName: 'v1.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/v1.pdf',
      publicId: `resumes/${mockUserId}/v1.pdf`,
      parsed: {
        rawText: '',
        extractedData: null,
        parsingStatus: 'pending',
      },
    };

    const initialSnapshot = {
      ...dbResume,
      parsed: { ...dbResume.parsed },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-19',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => initialSnapshot,
    });

    globalThis.fetch = async () => {
      // Simulate concurrent upload moving DB resume to v2 during Cloudinary download
      dbResume.version = 2;
      dbResume.storageUrl = 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf';
      dbResume.publicId = `resumes/${mockUserId}/v2.pdf`;
      dbResume.parsed = {
        rawText: 'New v2 cached text',
        extractedData: null,
        parsingStatus: 'pending',
      };
      return new Response(pdfBuffer, { status: 200 });
    };

    const updateOneCalls = [];
    Resume.updateOne = async (filter, update) => {
      updateOneCalls.push({ filter, update });
      if (filter.version !== dbResume.version) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      return { matchedCount: 1, modifiedCount: 1 };
    };

    let findOneAndUpdateCalls = 0;
    Resume.findOneAndUpdate = async () => {
      findOneAndUpdateCalls += 1;
      return null;
    };

    let geminiCalls = 0;
    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            return { text: VALID_GEMINI_JSON };
          },
        },
      },
      models: ['gemini-3.5-flash'],
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-19',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(getStatus(), 409);
    assert.equal(getJson().error, 'RESUME_VERSION_CONFLICT');
    assert.equal(geminiCalls, 0);
    assert.equal(findOneAndUpdateCalls, 0);
    assert.equal(updateOneCalls.length, 1);
    assert.equal(updateOneCalls[0].filter.version, 1);

    // Newer v2 metadata and status remain completely unchanged
    assert.equal(dbResume.version, 2);
    assert.equal(dbResume.storageUrl, 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf');
    assert.equal(dbResume.publicId, `resumes/${mockUserId}/v2.pdf`);
    assert.equal(dbResume.parsed.rawText, 'New v2 cached text');
    assert.equal(dbResume.parsed.parsingStatus, 'pending');
  });

  test('20. Cached rawText: version change before processing update stops immediately without calling Gemini or marking v2 failed', async () => {
    const mockUserId = new mongoose.Types.ObjectId();
    const resumeId = new mongoose.Types.ObjectId();

    const dbResume = {
      _id: resumeId,
      userId: mockUserId,
      version: 2, // Already replaced to v2 before processing update runs
      fileName: 'v2.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf',
      publicId: `resumes/${mockUserId}/v2.pdf`,
      parsed: {
        rawText: 'New v2 resume text',
        extractedData: null,
        parsingStatus: 'pending',
      },
    };

    const staleSnapshot = {
      _id: resumeId,
      userId: mockUserId,
      version: 1,
      fileName: 'v1.pdf',
      fileType: 'application/pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/v1.pdf',
      publicId: `resumes/${mockUserId}/v1.pdf`,
      parsed: {
        rawText: SAMPLE_RESUME_TEXT,
        extractedData: null,
        parsingStatus: 'pending',
      },
    };

    User.findOne = async () => ({
      _id: mockUserId,
      firebaseUid: 'fb-uid-20',
      email: 'sanjana@example.com',
      name: 'Sanjana Tiwari',
      authProvider: 'password',
      save: async () => {},
    });

    Resume.findOne = () => ({
      sort: async () => staleSnapshot,
    });

    const updateOneCalls = [];
    Resume.updateOne = async (filter, update) => {
      updateOneCalls.push({ filter, update });
      if (filter.version !== dbResume.version) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      return { matchedCount: 1, modifiedCount: 1 };
    };

    let findOneAndUpdateCalls = 0;
    Resume.findOneAndUpdate = async () => {
      findOneAndUpdateCalls += 1;
      return null;
    };

    let geminiCalls = 0;
    setGeminiTestOverrides({
      client: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            return { text: VALID_GEMINI_JSON };
          },
        },
      },
      models: ['gemini-3.5-flash'],
    });

    const { req, res, getStatus, getJson } = createMockReqRes({
      uid: 'fb-uid-20',
      email: 'sanjana@example.com',
    });
    await extractResumeData(req, res);

    assert.equal(getStatus(), 409);
    assert.equal(getJson().error, 'RESUME_VERSION_CONFLICT');
    assert.equal(geminiCalls, 0);
    assert.equal(findOneAndUpdateCalls, 0);
    assert.equal(updateOneCalls.length, 1);
    assert.equal(updateOneCalls[0].filter.version, 1);

    // Newer v2 metadata and status remain completely unchanged
    assert.equal(dbResume.version, 2);
    assert.equal(dbResume.storageUrl, 'https://res.cloudinary.com/demo/raw/upload/v2/resumes/v2.pdf');
    assert.equal(dbResume.publicId, `resumes/${mockUserId}/v2.pdf`);
    assert.equal(dbResume.parsed.rawText, 'New v2 resume text');
    assert.equal(dbResume.parsed.parsingStatus, 'pending');
  });

  test('21. createOrUpdateResume preserves existing publicId when storageUrl is unchanged and publicId is empty', async () => {
    const authUserId = new mongoose.Types.ObjectId();
    const existingDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: authUserId,
      version: 1,
      fileName: 'existing.pdf',
      fileType: 'application/pdf',
      fileSize: 1500,
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/existing.pdf',
      publicId: `resumes/${authUserId}/existing.pdf`,
      parsed: { rawText: 'existing', extractedData: null, parsingStatus: 'success' },
      save: async () => existingDoc,
    };

    User.findById = async (id) => ({ _id: id });
    Resume.findOne = () => ({ sort: async () => existingDoc });

    const updated = await createOrUpdateResume({
      userId: authUserId,
      fileName: 'existing-renamed.pdf',
      storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/existing.pdf',
      publicId: '',
    });

    assert.equal(updated.storageUrl, 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/existing.pdf');
    assert.equal(updated.publicId, `resumes/${authUserId}/existing.pdf`);
  });
});
