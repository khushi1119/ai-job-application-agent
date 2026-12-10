import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import axios from 'axios';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientRoot = path.resolve(__dirname, '..');

globalThis.__authTestDeps = { axios, React };

/**
 * Compile client ESM/JSX source files in memory using Vite's installed esbuild,
 * mocking Firebase/browser-env modules so real api.js & AuthContext.jsx execute in Node.
 */
async function loadClientModuleWithMocks(
  entryRelativePath,
  { firebaseMock, firebaseSdkMock, reactMock, apiMock } = {}
) {
  const entryPath = path.resolve(clientRoot, entryRelativePath);

  const mockFirebaseSource =
    firebaseMock ||
    `
      export const auth = null;
      export const googleProvider = null;
      export const isFirebaseConfigured = false;
      export const getIdToken = async () => null;
      export default null;
    `;

  const stubFirebaseSdk =
    firebaseSdkMock ||
    `
    export const onAuthStateChanged = () => () => {};
    export const signInWithPopup = async () => ({});
    export const signInWithEmailAndPassword = async () => ({});
    export const createUserWithEmailAndPassword = async () => ({});
    export const sendPasswordResetEmail = async () => {};
    export const updateProfile = async () => {};
    export const signOut = async () => {};
  `;

  const stubAxios = `
    const axios = globalThis.__authTestDeps.axios;
    export default axios;
  `;

  const stubReact =
    reactMock ||
    `
    const R = globalThis.__authTestDeps.React;
    export default R;
    export const createContext = R.createContext;
    export const useContext = R.useContext;
    export const useState = R.useState;
    export const useEffect = R.useEffect;
    export const useRef = R.useRef;
    export const useCallback = R.useCallback;
  `;

  const plugins = [
    {
      name: 'test-module-mocks',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/firebase\/firebase\.js$/ }, () => ({
          path: 'mock-firebase-local',
          namespace: 'mock-ns',
        }));
        build.onResolve({ filter: /^firebase\/auth$/ }, () => ({
          path: 'mock-firebase-sdk',
          namespace: 'mock-ns',
        }));
        build.onResolve({ filter: /^axios$/ }, () => ({
          path: 'mock-axios',
          namespace: 'mock-ns',
        }));
        build.onResolve({ filter: /^react$/ }, () => ({
          path: 'mock-react',
          namespace: 'mock-ns',
        }));
        if (apiMock) {
          build.onResolve({ filter: /^\.\.\/services\/api\.js$/ }, () => ({
            path: 'mock-api-local',
            namespace: 'mock-ns',
          }));
          build.onLoad({ filter: /^mock-api-local$/, namespace: 'mock-ns' }, () => ({
            contents: apiMock,
            loader: 'js',
          }));
        }
        build.onLoad({ filter: /^mock-firebase-local$/, namespace: 'mock-ns' }, () => ({
          contents: mockFirebaseSource,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-firebase-sdk$/, namespace: 'mock-ns' }, () => ({
          contents: stubFirebaseSdk,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-axios$/, namespace: 'mock-ns' }, () => ({
          contents: stubAxios,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-react$/, namespace: 'mock-ns' }, () => ({
          contents: stubReact,
          loader: 'js',
        }));
      },
    },
  ];

  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'transform',
    tsconfigRaw: '{"compilerOptions":{"jsx":"react"}}',
    plugins,
  });

  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const apiModule = await loadClientModuleWithMocks('src/services/api.js');
const authContextModule = await loadClientModuleWithMocks('src/context/AuthContext.jsx');

const { configureApiInterceptors, normalizeApiError } = apiModule;
const {
  AuthProvider,
  useAuth,
  createUserSyncCoordinator,
  reconcileUidTransition,
  isTransientSyncError,
  performEmailSignup,
} = authContextModule;

