import axios from 'axios';
import { auth } from '../firebase/firebase.js';
import { resolveApiBaseUrl } from '../utils/helpers.js';

const rawBaseUrl =
  typeof import.meta !== 'undefined' && import.meta.env
    ? import.meta.env.VITE_API_BASE_URL
    : typeof process !== 'undefined' && process.env
    ? process.env.VITE_API_BASE_URL
    : undefined;

export const API_BASE_URL = resolveApiBaseUrl(rawBaseUrl);

const NON_RETRYABLE_AUTH_ERROR_CODES = new Set([
  'TOKEN_REVOKED',
  'INVALID_TOKEN',
  'TOKEN_MISSING',
  'TOKEN_EMPTY',
  'AUTH_FAILED',
]);

const isPublicEndpoint = (url = '') => {
  const raw = String(url).trim();
  if (!raw) return false;
  const withoutHash = raw.split('#')[0];
  const pathOnly = withoutHash.split('?')[0].replace(/\/+$/, '').toLowerCase();
  return /(?:^|\/)health$/.test(pathOnly);
};

const hasAuthorizationHeader = (headers) => {
  if (!headers) return false;
  if (typeof headers.get === 'function') {
    return Boolean(headers.get('Authorization'));
  }
  return Boolean(headers.Authorization || headers.authorization);
};

const setAuthorizationHeader = (config, token) => {
  if (!config.headers) {
    config.headers = {};
  }
  const value = `Bearer ${token}`;
  if (typeof config.headers.set === 'function') {
    config.headers.set('Authorization', value);
    return;
  }
  for (const key of Object.keys(config.headers)) {
    if (key.toLowerCase() === 'authorization' && key !== 'Authorization') {
      delete config.headers[key];
    }
  }
  config.headers.Authorization = value;
};

/**
 * Standardize Axios errors while distinguishing network/timeout errors from HTTP 500s
 * and preserving existing { message, status, details } caller compatibility.
 */
export const normalizeApiError = (error) => {
  const isCanceled =
    axios.isCancel?.(error) ||
    error?.code === 'ERR_CANCELED' ||
    error?.name === 'CanceledError';

  if (error?.isAuthTokenError) {
    return {
      message: error.message || 'Authentication token could not be retrieved.',
      status: error.status || 401,
      details: error.code || 'AUTH_TOKEN_RETRIEVAL_FAILED',
      code: error.code || 'AUTH_TOKEN_RETRIEVAL_FAILED',
      isNetworkError: Boolean(error.isNetworkError),
      isTimeout: false,
      isAuthTokenError: true,
      isCanceled: false,
    };
  }

  const hasResponse = Boolean(error?.response);
  const rawMessage = error?.response?.data?.message || error?.message || '';
  const isTimeout =
    !hasResponse &&
    !isCanceled &&
    (error?.code === 'ECONNABORTED' ||
      error?.code === 'ETIMEDOUT' ||
      rawMessage.toLowerCase().includes('timeout'));

  const isNetworkError = Boolean(!hasResponse && !isCanceled);

  const status = hasResponse
    ? error.response.status
    : isCanceled
    ? 499
    : isTimeout
    ? 408
    : 0;

  const details = error?.response?.data?.error || (isNetworkError ? error?.code || 'NETWORK_ERROR' : null);

  return {
    message:
      error?.response?.data?.message ||
      error?.message ||
      'An unexpected network error occurred',
    status,
    details,
    code: details,
    isNetworkError,
    isTimeout,
    isCanceled,
  };
};

/**
 * Configure request and response auth/error interceptors on an Axios instance.
 * Exported so unit tests can wire the exact production interceptor pipeline with mocks.
 */
