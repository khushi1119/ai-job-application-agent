/**
 * Shared frontend helpers for resume parsing status normalization,
 * user-friendly error formatting, and safe upload/retry workflows.
 */

export const VALID_PARSING_STATUSES = Object.freeze([
  'pending',
  'processing',
  'success',
  'failed',
]);

/**
 * Normalize the parsing status from a Resume document.
 *
 * @param {Object|null} resume
 * @returns {'success'|'processing'|'failed'|'pending'|''}
 */
export const getResumeParsingStatus = (resume) => {
  if (!resume) return '';
  const rawStatus = String(resume?.parsed?.parsingStatus || '').trim().toLowerCase();
  if (VALID_PARSING_STATUSES.includes(rawStatus)) {
    return rawStatus;
  }
  if (resume?.parsed?.extractedData) {
    return 'success';
  }
  return 'pending';
};

/**
 * Whether a resume parsing status allows retrying AI extraction without re-uploading.
 *
 * @param {Object|null} resume
 * @returns {boolean}
 */
export const canRetryResumeExtraction = (resume) => {
  const status = getResumeParsingStatus(resume);
  return status === 'failed' || status === 'pending';
};

/**
 * Whether a resume has completed AI parsing successfully.
 *
 * @param {Object|null} resume
 * @returns {boolean}
 */
export const isResumeParsedSuccess = (resume) => {
  return getResumeParsingStatus(resume) === 'success';
};

/**
 * Produce a shallow copy of resume with an updated parsed.parsingStatus (and optional extractedData).
 *
 * @param {Object|null} resume
 * @param {'pending'|'processing'|'success'|'failed'} parsingStatus
 * @param {Object} [extractedData]
 * @returns {Object|null}
 */
export const withResumeParsingStatus = (resume, parsingStatus, extractedData) => {
  if (!resume) return null;
  return {
    ...resume,
    parsed: {
      ...(resume.parsed || {}),
      parsingStatus,
      ...(extractedData !== undefined ? { extractedData } : {}),
    },
  };
};

/**
 * Format backend API errors into clear, non-technical resume workflow messages.
 * Gives helpful feedback for HTTP 429, 503, and 409 conflict responses.
 *
 * @param {Object|Error|string} err
 * @returns {string}
 */
export const formatResumeActionError = (err) => {
  if (!err) {
    return 'Failed to process resume. Please try again.';
  }
  if (typeof err === 'string') {
    return err;
  }

  const status = err.status || err.response?.status;
  const code = err.details || err.error || err.response?.data?.error;

  if (status === 429 || code === 'TOO_MANY_EXTRACTIONS' || code === 'TOO_MANY_UPLOADS') {
    return 'Too many AI parsing attempts right now. Your resume is safely saved—please wait a few minutes and try again.';
  }

  if (status === 503 || code === 'AI_SERVICE_UNAVAILABLE') {
    return (
      err.message ||
      'AI resume parsing service is temporarily unavailable. Your resume is saved—please retry AI parsing shortly.'
    );
  }

  if (status === 409 || code === 'RESUME_VERSION_CONFLICT') {
    return (
      err.message ||
      'A newer resume upload is already stored. Refreshing your latest resume status.'
    );
  }

  return err.message || 'Failed to parse resume with AI. Please try again.';
};

/**
 * Execute onboarding upload followed by Gemini extraction while preserving
 * the stored resume document immediately after upload succeeds.
 */
export const runUploadAndExtract = async ({
  file,
  currentResume = null,
  isBusy = false,
  uploadResumeFn,
  extractResumeFn,
  onUploadSaved,
  syncUserFn,
}) => {
  if (!file || isBusy) {
    return { skipped: true, duplicatePrevented: Boolean(isBusy) };
  }

  let savedDoc = currentResume;
  let uploadSucceeded = false;

  try {
    const uploadResponse = await uploadResumeFn(file);
    savedDoc = uploadResponse?.data?.resume || {
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type,
      version: (currentResume?.version || 0) + 1,
      uploadedAt: new Date().toISOString(),
      parsed: { parsingStatus: 'pending' },
    };
    uploadSucceeded = true;
    await onUploadSaved?.(savedDoc);

    const extractResponse = await extractResumeFn();
    const finalResume = extractResponse?.data?.resume || {
      ...savedDoc,
      parsed: {
        ...(savedDoc?.parsed || {}),
        extractedData: extractResponse?.data?.extractedData ?? savedDoc?.parsed?.extractedData ?? null,
        parsingStatus: 'success',
      },
    };

    if (syncUserFn) {
      Promise.resolve(syncUserFn()).catch(() => {});
    }

    return {
      success: true,
      uploadSucceeded: true,
      resume: finalResume,
      error: '',
    };
  } catch (err) {
    const failedResume = uploadSucceeded
      ? withResumeParsingStatus(savedDoc, 'failed')
      : currentResume;

    return {
      success: false,
      uploadSucceeded,
      resume: failedResume,
      error: formatResumeActionError(err),
      status: err?.status || null,
    };
  }
};

/**
 * Execute Retry AI Parsing against an already-stored resume without re-uploading.
 */
