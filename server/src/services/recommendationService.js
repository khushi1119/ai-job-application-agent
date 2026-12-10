import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import Profile from '../models/Profile.js';
import Resume from '../models/Resume.js';
import Job from '../models/Job.js';
import { logger } from '../utils/logger.js';
import {
  isIndiaOrEligibleRemote,
  getSeniorityTier,
  getSeniorityLabel,
  SENIORITY_TIERS,
} from '../utils/jobMatchingFilters.js';
import {
  classifyJobDomain,
  detectCandidateDomain,
  isCandidateStudentOrFresher,
} from '../utils/careerDomainClassifier.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(__dirname, '../../..');

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_KILL_GRACE_MS = 1000;
const DEFAULT_TOP_K = 20;
const MAX_TOP_K = 50;
export const DEFAULT_MIN_SCORE = 0.05;

export const sanitizeForServerLog = (text = '') =>
  String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"`,;)]+/gi, '[REDACTED_URI]')
    .replace(/\/\/[^:@/\s]+:[^@/\s]+@/g, '//***:***@')
    .replace(
      /([?&](?:token|api_key|apikey|access_token|refresh_token|password|passwd|secret|client_secret|signature)=)([^&#\s'"`)]+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|MONGODB_URI|AUTH_KEY)|(?:api_key|access_token|refresh_token|client_secret|password|passwd|secret))\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;)'"]+)/gi,
      '$1[REDACTED]'
    )
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(
      /(["'])[A-Za-z]:\\[^"'\r\n]+?\1/g,
      (_, quote) => `${quote}[REDACTED_PATH]${quote}`
    )
    .replace(
      /\b[A-Za-z]:\\(?:[^\s\\/:*?"<>|\r\n]+(?: [^\s\\/:*?"<>|\r\n]+){0,2}\\)*[^\s\\/:*?"<>|\r\n'"`),;]*/g,
      '[REDACTED_PATH]'
    )
    .replace(
      /(^|[\s"'(=`])(\/(?:opt|usr|home|Users|var|etc|tmp|srv|app|root|mnt|bin|sbin|lib|private)(?:\/[^\s'"`),;]*)?|\/(?:[^\s/'":`),;]+\/)+[^\s/'":`),;]+)/g,
      '$1[REDACTED_PATH]'
    )
    .slice(0, 2000);

const createMissingAssetError = (message, code) => {
  const error = new Error(message);
  error.statusCode = 500;
  error.code = code;
  return error;
};

const hasPathSeparator = (value) =>
  value.includes('/') || value.includes('\\') || value.startsWith('.');

const isCommandOnPath = (command, pathEnv, platform, existsFn) => {
  if (!command || !pathEnv) return false;
  const dirs = String(pathEnv).split(path.delimiter).filter(Boolean);
  const extensions =
    platform === 'win32'
      ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command.endsWith(ext) ? command : `${command}${ext}`);
      if (existsFn(candidate)) {
        return true;
      }
    }
  }
  return false;
};

const validateConfiguredPython = (configuredPath, options = {}) => {
  const platform = options.platform || process.platform;
  const existsFn = options.existsSync || fs.existsSync;
  const pathEnv = options.env?.PATH ?? process.env.PATH ?? '';
  const trimmed = String(configuredPath).trim();

  if (!trimmed) {
    return null;
  }

  if (path.isAbsolute(trimmed) || hasPathSeparator(trimmed)) {
    const resolved = path.resolve(trimmed);
    if (!existsFn(resolved)) {
      logger.error('Configured Python executable path was not found.');
      throw createMissingAssetError(
        'Configured Python executable is missing or inaccessible.',
        'ML_PYTHON_NOT_FOUND'
      );
    }
    return resolved;
  }

  if (!isCommandOnPath(trimmed, pathEnv, platform, existsFn)) {
    logger.error('Configured Python command was not found on PATH.');
    throw createMissingAssetError(
      'Configured Python executable is missing or inaccessible.',
      'ML_PYTHON_NOT_FOUND'
    );
  }

  return trimmed;
};

/**
 * Calculates domain affinity level between candidate's detected domain and a job listing.
 * 0: Direct match (or unconstrained candidate)
 * 1: Related adjacent domain
 * 2: Unaligned domain
 */
export const getDomainAffinity = (candDomain, jDomain) => {
  if (!candDomain || candDomain === 'all') return 0;
  if (jDomain === candDomain) return 0;
  // Related adjacent domains
  if (candDomain === 'tech' && jDomain === 'data') return 1;
  if (candDomain === 'data' && jDomain === 'tech') return 1;
  if (candDomain === 'business' && (jDomain === 'finance' || jDomain === 'marketing_hr')) return 1;
  if (candDomain === 'finance' && jDomain === 'business') return 1;
  return 2;
};

/**
 * Resolves the Python interpreter deterministically from PYTHON_PATH, __dirname-anchored
 * virtualenvs (repo root and backend root), legacy cwd virtualenvs, or system Python on PATH.
 * Throws a sanitized internal error if a configured or required Python executable is missing.
 */
export const resolvePythonExecutable = (options = {}) => {
  const envVars = options.env || process.env;
  const existsFn = options.existsSync || fs.existsSync;
  const platform = options.platform || process.platform;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const serverRoot = options.serverRoot || SERVER_ROOT;
  const cwd = options.cwd ?? process.cwd();

  if (envVars.PYTHON_PATH !== undefined && String(envVars.PYTHON_PATH).trim() !== '') {
    return validateConfiguredPython(envVars.PYTHON_PATH, {
      platform,
      existsSync: existsFn,
      env: envVars,
    });
  }

  const venvBinaryName = platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  const candidatePaths = Array.from(
    new Set([
      path.resolve(repoRoot, 'ml/.venv', venvBinaryName),
      path.resolve(repoRoot, '.venv', venvBinaryName),
      path.resolve(serverRoot, 'ml/.venv', venvBinaryName),
      path.resolve(serverRoot, '.venv', venvBinaryName),
      ...(cwd
        ? [
          path.resolve(cwd, '../ml/.venv', venvBinaryName),
          path.resolve(cwd, 'ml/.venv', venvBinaryName),
          path.resolve(cwd, '.venv', venvBinaryName),
        ]
        : []),
    ])
  );

  for (const candidate of candidatePaths) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }

  // Fallback to system Python if available on PATH
  const fallbackCmd = platform === 'win32' ? 'python' : 'python3';
  const pathEnv = envVars.PATH ?? '';
  if (isCommandOnPath(fallbackCmd, pathEnv, platform, existsFn)) {
    return fallbackCmd;
  }

  logger.error('No Python virtualenv or system Python executable was found.');
  throw createMissingAssetError(
    'Python runtime for ML recommendations is missing or unavailable.',
    'ML_PYTHON_NOT_FOUND'
  );
};

/**
 * Resolves ml/recommender.py deterministically from RECOMMENDER_SCRIPT_PATH or
 * __dirname-anchored repo-root / backend-root paths (never returning a nonexistent path).
 */
export const resolveRecommenderScript = (options = {}) => {
  const envVars = options.env || process.env;
  const existsFn = options.existsSync || fs.existsSync;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const serverRoot = options.serverRoot || SERVER_ROOT;
  const cwd = options.cwd ?? process.cwd();

  if (
    envVars.RECOMMENDER_SCRIPT_PATH !== undefined &&
    String(envVars.RECOMMENDER_SCRIPT_PATH).trim() !== ''
  ) {
    const resolvedConfigured = path.resolve(String(envVars.RECOMMENDER_SCRIPT_PATH).trim());
    if (!existsFn(resolvedConfigured)) {
      logger.error('Configured RECOMMENDER_SCRIPT_PATH file was not found.');
      throw createMissingAssetError(
        'ML recommender script is missing or inaccessible.',
        'ML_SCRIPT_NOT_FOUND'
      );
    }
    return resolvedConfigured;
  }

  const candidatePaths = Array.from(
    new Set([
      path.resolve(repoRoot, 'ml/recommender.py'),
      path.resolve(serverRoot, 'ml/recommender.py'),
      ...(cwd
        ? [
          path.resolve(cwd, '../ml/recommender.py'),
          path.resolve(cwd, 'ml/recommender.py'),
        ]
        : []),
    ])
  );

  for (const candidate of candidatePaths) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }

  logger.error('ML recommender script could not be located in repository or server paths.');
  throw createMissingAssetError(
    'ML recommender script is missing or inaccessible.',
    'ML_SCRIPT_NOT_FOUND'
  );
};

/**
 * In-flight recommendation requests map keyed strictly by authenticated userId.
 * Prevents concurrent duplicate requests for the same candidate from spawning multiple Python processes.
 * Automatically cleared in finally block upon completion or failure.
 */
const inFlightRequests = new Map();

/**
 * Returns current count of active in-flight recommendation processes (used in tests & diagnostics).
 */
export const getInFlightRequestCount = () => inFlightRequests.size;

/**
 * 5-minute in-memory active job catalog cache configuration
 */
export const ACTIVE_JOBS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const RECOMMENDATION_JOBS_PROJECTION =
  '_id title company location description requirements salaryRange sourceUrl platform lastVerifiedAt';

let cachedActiveJobs = null;
let cachedActiveJobsTimestamp = 0;
let inFlightActiveJobsPromise = null;

/**
 * Returns diagnostic metadata about the active jobs catalog cache.
 */
export const getActiveJobsCatalogStatus = () => {
  const now = Date.now();
  const hasCache = Array.isArray(cachedActiveJobs);
  return {
    isCached: hasCache,
    count: hasCache ? cachedActiveJobs.length : 0,
    timestamp: cachedActiveJobsTimestamp,
    isStale: hasCache ? now - cachedActiveJobsTimestamp >= ACTIVE_JOBS_CACHE_TTL_MS : true,
    isRefreshing: Boolean(inFlightActiveJobsPromise),
  };
};

/**
 * Refreshes the active jobs catalog from MongoDB with field projection.
 * - Coalesces parallel calls into a single shared in-flight promise.
 * - Preserves the last known-good catalog if the database call fails.
 *
 * @returns {Promise<Array>}
 */
export const refreshActiveJobsCatalog = async () => {
  if (inFlightActiveJobsPromise) {
    return inFlightActiveJobsPromise;
  }

  inFlightActiveJobsPromise = (async () => {
    try {
      const jobs = await Job.find({ status: { $ne: 'archived' }, isClosed: { $ne: true } })
        .select(RECOMMENDATION_JOBS_PROJECTION)
        .lean();

      if (Array.isArray(jobs)) {
        cachedActiveJobs = jobs;
        cachedActiveJobsTimestamp = Date.now();
        logger.info(`Active jobs catalog refreshed in memory (${jobs.length} jobs)`);
      }
      return cachedActiveJobs;
    } catch (err) {
      logger.warn(`Failed to refresh active jobs catalog: ${err.message}`);
      // Safety guarantee: preserve last known-good catalog on refresh failure
      if (Array.isArray(cachedActiveJobs)) {
        return cachedActiveJobs;
      }
      throw err;
    } finally {
      inFlightActiveJobsPromise = null;
    }
  })();

  return inFlightActiveJobsPromise;
};

/**
 * Pre-warms the active jobs catalog in memory asynchronously.
 * Fails safely without throwing unhandled exceptions.
 */
export const prewarmActiveJobsCatalog = async () => {
  try {
    return await refreshActiveJobsCatalog();
  } catch (err) {
    logger.debug('Active jobs catalog pre-warm notice:', err.message);
    return cachedActiveJobs || [];
  }
};

/**
 * Invalidates or resets the active jobs catalog cache.
 *
 * @param {Object} [options]
 * @param {boolean} [options.reset=false] - If true, immediately purges cached data to null (for test resets)
 * @param {boolean} [options.refreshInBackground=false] - If true, triggers immediate background refresh
 */
export const invalidateActiveJobsCache = (options = {}) => {
  if (options.reset || Object.keys(options).length === 0) {
    cachedActiveJobs = null;
    cachedActiveJobsTimestamp = 0;
    inFlightActiveJobsPromise = null;
    return;
  }

  // Mark existing catalog stale so it serves last-known-good while triggering fresh revalidation
  cachedActiveJobsTimestamp = 0;
  if (options.refreshInBackground) {
    refreshActiveJobsCatalog().catch((err) => {
      logger.debug('Post-sync catalog revalidation notice:', err.message);
    });
  }
};

/**
 * Returns current cached active jobs if within TTL, else null.
 */
export const getCachedActiveJobs = () => {
  const now = Date.now();
  if (cachedActiveJobs && now - cachedActiveJobsTimestamp < ACTIVE_JOBS_CACHE_TTL_MS) {
    return cachedActiveJobs;
  }
  return null;
};

/**
 * Fetches active unarchived and unclosed job listings using Stale-While-Revalidate:
 * 1. If fresh cache exists, serves immediately from memory.
 * 2. If cached data exists but is expired/stale, serves the last known-good catalog
 *    immediately without blocking, while triggering a non-blocking background refresh.
 * 3. If cold (no data in memory yet), awaits the shared in-flight catalog retrieval.
 *
 * @param {Object} [options] - { forceRefresh: boolean }
 * @returns {Promise<Array>}
 */
export const fetchActiveJobsCatalog = async (options = {}) => {
  const now = Date.now();
  const hasCache = Array.isArray(cachedActiveJobs);
  const isFresh = hasCache && now - cachedActiveJobsTimestamp < ACTIVE_JOBS_CACHE_TTL_MS;

  if (options.forceRefresh) {
    return refreshActiveJobsCatalog();
  }

  // 1. Fresh cache hit: serve immediately
  if (isFresh) {
    return cachedActiveJobs;
  }

  // 2. Stale-While-Revalidate: serve stale data immediately while refreshing in background
  if (hasCache) {
    refreshActiveJobsCatalog().catch((err) => {
      logger.debug('Background catalog revalidation notice:', err.message);
    });
    return cachedActiveJobs;
  }

  // 3. Cold cache: await shared retrieval promise
  return refreshActiveJobsCatalog();
};

let isPrewarmed = false;

/**
 * Registers an error listener on child.stdin before writing, skips writes once
 * stdin/child has closed, and handles both early-exit EPIPE and lingering broken pipes safely.
 */
const createChildStdinWriter = ({
  child,
  payloadString,
  isChildActive,
  onSyncError,
  onAsyncLingeringError,
  logContext = 'Python ML stdin',
}) => {
  let stdinClosed = false;
  let stdinLingeringTimer = null;

  const clearStdinTimer = () => {
    if (stdinLingeringTimer) {
      clearTimeout(stdinLingeringTimer);
      stdinLingeringTimer = null;
    }
  };

  const canWrite = () =>
    Boolean(child?.stdin) &&
    !stdinClosed &&
    !child.stdin.destroyed &&
    !child.stdin.writableEnded &&
    isChildActive();

  if (child?.stdin && typeof child.stdin.on === 'function') {
    child.stdin.on('error', (stdinErr) => {
      stdinClosed = true;
      logger.debug(
        `${logContext} stream error (${stdinErr?.code || 'ERR'}): ${sanitizeForServerLog(stdinErr?.message)}`
      );

      // Let normal early-exit 'close' settle first so stdout errors (e.g. ML_MISSING_DEPENDENCY)
      // are preserved; only force-terminate if the child lingers open after stdin failed.
      if (isChildActive() && !stdinLingeringTimer) {
        stdinLingeringTimer = setTimeout(() => {
          stdinLingeringTimer = null;
          if (isChildActive()) {
            onAsyncLingeringError?.(stdinErr);
          }
        }, 50);
      }
    });
  }

  const writeAndEnd = () => {
    if (!canWrite()) {
      return;
    }

    try {
      const serialized =
        typeof payloadString === 'function' ? payloadString() : payloadString;
      if (!canWrite()) {
        return;
      }
      child.stdin.end(serialized, 'utf8');
    } catch (writeErr) {
      stdinClosed = true;
      clearStdinTimer();
      onSyncError(writeErr);
    }
  };

  return {
    clearStdinTimer,
    writeAndEnd,
  };
};

/**
 * Pre-warms the Python environment and scikit-learn in the background on server boot.
 * Non-blocking, fails gracefully, does not delay HTTP server startup.
 */
export const prewarmPythonRecommender = (options = {}) => {
  if (isPrewarmed && !options.force) return Promise.resolve();

  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  return new Promise((resolve) => {
    let pythonPath;
    let scriptPath;
    try {
      pythonPath = options.pythonPath
        ? validateConfiguredPython(options.pythonPath)
        : resolvePythonExecutable();
      scriptPath = path.resolve(options.scriptPath || resolveRecommenderScript());
    } catch (err) {
      logger.debug('ML recommender pre-warm skipped (assets unavailable):', sanitizeForServerLog(err.message));
      return resolve();
    }

    const child = spawnFn(pythonPath, [scriptPath], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: path.dirname(scriptPath),
    });

    let prewarmSettled = false;
    let prewarmExited = false;
    let prewarmTerminationStarted = false;
    let prewarmForceKillTimer = null;
    let prewarmTimer = null;

    const isPrewarmAlive = () =>
      !prewarmExited && child.exitCode === null && child.signalCode === null;

    const clearForceKillTimer = () => {
      if (prewarmForceKillTimer) {
        clearTimeout(prewarmForceKillTimer);
        prewarmForceKillTimer = null;
      }
    };
    const clearPrewarmWaitTimers = () => {
      if (prewarmTimer) {
        clearTimeout(prewarmTimer);
        prewarmTimer = null;
      }
      stdinWriter.clearStdinTimer();
    };

    const terminatePrewarmChild = () => {
      if (prewarmTerminationStarted || !isPrewarmAlive()) {
        return;
      }
      prewarmTerminationStarted = true;

      try {
        child.kill('SIGTERM');
      } catch (_) { }

      if (!isPrewarmAlive()) {
        return;
      }

      prewarmForceKillTimer = setTimeout(() => {
        prewarmForceKillTimer = null;
        if (!isPrewarmAlive()) {
          return;
        }
        try {
          child.kill('SIGKILL');
        } catch (_) { }
      }, killGraceMs);

      if (typeof prewarmForceKillTimer.unref === 'function') {
        prewarmForceKillTimer.unref();
      }
    };

    const resolvePrewarm = () => {
      if (prewarmSettled) return;
      prewarmSettled = true;
      clearPrewarmWaitTimers();
      resolve();
    };

    const stdinWriter = createChildStdinWriter({
      child,
      payloadString: () =>
        JSON.stringify({
          candidate: { skills: ['software', 'react', 'node'] },
          jobs: [{ id: 'prewarm', title: 'Developer', description: 'React and Node developer' }],
          options: { topK: 1, minScore: 0.1 },
        }),
      isChildActive: () => !prewarmSettled && isPrewarmAlive(),
      onSyncError: (err) => {
        terminatePrewarmChild();
        logger.debug('ML recommender pre-warm notice (non-fatal):', sanitizeForServerLog(err?.message));
        resolvePrewarm();
      },
      onAsyncLingeringError: (err) => {
        terminatePrewarmChild();
        logger.debug('ML recommender pre-warm stdin closed early:', sanitizeForServerLog(err?.message));
        resolvePrewarm();
      },
      logContext: 'ML pre-warm stdin',
    });

    const onPrewarmExit = () => {
      prewarmExited = true;
      clearForceKillTimer();
      clearPrewarmWaitTimers();
    };

    if (typeof child.once === 'function') {
      child.once('exit', onPrewarmExit);
    }

    prewarmTimer = setTimeout(() => {
      if (!isPrewarmAlive()) return;
      terminatePrewarmChild();
      resolvePrewarm();
    }, options.timeoutMs || 15000);
    if (typeof prewarmTimer.unref === 'function') {
      prewarmTimer.unref();
    }

    child.on('error', (err) => {
      onPrewarmExit();
      logger.debug('ML recommender pre-warm notice (non-fatal):', sanitizeForServerLog(err.message));
      resolvePrewarm();
    });

    child.on('close', (code) => {
      onPrewarmExit();
      if (prewarmSettled) return;
      if (code === 0) {
        isPrewarmed = true;
        logger.info('ML Python recommender environment pre-warmed successfully.');
      } else {
        logger.debug(`ML recommender pre-warm exited with code ${code}`);
      }
      resolvePrewarm();
    });

    stdinWriter.writeAndEnd();
  });
};

/**
 * Spawns the Python ML recommender process with piped stdin/stdout and enforces a timeout.
 * Uses an argument array with NO shell to prevent command injection.
 * Supports cancellation via optional AbortSignal.
 *
 * @param {Object} payload - { candidate, jobs, options }
 * @param {Object} [options] - { timeoutMs, pythonPath, scriptPath, signal }
 * @returns {Promise<Object>} Parsed output from Python script
 */
export const invokePythonRecommender = (payload, options = {}) => {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const signal = options.signal;

  if (signal?.aborted) {
    const abortError = new Error('ML recommendation aborted');
    abortError.name = 'AbortError';
    abortError.statusCode = 499;
    return Promise.reject(abortError);
  }

  let pythonPath;
  let scriptPath;
  try {
    pythonPath = options.pythonPath
      ? validateConfiguredPython(options.pythonPath)
      : resolvePythonExecutable();
    if (options.scriptPath) {
      const explicitScript = path.resolve(String(options.scriptPath).trim());
      if (!fs.existsSync(explicitScript)) {
        logger.error('Explicit ML recommender script path was not found.');
        throw createMissingAssetError(
          'ML recommender script is missing or inaccessible.',
          'ML_SCRIPT_NOT_FOUND'
        );
      }
      scriptPath = explicitScript;
    } else {
      scriptPath = path.resolve(resolveRecommenderScript());
    }
  } catch (assetError) {
    return Promise.reject(assetError);
  }

  return new Promise((resolve, reject) => {
    let stdoutData = '';
    let stderrData = '';
    let isSettled = false;
    let hasExited = false;
    let terminationStarted = false;
    let forceKillTimer = null;
    let timer = null;

    // Spawn Python subprocess with no shell and explicit cwd
    const child = spawnFn(pythonPath, [scriptPath], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: path.dirname(scriptPath),
    });

    const isChildAlive = () =>
      !hasExited && child.exitCode === null && child.signalCode === null;

    const clearForceKillTimer = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const terminateChildSafely = () => {
      if (terminationStarted || !isChildAlive()) {
        return;
      }
      terminationStarted = true;

      try {
        child.kill('SIGTERM');
      } catch (_) { }

      if (!isChildAlive()) {
        return;
      }

      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        if (!isChildAlive()) {
          return;
        }
        try {
          child.kill('SIGKILL');
        } catch (_) { }
      }, killGraceMs);

      if (typeof forceKillTimer.unref === 'function') {
        forceKillTimer.unref();
      }
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      stdinWriter.clearStdinTimer();
      if (signal) {
        signal.removeEventListener('abort', onSignalAbort);
      }
    };

    const settleReject = (err) => {
      if (isSettled) return;
      isSettled = true;
      cleanup();
      reject(err);
    };

    const settleResolve = (val) => {
      if (isSettled) return;
      isSettled = true;
      cleanup();
      resolve(val);
    };

    const failStdinCommunication = (writeErr, messagePrefix = 'Failed to write payload to Python ML stdin:') => {
      terminateChildSafely();
      logger.error(messagePrefix, sanitizeForServerLog(writeErr?.message));
      const writeError = new Error('Failed to communicate with ML recommendation engine');
      writeError.statusCode = 500;
      writeError.code = 'ML_EXECUTION_FAILED';
      settleReject(writeError);
    };

    // Register stdin 'error' handler before attaching close/writing so async EPIPE cannot crash Node
    const stdinWriter = createChildStdinWriter({
      child,
      payloadString: () => JSON.stringify(payload),
      isChildActive: () => !isSettled && isChildAlive(),
      onSyncError: (writeErr) => failStdinCommunication(writeErr),
      onAsyncLingeringError: (stdinErr) =>
        failStdinCommunication(stdinErr, 'Python ML stdin closed unexpectedly:'),
      logContext: 'Python ML stdin',
    });

    const onChildExit = () => {
      hasExited = true;
      clearForceKillTimer();
      stdinWriter.clearStdinTimer();
    };

    if (typeof child.once === 'function') {
      child.once('exit', onChildExit);
    }

    const onSignalAbort = () => {
      if (!isSettled) {
        terminateChildSafely();
        const abortError = new Error('ML recommendation aborted');
        abortError.name = 'AbortError';
        abortError.statusCode = 499;
        settleReject(abortError);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (!isSettled) {
        terminateChildSafely();
        const timeoutError = new Error(`ML recommender timed out after ${timeoutMs}ms`);
        timeoutError.statusCode = 504;
        timeoutError.code = 'ML_TIMEOUT';
        settleReject(timeoutError);
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdoutData += chunk.toString('utf8');
    });

    child.stderr?.on('data', (chunk) => {
      stderrData += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      onChildExit();
      logger.error('Failed to spawn Python ML process:', sanitizeForServerLog(err.message));
      const spawnError = new Error('Failed to start ML recommendation engine');
      spawnError.statusCode = 500;
      spawnError.code = 'ML_SPAWN_FAILED';
      settleReject(spawnError);
    });

    child.on('close', (code) => {
      onChildExit();
      if (isSettled) return;

      if (stderrData.trim()) {
        logger.debug(`ML Recommender stderr: ${sanitizeForServerLog(stderrData.trim())}`);
      }

      if (code !== 0) {
        let structuredError = null;
        const trimmedStdout = stdoutData.trim();
        if (trimmedStdout) {
          try {
            const parsedErr = JSON.parse(trimmedStdout);
            if (parsedErr && parsedErr.success === false && typeof parsedErr.error === 'string') {
              structuredError = parsedErr;
            }
          } catch (_) { }
        }

        if (structuredError && isStructuredMissingDependency(structuredError.error)) {
          logger.error(
            `Python ML dependency missing (exit code ${code}): ${sanitizeForServerLog(stderrData.trim() || structuredError.error)}`
          );
          const depError = new Error('Python ML dependency is missing in runtime environment');
          depError.statusCode = 500;
          depError.code = 'ML_MISSING_DEPENDENCY';
          return settleReject(depError);
        }

        if (structuredError) {
          logger.error(
            `Python ML recommender reported error (exit code ${code}): ${sanitizeForServerLog(structuredError.error)}`
          );
          const processingError = new Error('ML recommendation engine failed to process input');
          processingError.statusCode = 500;
          processingError.code = 'ML_PROCESSING_ERROR';
          return settleReject(processingError);
        }

        logger.error(
          `Python ML recommender exited with code ${code}: ${sanitizeForServerLog(stderrData.trim() || 'No stderr output')}`
        );
        const exitError = new Error('ML recommendation engine failed to complete');
        exitError.statusCode = 500;
        exitError.code = 'ML_EXECUTION_FAILED';
        return settleReject(exitError);
      }

      try {
        const parsed = JSON.parse(stdoutData.trim());
        if (parsed.success === false) {
          if (isStructuredMissingDependency(parsed.error)) {
            logger.error(`Python ML dependency missing: ${sanitizeForServerLog(parsed.error)}`);
            const depError = new Error('Python ML dependency is missing in runtime environment');
            depError.statusCode = 500;
            depError.code = 'ML_MISSING_DEPENDENCY';
            return settleReject(depError);
          }
          logger.error(`Python ML recommender failed: ${sanitizeForServerLog(parsed.error)}`);
          const mlError = new Error('ML recommendation engine failed to process input');
          mlError.statusCode = 500;
          mlError.code = 'ML_PROCESSING_ERROR';
          return settleReject(mlError);
        }
        return settleResolve(parsed);
      } catch (parseErr) {
        logger.error('Failed to parse Python ML stdout JSON:', sanitizeForServerLog(stdoutData));
        const formatError = new Error('ML recommender returned invalid output format');
        formatError.statusCode = 500;
        formatError.code = 'ML_MALFORMED_OUTPUT';
        return settleReject(formatError);
      }
    });

    // Write JSON payload to Python stdin only while stream and child remain open
    stdinWriter.writeAndEnd();
  });
};

// Exact scikit-learn ENGLISH_STOP_WORDS (318 terms) for TF-IDF parity
export const ENGLISH_STOP_WORDS = new Set([
  'a', 'about', 'above', 'across', 'after', 'afterwards', 'again', 'against', 'all', 'almost',
  'alone', 'along', 'already', 'also', 'although', 'always', 'am', 'among', 'amongst', 'amoungst',
  'amount', 'an', 'and', 'another', 'any', 'anyhow', 'anyone', 'anything', 'anyway', 'anywhere',
  'are', 'around', 'as', 'at', 'back', 'be', 'became', 'because', 'become', 'becomes', 'becoming',
  'been', 'before', 'beforehand', 'behind', 'being', 'below', 'beside', 'besides', 'between',
  'beyond', 'bill', 'both', 'bottom', 'but', 'by', 'call', 'can', 'cannot', 'cant', 'co', 'con',
  'could', 'couldnt', 'cry', 'de', 'describe', 'detail', 'do', 'done', 'down', 'due', 'during',
  'each', 'eg', 'eight', 'either', 'eleven', 'else', 'elsewhere', 'empty', 'enough', 'etc',
  'even', 'ever', 'every', 'everyone', 'everything', 'everywhere', 'except', 'few', 'fifteen',
  'fifty', 'fill', 'find', 'fire', 'first', 'five', 'for', 'former', 'formerly', 'forty', 'found',
  'four', 'from', 'front', 'full', 'further', 'get', 'give', 'go', 'had', 'has', 'hasnt', 'have',
  'he', 'hence', 'her', 'here', 'hereafter', 'hereby', 'herein', 'hereupon', 'hers', 'herself',
  'him', 'himself', 'his', 'how', 'however', 'hundred', 'i', 'ie', 'if', 'in', 'inc', 'indeed',
  'interest', 'into', 'is', 'it', 'its', 'itself', 'keep', 'last', 'latter', 'latterly', 'least',
  'less', 'ltd', 'made', 'many', 'may', 'me', 'meanwhile', 'might', 'mill', 'mine', 'more',
  'moreover', 'most', 'mostly', 'move', 'much', 'must', 'my', 'myself', 'name', 'namely', 'neither',
  'never', 'nevertheless', 'next', 'nine', 'no', 'nobody', 'none', 'noone', 'nor', 'not',
  'nothing', 'now', 'nowhere', 'of', 'off', 'often', 'on', 'once', 'one', 'only', 'onto', 'or',
  'other', 'others', 'otherwise', 'our', 'ours', 'ourselves', 'out', 'over', 'own', 'part', 'per',
  'perhaps', 'please', 'put', 'rather', 're', 'same', 'see', 'seem', 'seemed', 'seeming', 'seems',
  'serious', 'several', 'she', 'should', 'show', 'side', 'since', 'sincere', 'six', 'sixty', 'so',
  'some', 'somehow', 'someone', 'something', 'sometime', 'sometimes', 'somewhere', 'still', 'such',
  'system', 'take', 'ten', 'than', 'that', 'the', 'their', 'them', 'themselves', 'then', 'thence',
  'there', 'thereafter', 'thereby', 'therefore', 'therein', 'thereupon', 'these', 'they', 'thick',
  'thin', 'third', 'this', 'those', 'though', 'three', 'through', 'throughout', 'thru', 'thus',
  'to', 'together', 'too', 'top', 'toward', 'towards', 'twelve', 'twenty', 'two', 'un', 'under',
  'until', 'up', 'upon', 'us', 'very', 'via', 'was', 'we', 'well', 'were', 'what', 'whatever',
  'when', 'whence', 'whenever', 'where', 'whereafter', 'whereas', 'whereby', 'wherein', 'whereupon',
  'wherever', 'whether', 'which', 'while', 'whither', 'who', 'whoever', 'whole', 'whom', 'whose',
  'why', 'will', 'with', 'within', 'without', 'would', 'yet', 'you', 'your', 'yours', 'yourself',
  'yourselves',
]);

const SKILL_ALIASES = [
  [/\b(react\.js|reactjs)\b/gi, 'react'],
  [/\b(node\.js|nodejs)\b/gi, 'node'],
  [/\b(vue\.js|vuejs)\b/gi, 'vue'],
  [/\b(next\.js|nextjs)\b/gi, 'next'],
  [/\b(angular\.js|angularjs)\b/gi, 'angular'],
  [/\b(postgresql)\b/gi, 'postgres'],
  [/\b(k8s)\b/gi, 'kubernetes'],
  [/\b(golang)\b/gi, 'go'],
  [/\b(mongo|mongod)\b/gi, 'mongodb'],
  [/\b(aws|amazon web services)\b/gi, 'aws'],
  [/\b(gcp|google cloud platform)\b/gi, 'gcp'],
];

const COMMON_NON_SKILLS = new Set([
  'team', 'work', 'communication', 'years', 'time', 'lead', 'leadership',
  'management', 'problem', 'solving', 'help', 'good', 'great', 'english',
  'developer', 'engineer', 'software', 'code', 'tech', 'technology',
]);

const TWO_LETTER_ALLOWED_SKILLS = new Set(['ui', 'ux', 'ai', 'ml', 'qa', 'db', 'ci', 'cd']);

const FALLBACK_TRIGGER_CODES = new Set([
  'ML_SPAWN_FAILED',
  'ML_PYTHON_NOT_FOUND',
  'ML_SCRIPT_NOT_FOUND',
  'ML_MISSING_DEPENDENCY',
]);

const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Python 3 compatible round-half-to-even (banker's rounding) for numeric parity.
 */
export const roundHalfToEven = (num, decimals = 0) => {
  if (!Number.isFinite(num)) return 0;
  const factor = decimals > 0 ? 10 ** decimals : 1;
  const scaled = num * factor;
  const floor = Math.floor(scaled);
  const frac = scaled - floor;

  let rounded;
  if (frac > 0.5) {
    rounded = floor + 1;
  } else if (frac < 0.5) {
    rounded = floor;
  } else {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  }

  return decimals > 0 ? rounded / factor : rounded;
};

/**
 * Checks Python structured stdout error string for a confirmed missing dependency (scikit-learn/numpy).
 */
export const isStructuredMissingDependency = (errorMessage) => {
  if (!errorMessage || typeof errorMessage !== 'string') return false;
  return (
    /(scikit-learn|sklearn|numpy)\s+(is\s+)?not\s+installed/i.test(errorMessage) ||
    /missing\s+(required\s+)?(python\s+)?(dependency|module|package).*?(scikit-learn|sklearn|numpy)/i.test(errorMessage) ||
    /no\s+module\s+named\s+['"]?(sklearn|scikit-learn|numpy)['"]?/i.test(errorMessage)
  );
};

/**
 * Determines whether a recommendation error warrants triggering the pure-JS TF-IDF fallback.
 */
export const shouldUseJsFallback = (error) => {
  if (!error || error.name === 'AbortError' || error.code === 'ML_TIMEOUT') {
    return false;
  }
  return FALLBACK_TRIGGER_CODES.has(error.code);
};

/**
 * Lowercase and normalize technical aliases matching ml/recommender.py.
 */
export const normalizeMlText = (text) => {
  if (!text || typeof text !== 'string') return '';
  let normalized = text.toLowerCase();
  for (const [pattern, replacement] of SKILL_ALIASES) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized;
};

/**
 * Build weighted textual representation of candidate profile mirroring build_candidate_document.
 */
export const buildCandidateDocument = (candidate = {}) => {
  const parts = [];
  const rawSkills = Array.isArray(candidate?.skills) ? candidate.skills : [];
  const cleanSkills = rawSkills.map((s) => String(s).trim()).filter(Boolean);

  if (cleanSkills.length > 0) {
    const skillsStr = cleanSkills.join(' ');
    parts.push(skillsStr, skillsStr, skillsStr);
  }

  const summary = candidate?.summary;
  if (summary && typeof summary === 'string' && summary.trim()) {
    parts.push(summary.trim());
  }

  const educationList = candidate?.education;
  if (Array.isArray(educationList)) {
    for (const edu of educationList) {
      if (!edu || typeof edu !== 'object') continue;
      const degree = String(edu.degree || '').trim();
      const field = String(edu.fieldOfStudy || '').trim();
      const institution = String(edu.institution || '').trim();
      if (degree || field) {
        const eduText = `${degree} ${field}`.trim();
        parts.push(`${eduText} ${eduText}`);
      }
      if (institution) {
        parts.push(institution);
      }
    }
  }

  const experienceList = candidate?.experience;
  if (Array.isArray(experienceList)) {
    for (const exp of experienceList) {
      if (!exp || typeof exp !== 'object') continue;
      const role = exp.role;
      if (role) {
        parts.push(`${role} ${role}`);
      }
      if (Array.isArray(exp.technologies) && exp.technologies.length > 0) {
        const techs = exp.technologies.map((t) => String(t).trim()).filter(Boolean);
        if (techs.length > 0) parts.push(techs.join(' '));
      }
      if (Array.isArray(exp.highlights) && exp.highlights.length > 0) {
        const highlights = exp.highlights.map((h) => String(h).trim()).filter(Boolean);
        if (highlights.length > 0) parts.push(highlights.join(' '));
      }
    }
  }

  const projectList = candidate?.projects;
  if (Array.isArray(projectList)) {
    for (const proj of projectList) {
      if (!proj || typeof proj !== 'object') continue;
      if (proj.title) parts.push(String(proj.title));
      if (proj.description) parts.push(String(proj.description));
      if (Array.isArray(proj.technologies) && proj.technologies.length > 0) {
        const techs = proj.technologies.map((t) => String(t).trim()).filter(Boolean);
        if (techs.length > 0) parts.push(techs.join(' '));
      }
    }
  }

  const rawText = candidate?.rawText;
  if (rawText && typeof rawText === 'string') {
    const cleanedRaw = rawText.trim().slice(0, 2500);
    if (cleanedRaw) {
      parts.push(cleanedRaw);
    }
  }

  return {
    text: normalizeMlText(parts.join(' ')),
    skills: cleanSkills,
  };
};

/**
 * Build weighted textual representation of a job listing mirroring build_job_document.
 */
export const buildJobDocument = (job = {}) => {
  const parts = [];
  const title = String(job?.title || '').trim();
  if (title) {
    parts.push(`${title} ${title}`);
  }

  const requirements = job?.requirements;
  if (Array.isArray(requirements) && requirements.length > 0) {
    const reqStr = requirements.map((r) => String(r).trim()).filter(Boolean).join(' ');
    if (reqStr) {
      parts.push(reqStr, reqStr);
    }
  }

  const desc = String(job?.description || '').trim().slice(0, 2500);
  if (desc) {
    parts.push(desc);
  }

  return normalizeMlText(parts.join(' '));
};

/**
 * Identify candidate skills explicitly present in normalized job text, mirroring extract_matched_skills.
 */
export const extractMatchedSkills = (candidateSkills = [], jobText = '') => {
  if (!Array.isArray(candidateSkills) || candidateSkills.length === 0 || !jobText) {
    return [];
  }

  const matched = [];
  const seen = new Set();
  const jobLower = String(jobText).toLowerCase();

  for (const skill of candidateSkills) {
    const skillStr = String(skill).trim();
    if (!skillStr || skillStr.length < 2) continue;

    const skillLower = skillStr.toLowerCase();
    if (COMMON_NON_SKILLS.has(skillLower)) continue;

    let isMatch = false;
    if (skillLower.length <= 2) {
      if (skillLower === 'go') {
        isMatch =
          /\b(golang|go language|go programming)\b/.test(jobLower) ||
          /\bgo\s*\//.test(jobText);
      } else if (TWO_LETTER_ALLOWED_SKILLS.has(skillLower)) {
        isMatch = new RegExp(`\\b${escapeRegExp(skillLower)}\\b`).test(jobLower);
      } else {
        continue;
      }
    } else {
      isMatch = new RegExp(`\\b${escapeRegExp(skillLower)}\\b`).test(jobLower);
    }

    if (isMatch && !seen.has(skillStr)) {
      seen.add(skillStr);
      matched.push(skillStr);
    }
  }

  return matched;
};

/**
 * Tokenize normalized text identically to sklearn TfidfVectorizer (word pattern >=2 chars, English stopwords, (1, 2) n-grams).
 */
export const tokenizeForTfIdf = (text) => {
  if (!text || typeof text !== 'string') return [];
  const rawTokens = text.match(/[\p{L}\p{N}_]{2,}/gu) || [];
  const unigrams = rawTokens.filter((tok) => !ENGLISH_STOP_WORDS.has(tok));
  if (unigrams.length === 0) return [];

  const terms = [...unigrams];
  for (let i = 0; i < unigrams.length - 1; i++) {
    terms.push(`${unigrams[i]} ${unigrams[i + 1]}`);
  }
  return terms;
};

/**
 * Pure JavaScript TF-IDF + Cosine Similarity recommender matching ml/recommender.py behavior.
 * Does not mutate any caller objects.
 */
export const computeTfIdfCosineRecommendations = (payload = {}) => {
  const candidate = payload?.candidate || {};
  const jobs = payload?.jobs;
  const opts = payload?.options || {};

  const parsedTopK = Number.parseInt(opts.topK ?? 20, 10);
  const topK = Number.isFinite(parsedTopK) ? parsedTopK : 20;
  const parsedMinScore = Number(opts.minScore ?? 0.0);
  const minScore = Number.isFinite(parsedMinScore) ? parsedMinScore : 0.0;

  if (!Array.isArray(jobs) || jobs.length === 0) {
    return {
      success: true,
      recommendations: [],
      totalEvaluated: 0,
      message: 'No jobs provided for evaluation',
    };
  }

  const { text: candidateDoc, skills: candidateSkills } = buildCandidateDocument(candidate);
  if (!candidateDoc.trim()) {
    return {
      success: true,
      recommendations: [],
      totalEvaluated: jobs.length,
      emptyCandidate: true,
      message: 'Candidate profile contains no text or skills to match against.',
    };
  }

  const validJobs = [];
  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const jobId = String(job.id || job._id || '').trim();
    if (!jobId) continue;
    validJobs.push({ jobId, doc: buildJobDocument(job) });
  }

  if (validJobs.length === 0) {
    return {
      success: true,
      recommendations: [],
      totalEvaluated: 0,
      message: 'No valid job IDs found',
    };
  }

  const allDocs = [candidateDoc, ...validJobs.map((j) => j.doc)];
  const docCount = allDocs.length;
  const docTermCounts = new Array(docCount);
  const corpusTermFreq = new Map();
  const docFreq = new Map();

  for (let i = 0; i < docCount; i++) {
    const terms = tokenizeForTfIdf(allDocs[i]);
    const tfMap = new Map();
    for (const term of terms) {
      tfMap.set(term, (tfMap.get(term) || 0) + 1);
      corpusTermFreq.set(term, (corpusTermFreq.get(term) || 0) + 1);
    }
    docTermCounts[i] = tfMap;
    for (const term of tfMap.keys()) {
      docFreq.set(term, (docFreq.get(term) || 0) + 1);
    }
  }

  // Empty vocabulary mirrors scikit-learn ValueError handler (all 0.0 similarities)
  if (docFreq.size === 0) {
    const zeroResults = validJobs
      .filter(() => 0.0 >= minScore)
      .map((item) => ({
        jobId: item.jobId,
        score: 0.0,
        matchPercentage: 0,
        matchedSkills: extractMatchedSkills(candidateSkills, item.doc),
      }));
    return {
      success: true,
      recommendations: zeroResults.slice(0, Math.max(0, topK)),
      totalEvaluated: validJobs.length,
      totalMatches: zeroResults.length,
    };
  }

  // Enforce max_features=10000 keeping highest corpus-frequency terms with code-point ascending tie-break
  const MAX_FEATURES = 10000;
  let allowedVocab = null;
  if (corpusTermFreq.size > MAX_FEATURES) {
    const sortedTerms = Array.from(corpusTermFreq.entries()).sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    );
    allowedVocab = new Set(sortedTerms.slice(0, MAX_FEATURES).map(([term]) => term));
  }

  // Compute smooth IDF: ln((1 + N) / (1 + df)) + 1
  const idfMap = new Map();
  for (const [term, df] of docFreq.entries()) {
    if (allowedVocab && !allowedVocab.has(term)) continue;
    idfMap.set(term, Math.log((1 + docCount) / (1 + df)) + 1);
  }

  // Build sublinear-TF weighted & L2-normalized vector per document
  const buildUnitVector = (tfMap) => {
    const vec = new Map();
    let normSq = 0;
    for (const [term, tf] of tfMap.entries()) {
      const idf = idfMap.get(term);
      if (idf === undefined || tf <= 0) continue;
      const weight = (1 + Math.log(tf)) * idf;
      vec.set(term, weight);
      normSq += weight * weight;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (const [term, weight] of vec.entries()) {
        vec.set(term, weight / norm);
      }
    }
    return vec;
  };

  const candidateVec = buildUnitVector(docTermCounts[0]);
  const scoredResults = [];

  for (let idx = 0; idx < validJobs.length; idx++) {
    const item = validJobs[idx];
    const jobVec = buildUnitVector(docTermCounts[idx + 1]);

    let cosineSim = 0;
    if (candidateVec.size > 0 && jobVec.size > 0) {
      for (const [term, candWeight] of candidateVec.entries()) {
        const jobWeight = jobVec.get(term);
        if (jobWeight !== undefined) {
          cosineSim += candWeight * jobWeight;
        }
      }
    }

    const clampedScore = Math.min(1, Math.max(0, cosineSim));
    if (clampedScore < minScore) {
      continue;
    }

    const roundedScore = roundHalfToEven(clampedScore, 4);
    const matchPercentage = Math.min(100, Math.max(0, roundHalfToEven(clampedScore * 100)));
    const matchedSkills = extractMatchedSkills(candidateSkills, item.doc);

    scoredResults.push({
      jobId: item.jobId,
      score: roundedScore,
      matchPercentage,
      matchedSkills,
    });
  }

  scoredResults.sort((a, b) => b.score - a.score);
  const recommendations = scoredResults.slice(0, Math.max(0, topK));

  return {
    success: true,
    recommendations,
    totalEvaluated: validJobs.length,
    totalMatches: scoredResults.length,
  };
};

/**
 * Checks if a candidate profile has enough data for meaningful ML recommendation.
 *
 * @param {Object} profile
 * @param {Object} [resume]
 * @returns {boolean}
 */
export const hasUsableProfileData = (profile, resume = null) => {
  if (!profile) {
    return Boolean(resume?.parsed?.rawText && resume.parsed.rawText.trim().length > 20);
  }

  const hasSkills = Array.isArray(profile.skills) && profile.skills.length > 0;
  const hasSummary = Boolean(profile.summary && profile.summary.trim().length > 10);
  const hasEducation = Array.isArray(profile.education) && profile.education.length > 0;
  const hasExperience = Array.isArray(profile.experience) && profile.experience.length > 0;
  const hasProjects = Array.isArray(profile.projects) && profile.projects.length > 0;
  const hasRawResume = Boolean(resume?.parsed?.rawText && resume.parsed.rawText.trim().length > 20);

  return hasSkills || hasSummary || hasEducation || hasExperience || hasProjects || hasRawResume;
};

/**
 * Internal worker that executes full database query, payload preparation, ML execution, and ranking.
 *
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
const executeRecommendationForUser = async (userId, options = {}) => {
  // Parse bounded topK parameter
  const rawTopK = parseInt(options.topK, 10);
  const topK = Number.isFinite(rawTopK) && rawTopK > 0
    ? Math.min(MAX_TOP_K, rawTopK)
    : DEFAULT_TOP_K;

  // 1. Fetch user's Profile and latest Resume in parallel
  const [profile, resume] = await Promise.all([
    Profile.findOne({ userId }).lean(),
    Resume.findOne({ userId }).sort({ version: -1 }).lean(),
  ]);

  if (options.signal?.aborted) {
    const abortError = new Error('Request aborted');
    abortError.name = 'AbortError';
    abortError.statusCode = 499;
    throw abortError;
  }

  // 2. Early-exit if profile has no usable skills or text
  if (!hasUsableProfileData(profile, resume)) {
    return {
      jobs: [],
      totalEvaluated: 0,
      emptyProfile: true,
      message: 'Please complete your profile or upload a resume to receive tailored recommendations.',
    };
  }

  // 3. Fetch active job listings with in-memory 5-minute catalog caching and field projection
  const activeJobs = await fetchActiveJobsCatalog();

  if (options.signal?.aborted) {
    const abortError = new Error('Request aborted');
    abortError.name = 'AbortError';
    abortError.statusCode = 499;
    throw abortError;
  }

  if (!activeJobs || activeJobs.length === 0) {
    return {
      jobs: [],
      totalEvaluated: 0,
      emptyProfile: false,
      message: 'No active job listings are currently available.',
    };
  }

  // 4. Pre-filter by location preference (Default: India & eligible worldwide remote)
  const locationPreference = options.locationPreference || 'india_remote';
  const eligibleJobs = locationPreference === 'all'
    ? activeJobs
    : activeJobs.filter(isIndiaOrEligibleRemote);

  if (eligibleJobs.length === 0) {
    return {
      jobs: [],
      totalEvaluated: activeJobs.length,
      emptyProfile: false,
      locationPreference,
      message: 'No India-based or eligible remote openings are currently available.',
    };
  }

  // 5. Construct candidate representation payload
  const candidatePayload = {
    skills: Array.isArray(profile?.skills) ? profile.skills : [],
    summary: profile?.summary || '',
    education: Array.isArray(profile?.education)
      ? profile.education.map((e) => ({
        degree: e.degree || '',
        fieldOfStudy: e.fieldOfStudy || '',
        institution: e.institution || '',
      }))
      : [],
    experience: Array.isArray(profile?.experience)
      ? profile.experience.map((e) => ({
        role: e.role || '',
        company: e.company || '',
        highlights: e.highlights || [],
        technologies: e.technologies || [],
      }))
      : [],
    projects: Array.isArray(profile?.projects)
      ? profile.projects.map((p) => ({
        title: p.title || '',
        description: p.description || '',
        technologies: p.technologies || [],
      }))
      : [],
    rawText: resume?.parsed?.rawText || '',
  };

  // 6. Construct jobs representation payload with bounded descriptions to speed up TF-IDF
  const jobsPayload = eligibleJobs.map((j) => ({
    id: j._id.toString(),
    title: j.title || '',
    company: j.company || '',
    location: j.location || 'Remote',
    description: (j.description || '').slice(0, 2500),
    requirements: Array.isArray(j.requirements) ? j.requirements : [],
  }));

  // 7. Invoke ML Recommender Subprocess with calibrated relevance threshold (primary),
  // falling back cleanly to pure-JS TF-IDF only when Python/dependencies/assets are unavailable.
  const minScore = typeof options.minScore === 'number'
    ? options.minScore
    : DEFAULT_MIN_SCORE;

  const mlPayload = {
    candidate: candidatePayload,
    jobs: jobsPayload,
    options: {
      topK: Math.max(topK * 2, 40), // Retrieve enough matching candidates for seniority re-ranking
      minScore,
    },
  };

  const pythonRunner = typeof options.invokePython === 'function'
    ? options.invokePython
    : invokePythonRecommender;

  let mlResponse;
  let engineUsed = 'python';
  try {
    mlResponse = await pythonRunner(mlPayload, {
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      signal: options.signal,
      ...(options.pythonPath !== undefined ? { pythonPath: options.pythonPath } : {}),
      ...(options.scriptPath !== undefined ? { scriptPath: options.scriptPath } : {}),
    });
  } catch (mlError) {
    if (shouldUseJsFallback(mlError)) {
      logger.warn(
        `Python ML recommender unavailable (${mlError.code}); executing pure-JS TF-IDF fallback.`
      );
      mlResponse = computeTfIdfCosineRecommendations(mlPayload);
      engineUsed = 'js_fallback';
    } else {
      throw mlError;
    }
  }

  const recommendations = mlResponse.recommendations || [];
  const totalEvaluated = mlResponse.totalEvaluated || eligibleJobs.length;

  // 8. Domain and experience detection for personalized ranking
  const candidateDomain = detectCandidateDomain(profile, resume);
  const isFresher = isCandidateStudentOrFresher(profile);

  // 9. Map recommended IDs back to sanitized public Job documents with ML match metadata and seniority tiers
  const jobMap = new Map();
  for (const job of eligibleJobs) {
    jobMap.set(job._id.toString(), job);
  }

  const enrichedJobs = [];
  for (const rec of recommendations) {
    const jobDoc = jobMap.get(rec.jobId);
    if (!jobDoc) continue;

    const seniorityTier = getSeniorityTier(jobDoc);

    // For students and freshers, exclude Tier 3 (Senior/Staff, 5+ yrs) and Tier 4 (Leadership/Managerial)
    // from "Recommended for You". Senior positions remain discoverable in "Search All Jobs".
    if (isFresher && seniorityTier >= SENIORITY_TIERS.TIER_3_SENIOR_LEAD) {
      continue;
    }

    const jobDomain = classifyJobDomain(jobDoc);
    const domainAffinity = getDomainAffinity(candidateDomain.domain, jobDomain);

    enrichedJobs.push({
      _id: jobDoc._id,
      title: jobDoc.title,
      company: jobDoc.company,
      location: jobDoc.location,
      description: jobDoc.description,
      requirements: jobDoc.requirements,
      salaryRange: jobDoc.salaryRange,
      sourceUrl: jobDoc.sourceUrl,
      platform: jobDoc.platform,
      lastVerifiedAt: jobDoc.lastVerifiedAt || null,
      // ML match metadata (unmanipulated text similarity)
      matchScore: rec.score,
      matchPercentage: rec.matchPercentage,
      matchedSkills: rec.matchedSkills || [],
      // Career domain and seniority tier
      jobDomain,
      seniorityTier,
      seniorityLabel: getSeniorityLabel(seniorityTier),
      isEntryLevel: seniorityTier === SENIORITY_TIERS.TIER_1_STUDENT_ENTRY,
      domainAffinity,
    });
  }

  // 10. Multi-stage personalized ranking:
  // - Domain affinity: Roles matching candidate's career domain (Level 0) rank ahead of unaligned roles (Level 2).
  // - Seniority appropriateness:
  //   For students/freshers, Tier 1 (Internship, Graduate, Junior) ranks ahead of Tier 2 (Mid-Level IC),
  //   which ranks ahead of Tier 3 (Senior/Lead) and Tier 4 (Manager/Executive).
  //   For experienced candidates, Mid/Senior roles rank ahead of internships.
  // - Within same domain affinity and tier, sort by ML matchScore descending.
  enrichedJobs.sort((a, b) => {
    // 1. Domain affinity
    if (a.domainAffinity !== b.domainAffinity) {
      return a.domainAffinity - b.domainAffinity;
    }

    // 2. Seniority appropriateness
    if (isFresher) {
      if (a.seniorityTier !== b.seniorityTier) {
        return a.seniorityTier - b.seniorityTier;
      }
    } else {
      const getExpTierScore = (tier) => (tier === 1 ? 4 : tier);
      const tierDiff = getExpTierScore(a.seniorityTier) - getExpTierScore(b.seniorityTier);
      if (tierDiff !== 0) {
        return tierDiff;
      }
    }

    // 3. Raw TF-IDF Cosine Similarity
    return b.matchScore - a.matchScore;
  });

  const finalJobs = enrichedJobs.slice(0, topK);

  logger.info(
    `Generated ${finalJobs.length} ML recommendations for user ${userId} (engine: ${engineUsed}, domain: ${candidateDomain.domain}, isFresher: ${isFresher}, evaluated ${totalEvaluated} jobs)`
  );

  const message = finalJobs.length === 0
    ? (locationPreference === 'india_remote'
      ? 'No sufficiently relevant openings were found among current India-based or eligible remote listings.'
      : 'No sufficiently relevant job openings were found matching your profile.')
    : `Retrieved ${finalJobs.length} recommended jobs`;

  return {
    jobs: finalJobs,
    totalEvaluated,
    emptyProfile: false,
    locationPreference,
    personalization: {
      detectedDomain: candidateDomain.domain,
      detectedDomainLabel: candidateDomain.label,
      confidence: candidateDomain.confidence,
      evidenceSummary: candidateDomain.evidenceSummary,
      isFresher,
    },
    message,
  };
};

/**
 * Retrieve recommended job listings for an authenticated user based on their Profile and Resume.
 * Strictly scopes data to the authenticated user and guarantees zero leakage of private candidate data.
 * Deduplicates in-flight requests per authenticated userId to prevent concurrent process explosion.
 *
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user's MongoDB ID
 * @param {Object} [options] - { topK, minScore, locationPreference, signal }
 * @returns {Promise<{jobs: Array, totalEvaluated: number, emptyProfile: boolean, message?: string}>}
 */
export const getRecommendedJobsForUser = async (userId, options = {}) => {
  if (!userId) {
    const error = new Error('User ID is required');
    error.statusCode = 400;
    throw error;
  }

  const userIdKey = String(userId);
  const callerSignal = options.signal;

  if (callerSignal?.aborted) {
    const abortError = new Error('Request aborted');
    abortError.name = 'AbortError';
    abortError.statusCode = 499;
    throw abortError;
  }

  let inFlight = inFlightRequests.get(userIdKey);
  const subscriberId = Symbol('recommendation_subscriber');

  if (!inFlight) {
    const sharedAbortController = new AbortController();
    const subscribers = new Set([subscriberId]);

    const promise = (async () => {
      try {
        return await executeRecommendationForUser(userId, {
          ...options,
          signal: sharedAbortController.signal,
        });
      } finally {
        // Guarantee immediate removal of completed or failed in-flight request
        inFlightRequests.delete(userIdKey);
      }
    })();

    inFlight = {
      promise,
      abortController: sharedAbortController,
      subscribers,
    };
    inFlightRequests.set(userIdKey, inFlight);
  } else {
    logger.debug(`Joining existing in-flight recommendation request for user ${userIdKey}`);
    inFlight.subscribers.add(subscriberId);
  }

  const onCallerAbort = () => {
    inFlight.subscribers.delete(subscriberId);
    // Only cancel the underlying shared process if ALL subscribers have disconnected
    if (inFlight.subscribers.size === 0) {
      inFlight.abortController.abort();
    }
  };

  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    if (!callerSignal) {
      return await inFlight.promise;
    }

    return await Promise.race([
      inFlight.promise,
      new Promise((_, reject) => {
        callerSignal.addEventListener(
          'abort',
          () => {
            const abortError = new Error('Request aborted');
            abortError.name = 'AbortError';
            abortError.statusCode = 499;
            reject(abortError);
          },
          { once: true }
        );
      }),
    ]);
  } finally {
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
    inFlight.subscribers.delete(subscriberId);
  }
};

export default {
  resolvePythonExecutable,
  resolveRecommenderScript,
  invokePythonRecommender,
  sanitizeForServerLog,
  computeTfIdfCosineRecommendations,
  roundHalfToEven,
  shouldUseJsFallback,
  normalizeMlText,
  buildCandidateDocument,
  buildJobDocument,
  extractMatchedSkills,
  tokenizeForTfIdf,
  hasUsableProfileData,
  getRecommendedJobsForUser,
  prewarmPythonRecommender,
  prewarmActiveJobsCatalog,
  refreshActiveJobsCatalog,
  getInFlightRequestCount,
  fetchActiveJobsCatalog,
  invalidateActiveJobsCache,
  getCachedActiveJobs,
  getActiveJobsCatalogStatus,
  ACTIVE_JOBS_CACHE_TTL_MS,
  RECOMMENDATION_JOBS_PROJECTION,
};
