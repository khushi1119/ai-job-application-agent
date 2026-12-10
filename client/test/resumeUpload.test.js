import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  getResumeParsingStatus,
  canRetryResumeExtraction,
  isResumeParsedSuccess,
  formatResumeActionError,
  runUploadAndExtract,
  runRetryExtraction,
  runOnboardingContinue,
  runModalUploadOrRetry,
  ONBOARDING_PROCESSING_SUBTITLE,
  isManualProfileEntryLocation,
  loadProfileOrAutoExtract,
} from '../src/utils/resumeHelpers.js';
import { calculateProfileCompletion } from '../src/utils/helpers.js';

describe('Resume Upload & Replacement Logic Tests', () => {
  const ALLOWED_EXTENSIONS = ['.pdf', '.docx'];
  const ALLOWED_MIME_TYPES = [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
  ];
  const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

  const validateFile = (file) => {
    if (!file) return { valid: false, error: 'No file provided' };

    const fileName = file.name || '';
    const fileExt = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();

    if (!ALLOWED_EXTENSIONS.includes(fileExt) && !ALLOWED_MIME_TYPES.includes(file.type)) {
      return {
        valid: false,
        error: 'Please select a valid PDF (.pdf) or Word document (.docx).',
      };
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      return {
        valid: false,
        error: `File size exceeds the 10 MB limit. Please choose a smaller file.`,
      };
    }

    return { valid: true, error: '' };
  };

  const formatFileSize = (bytes) => {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  describe('File Validation Constraints', () => {
    test('accepts valid PDF files within the 10 MB limit', () => {
      const file = {
        name: 'Jane_Doe_Resume.pdf',
        type: 'application/pdf',
        size: 2 * 1024 * 1024, // 2 MB
      };
      const res = validateFile(file);
      assert.equal(res.valid, true);
      assert.equal(res.error, '');
    });

    test('accepts valid DOCX files within the 10 MB limit', () => {
      const file = {
        name: 'Jane_Doe_Resume.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 500 * 1024, // 500 KB
      };
      const res = validateFile(file);
      assert.equal(res.valid, true);
      assert.equal(res.error, '');
    });

    test('rejects unsupported file formats (.png, .txt, .exe)', () => {
      const badFiles = [
        { name: 'photo.png', type: 'image/png', size: 1024 },
        { name: 'notes.txt', type: 'text/plain', size: 2048 },
        { name: 'resume.exe', type: 'application/octet-stream', size: 5000 },
      ];

      for (const f of badFiles) {
        const res = validateFile(f);
        assert.equal(res.valid, false);
        assert.match(res.error, /Please select a valid PDF/i);
      }
    });

    test('rejects files exceeding the 10 MB limit', () => {
      const oversizedFile = {
        name: 'huge_portfolio_resume.pdf',
        type: 'application/pdf',
        size: 11 * 1024 * 1024, // 11 MB
      };
      const res = validateFile(oversizedFile);
      assert.equal(res.valid, false);
      assert.match(res.error, /exceeds the 10 MB limit/i);
    });

    test('formats file sizes accurately for display', () => {
      assert.equal(formatFileSize(0), '0 B');
      assert.equal(formatFileSize(1024), '1 KB');
      assert.equal(formatFileSize(3.3 * 1024), '3.3 KB');
      assert.equal(formatFileSize(5 * 1024 * 1024), '5 MB');
    });
  });

  describe('Resume Upload, Retry Parsing & Status Workflow Tests (Phase 2.2)', () => {
    const fileA = { name: 'Sanjana_Resume.pdf', type: 'application/pdf', size: 25000 };

    test('1. Upload succeeds but extraction fails: uploaded resume remains stored and visible', async () => {
      let savedInState = null;
      let uploadCalls = 0;
      let extractCalls = 0;

      const res = await runUploadAndExtract({
        file: fileA,
        currentResume: null,
        isBusy: false,
        uploadResumeFn: async () => {
          uploadCalls += 1;
          return {
            data: {
              resume: {
                _id: 'resume-1',
                fileName: fileA.name,
                fileSize: fileA.size,
                version: 1,
                storageUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/resumes/u1/sanjana.pdf',
                parsed: { parsingStatus: 'pending' },
              },
            },
          };
        },
        extractResumeFn: async () => {
          extractCalls += 1;
          const err = new Error(
            'AI resume parsing service is temporarily unavailable. Your resume has been saved—please try again shortly.'
          );
          err.status = 503;
          err.details = 'AI_SERVICE_UNAVAILABLE';
          throw err;
        },
        onUploadSaved: (doc) => {
          savedInState = doc;
        },
      });

      assert.equal(uploadCalls, 1);
      assert.equal(extractCalls, 1);
      assert.ok(savedInState);
      assert.equal(savedInState.fileName, 'Sanjana_Resume.pdf');

      assert.equal(res.success, false);
      assert.equal(res.uploadSucceeded, true);
      assert.ok(res.resume);
      assert.equal(res.resume.fileName, 'Sanjana_Resume.pdf');
      assert.equal(res.resume.parsed.parsingStatus, 'failed');
      assert.match(res.error, /temporarily unavailable/i);
    });

    test('2. Failed, pending, and processing parsing states do not show the success card', () => {
      const failedDoc = { _id: 'r1', parsed: { parsingStatus: 'failed' } };
      const pendingDoc = { _id: 'r2', parsed: { parsingStatus: 'pending' } };
      const processingDoc = { _id: 'r3', parsed: { parsingStatus: 'processing' } };
      const successDoc = { _id: 'r4', parsed: { parsingStatus: 'success' } };

      assert.equal(getResumeParsingStatus(failedDoc), 'failed');
      assert.equal(isResumeParsedSuccess(failedDoc), false);
      assert.equal(canRetryResumeExtraction(failedDoc), true);

      assert.equal(getResumeParsingStatus(pendingDoc), 'pending');
      assert.equal(isResumeParsedSuccess(pendingDoc), false);
      assert.equal(canRetryResumeExtraction(pendingDoc), true);

      assert.equal(getResumeParsingStatus(processingDoc), 'processing');
      assert.equal(isResumeParsedSuccess(processingDoc), false);
      assert.equal(canRetryResumeExtraction(processingDoc), false);

      assert.equal(getResumeParsingStatus(successDoc), 'success');
      assert.equal(isResumeParsedSuccess(successDoc), true);
      assert.equal(canRetryResumeExtraction(successDoc), false);
    });

    test('3 & 4. Retry calls extractResume() without uploadResume() and updates resume status on success', async () => {
      let uploadCalls = 0;
      let extractCalls = 0;
      let syncCalls = 0;

      const failedResume = {
        _id: 'resume-1',
        fileName: 'Sanjana_Resume.pdf',
        fileSize: 25000,
        version: 1,
        parsed: { parsingStatus: 'failed' },
      };

      const retryRes = await runRetryExtraction({
        currentResume: failedResume,
        isBusy: false,
        extractResumeFn: async () => {
          extractCalls += 1;
          return {
            data: {
              resume: {
                ...failedResume,
                parsed: {
                  parsingStatus: 'success',
                  extractedData: { personal: { name: 'Sanjana' }, skills: ['React', 'Node.js'] },
                },
              },
            },
          };
        },
        syncUserFn: async () => {
          syncCalls += 1;
        },
      });

      assert.equal(uploadCalls, 0);
      assert.equal(extractCalls, 1);
      assert.equal(syncCalls, 1);
      assert.equal(retryRes.success, true);
      assert.equal(retryRes.resume.parsed.parsingStatus, 'success');
      assert.equal(isResumeParsedSuccess(retryRes.resume), true);
    });

    test('5. Failed retry displays helpful error messages including HTTP 429 and 503 while preserving resume', async () => {
      const storedResume = {
        _id: 'resume-1',
        fileName: 'Sanjana_Resume.pdf',
        parsed: { parsingStatus: 'failed' },
      };

      const res429 = await runRetryExtraction({
        currentResume: storedResume,
        isBusy: false,
        extractResumeFn: async () => {
          const err = new Error('Too many resume parsing requests.');
          err.status = 429;
          err.details = 'TOO_MANY_EXTRACTIONS';
          throw err;
        },
      });

      assert.equal(res429.success, false);
      assert.equal(res429.status, 429);
      assert.match(res429.error, /Too many AI parsing attempts/i);
      assert.equal(res429.resume.fileName, 'Sanjana_Resume.pdf');
      assert.equal(res429.resume.parsed.parsingStatus, 'failed');

      const msg503 = formatResumeActionError({
        status: 503,
        details: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI resume parsing service is temporarily unavailable.',
      });
      assert.match(msg503, /temporarily unavailable/i);
    });

    test('6. UpdateResumeModal retains upload on extraction failure, notifies parent, and retries without re-uploading', async () => {
      let uploadCalls = 0;
      let extractCalls = 0;
      let parentRefreshCalls = 0;

      // Attempt 1: upload succeeds, extract fails with 503
      const firstAttempt = await runModalUploadOrRetry({
        file: fileA,
        alreadyUploaded: false,
        isBusy: false,
        uploadResumeFn: async () => {
          uploadCalls += 1;
          return { data: { resume: { fileName: fileA.name } } };
        },
        extractResumeFn: async () => {
          extractCalls += 1;
          const err = new Error('Upstream 503');
          err.status = 503;
          throw err;
        },
        onResumeUpdatedFn: async () => {
          parentRefreshCalls += 1;
        },
      });

      assert.equal(uploadCalls, 1);
      assert.equal(extractCalls, 1);
      assert.equal(parentRefreshCalls, 1); // Parent dashboard refreshed even though extract failed
      assert.equal(firstAttempt.success, false);
      assert.equal(firstAttempt.uploadCompleted, true);

      // Attempt 2: Retry inside modal uses alreadyUploaded: true -> skips uploadResumeFn
      const secondAttempt = await runModalUploadOrRetry({
        file: fileA,
        alreadyUploaded: firstAttempt.uploadCompleted,
        isBusy: false,
        uploadResumeFn: async () => {
          uploadCalls += 1;
        },
        extractResumeFn: async () => {
          extractCalls += 1;
          return { data: { resume: { fileName: fileA.name, parsed: { parsingStatus: 'success' } } } };
        },
        onResumeUpdatedFn: async () => {
          parentRefreshCalls += 1;
        },
      });

      assert.equal(uploadCalls, 1); // Never uploaded a second time
      assert.equal(extractCalls, 2);
      assert.equal(parentRefreshCalls, 2);
      assert.equal(secondAttempt.success, true);
      assert.equal(secondAttempt.uploadCompleted, true);
    });

    test('7. Dashboard retry refreshes existing data and calls syncUser', async () => {
      let refreshCalls = 0;
      let syncCalls = 0;

      const pendingResume = {
        _id: 'dash-r1',
        fileName: 'Master.pdf',
        parsed: { parsingStatus: 'pending' },
      };

      const res = await runRetryExtraction({
        currentResume: pendingResume,
        isBusy: false,
        extractResumeFn: async () => ({
          data: {
            resume: { ...pendingResume, parsed: { parsingStatus: 'success' } },
          },
        }),
        syncUserFn: async () => {
          syncCalls += 1;
        },
        onRefreshFn: async () => {
          refreshCalls += 1;
        },
      });

      assert.equal(res.success, true);
      assert.equal(refreshCalls, 1);
      assert.equal(syncCalls, 1);
      assert.equal(res.resume.parsed.parsingStatus, 'success');
    });

    test('8. Duplicate clicks while busy do not trigger duplicate requests', async () => {
      let calls = 0;

      const uploadDup = await runUploadAndExtract({
        file: fileA,
        isBusy: true,
        uploadResumeFn: async () => { calls += 1; },
        extractResumeFn: async () => { calls += 1; },
      });
      const retryDup = await runRetryExtraction({
        currentResume: { _id: 'r1', parsed: { parsingStatus: 'failed' } },
        isBusy: true,
        extractResumeFn: async () => { calls += 1; },
      });
      const continueDup = await runOnboardingContinue({
        uploadedResume: { _id: 'r1', parsed: { parsingStatus: 'failed' } },
        isBusy: true,
        extractResumeFn: async () => { calls += 1; },
      });
      const modalDup = await runModalUploadOrRetry({
        file: fileA,
        isBusy: true,
        uploadResumeFn: async () => { calls += 1; },
        extractResumeFn: async () => { calls += 1; },
      });

      assert.equal(calls, 0);
      assert.equal(uploadDup.duplicatePrevented, true);
      assert.equal(retryDup.duplicatePrevented, true);
      assert.equal(continueDup.duplicatePrevented, true);
      assert.equal(modalDup.duplicatePrevented, true);
    });

    test('9. Continue does not silently navigate after failed extraction, and navigates on success', async () => {
      const failedResume = {
        _id: 'r-fail',
        fileName: 'Resume.pdf',
        parsed: { parsingStatus: 'failed' },
      };

      const blocked = await runOnboardingContinue({
        uploadedResume: failedResume,
        isBusy: false,
        extractResumeFn: async () => {
          const err = new Error('AI unavailable');
          err.status = 503;
          throw err;
        },
      });

      assert.equal(blocked.success, false);
      assert.equal(blocked.shouldNavigate, false);
      assert.equal(blocked.resume.parsed.parsingStatus, 'failed');
      assert.match(blocked.error, /AI unavailable/i);

      const allowed = await runOnboardingContinue({
        uploadedResume: failedResume,
        isBusy: false,
        extractResumeFn: async () => ({
          data: {
            resume: { ...failedResume, parsed: { parsingStatus: 'success' } },
          },
        }),
      });

      assert.equal(allowed.success, true);
      assert.equal(allowed.shouldNavigate, true);
      assert.equal(allowed.resume.parsed.parsingStatus, 'success');
    });

    test('10. Clicking "Fill profile manually" skips automatic extraction on ProfileSetupPage mount', async () => {
      assert.equal(
        isManualProfileEntryLocation({ state: { manualProfileEntry: true }, search: '?manual=1' }),
        true
      );
      assert.equal(isManualProfileEntryLocation({ search: '?manual=1' }), true);
      assert.equal(isManualProfileEntryLocation({ state: null, search: '' }), false);

      let extractCalls = 0;
      const result = await loadProfileOrAutoExtract({
        getMyProfileFn: async () => ({ data: { profile: null } }),
        extractResumeFn: async () => {
          extractCalls += 1;
          return { data: { profile: { personal: { name: 'Should Not Run' } } } };
        },
        isManualEntry: isManualProfileEntryLocation({
          pathname: '/onboarding/profile',
          search: '?manual=1',
          state: { manualProfileEntry: true },
        }),
      });

      assert.equal(extractCalls, 0);
      assert.equal(result.profile, null);
      assert.equal(result.autoExtracted, false);
      assert.equal(result.skippedExtractionForManual, true);
    });

    test('11. Manual profile submission works when entered without AI extraction', async () => {
      let extractCalls = 0;
      let updatedPayload = null;

      const loadResult = await loadProfileOrAutoExtract({
        getMyProfileFn: async () => ({ data: { profile: null } }),
        extractResumeFn: async () => {
          extractCalls += 1;
          return { data: {} };
        },
        isManualEntry: true,
      });

      assert.equal(extractCalls, 0);
      assert.equal(loadResult.skippedExtractionForManual, true);

      // Manual payload prepared by ProfileSetupPage form and submitted via profileService.updateProfile
      const manualPayload = {
        personal: {
          name: 'Sanjana Tiwari',
          email: 'sanjana@example.com',
          phone: '+91-9999999999',
          location: 'Bengaluru, India',
        },
        summary: 'Backend-focused full-stack engineer.',
        skills: ['JavaScript', 'Node.js', 'MongoDB'],
        education: [],
        experience: [],
        projects: [],
        certifications: [],
      };

      const saveFn = async (payload) => {
        updatedPayload = payload;
        return { data: { profile: payload } };
      };
      await saveFn(manualPayload);

      assert.equal(extractCalls, 0);
      assert.deepEqual(updatedPayload.personal.name, 'Sanjana Tiwari');
      assert.ok(calculateProfileCompletion(updatedPayload) >= 45);
    });

    test('12. Normal onboarding extraction on ProfileSetupPage mount remains unchanged when manual flag is absent', async () => {
      let extractCalls = 0;
      const isManual = isManualProfileEntryLocation({
        pathname: '/onboarding/profile',
        search: '',
        state: null,
      });
      assert.equal(isManual, false);

      const loadResult = await loadProfileOrAutoExtract({
        getMyProfileFn: async () => ({ data: { profile: null } }),
        extractResumeFn: async () => {
          extractCalls += 1;
          return {
            data: {
              profile: {
                personal: { name: 'Extracted Candidate', email: 'extracted@example.com' },
                skills: ['React', 'Node.js'],
              },
            },
          };
        },
        isManualEntry: isManual,
      });

      assert.equal(extractCalls, 1);
      assert.equal(loadResult.autoExtracted, true);
      assert.equal(loadResult.skippedExtractionForManual, false);
      assert.equal(loadResult.profile.personal.name, 'Extracted Candidate');
    });

    test('13. Processing status displays the clear wait message without retry suggestion', () => {
      assert.equal(
        ONBOARDING_PROCESSING_SUBTITLE,
        'Your resume is currently being processed. Please wait.'
      );
      assert.equal(/retry|refresh/i.test(ONBOARDING_PROCESSING_SUBTITLE), false);
    });
  });
});
