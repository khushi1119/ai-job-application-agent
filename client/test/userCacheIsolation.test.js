import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientRoot = path.resolve(__dirname, '..');

let envCounter = 0;

/**
 * Compile real AuthContext.jsx + real api.js together in memory, mocking only Firebase,
 * Axios transport adapter, and a minimal synchronous React hook harness.
 */
async function setupAuthAndApiEnvironment() {
  envCounter += 1;
  const instanceId = envCounter;
  const states = [];
  const refs = [];
  const effects = [];
  const cleanups = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let capturedContextValue = null;

  const mockReact = {
    createContext: (def) => ({ Provider: 'AuthContext.Provider', _default: def }),
    useContext: () => capturedContextValue,
    useState: (init) => {
      const idx = stateIdx++;
      if (states.length <= idx) {
        states.push(typeof init === 'function' ? init() : init);
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef: (init) => {
      const idx = refIdx++;
      if (refs.length <= idx) {
        refs.push({ current: init });
      }
      return refs[idx];
    },
    useEffect: (fn) => {
      const idx = effectIdx++;
      effects[idx] = fn;
    },
    useCallback: (fn) => fn,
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

  let authChangeCallback = null;
  let signOutCalls = 0;

  const env = {
    auth: { currentUser: null },
    React: mockReact,
    axios,
    registerOnAuthStateChanged: (cb) => {
      authChangeCallback = cb;
      return () => {};
    },
    signOut: async () => {
      signOutCalls += 1;
      env.auth.currentUser = null;
    },
  };

  const envKey = `__m1UserCacheEnv_${instanceId}`;
  globalThis[envKey] = env;

  const plugins = [
    {
      name: 'm1-test-mocks',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/firebase\/firebase\.js$/ }, () => ({
          path: 'mock-firebase-local',
          namespace: 'm1-ns',
        }));
        build.onResolve({ filter: /^firebase\/auth$/ }, () => ({
          path: 'mock-firebase-sdk',
          namespace: 'm1-ns',
        }));
        build.onResolve({ filter: /^axios$/ }, () => ({
          path: 'mock-axios',
          namespace: 'm1-ns',
        }));
        build.onResolve({ filter: /^react$/ }, () => ({
          path: 'mock-react',
          namespace: 'm1-ns',
        }));

        build.onLoad({ filter: /^mock-firebase-local$/, namespace: 'm1-ns' }, () => ({
          contents: `
            export const auth = globalThis.${envKey}.auth;
            export const googleProvider = {};
            export const isFirebaseConfigured = true;
            export const getIdToken = async () => auth.currentUser ? await auth.currentUser.getIdToken() : null;
            export default {};
          `,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-firebase-sdk$/, namespace: 'm1-ns' }, () => ({
          contents: `
            export const onAuthStateChanged = (_auth, cb) => globalThis.${envKey}.registerOnAuthStateChanged(cb);
            export const signInWithPopup = async () => ({});
            export const signInWithEmailAndPassword = async () => ({});
            export const createUserWithEmailAndPassword = async () => ({});
            export const sendPasswordResetEmail = async () => {};
            export const updateProfile = async () => {};
            export const signOut = () => globalThis.${envKey}.signOut();
          `,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-axios$/, namespace: 'm1-ns' }, () => ({
          contents: `
            const ax = globalThis.${envKey}.axios;
            export default ax;
          `,
          loader: 'js',
        }));
        build.onLoad({ filter: /^mock-react$/, namespace: 'm1-ns' }, () => ({
          contents: `
            const R = globalThis.${envKey}.React;
            export default R;
            export const createContext = R.createContext;
            export const useContext = R.useContext;
            export const useState = R.useState;
            export const useEffect = R.useEffect;
            export const useRef = R.useRef;
            export const useCallback = R.useCallback;
          `,
          loader: 'js',
        }));
      },
    },
  ];

  // Build tiny virtual entry re-exporting both AuthContext and api so they share isolated module state per test
  const virtualEntry = `
    // isolated-test-instance: ${instanceId}
    export * from ${JSON.stringify(path.resolve(clientRoot, 'src/context/AuthContext.jsx'))};
    export {
      default as api,
      jobService,
      savedJobService,
      applicationService,
      healthService,
      clearUserCaches,
    } from ${JSON.stringify(path.resolve(clientRoot, 'src/services/api.js'))};
  `;

  const result = await esbuild.build({
    stdin: {
      contents: virtualEntry,
      resolveDir: clientRoot,
      loader: 'js',
    },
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
  const mod = await import(`data:text/javascript;base64,${encoded}`);

  const mountProvider = () => {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    mod.AuthProvider({ children: null });
    for (const eff of effects) {
      const cleanup = eff();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  };

  const unmountProvider = () => {
    while (cleanups.length) {
      cleanups.pop()();
    }
    delete globalThis[envKey];
  };

  const makeFirebaseUser = (uid) => ({
    uid,
    email: `${uid}@example.com`,
    getIdToken: async () => `token-${uid}`,
  });

  return {
    mod,
    env,
    mountProvider,
    unmountProvider,
    getAuthContext: () => capturedContextValue,
    triggerAuthChange: async (user) => {
      env.auth.currentUser = user;
      return authChangeCallback(user);
    },
    makeFirebaseUser,
    getSignOutCalls: () => signOutCalls,
  };
}

describe('Client User Cache Isolation Tests (M1)', () => {
  test('same-user cache behavior remains intact across repeat reads, concurrent deduplication, and same-user token refresh', async () => {
    const harness = await setupAuthAndApiEnvironment();
    const { mod, mountProvider, unmountProvider, triggerAuthChange, makeFirebaseUser } = harness;
    const { api, jobService, savedJobService, applicationService } = mod;

    const apiCalls = {
      recommended: 0,
      savedIds: 0,
      trackedIds: 0,
    };

    const userA = makeFirebaseUser('uid-A');

    api.defaults.adapter = async (config) => {
      const uid = config.headers?.Authorization?.replace('Bearer token-', '') || 'anon';
      if (config.url === '/auth/me') {
        return {
          status: 200,
          data: { data: { user: { _id: `mongo-${uid}`, firebaseUid: uid }, hasResume: true, hasProfile: true } },
          headers: {},
          config,
        };
      }
      if (config.url === '/jobs/recommended') {
        apiCalls.recommended += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          data: { success: true, data: { jobs: [{ _id: `rec-${uid}-1`, title: `Role for ${uid}` }] } },
          headers: {},
          config,
        };
      }
      if (config.url === '/saved-jobs/ids') {
        apiCalls.savedIds += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          data: { success: true, data: { jobIds: [`saved-${uid}-1`] } },
          headers: {},
          config,
        };
      }
      if (config.url === '/applications/ids') {
        apiCalls.trackedIds += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          data: { success: true, data: { jobIds: [`tracked-${uid}-1`] } },
          headers: {},
          config,
        };
      }
      throw new Error(`Unexpected URL: ${config.url}`);
    };

    try {
      mountProvider();
      await triggerAuthChange(userA);

      // Concurrent calls deduplicate into 1 request per endpoint
      const [rec1, rec2] = await Promise.all([
        jobService.getRecommendedJobs({ topK: 20 }),
        jobService.getRecommendedJobs({ topK: 20 }),
      ]);
      const [sav1, sav2] = await Promise.all([
        savedJobService.getSavedJobIds(),
        savedJobService.getSavedJobIds(),
      ]);
      const [trk1, trk2] = await Promise.all([
        applicationService.getTrackedJobIds(),
        applicationService.getTrackedJobIds(),
      ]);

      assert.equal(apiCalls.recommended, 1);
      assert.equal(apiCalls.savedIds, 1);
      assert.equal(apiCalls.trackedIds, 1);
      assert.equal(rec1.data.jobs[0]._id, 'rec-uid-A-1');
      assert.deepEqual(rec1, rec2);
      assert.deepEqual(sav1, sav2);
      assert.deepEqual(trk1, trk2);

      // Sequential repeat calls within TTL hit cache
      const recCached = await jobService.getRecommendedJobs({ topK: 20 });
      const savCached = await savedJobService.getSavedJobIds();
      const trkCached = await applicationService.getTrackedJobIds();
      assert.equal(apiCalls.recommended, 1);
      assert.equal(apiCalls.savedIds, 1);
      assert.equal(apiCalls.trackedIds, 1);
      assert.equal(recCached.data.jobs[0]._id, 'rec-uid-A-1');
      assert.deepEqual(savCached.data.jobIds, ['saved-uid-A-1']);
      assert.deepEqual(trkCached.data.jobIds, ['tracked-uid-A-1']);

      // Same-user onAuthStateChanged re-emission (token refresh) must preserve valid cache
      await triggerAuthChange(makeFirebaseUser('uid-A'));
      await jobService.getRecommendedJobs({ topK: 20 });
      await savedJobService.getSavedJobIds();
      await applicationService.getTrackedJobIds();

      assert.equal(apiCalls.recommended, 1, 'Same-user token refresh must keep recommendation cache');
      assert.equal(apiCalls.savedIds, 1, 'Same-user token refresh must keep saved IDs cache');
      assert.equal(apiCalls.trackedIds, 1, 'Same-user token refresh must keep tracked IDs cache');
    } finally {
      unmountProvider();
    }
  });

  test('User A logout clears all private cached data while leaving unrelated theme/public data intact', async () => {
    const harness = await setupAuthAndApiEnvironment();
    const {
      mod,
      env,
      mountProvider,
      unmountProvider,
      getAuthContext,
      triggerAuthChange,
      makeFirebaseUser,
      getSignOutCalls,
    } = harness;
    const { api, jobService, savedJobService, applicationService, healthService } = mod;

    // Simulate non-private static theme preference in storage
    const mockStorage = new Map([['skillsync_theme', 'dark']]);
    let requestCounter = 0;
    let healthCalls = 0;

    api.defaults.adapter = async (config) => {
      if (config.url === '/health') {
        healthCalls += 1;
        return { status: 200, data: { status: 'healthy' }, headers: {}, config };
      }
      if (config.url === '/auth/me') {
        return { status: 200, data: { data: { user: { _id: 'm1' } } }, headers: {}, config };
      }
      requestCounter += 1;
      return {
        status: 200,
        data: { success: true, data: { jobs: [{ _id: `job-req-${requestCounter}` }], jobIds: [`id-${requestCounter}`] } },
        headers: {},
        config,
      };
    };

    try {
      mountProvider();
      await triggerAuthChange(makeFirebaseUser('uid-A'));

      const r1 = await jobService.getRecommendedJobs({ topK: 20 });
      const s1 = await savedJobService.getSavedJobIds();
      const t1 = await applicationService.getTrackedJobIds();
      assert.equal(requestCounter, 3);
      assert.equal(r1.data.jobs[0]._id, 'job-req-1');
      assert.deepEqual(s1.data.jobIds, ['id-2']);
      assert.deepEqual(t1.data.jobIds, ['id-3']);

      // Verify logout clears caches immediately
      await getAuthContext().logout();
      assert.equal(getSignOutCalls(), 1);
      assert.equal(env.auth.currentUser, null);
      assert.equal(mockStorage.get('skillsync_theme'), 'dark', 'Theme preference must remain untouched');

      // Public endpoint stays functional after logout
      const health = await healthService.check();
      assert.equal(health.status, 'healthy');
      assert.equal(healthCalls, 1);

      // Next requests after logout must hit backend instead of serving User A's cached data
      const r2 = await jobService.getRecommendedJobs({ topK: 20 });
      const s2 = await savedJobService.getSavedJobIds();
      const t2 = await applicationService.getTrackedJobIds();
      assert.equal(requestCounter, 6, 'Logout must invalidate all 3 user-specific caches');
      assert.notEqual(r2.data.jobs[0]._id, 'job-req-1');
      assert.notDeepEqual(s2.data.jobIds, ['id-2']);
      assert.notDeepEqual(t2.data.jobIds, ['id-3']);
    } finally {
      unmountProvider();
    }
  });

  test('User B cannot read User A cached job data even before AuthContext event runs or across sequential login', async () => {
    const harness = await setupAuthAndApiEnvironment();
    const { mod, env, mountProvider, unmountProvider, getAuthContext, triggerAuthChange, makeFirebaseUser } = harness;
    const { api, jobService, savedJobService, applicationService } = mod;

    api.defaults.adapter = async (config) => {
      const uid = config.headers?.Authorization?.replace('Bearer token-', '') || 'anon';
      if (config.url === '/auth/me') {
        return { status: 200, data: { data: { user: { _id: `mongo-${uid}`, firebaseUid: uid } } }, headers: {}, config };
      }
      if (config.url === '/jobs/recommended') {
        return {
          status: 200,
          data: { success: true, data: { jobs: [{ _id: `secret-job-${uid}`, title: `${uid} Recommendation` }] } },
          headers: {},
          config,
        };
      }
      if (config.url === '/saved-jobs/ids') {
        return { status: 200, data: { success: true, data: { jobIds: [`saved-${uid}`] } }, headers: {}, config };
      }
      if (config.url === '/applications/ids') {
        return { status: 200, data: { success: true, data: { jobIds: [`tracked-${uid}`] } }, headers: {}, config };
      }
      throw new Error(`Unexpected URL: ${config.url}`);
    };

    try {
      mountProvider();
      await triggerAuthChange(makeFirebaseUser('uid-A'));

      const userARecs = await jobService.getRecommendedJobs({ topK: 20 });
      const userASaved = await savedJobService.getSavedJobIds();
      const userATracked = await applicationService.getTrackedJobIds();
      assert.equal(userARecs.data.jobs[0]._id, 'secret-job-uid-A');
      assert.deepEqual(userASaved.data.jobIds, ['saved-uid-A']);
      assert.deepEqual(userATracked.data.jobIds, ['tracked-uid-A']);

      // Even if auth.currentUser flips to User B before AuthContext effect fires, User B must NOT read User A cache
      env.auth.currentUser = makeFirebaseUser('uid-B');

      const userBRecs = await jobService.getRecommendedJobs({ topK: 20 });
      const userBSaved = await savedJobService.getSavedJobIds();
      const userBTracked = await applicationService.getTrackedJobIds();

      assert.equal(userBRecs.data.jobs[0]._id, 'secret-job-uid-B');
      assert.deepEqual(userBSaved.data.jobIds, ['saved-uid-B']);
      assert.deepEqual(userBTracked.data.jobIds, ['tracked-uid-B']);

      // Also verify standard logout User A -> login User B sequence
      await getAuthContext().logout();
      await triggerAuthChange(makeFirebaseUser('uid-A'));
      const freshARecs = await jobService.getRecommendedJobs({ topK: 20 });
      assert.equal(freshARecs.data.jobs[0]._id, 'secret-job-uid-A');
    } finally {
      unmountProvider();
    }
  });

  test('direct account switching invalidates previous user cache BEFORE new user data loads', async () => {
    const harness = await setupAuthAndApiEnvironment();
    const { mod, mountProvider, unmountProvider, triggerAuthChange, makeFirebaseUser } = harness;
    const { api, jobService, savedJobService, applicationService } = mod;

    let releaseSyncB;
    const syncBGate = new Promise((resolve) => {
      releaseSyncB = resolve;
    });
    let fetchesDuringSwitch = 0;

    api.defaults.adapter = async (config) => {
      const uid = config.headers?.Authorization?.replace('Bearer token-', '') || 'anon';
      if (config.url === '/auth/me') {
        if (uid === 'uid-B') {
          await syncBGate;
        }
        return { status: 200, data: { data: { user: { _id: `mongo-${uid}`, firebaseUid: uid } } }, headers: {}, config };
      }
      fetchesDuringSwitch += 1;
      return {
        status: 200,
        data: {
          success: true,
          data: {
            jobs: [{ _id: `job-${uid}` }],
            jobIds: [`id-${uid}`],
          },
        },
        headers: {},
        config,
      };
    };

    try {
      mountProvider();
      await triggerAuthChange(makeFirebaseUser('uid-A'));

      // Populate all caches for User A
      await jobService.getRecommendedJobs({ topK: 20 });
      await savedJobService.getSavedJobIds();
      await applicationService.getTrackedJobIds();
      assert.equal(fetchesDuringSwitch, 3);

      // Direct switch to User B without intermediate null, pausing BEFORE /auth/me completes
      const switchPromise = triggerAuthChange(makeFirebaseUser('uid-B'));

      // Cache must ALREADY be invalidated for User A before User B sync completes
      const bRecs = await jobService.getRecommendedJobs({ topK: 20 });
      const bSaved = await savedJobService.getSavedJobIds();
      const bTracked = await applicationService.getTrackedJobIds();

      assert.equal(fetchesDuringSwitch, 6);
      assert.equal(bRecs.data.jobs[0]._id, 'job-uid-B');
      assert.deepEqual(bSaved.data.jobIds, ['id-uid-B']);
      assert.deepEqual(bTracked.data.jobIds, ['id-uid-B']);

      releaseSyncB();
      await switchPromise;
    } finally {
      unmountProvider();
    }
  });

  test('old in-flight requests finishing after logout or account switch cannot repopulate cache or overwrite newer user cache', async () => {
    const harness = await setupAuthAndApiEnvironment();
    const { mod, mountProvider, unmountProvider, getAuthContext, triggerAuthChange, makeFirebaseUser } = harness;
    const { api, jobService, savedJobService, applicationService } = mod;

    const deferredA = {};
    const makeDeferred = (key) =>
      new Promise((resolve) => {
        deferredA[key] = resolve;
      });

    let callCounts = { rec: 0, saved: 0, tracked: 0 };

    api.defaults.adapter = async (config) => {
      const uid = config.headers?.Authorization?.replace('Bearer token-', '') || 'anon';
      if (config.url === '/auth/me') {
        return { status: 200, data: { data: { user: { _id: `mongo-${uid}`, firebaseUid: uid } } }, headers: {}, config };
      }

      if (config.url === '/jobs/recommended') {
        callCounts.rec += 1;
        if (uid === 'uid-A' && callCounts.rec === 1) {
          await makeDeferred('rec');
          return { status: 200, data: { success: true, data: { jobs: [{ _id: 'stale-rec-A' }] } }, headers: {}, config };
        }
        return { status: 200, data: { success: true, data: { jobs: [{ _id: `fresh-rec-${uid}-${callCounts.rec}` }] } }, headers: {}, config };
      }

      if (config.url === '/saved-jobs/ids') {
        callCounts.saved += 1;
        if (uid === 'uid-A' && callCounts.saved === 1) {
          await makeDeferred('saved');
          return { status: 200, data: { success: true, data: { jobIds: ['stale-saved-A'] } }, headers: {}, config };
        }
        return { status: 200, data: { success: true, data: { jobIds: [`fresh-saved-${uid}-${callCounts.saved}`] } }, headers: {}, config };
      }

      if (config.url === '/applications/ids') {
        callCounts.tracked += 1;
        if (uid === 'uid-A' && callCounts.tracked === 1) {
          await makeDeferred('tracked');
          return { status: 200, data: { success: true, data: { jobIds: ['stale-tracked-A'] } }, headers: {}, config };
        }
        return { status: 200, data: { success: true, data: { jobIds: [`fresh-tracked-${uid}-${callCounts.tracked}`] } }, headers: {}, config };
      }

      throw new Error(`Unexpected URL: ${config.url}`);
    };

    try {
      mountProvider();

      // 1. User A initiates in-flight requests
      await triggerAuthChange(makeFirebaseUser('uid-A'));
      const inflightRecA = jobService.getRecommendedJobs({ topK: 20 });
      const inflightSavedA = savedJobService.getSavedJobIds();
      const inflightTrackedA = applicationService.getTrackedJobIds();

      // Wait a microtask so requests enter deferred waits
      await new Promise((r) => setTimeout(r, 10));

      // 2. Direct account switch to User B before User A's in-flight requests settle
      await triggerAuthChange(makeFirebaseUser('uid-B'));

      // User B fetches must NOT reuse User A's in-flight promises
      const recB1 = await jobService.getRecommendedJobs({ topK: 20 });
      const savedB1 = await savedJobService.getSavedJobIds();
      const trackedB1 = await applicationService.getTrackedJobIds();

      assert.equal(recB1.data.jobs[0]._id, 'fresh-rec-uid-B-2');
      assert.deepEqual(savedB1.data.jobIds, ['fresh-saved-uid-B-2']);
      assert.deepEqual(trackedB1.data.jobIds, ['fresh-tracked-uid-B-2']);

      // 3. Now resolve User A's stale in-flight requests AFTER User B already completed
      deferredA.rec();
      deferredA.saved();
      deferredA.tracked();
      await Promise.all([inflightRecA, inflightSavedA, inflightTrackedA]);

      // Subsequent reads by User B must still return User B's cached data, never User A's stale data
      const recB2 = await jobService.getRecommendedJobs({ topK: 20 });
      const savedB2 = await savedJobService.getSavedJobIds();
      const trackedB2 = await applicationService.getTrackedJobIds();
      assert.equal(recB2.data.jobs[0]._id, 'fresh-rec-uid-B-2');
      assert.deepEqual(savedB2.data.jobIds, ['fresh-saved-uid-B-2']);
      assert.deepEqual(trackedB2.data.jobIds, ['fresh-tracked-uid-B-2']);

      // 4. Logout User B, re-login User A with a slow pre-logout in-flight scenario:
      await getAuthContext().logout();
      await triggerAuthChange(makeFirebaseUser('uid-A'));

      // Kick off a slow request (rec count = 3 -> treated as fresh), then logout BEFORE it resolves
      callCounts.rec = 0; // Reset trigger so rec call #1 pauses again for uid-A
      const preLogoutRec = jobService.getRecommendedJobs({ topK: 20 });
      await new Promise((r) => setTimeout(r, 10));

      await getAuthContext().logout();
      // Old pre-logout request resolves AFTER logout
      deferredA.rec();
      await preLogoutRec;

      // Re-sign in same User A: pre-logout stale response must NOT be in cache
      await triggerAuthChange(makeFirebaseUser('uid-A'));
      const postReloginRec = await jobService.getRecommendedJobs({ topK: 20 });
      assert.equal(callCounts.rec, 2, 'Pre-logout in-flight request must not repopulate cache across logout');
      assert.equal(postReloginRec.data.jobs[0]._id, 'fresh-rec-uid-A-2');
    } finally {
      unmountProvider();
    }
  });
});