export const configureApiInterceptors = (instance, getAuth = () => auth) => {
  const inFlightRefreshByUid = new Map();

  const refreshFirebaseTokenOnce = (currentUser) => {
    const uidKey = currentUser?.uid || '__default_uid__';
    if (inFlightRefreshByUid.has(uidKey)) {
      return inFlightRefreshByUid.get(uidKey);
    }

    const refreshPromise = Promise.resolve(currentUser.getIdToken(true)).finally(() => {
      if (inFlightRefreshByUid.get(uidKey) === refreshPromise) {
        inFlightRefreshByUid.delete(uidKey);
      }
    });
    inFlightRefreshByUid.set(uidKey, refreshPromise);
    return refreshPromise;
  };

  /**
   * Request Interceptor: Attach Firebase ID token to Authorization header if user is signed in.
   * Rejects protected requests cleanly if token retrieval fails instead of sending unauthenticated requests.
   */
  instance.interceptors.request.use(
    async (config) => {
      const currentUser = getAuth?.()?.currentUser;
      if (!currentUser) {
        return config;
      }

      // Preserve freshly forced Authorization header on 401 retry
      if (config._retryAfterRefresh && hasAuthorizationHeader(config.headers)) {
        return config;
      }

      try {
        const token = await currentUser.getIdToken();
        if (!token) {
          if (isPublicEndpoint(config.url)) {
            return config;
          }
          const missingErr = new Error('Authentication token is unavailable. Please sign in again.');
          missingErr.code = 'TOKEN_MISSING';
          missingErr.status = 401;
          missingErr.isAuthTokenError = true;
          return Promise.reject(missingErr);
        }

        setAuthorizationHeader(config, token);
        return config;
      } catch (err) {
        console.warn('Failed to attach Firebase auth token to request:', err);
        if (isPublicEndpoint(config.url)) {
          return config;
        }
        const tokenError = new Error(
          err?.message || 'Unable to retrieve Firebase authentication token'
        );
        tokenError.code = err?.code || 'AUTH_TOKEN_RETRIEVAL_FAILED';
        tokenError.status = 401;
        tokenError.isAuthTokenError = true;
        tokenError.isNetworkError =
          err?.code === 'auth/network-request-failed' ||
          String(err?.message || '').toLowerCase().includes('network');
        return Promise.reject(tokenError);
      }
    },
    (error) => Promise.reject(normalizeApiError(error))
  );

  /**
   * Response Interceptor: Retry TOKEN_EXPIRED at most once with forced token refresh,
   * never retry TOKEN_REVOKED/INVALID_TOKEN, and normalize API errors cleanly.
   */
  instance.interceptors.response.use(
    (response) => response.data,
    async (error) => {
      const originalRequest = error?.config;
      const responseStatus = error?.response?.status;
      const errorCode = error?.response?.data?.error || null;
      const currentUser = getAuth?.()?.currentUser;

      const shouldRetryExpiredToken =
        responseStatus === 401 &&
        errorCode === 'TOKEN_EXPIRED' &&
        !NON_RETRYABLE_AUTH_ERROR_CODES.has(errorCode) &&
        Boolean(originalRequest) &&
        !originalRequest._retryAfterRefresh &&
        Boolean(currentUser);

      if (shouldRetryExpiredToken) {
        originalRequest._retryAfterRefresh = true;
        try {
          const freshToken = await refreshFirebaseTokenOnce(currentUser);
          if (!freshToken) {
            const missingErr = new Error('Unable to refresh expired authentication token.');
            missingErr.code = 'TOKEN_REFRESH_FAILED';
            missingErr.status = 401;
            missingErr.isAuthTokenError = true;
            return Promise.reject(normalizeApiError(missingErr));
          }
          setAuthorizationHeader(originalRequest, freshToken);
          return instance(originalRequest);
        } catch (refreshError) {
          const tokenRefreshErr = new Error(
            refreshError?.message || 'Authentication session expired. Please sign in again.'
          );
          tokenRefreshErr.code = refreshError?.code || 'TOKEN_REFRESH_FAILED';
          tokenRefreshErr.status = 401;
          tokenRefreshErr.isAuthTokenError = true;
          tokenRefreshErr.isNetworkError =
            refreshError?.code === 'auth/network-request-failed' ||
            String(refreshError?.message || '').toLowerCase().includes('network');
          return Promise.reject(normalizeApiError(tokenRefreshErr));
        }
      }

      return Promise.reject(normalizeApiError(error));
    }
  );

  return instance;
};

/**
 * Pre-configured Axios instance for application-wide API communication
 */
const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 60000,
  headers: {
    'Content-Type': 'application/json',
  },
});

configureApiInterceptors(api, () => auth);

/**
 * Authentication and User Services
 */
export const authService = {
  getMe: () => api.get('/auth/me'),
};

/**
 * Resume and Onboarding Services
 */
export const resumeService = {
  /**
   * Upload resume file (PDF or DOCX) to backend via multipart/form-data.
   * Backend streams to Cloudinary and persists metadata in MongoDB.
   *
   * @param {File} file - Browser File object
   * @param {Function} [onUploadProgress] - Callback for upload percentage (0 - 100)
   * @returns {Promise<any>}
   */
  uploadResume: (file, onUploadProgress) => {
    jobService.clearRecommendationCache?.();
    const formData = new FormData();
    formData.append('file', file);

    return api.post('/resumes/upload', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      onUploadProgress: (progressEvent) => {
        if (onUploadProgress && progressEvent.total) {
          const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onUploadProgress(percent);
        }
      },
    });
  },
  extractResume: () => {
    jobService.clearRecommendationCache?.();
    return api.post('/resumes/extract', {}, { timeout: 60000 });
  },
  saveResumeMetadata: (data) => api.post('/resumes', data),
  getMyResume: () => api.get('/resumes/me'),
};

