import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  updateProfile,
  signOut,
} from 'firebase/auth';
import { auth, googleProvider, isFirebaseConfigured, getIdToken as getFirebaseIdToken } from '../firebase/firebase.js';
import * as apiServices from '../services/api.js';

const { authService, clearUserCaches: clearApiUserCaches } = apiServices;
const invokeClearUserCaches = () => {
  if (typeof clearApiUserCaches === 'function') {
    clearApiUserCaches();
  }
};

export const DEFAULT_SYNC_MAX_RETRIES = 2;
export const DEFAULT_SYNC_BASE_DELAY_MS = 400;

/**
 * Determine whether a backend user sync error is transient and safe to retry.
 * Never retries 401/403 authorization errors or auth token failures.
 */
export const isTransientSyncError = (error) => {
  if (!error) return false;

  const status = error.status ?? error.response?.status;
  const code = error.code || error.details || error.response?.data?.error || '';

  if (status === 401 || status === 403 || status === 400 || status === 404) {
    return false;
  }

  if (error.isAuthTokenError || error.isCanceled) {
    return false;
  }

  if (
    code === 'TOKEN_EXPIRED' ||
    code === 'TOKEN_REVOKED' ||
    code === 'INVALID_TOKEN' ||
    code === 'TOKEN_MISSING' ||
    code === 'TOKEN_EMPTY' ||
    code === 'AUTH_FAILED'
  ) {
    return false;
  }

  return Boolean(
    status === 503 ||
    status === 502 ||
    status === 408 ||
    status === 0 ||
    error.isNetworkError ||
    error.isTimeout ||
    code === 'AUTH_SERVICE_UNAVAILABLE' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_NETWORK'
  );
};

export const normalizeSyncFailure = (error) => {
  if (!error) {
    return {
      message: 'Failed to synchronize account with server.',
      status: 0,
      code: 'SYNC_FAILED',
      isTransient: true,
    };
  }

  const status = error.status ?? error.response?.status ?? 0;
  const code = error.code || error.details || error.response?.data?.error || 'SYNC_FAILED';
  return {
    message: error.message || 'Failed to synchronize account with server.',
    status,
    code,
    isTransient: isTransientSyncError(error),
  };
};

/**
 * Deduplicated, bounded-retry coordinator for backend user synchronization (/api/auth/me).
 */
export const createUserSyncCoordinator = ({
  getMeFn,
  maxRetries = DEFAULT_SYNC_MAX_RETRIES,
  baseDelayMs = DEFAULT_SYNC_BASE_DELAY_MS,
  sleepFn,
  onSyncStart = () => {},
  onSyncSuccess = () => {},
  onSyncError = () => {},
  onSyncFinish = () => {},
}) => {
  let inFlightPromise = null;
  let generation = 0;
  let activeSleepCancel = null;

  const cancelPendingSleep = () => {
    if (typeof activeSleepCancel === 'function') {
      const cancel = activeSleepCancel;
      activeSleepCancel = null;
      cancel();
    }
  };

  const waitWithCancellation = (delayMs, activeGeneration) => {
    if (delayMs <= 0 || generation !== activeGeneration) {
      return Promise.resolve();
    }

    if (sleepFn) {
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            if (activeSleepCancel === finish) {
              activeSleepCancel = null;
            }
            resolve();
          }
        };
        activeSleepCancel = finish;
        Promise.resolve(sleepFn(delayMs, finish)).then(finish, finish);
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timerId);
          if (activeSleepCancel === finish) {
            activeSleepCancel = null;
          }
          resolve();
        }
      };
      const timerId = setTimeout(finish, delayMs);
      activeSleepCancel = finish;
    });
  };

  const reset = () => {
    generation += 1;
    inFlightPromise = null;
    cancelPendingSleep();
  };

  const sync = async () => {
    if (inFlightPromise) {
      return inFlightPromise;
    }

    const activeGeneration = generation;
    onSyncStart();

    const syncPromise = (async () => {
      let lastError = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (generation !== activeGeneration) {
          return null;
        }

        try {
          const response = await getMeFn();
          if (generation !== activeGeneration) {
            return null;
          }

          const payload = response?.data || {};
          const user = payload.user
            ? {
                ...payload.user,
                hasResume: payload.hasResume ?? false,
                hasProfile: payload.hasProfile ?? false,
                onboardingCompleted:
                  payload.onboardingCompleted ?? payload.user.onboardingCompleted ?? false,
              }
            : null;

          onSyncSuccess(user);
          return user;
        } catch (error) {
          lastError = error;
          if (generation !== activeGeneration) {
            return null;
          }

          const canRetry = attempt < maxRetries && isTransientSyncError(error);
          if (!canRetry) {
            break;
          }

          const delayMs = baseDelayMs * Math.pow(2, attempt);
          await waitWithCancellation(delayMs, activeGeneration);
        }
      }

      if (generation === activeGeneration) {
        console.warn('Backend MongoDB sync skipped or failed:', lastError?.message || lastError);
        onSyncError(normalizeSyncFailure(lastError));
      }
      return null;
    })().finally(() => {
      if (generation === activeGeneration && inFlightPromise === syncPromise) {
        inFlightPromise = null;
      }
      if (generation === activeGeneration) {
        onSyncFinish();
      }
    });

    inFlightPromise = syncPromise;
    return syncPromise;
  };

  return {
    sync,
    reset,
    isInFlight: () => Boolean(inFlightPromise),
    hasPendingTimer: () => Boolean(activeSleepCancel),
  };
};