export const runRetryExtraction = async ({
  currentResume,
  isBusy = false,
  extractResumeFn,
  syncUserFn,
  onRefreshFn,
}) => {
  if (isBusy || !currentResume) {
    return { skipped: true, duplicatePrevented: Boolean(isBusy) };
  }

  try {
    const extractResponse = await extractResumeFn();
    const finalResume =
      extractResponse?.data?.resume ||
      withResumeParsingStatus(
        currentResume,
        'success',
        extractResponse?.data?.extractedData ?? currentResume?.parsed?.extractedData ?? null
      );

    if (onRefreshFn) {
      await onRefreshFn(finalResume);
    }
    if (syncUserFn) {
      Promise.resolve(syncUserFn()).catch(() => {});
    }

    return {
      success: true,
      resume: finalResume,
      error: '',
    };
  } catch (err) {
    const status = err?.status || null;
    if (status === 409 && onRefreshFn) {
      await onRefreshFn(null);
    }

    return {
      success: false,
      resume: status === 409 ? currentResume : withResumeParsingStatus(currentResume, 'failed'),
      error: formatResumeActionError(err),
      status,
    };
  }
};

/**
 * Handle onboarding "Continue to Profile" safely:
 * - Already parsed ('success') -> navigate immediately
 * - Failed / pending / processing -> call extractResume(); navigate ONLY if extraction succeeds
 */
export const runOnboardingContinue = async ({
  uploadedResume,
  isBusy = false,
  extractResumeFn,
  syncUserFn,
}) => {
  if (isBusy || !uploadedResume) {
    return { skipped: true, shouldNavigate: false, duplicatePrevented: Boolean(isBusy) };
  }

  if (isResumeParsedSuccess(uploadedResume)) {
    return {
      success: true,
      shouldNavigate: true,
      resume: uploadedResume,
      error: '',
    };
  }

  try {
    const extractResponse = await extractResumeFn();
    const finalResume =
      extractResponse?.data?.resume ||
      withResumeParsingStatus(
        uploadedResume,
        'success',
        extractResponse?.data?.extractedData ?? uploadedResume?.parsed?.extractedData ?? null
      );

    if (syncUserFn) {
      Promise.resolve(syncUserFn()).catch(() => {});
    }

    return {
      success: true,
      shouldNavigate: true,
      resume: finalResume,
      error: '',
    };
  } catch (err) {
    return {
      success: false,
      shouldNavigate: false,
      resume: withResumeParsingStatus(uploadedResume, 'failed'),
      error: formatResumeActionError(err),
      status: err?.status || null,
    };
  }
};

/**
 * Execute UpdateResumeModal workflow:
 * - When alreadyUploaded is false: upload first, immediately persist uploaded state & notify parent, then extract.
 * - When alreadyUploaded is true: skip upload and call extractResumeFn() directly.
 */
export const runModalUploadOrRetry = async ({
  file,
  alreadyUploaded = false,
  isBusy = false,
  uploadResumeFn,
  extractResumeFn,
  onResumeUpdatedFn,
}) => {
  if (!file || isBusy) {
    return { skipped: true, duplicatePrevented: Boolean(isBusy), uploadCompleted: alreadyUploaded };
  }

  let uploadCompleted = Boolean(alreadyUploaded);

  try {
    if (!uploadCompleted) {
      await uploadResumeFn(file);
      uploadCompleted = true;
      if (onResumeUpdatedFn) {
        await Promise.resolve(onResumeUpdatedFn()).catch(() => {});
      }
    }

    await extractResumeFn();

    if (onResumeUpdatedFn) {
      await onResumeUpdatedFn();
    }

    return {
      success: true,
      uploadCompleted: true,
      error: '',
    };
  } catch (err) {
    return {
      success: false,
      uploadCompleted,
      error: formatResumeActionError(err),
      status: err?.status || null,
    };
  }
};

export const ONBOARDING_PROCESSING_SUBTITLE =
  'Your resume is currently being processed. Please wait.';

/**
 * Determine whether ProfileSetupPage was entered explicitly for manual profile completion.
 *
 * @param {Object|null} location - React Router location object ({ state, search })
 * @returns {boolean}
 */
export const isManualProfileEntryLocation = (location) => {
  if (!location) return false;
  if (location.state?.manualProfileEntry === true) return true;
  if (typeof location.search === 'string' && location.search.length > 0) {
    const params = new URLSearchParams(location.search);
    if (params.get('manual') === '1' || params.get('manual') === 'true') {
      return true;
    }
  }
  return false;
};

/**
 * Resolve existing profile or conditionally trigger fallback AI extraction on ProfileSetupPage mount.
 * Skips automatic AI extraction when the user explicitly chose manual profile entry.
 */
export const loadProfileOrAutoExtract = async ({
  getMyProfileFn,
  extractResumeFn,
  isManualEntry = false,
}) => {
  const response = await getMyProfileFn();
  const prof = response?.data?.profile || null;

  if (prof) {
    return {
      profile: prof,
      isFromExistingProfile: true,
      autoExtracted: false,
      skippedExtractionForManual: false,
    };
  }

  if (isManualEntry) {
    return {
      profile: null,
      isFromExistingProfile: false,
      autoExtracted: false,
      skippedExtractionForManual: true,
    };
  }

  try {
    const extractResp = await extractResumeFn();
    const extractedProf = extractResp?.data?.profile || extractResp?.data?.extractedData || null;
    return {
      profile: extractedProf,
      isFromExistingProfile: false,
      autoExtracted: Boolean(extractedProf),
      skippedExtractionForManual: false,
    };
  } catch (extractErr) {
    return {
      profile: null,
      isFromExistingProfile: false,
      autoExtracted: false,
      skippedExtractionForManual: false,
      extractError: extractErr,
    };
  }
};