/**
 * Candidate Profile Services
 */
export const profileService = {
  getMyProfile: () => api.get('/profile/me'),
  updateProfile: (profileData) => {
    jobService.clearRecommendationCache?.();
    return api.put('/profile/me', profileData);
  },
};

const RECOMMENDATIONS_CACHE_TTL_MS = 60000;
const SAVED_IDS_CACHE_TTL_MS = 10000;
const TRACKED_IDS_CACHE_TTL_MS = 10000;

const getCurrentAuthUid = () => auth?.currentUser?.uid || null;

/**
 * Isolated per-UID TTL and in-flight request cache.
 * Prevents stale responses or cached entries from surviving logout or account switching.
 */
const createUserScopedCache = ({ ttlMs, getActiveUid = getCurrentAuthUid }) => {
  let generation = 0;
  let cachedValue = null;
  let cachedTime = 0;
  let cachedUid = null;
  let inFlightEntry = null;

  const clear = () => {
    generation += 1;
    cachedValue = null;
    cachedTime = 0;
    cachedUid = null;
    inFlightEntry = null;
  };

  const getOrFetch = (
    fetcher,
    { bypassCache = false, trackInFlight = true, reuseInFlightOnBypass = false } = {}
  ) => {
    const activeUid = getActiveUid();

    if (cachedValue !== null && cachedUid !== activeUid) {
      cachedValue = null;
      cachedTime = 0;
      cachedUid = null;
    }

    if (inFlightEntry && inFlightEntry.ownerUid !== activeUid) {
      inFlightEntry = null;
    }

    const now = Date.now();
    if (!bypassCache && cachedValue !== null && cachedUid === activeUid && now - cachedTime < ttlMs) {
      return Promise.resolve(cachedValue);
    }

    if ((!bypassCache || reuseInFlightOnBypass) && inFlightEntry && inFlightEntry.ownerUid === activeUid) {
      return inFlightEntry.promise;
    }

    const requestGeneration = generation;
    const requestUid = activeUid;

    const promise = Promise.resolve()
      .then(() => fetcher())
      .then((res) => {
        if (requestGeneration === generation && getActiveUid() === requestUid) {
          cachedValue = res;
          cachedTime = Date.now();
          cachedUid = requestUid;
        }
        return res;
      })
      .finally(() => {
        if (inFlightEntry?.promise === promise) {
          inFlightEntry = null;
        }
      });

    if (trackInFlight) {
      inFlightEntry = {
        promise,
        ownerUid: requestUid,
      };
    }

    return promise;
  };

  return { clear, getOrFetch };
};

const recommendationsCache = createUserScopedCache({ ttlMs: RECOMMENDATIONS_CACHE_TTL_MS });
const savedJobIdsCache = createUserScopedCache({ ttlMs: SAVED_IDS_CACHE_TTL_MS });
const trackedJobIdsCache = createUserScopedCache({ ttlMs: TRACKED_IDS_CACHE_TTL_MS });

/**
 * Job Search & Integration Services
 */
export const jobService = {
  /**
   * Search jobs with optional keyword, location, platform, page, and limit
   * @param {Object} [params] - Query parameters { q, location, platform, page, limit }
   * @returns {Promise<any>}
   */
  getJobs: (params = {}) => api.get('/jobs', { params }),

  /**
   * Retrieve a single job listing by ID
   * @param {string} id - MongoDB document ID
   * @returns {Promise<any>}
   */
  getJobById: (id) => api.get(`/jobs/${id}`),

  /**
   * Trigger public job board synchronization
   * @returns {Promise<any>}
   */
  syncJobs: () => api.post('/jobs/sync'),

  /**
   * Clears recommendation in-flight promise and memory cache (e.g. after profile/resume updates)
   */
  clearRecommendationCache: () => {
    recommendationsCache.clear();
  },

  /**
   * Retrieve ML-recommended jobs based on current user's profile and resume.
   * Deduplicates concurrent in-flight requests and provides user-isolated short-lived memory caching.
   * @param {Object} [params] - Query parameters { topK, locationPreference, minScore }
   * @param {Object} [config] - Axios request configuration (e.g. signal for AbortController, forceRefresh)
   * @returns {Promise<any>}
   */
  getRecommendedJobs: (params = {}, config = {}) => {
    const isForce = Boolean(config?.forceRefresh || params?.refresh);
    const { forceRefresh, ...axiosConfig } = config;
    return recommendationsCache.getOrFetch(
      () => api.get('/jobs/recommended', { params, ...axiosConfig }),
      {
        bypassCache: isForce,
        trackInFlight: !isForce,
        reuseInFlightOnBypass: false,
      }
    );
  },
};