/**
 * Reconcile Firebase UID transitions so direct account switches invalidate
 * any prior user's in-flight sync coordinator and state without breaking same-user refreshes.
 */
export const reconcileUidTransition = ({
  prevUid,
  nextUid,
  syncCoordinator,
  clearUserState = () => {},
  clearUserCachesFn = invokeClearUserCaches,
}) => {
  if (!nextUid) {
    syncCoordinator?.reset();
    clearUserCachesFn();
    clearUserState();
    return { activeUid: null, switched: Boolean(prevUid) };
  }

  if (prevUid && prevUid !== nextUid) {
    syncCoordinator?.reset();
    clearUserCachesFn();
    clearUserState();
    return { activeUid: nextUid, switched: true };
  }

  if (prevUid !== nextUid) {
    clearUserCachesFn();
  }

  return { activeUid: nextUid, switched: false };
};

/**
 * Orchestrates email signup so updateProfile(displayName) and forced token refresh
 * complete before backend synchronization.
 */
export const performEmailSignup = async ({
  email,
  password,
  displayName = '',
  createUserFn,
  updateProfileFn,
  forceRefreshTokenFn,
  syncUserFn,
  setPendingManualSync = () => {},
  onUserCreated = () => {},
}) => {
  setPendingManualSync(true);
  try {
    const userCredential = await createUserFn(email, password);
    if (userCredential?.user) {
      onUserCreated(userCredential.user);
    }
    if (displayName && userCredential?.user) {
      await updateProfileFn(userCredential.user, { displayName });
      if (forceRefreshTokenFn) {
        await forceRefreshTokenFn(userCredential.user);
      }
    }
    await syncUserFn();
    return userCredential;
  } finally {
    setPendingManualSync(false);
  }
};

/**
 * Format Firebase error codes into human-readable messages
 */