describe('Frontend Authentication Reliability Tests (Phase 3.4 Step 2)', () => {
  describe('1. AuthContext Sync Deduplication & Retries', () => {
    test('concurrent sync calls share a single /api/auth/me request', async () => {
      let getMeCalls = 0;
      let startEvents = 0;
      let finishEvents = 0;
      let resolvedUser = null;

      const coordinator = createUserSyncCoordinator({
        getMeFn: async () => {
          getMeCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            data: {
              user: { _id: 'u1', email: 'alice@example.com' },
              hasResume: true,
              hasProfile: true,
              onboardingCompleted: true,
            },
          };
        },
        sleepFn: async () => {},
        onSyncStart: () => {
          startEvents += 1;
        },
        onSyncSuccess: (user) => {
          resolvedUser = user;
        },
        onSyncFinish: () => {
          finishEvents += 1;
        },
      });

      const [res1, res2, res3] = await Promise.all([
        coordinator.sync(),
        coordinator.sync(),
        coordinator.sync(),
      ]);

      assert.equal(getMeCalls, 1, 'Expected only one API call for concurrent sync triggers');
      assert.equal(startEvents, 1);
      assert.equal(finishEvents, 1);
      assert.equal(res1._id, 'u1');
      assert.equal(res2._id, 'u1');
      assert.equal(res3._id, 'u1');
      assert.equal(resolvedUser.onboardingCompleted, true);
      assert.equal(coordinator.isInFlight(), false);
    });

    test('retries transient 503, 502, timeout, and network failures within configured limit and recovers', async () => {
      let attempts = 0;
      const sleepDelays = [];
      let syncedUser = null;

      const coordinator = createUserSyncCoordinator({
        maxRetries: 2,
        baseDelayMs: 100,
        sleepFn: async (ms) => {
          sleepDelays.push(ms);
        },
        getMeFn: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw { status: 503, message: 'Service Unavailable', details: 'AUTH_SERVICE_UNAVAILABLE' };
          }
          if (attempts === 2) {
            throw { status: 0, message: 'Network Error', isNetworkError: true };
          }
          return {
            data: {
              user: { _id: 'u2', email: 'recovered@example.com' },
              hasResume: false,
              hasProfile: false,
              onboardingCompleted: false,
            },
          };
        },
        onSyncSuccess: (u) => {
          syncedUser = u;
        },
      });

      const result = await coordinator.sync();

      assert.equal(attempts, 3);
      assert.deepEqual(sleepDelays, [100, 200]);
      assert.equal(result._id, 'u2');
      assert.equal(syncedUser.email, 'recovered@example.com');
    });

    test('stops transient retries at maxRetries limit and sets syncError', async () => {
      let attempts = 0;
      let capturedError = null;

      const coordinator = createUserSyncCoordinator({
        maxRetries: 2,
        baseDelayMs: 50,
        sleepFn: async () => {},
        getMeFn: async () => {
          attempts += 1;
          throw { status: 502, message: 'Bad Gateway' };
        },
        onSyncError: (err) => {
          capturedError = err;
        },
      });

      const result = await coordinator.sync();

      assert.equal(attempts, 3, '1 initial attempt + 2 retries = 3 total attempts');
      assert.equal(result, null);
      assert.equal(capturedError.status, 502);
      assert.equal(capturedError.isTransient, true);
    });

    test('never retries 401 or 403 sync failures', async () => {
      for (const status of [401, 403]) {
        let attempts = 0;
        let capturedError = null;

        const coordinator = createUserSyncCoordinator({
          maxRetries: 2,
          sleepFn: async () => {
            throw new Error('sleep should never be called for non-retryable auth status');
          },
          getMeFn: async () => {
            attempts += 1;
            throw { status, message: `HTTP ${status}`, details: status === 401 ? 'INVALID_TOKEN' : 'FORBIDDEN' };
          },
          onSyncError: (err) => {
            capturedError = err;
          },
        });

        const result = await coordinator.sync();

        assert.equal(attempts, 1, `HTTP ${status} must not be retried`);
        assert.equal(result, null);
        assert.equal(capturedError.status, status);
        assert.equal(capturedError.isTransient, false);
      }

      assert.equal(isTransientSyncError({ status: 401, isAuthTokenError: true }), false);
      assert.equal(isTransientSyncError({ status: 503 }), true);
      assert.equal(isTransientSyncError({ status: 408, isTimeout: true }), true);
      assert.equal(isTransientSyncError({ status: 0, isNetworkError: true }), true);
    });
  });

  describe('2. Signup Token Refresh Ordering', () => {
    test('signup forces ID token refresh after updateProfile and before backend sync', async () => {
      const sequence = [];
      let pendingManualSyncStates = [];

      const mockUser = { uid: 'signup-u1', email: 'jane@example.com' };

      const credential = await performEmailSignup({
        email: 'jane@example.com',
        password: 'password123',
        displayName: 'Jane Doe',
        createUserFn: async () => {
          sequence.push('createUser');
          return { user: mockUser };
        },
        updateProfileFn: async (user, profile) => {
          assert.equal(user, mockUser);
          assert.equal(profile.displayName, 'Jane Doe');
          sequence.push('updateProfile');
        },
        forceRefreshTokenFn: async (user) => {
          assert.equal(user, mockUser);
          sequence.push('forceRefreshToken');
          return 'fresh-token-with-display-name';
        },
        syncUserFn: async () => {
          sequence.push('syncUser');
          return { _id: 'mongo-jane', name: 'Jane Doe' };
        },
        setPendingManualSync: (active) => {
          pendingManualSyncStates.push(active);
        },
      });

      assert.equal(credential.user.uid, 'signup-u1');
      assert.deepEqual(sequence, [
        'createUser',
        'updateProfile',
        'forceRefreshToken',
        'syncUser',
      ]);
      assert.deepEqual(pendingManualSyncStates, [true, false]);
    });
  });

  describe('3. api.js Interceptor Token Refresh, Error Safety & Network Classification', () => {
    const createMockClient = (currentUser, adapterImpl) => {
      const instance = axios.create({
        baseURL: 'http://localhost:5000/api',
        adapter: adapterImpl,
      });
      configureApiInterceptors(instance, () => ({ currentUser }));
      return instance;
    };

    test('retries TOKEN_EXPIRED exactly once with forced getIdToken(true) and delivers response', async () => {
      const getIdTokenCalls = [];
      const seenAuthHeaders = [];

      const mockUser = {
        getIdToken: async (forceRefresh = false) => {
          getIdTokenCalls.push(forceRefresh);
          return forceRefresh ? 'refreshed-jwt-token' : 'stale-jwt-token';
        },
      };

      const client = createMockClient(mockUser, async (config) => {
        seenAuthHeaders.push(config.headers.Authorization);
        if (config.headers.Authorization === 'Bearer stale-jwt-token') {
          const err = new Error('Token expired');
          err.config = config;
          err.response = {
            status: 401,
            data: { success: false, message: 'Token expired', error: 'TOKEN_EXPIRED' },
          };
          throw err;
        }
        return {
          status: 200,
          data: { success: true, data: { user: { _id: 'ok' } } },
          headers: {},
          config,
        };
      });

      const payload = await client.get('/auth/me');

      assert.equal(payload.success, true);
      assert.equal(payload.data.user._id, 'ok');
      assert.deepEqual(getIdTokenCalls, [false, true]);
      assert.deepEqual(seenAuthHeaders, [
        'Bearer stale-jwt-token',
        'Bearer refreshed-jwt-token',
      ]);
    });

    test('prevents infinite retry loop when retried request also returns TOKEN_EXPIRED', async () => {
      let adapterCalls = 0;
      let forceRefreshCount = 0;

      const mockUser = {
        getIdToken: async (forceRefresh = false) => {
          if (forceRefresh) forceRefreshCount += 1;
          return forceRefresh ? 'refreshed-still-bad' : 'stale-jwt';
        },
      };

      const client = createMockClient(mockUser, async (config) => {
        adapterCalls += 1;
        const err = new Error('Still expired');
        err.config = config;
        err.response = {
          status: 401,
          data: { success: false, message: 'Unauthorized: Token expired', error: 'TOKEN_EXPIRED' },
        };
        throw err;
      });

      await assert.rejects(
        () => client.get('/auth/me'),
        (err) => {
          assert.equal(err.status, 401);
          assert.equal(err.details, 'TOKEN_EXPIRED');
          return true;
        }
      );

      assert.equal(adapterCalls, 2, 'Initial attempt + 1 forced-refresh retry only');
      assert.equal(forceRefreshCount, 1);
    });

    test('never retries TOKEN_REVOKED or INVALID_TOKEN', async () => {
      for (const errorCode of ['TOKEN_REVOKED', 'INVALID_TOKEN']) {
        let adapterCalls = 0;
        let forceRefreshCalls = 0;

        const mockUser = {
          getIdToken: async (forceRefresh = false) => {
            if (forceRefresh) forceRefreshCalls += 1;
            return 'initial-token';
          },
        };

        const client = createMockClient(mockUser, async (config) => {
          adapterCalls += 1;
          const err = new Error(`Rejected: ${errorCode}`);
          err.config = config;
          err.response = {
            status: 401,
            data: { success: false, message: `Rejected: ${errorCode}`, error: errorCode },
          };
          throw err;
        });

        await assert.rejects(
          () => client.get('/profile/me'),
          (err) => {
            assert.equal(err.status, 401);
            assert.equal(err.details, errorCode);
            return true;
          }
        );

        assert.equal(adapterCalls, 1, `${errorCode} must not retry`);
        assert.equal(forceRefreshCalls, 0);
      }
    });

    test('getIdToken failure rejects protected requests before sending unauthenticated HTTP request', async () => {
      let adapterCalls = 0;

      const mockUser = {
        getIdToken: async () => {
          const err = new Error('Firebase network request failed');
          err.code = 'auth/network-request-failed';
          throw err;
        },
      };

      const client = createMockClient(mockUser, async () => {
        adapterCalls += 1;
        return { status: 200, data: { success: true }, headers: {}, config: {} };
      });

      await assert.rejects(
        () => client.get('/applications'),
        (err) => {
          assert.equal(err.status, 401);
          assert.equal(err.isAuthTokenError, true);
          assert.equal(err.code, 'auth/network-request-failed');
          return true;
        }
      );

      assert.equal(
        adapterCalls,
        0,
        'Protected HTTP request must NOT be sent without Authorization header when getIdToken fails'
      );
    });

    test('distinguishes network/timeout errors from HTTP 500 server errors cleanly', () => {
      const networkErr = normalizeApiError({
        message: 'Network Error',
        code: 'ERR_NETWORK',
      });
      assert.equal(networkErr.status, 0);
      assert.equal(networkErr.isNetworkError, true);
      assert.equal(networkErr.isTimeout, false);
      assert.equal(networkErr.message, 'Network Error');

      const timeoutErr = normalizeApiError({
        message: 'timeout of 60000ms exceeded',
        code: 'ECONNABORTED',
      });
      assert.equal(timeoutErr.status, 408);
      assert.equal(timeoutErr.isNetworkError, true);
      assert.equal(timeoutErr.isTimeout, true);

      const server500Err = normalizeApiError({
        response: {
          status: 500,
          data: { message: 'Internal sync error', error: 'USER_SYNC_FAILED' },
        },
      });
      assert.equal(server500Err.status, 500);
      assert.equal(server500Err.details, 'USER_SYNC_FAILED');
      assert.equal(server500Err.isNetworkError, false);
      assert.equal(server500Err.isTimeout, false);
    });
  });

  describe('4. AuthProvider Consumer Backward Compatibility', () => {
    test('AuthProvider exposes existing API plus isSyncing and syncError without breaking consumers', () => {
      let observedContext = null;
      const Consumer = () => {
        observedContext = useAuth();
        return React.createElement('span', null, 'ok');
      };

      const html = renderToStaticMarkup(
        React.createElement(AuthProvider, null, React.createElement(Consumer))
      );

      assert.equal(html, '<span>ok</span>');
      assert.equal(observedContext.currentUser, null);
      assert.equal(observedContext.mongoUser, null);
      assert.equal(observedContext.isSyncing, false);
      assert.equal(observedContext.syncError, null);
      assert.equal(typeof observedContext.syncUser, 'function');
      assert.equal(typeof observedContext.login, 'function');
      assert.equal(typeof observedContext.signup, 'function');
      assert.equal(typeof observedContext.logout, 'function');
      assert.equal(typeof observedContext.getIdToken, 'function');
      assert.equal(typeof observedContext.formatAuthError, 'function');
    });
  });

  describe('5. Step 2 Defect Regression Tests — Sync Race, Timers & Account Switching', () => {
    test('old generation finishing cannot clear a newer generation in-flight promise', async () => {
      let callCount = 0;
      let finishEvents = 0;
      const deferredResolvers = [];

      const coordinator = createUserSyncCoordinator({
        maxRetries: 0,
        getMeFn: () => {
          callCount += 1;
          return new Promise((resolve) => {
            deferredResolvers.push(resolve);
          });
        },
        onSyncFinish: () => {
          finishEvents += 1;
        },
      });

      const gen0Promise = coordinator.sync();
      assert.equal(coordinator.isInFlight(), true);

      // Logout / account switch resets generation while Gen 0 is still awaiting network
      coordinator.reset();
      assert.equal(coordinator.isInFlight(), false);

      const gen1Promise = coordinator.sync();
      assert.equal(coordinator.isInFlight(), true);

      // Resolve Gen 0 BEFORE Gen 1 completes
      deferredResolvers[0]({
        data: { user: { _id: 'old-user', email: 'old@example.com' } },
      });
      const gen0Result = await gen0Promise;
      assert.equal(gen0Result, null, 'Stale Gen 0 sync must resolve to null');

      // Gen 1's in-flight promise MUST still be intact and deduplicated!
      assert.equal(coordinator.isInFlight(), true);
      assert.equal(finishEvents, 0, 'Stale Gen 0 must not trigger onSyncFinish for Gen 1');

      const dedupGen1Promise = coordinator.sync();
      assert.equal(callCount, 2, 'Shared Gen 1 in-flight promise must prevent a duplicate call');

      deferredResolvers[1]({
        data: { user: { _id: 'new-user', email: 'new@example.com' } },
      });

      const [res1, res2] = await Promise.all([gen1Promise, dedupGen1Promise]);
      assert.equal(res1._id, 'new-user');
      assert.equal(res2._id, 'new-user');
      assert.equal(coordinator.isInFlight(), false);
      assert.equal(finishEvents, 1);
    });

    test('reconcileUidTransition resets sync on direct UID switch without breaking same-UID refresh', () => {
      let resetCount = 0;
      let clearCount = 0;
      const coordinator = {
        reset: () => {
          resetCount += 1;
        },
      };

      const initial = reconcileUidTransition({
        prevUid: null,
        nextUid: 'uid-A',
        syncCoordinator: coordinator,
        clearUserState: () => {
          clearCount += 1;
        },
      });
      assert.deepEqual(initial, { activeUid: 'uid-A', switched: false });
      assert.equal(resetCount, 0);

      // Same-user token refresh / re-emission preserves coordinator & state
      const sameUser = reconcileUidTransition({
        prevUid: 'uid-A',
        nextUid: 'uid-A',
        syncCoordinator: coordinator,
        clearUserState: () => {
          clearCount += 1;
        },
      });
      assert.deepEqual(sameUser, { activeUid: 'uid-A', switched: false });
      assert.equal(resetCount, 0);
      assert.equal(clearCount, 0);

      // Direct switch uid-A -> uid-B without intermediate null invalidates old sync & clears state
      const directSwitch = reconcileUidTransition({
        prevUid: 'uid-A',
        nextUid: 'uid-B',
        syncCoordinator: coordinator,
        clearUserState: () => {
          clearCount += 1;
        },
      });
      assert.deepEqual(directSwitch, { activeUid: 'uid-B', switched: true });
      assert.equal(resetCount, 1);
      assert.equal(clearCount, 1);
    });

    test('logout cancels pending real retry timers immediately without firing follow-up retries', async () => {
      let getMeCalls = 0;

      const coordinator = createUserSyncCoordinator({
        maxRetries: 2,
        baseDelayMs: 5000, // Large backoff to prove reset cancels real setTimeout immediately
        getMeFn: async () => {
          getMeCalls += 1;
          throw { status: 503, message: 'Service Unavailable' };
        },
      });

      const startedAt = Date.now();
      const syncPromise = coordinator.sync();

      // Allow attempt 1 to fail and enter the 5000ms retry sleep
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(getMeCalls, 1);
      assert.equal(coordinator.hasPendingTimer(), true);

      // Simulate logout reset()
      coordinator.reset();

      const result = await syncPromise;
      const elapsedMs = Date.now() - startedAt;

      assert.equal(result, null);
      assert.equal(coordinator.hasPendingTimer(), false);
      assert.equal(getMeCalls, 1, 'Cancelled retry timer must never invoke attempt 2');
      assert.ok(elapsedMs < 500, `Expected immediate cancellation, took ${elapsedMs}ms`);
    });

    test('AuthProvider direct account switch invalidates old sync and unmount cleans up retry timers', async () => {
      let authChangeCallback = null;
      let unsubscribed = false;
      let syncAttemptCount = 0;
      let authSwitchMode = 'slow-fail';
      const pendingResolveA = [];

      const createLifecycleHarness = () => {
        const states = [];
        const refs = [];
        const effects = [];
        const cleanups = [];
        let stateIdx = 0;
        let refIdx = 0;
        let effectIdx = 0;
        let capturedContextValue = null;

        const mockReact = {
          createContext: (def) => ({
            Provider: ({ value }) => {
              capturedContextValue = value;
              return null;
            },
            _defaultValue: def,
          }),
          useContext: () => capturedContextValue,
          useState: (init) => {
            const idx = stateIdx++;
            if (!(idx in states)) {
              states[idx] = typeof init === 'function' ? init() : init;
            }
            const setState = (val) => {
              states[idx] = typeof val === 'function' ? val(states[idx]) : val;
            };
            return [states[idx], setState];
          },
          useRef: (init) => {
            const idx = refIdx++;
            if (!(idx in refs)) {
              refs[idx] = { current: init };
            }
            return refs[idx];
          },
          useCallback: (fn) => fn,
          useEffect: (fn) => {
            const idx = effectIdx++;
            if (!(idx in effects)) {
              effects[idx] = fn;
            }
          },
          createElement: (Comp, props) => {
            if (typeof Comp === 'function') {
              return Comp(props || {});
            }
            if (props && 'value' in props) {
              capturedContextValue = props.value;
            }
            return null;
          },
        };

        return {
          mockReact,
          mount: (Component) => {
            stateIdx = 0;
            refIdx = 0;
            effectIdx = 0;
            Component({ children: null });
            for (const eff of effects) {
              const c = eff();
              if (typeof c === 'function') cleanups.push(c);
            }
          },
          rerender: (Component) => {
            stateIdx = 0;
            refIdx = 0;
            effectIdx = 0;
            Component({ children: null });
          },
          unmount: () => {
            while (cleanups.length) {
              cleanups.pop()();
            }
          },
          getValue: () => capturedContextValue,
        };
      };

      const harness = createLifecycleHarness();

      globalThis.__lifecycleTestEnv = {
        React: harness.mockReact,
        registerOnAuthStateChanged: (cb) => {
          authChangeCallback = cb;
          return () => {
            unsubscribed = true;
          };
        },
        getMe: async () => {
          syncAttemptCount += 1;
          if (authSwitchMode === 'uid-A-pending') {
            return new Promise((resolve) => pendingResolveA.push(resolve));
          }
          if (authSwitchMode === 'uid-B-ok') {
            return {
              data: {
                user: { _id: 'mongo-B', firebaseUid: 'uid-B', email: 'b@example.com' },
                hasResume: true,
                hasProfile: true,
                onboardingCompleted: true,
              },
            };
          }
          throw { status: 503, message: 'Backend warming up' };
        },
      };

      const lifecycleModule = await loadClientModuleWithMocks('src/context/AuthContext.jsx', {
        firebaseMock: `
          export const auth = { currentUser: null };
          export const googleProvider = {};
          export const isFirebaseConfigured = true;
          export const getIdToken = async () => 'tok';
          export default {};
        `,
        firebaseSdkMock: `
          export const onAuthStateChanged = (_auth, cb) => globalThis.__lifecycleTestEnv.registerOnAuthStateChanged(cb);
          export const signInWithPopup = async () => ({});
          export const signInWithEmailAndPassword = async () => ({});
          export const createUserWithEmailAndPassword = async () => ({});
          export const sendPasswordResetEmail = async () => {};
          export const updateProfile = async () => {};
          export const signOut = async () => {};
        `,
        apiMock: `
          export const authService = {
            getMe: () => globalThis.__lifecycleTestEnv.getMe(),
          };
        `,
        reactMock: `
          const R = globalThis.__lifecycleTestEnv.React;
          export default R;
          export const createContext = R.createContext;
          export const useContext = R.useContext;
          export const useState = R.useState;
          export const useEffect = R.useEffect;
          export const useRef = R.useRef;
          export const useCallback = R.useCallback;
        `,
      });

      const { AuthProvider: LiveAuthProvider } = lifecycleModule;
      harness.mount(LiveAuthProvider);

      // 1. User A signs in while User A's sync is slow/in-flight
      authSwitchMode = 'uid-A-pending';
      const userAPromise = authChangeCallback({ uid: 'uid-A', email: 'a@example.com' });
      await new Promise((r) => setTimeout(r, 10));

      // 2. Direct account switch to User B (no intermediate null)
      authSwitchMode = 'uid-B-ok';
      await authChangeCallback({ uid: 'uid-B', email: 'b@example.com' });
      harness.rerender(LiveAuthProvider);
      assert.equal(harness.getValue().mongoUser._id, 'mongo-B');

      // Stale User A sync resolving afterwards must NOT overwrite User B's mongoUser!
      pendingResolveA[0]({
        data: { user: { _id: 'mongo-A-stale', firebaseUid: 'uid-A' } },
      });
      await userAPromise;
      harness.rerender(LiveAuthProvider);
      assert.equal(harness.getValue().mongoUser._id, 'mongo-B');

      // 3. Switch to User C with 503 retry timer, then unmount AuthProvider
      authSwitchMode = 'slow-fail';
      const attemptsBeforeUnmount = syncAttemptCount;
      const userCPromise = authChangeCallback({ uid: 'uid-C', email: 'c@example.com' });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(syncAttemptCount, attemptsBeforeUnmount + 1);

      harness.unmount();
      await userCPromise;

      assert.equal(unsubscribed, true);
      assert.equal(
        syncAttemptCount,
        attemptsBeforeUnmount + 1,
        'Unmount must cancel pending retry timer cleanly without extra retry attempts'
      );

      delete globalThis.__lifecycleTestEnv;
    });
  });

  describe('6. Step 2 Defect Regression Tests — api.js Low-Priority Fixes', () => {
    const createMockClient = (getCurrentUser, adapterImpl) => {
      const instance = axios.create({
        baseURL: 'http://localhost:5000/api',
        adapter: adapterImpl,
      });
      configureApiInterceptors(instance, () => ({ currentUser: getCurrentUser() }));
      return instance;
    };

    test('health endpoint with query parameters or trailing slash stays public when getIdToken fails', async () => {
      const seenUrls = [];
      const failingUser = {
        uid: 'u-health',
        getIdToken: async () => {
          throw new Error('Firebase offline');
        },
      };

      const client = createMockClient(
        () => failingUser,
        async (config) => {
          seenUrls.push(config.url);
          return { status: 200, data: { status: 'healthy' }, headers: {}, config };
        }
      );

      const res1 = await client.get('/health?t=123&probe=1');
      const res2 = await client.get('/api/health/?check=db#top');
      assert.equal(res1.status, 'healthy');
      assert.equal(res2.status, 'healthy');
      assert.deepEqual(seenUrls, ['/health?t=123&probe=1', '/api/health/?check=db#top']);

      await assert.rejects(() => client.get('/jobs/health-check?q=1'), { status: 401 });
      assert.equal(seenUrls.length, 2, 'Protected path mentioning health-check must still require token');
    });

    test('replaces lowercase authorization headers cleanly on attach and TOKEN_EXPIRED retry', async () => {
      const observedHeaders = [];

      const mockUser = {
        uid: 'u-headers',
        getIdToken: async (force = false) => (force ? 'fresh-upper-token' : 'initial-upper-token'),
      };

      const client = createMockClient(
        () => mockUser,
        async (config) => {
          const serialized =
            typeof config.headers.toJSON === 'function' ? config.headers.toJSON() : { ...config.headers };
          const authKeys = Object.keys(serialized).filter((k) => k.toLowerCase() === 'authorization');
          observedHeaders.push({
            authKeyCount: authKeys.length,
            authValue: serialized[authKeys[0]],
          });
          if (serialized[authKeys[0]] === 'Bearer initial-upper-token') {
            const err = new Error('Expired');
            err.config = config;
            err.response = { status: 401, data: { error: 'TOKEN_EXPIRED' } };
            throw err;
          }
          return { status: 200, data: { ok: true }, headers: {}, config };
        }
      );

      // Lowercase authorization header passed by caller
      await client.get('/profile/me', {
        headers: { authorization: 'Bearer stale-plain-lowercase' },
      });

      assert.deepEqual(observedHeaders, [
        { authKeyCount: 1, authValue: 'Bearer initial-upper-token' },
        { authKeyCount: 1, authValue: 'Bearer fresh-upper-token' },
      ]);
    });

    test('concurrent TOKEN_EXPIRED refreshes share one promise only for same UID, never across different UIDs', async () => {
      let currentActiveUser = null;
      let sameUidRefreshCalls = 0;

      const userSame = {
        uid: 'uid-same',
        getIdToken: async (force = false) => {
          if (!force) return 'stale-same';
          sameUidRefreshCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return 'fresh-same';
        },
      };
      currentActiveUser = userSame;

      const sameClient = createMockClient(
        () => currentActiveUser,
        async (config) => {
          const authHeader = config.headers.get?.('Authorization') || config.headers.Authorization;
          if (authHeader === 'Bearer stale-same') {
            const err = new Error('Expired');
            err.config = config;
            err.response = { status: 401, data: { error: 'TOKEN_EXPIRED' } };
            throw err;
          }
          return { status: 200, data: { tokenUsed: authHeader }, headers: {}, config };
        }
      );

      const [sameRes1, sameRes2] = await Promise.all([
        sameClient.get('/jobs'),
        sameClient.get('/profile/me'),
      ]);
      assert.equal(sameUidRefreshCalls, 1, 'Same UID concurrent refreshes must coalesce to 1 call');
      assert.equal(sameRes1.tokenUsed, 'Bearer fresh-same');
      assert.equal(sameRes2.tokenUsed, 'Bearer fresh-same');

      // Different UIDs concurrent refresh test
      let refreshACalls = 0;
      let refreshBCalls = 0;

      const userA = {
        uid: 'uid-alpha',
        getIdToken: async (force = false) => {
          if (!force) return 'stale-A';
          refreshACalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return 'fresh-A';
        },
      };
      const userB = {
        uid: 'uid-beta',
        getIdToken: async (force = false) => {
          if (!force) return 'stale-B';
          refreshBCalls += 1;
          await new Promise((r) => setTimeout(r, 5));
          return 'fresh-B';
        },
      };

      const multiUserClient = createMockClient(
        () => currentActiveUser,
        async (config) => {
          const authHeader = config.headers.get?.('Authorization') || config.headers.Authorization;
          if (authHeader === 'Bearer stale-A' || authHeader === 'Bearer stale-B') {
            const err = new Error('Expired');
            err.config = config;
            err.response = { status: 401, data: { error: 'TOKEN_EXPIRED' } };
            throw err;
          }
          return { status: 200, data: { tokenUsed: authHeader }, headers: {}, config };
        }
      );

      currentActiveUser = userA;
      const reqA = multiUserClient.get('/resumes/me');
      await new Promise((r) => setTimeout(r, 5));
      currentActiveUser = userB;
      const reqB = multiUserClient.get('/applications');

      const [resA, resB] = await Promise.all([reqA, reqB]);
      assert.equal(refreshACalls, 1);
      assert.equal(refreshBCalls, 1);
      assert.equal(resA.tokenUsed, 'Bearer fresh-A');
      assert.equal(resB.tokenUsed, 'Bearer fresh-B');
    });
  });
});