/**
 * Saved Jobs Services
 */
export const savedJobService = {
  /**
   * List all saved jobs for current authenticated user
   * @returns {Promise<any>}
   */
  getSavedJobs: () => api.get('/saved-jobs'),

  clearSavedJobIdsCache: () => {
    savedJobIdsCache.clear();
  },

  /**
   * Retrieve array of saved job IDs for fast O(1) membership check.
   * Deduplicates concurrent in-flight calls and caches briefly per user to prevent duplicate initial requests.
   * @param {boolean} [force=false]
   * @returns {Promise<any>}
   */
  getSavedJobIds: (force = false) =>
    savedJobIdsCache.getOrFetch(() => api.get('/saved-jobs/ids'), {
      bypassCache: Boolean(force),
      trackInFlight: true,
      reuseInFlightOnBypass: true,
    }),

  /**
   * Save / bookmark a job
   * @param {string} jobId - MongoDB Job ID
   * @param {string} [notes='']
   * @returns {Promise<any>}
   */
  saveJob: (jobId, notes = '') => {
    savedJobIdsCache.clear();
    return api.post('/saved-jobs', { jobId, notes });
  },

  /**
   * Remove a job from saved listings
   * @param {string} jobId - MongoDB Job ID
   * @returns {Promise<any>}
   */
  unsaveJob: (jobId) => {
    savedJobIdsCache.clear();
    return api.delete(`/saved-jobs/${jobId}`);
  },

  /**
   * Check whether a specific job is saved
   * @param {string} jobId - MongoDB Job ID
   * @returns {Promise<any>}
   */
  checkJobSaved: (jobId) => api.get(`/saved-jobs/check/${jobId}`),
};

/**
 * Application Tracking Services
 */
export const applicationService = {
  /**
   * Retrieve all tracked applications with optional filter params
   * @param {Object} [params] - { status, search }
   * @returns {Promise<any>}
   */
  getApplications: (params = {}) => api.get('/applications', { params }),

  /**
   * Retrieve application summary statistics (total, applied, interview, rejected, offer)
   * @returns {Promise<any>}
   */
  getApplicationStats: () => api.get('/applications/stats'),

  clearTrackedJobIdsCache: () => {
    trackedJobIdsCache.clear();
  },

  /**
   * Retrieve array of job IDs currently tracked by user for fast O(1) membership checks.
   * Deduplicates concurrent in-flight calls and caches briefly per user to prevent duplicate initial requests.
   * @param {boolean} [force=false]
   * @returns {Promise<any>}
   */
  getTrackedJobIds: (force = false) =>
    trackedJobIdsCache.getOrFetch(() => api.get('/applications/ids'), {
      bypassCache: Boolean(force),
      trackInFlight: true,
      reuseInFlightOnBypass: true,
    }),

  /**
   * Retrieve single application by ID
   * @param {string} id - Application MongoDB ID
   * @returns {Promise<any>}
   */
  getApplicationById: (id) => api.get(`/applications/${id}`),

  /**
   * Create / track a new job application
   * @param {Object} data - { jobId, company, jobTitle, applicationUrl, status, appliedAt, notes }
   * @returns {Promise<any>}
   */
  createApplication: (data) => {
    trackedJobIdsCache.clear();
    return api.post('/applications', data);
  },

  /**
   * Update application status, notes, or details
   * @param {string} id - Application MongoDB ID
   * @param {Object} data - { status, notes, company, jobTitle, applicationUrl, appliedAt }
   * @returns {Promise<any>}
   */
  updateApplication: (id, data) => {
    trackedJobIdsCache.clear();
    return api.patch(`/applications/${id}`, data);
  },

  /**
   * Delete tracked application
   * @param {string} id - Application MongoDB ID
   * @returns {Promise<any>}
   */
  deleteApplication: (id) => {
    trackedJobIdsCache.clear();
    return api.delete(`/applications/${id}`);
  },
};

/**
 * Invalidate all user-specific client API caches on logout or account switch.
 */
export const clearUserCaches = () => {
  jobService.clearRecommendationCache();
  savedJobService.clearSavedJobIdsCache();
  applicationService.clearTrackedJobIdsCache();
};

/**
 * System and Health Services
 */
export const healthService = {
  check: () => api.get('/health'),
};

export { resolveApiBaseUrl };
export default api;