export const formatAuthError = (error) => {
  if (!error) return 'An unexpected error occurred.';
  const code = error.code || '';

  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists.';
    case 'auth/invalid-email':
      return 'Please provide a valid email address.';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters.';
    case 'auth/user-not-found':
      return 'No account found with this email address.';
    case 'auth/wrong-password':
      return 'Incorrect password. Please try again.';
    case 'auth/invalid-credential':
      return 'Invalid email or password. Please verify your credentials.';
    case 'auth/user-disabled':
      return 'This user account has been disabled.';
    case 'auth/popup-closed-by-user':
      return 'Sign-in popup was closed before completing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser. Please allow popups for this site.';
    case 'auth/network-request-failed':
      return 'Network connection error. Please check your internet connection.';
    case 'auth/api-key-not-valid':
    case 'auth/invalid-api-key':
      return 'The Firebase API key is invalid. Please check the VITE_FIREBASE_API_KEY value in client/.env.';
    case 'auth/too-many-requests':
      return 'Too many failed login attempts. Please try again later.';
    default:
      return error.message || 'Authentication failed. Please try again.';
  }
};

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [currentUser, setCurrentUser] = useState(null);
  const [mongoUser, setMongoUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);

  const pendingManualSyncRef = useRef(false);
  const activeUidRef = useRef(null);
  const syncCoordinatorRef = useRef(null);

  if (!syncCoordinatorRef.current) {
    syncCoordinatorRef.current = createUserSyncCoordinator({
      getMeFn: () => authService.getMe(),
      onSyncStart: () => {
        setIsSyncing(true);
        setSyncError(null);
      },
      onSyncSuccess: (user) => {
        setMongoUser(user);
        setSyncError(null);
      },
      onSyncError: (errInfo) => {
        setMongoUser(null);
        setSyncError(errInfo);
      },
      onSyncFinish: () => {
        setIsSyncing(false);
      },
    });
  }

  /**
   * Synchronize the authenticated user with backend MongoDB (/api/auth/me)
   * Deduplicates simultaneous requests via shared in-flight promise and bounded transient retries.
   */
  const syncUserWithBackend = useCallback(() => {
    return syncCoordinatorRef.current.sync();
  }, []);

  const applyUidTransition = useCallback((user) => {
    const nextUid = user?.uid || null;
    const result = reconcileUidTransition({
      prevUid: activeUidRef.current,
      nextUid,
      syncCoordinator: syncCoordinatorRef.current,
      clearUserState: () => {
        setMongoUser(null);
        setSyncError(null);
        setIsSyncing(false);
      },
    });
    activeUidRef.current = result.activeUid;
    return result;
  }, []);

  /**
   * Listen for Firebase auth state changes on mount
   */
  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setLoading(false);
      return;
    }

    let isMounted = true;
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!isMounted) return;
      applyUidTransition(user);
      setCurrentUser(user);
      if (user && !pendingManualSyncRef.current) {
        await syncUserWithBackend();
      }
      if (isMounted) {
        setLoading(false);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
      syncCoordinatorRef.current.reset();
    };
  }, [applyUidTransition, syncUserWithBackend]);

  /**
   * Sign in with Google Popup
   */
  const loginWithGoogle = async () => {
    if (!isFirebaseConfigured || !auth || !googleProvider) {
      throw new Error('Firebase credentials are not configured in client environment.');
    }
    pendingManualSyncRef.current = true;
    try {
      const userCredential = await signInWithPopup(auth, googleProvider);
      applyUidTransition(userCredential?.user);
      await syncUserWithBackend();
      return userCredential;
    } catch (error) {
      error.friendlyMessage = formatAuthError(error);
      throw error;
    } finally {
      pendingManualSyncRef.current = false;
    }
  };

  /**
   * Sign in with Email and Password
   */
  const login = async (email, password) => {
    if (!isFirebaseConfigured || !auth) {
      throw new Error('Firebase credentials are not configured in client environment.');
    }
    pendingManualSyncRef.current = true;
    try {
      const userCredential = await signInWithEmailAndPassword(auth, email, password);
      applyUidTransition(userCredential?.user);
      await syncUserWithBackend();
      return userCredential;
    } catch (error) {
      error.friendlyMessage = formatAuthError(error);
      throw error;
    } finally {
      pendingManualSyncRef.current = false;
    }
  };

  /**
   * Register with Email and Password, optionally setting displayName and refreshing ID token
   */
  const signup = async (email, password, displayName = '') => {
    if (!isFirebaseConfigured || !auth) {
      throw new Error('Firebase credentials are not configured in client environment.');
    }
    try {
      return await performEmailSignup({
        email,
        password,
        displayName,
        createUserFn: (e, p) => createUserWithEmailAndPassword(auth, e, p),
        updateProfileFn: (user, profile) => updateProfile(user, profile),
        forceRefreshTokenFn: (user) =>
          typeof user?.getIdToken === 'function' ? user.getIdToken(true) : getFirebaseIdToken(true),
        syncUserFn: () => syncUserWithBackend(),
        setPendingManualSync: (active) => {
          pendingManualSyncRef.current = active;
        },
        onUserCreated: (user) => applyUidTransition(user),
      });
    } catch (error) {
      error.friendlyMessage = formatAuthError(error);
      throw error;
    }
  };

  /**
   * Send password reset email
   */
  const resetPassword = async (email) => {
    if (!isFirebaseConfigured || !auth) {
      throw new Error('Firebase credentials are not configured in client environment.');
    }
    try {
      return await sendPasswordResetEmail(auth, email);
    } catch (error) {
      error.friendlyMessage = formatAuthError(error);
      throw error;
    }
  };

  /**
   * Sign out current user
   */
  const logout = async () => {
    activeUidRef.current = null;
    syncCoordinatorRef.current.reset();
    invokeClearUserCaches();
    if (!isFirebaseConfigured || !auth) {
      setCurrentUser(null);
      setMongoUser(null);
      setSyncError(null);
      setIsSyncing(false);
      return Promise.resolve();
    }
    try {
      await signOut(auth);
      invokeClearUserCaches();
      setCurrentUser(null);
      setMongoUser(null);
      setSyncError(null);
      setIsSyncing(false);
    } catch (error) {
      error.friendlyMessage = formatAuthError(error);
      throw error;
    }
  };

  /**
   * Retrieve current user's Firebase ID token
   */
  const getIdToken = (forceRefresh = false) => {
    return getFirebaseIdToken(forceRefresh);
  };

  const value = {
    currentUser,
    mongoUser,
    loading,
    isSyncing,
    syncError,
    isConfigured: isFirebaseConfigured,
    // Core Auth Methods
    login,
    loginWithEmail: login,
    signup,
    signupWithEmail: signup,
    loginWithGoogle,
    logout,
    resetPassword,
    sendPasswordReset: resetPassword,
    // Utilities
    syncUser: syncUserWithBackend,
    getIdToken,
    formatAuthError,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;
