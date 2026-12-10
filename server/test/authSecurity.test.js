import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { requireAuth, createRequireAuth } from '../src/middleware/authMiddleware.js';
import { findOrCreateUserFromFirebase } from '../src/services/userService.js';
import { getCurrentUser } from '../src/controllers/authController.js';
import app from '../src/app.js';
import User from '../src/models/User.js';
import Resume from '../src/models/Resume.js';
import Profile from '../src/models/Profile.js';
import { env, isDevAuthBypassAllowed } from '../src/config/env.js';
import { verifyProductionFirebaseConfig } from '../src/config/firebase.js';

describe('Authentication Security & Bypass Regression Tests', () => {
  let originalNodeEnv;
  let originalBypassFlag;
  let originalVercel;
  let originalRender;

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalBypassFlag = process.env.ALLOW_DEV_AUTH_BYPASS;
    originalVercel = process.env.VERCEL;
    originalRender = process.env.RENDER;
  });

  afterEach(() => {
    if (originalNodeEnv !== undefined) {
      process.env.NODE_ENV = originalNodeEnv;
    } else {
      delete process.env.NODE_ENV;
    }

    if (originalBypassFlag !== undefined) {
      process.env.ALLOW_DEV_AUTH_BYPASS = originalBypassFlag;
    } else {
      delete process.env.ALLOW_DEV_AUTH_BYPASS;
    }

    if (originalVercel !== undefined) {
      process.env.VERCEL = originalVercel;
    } else {
      delete process.env.VERCEL;
    }

    if (originalRender !== undefined) {
      process.env.RENDER = originalRender;
    } else {
      delete process.env.RENDER;
    }
  });

  const createMockReqRes = (authHeader) => {
    const req = {
      headers: {
        authorization: authHeader,
      },
    };

    let statusCode = null;
    let jsonPayload = null;

    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        jsonPayload = payload;
        return this;
      },
    };

    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    return {
      req,
      res,
      next,
      getStatusCode: () => statusCode,
      getJsonPayload: () => jsonPayload,
      isNextCalled: () => nextCalled,
    };
  };

  describe('1. Forged and Unsigned Token Rejection', () => {
    test('never accepts a JWT merely by decoding its unverified payload', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.ALLOW_DEV_AUTH_BYPASS;

      // Construct an unsigned 3-part JWT mimicking a Firebase token
      const headerB64 = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          user_id: 'forged-attacker-uid-999',
          email: 'attacker@malicious.com',
          name: 'Forged User',
        })
      ).toString('base64');
      const fakeToken = `${headerB64}.${payloadB64}.fake_unverified_signature`;

      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(
        `Bearer ${fakeToken}`
      );

      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false, 'Unsigned/forged JWT must never proceed to next()');
      assert.equal(req.user, undefined, 'req.user must not be set from unverified payload');
      assert.ok(
        getStatusCode() === 401 || getStatusCode() === 503,
        `Expected 401 or 503, got ${getStatusCode()}`
      );
      assert.equal(getJsonPayload().success, false);
    });

    test('rejects forged JWT even if ALLOW_DEV_AUTH_BYPASS=true is set', async () => {
      process.env.NODE_ENV = 'development';
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';

      const payloadB64 = Buffer.from(
        JSON.stringify({ user_id: 'admin-super-user', email: 'admin@company.com' })
      ).toString('base64');
      const fakeToken = `eyJhbGciOiJIUzI1NiJ9.${payloadB64}.forged_signature`;

      const { req, res, next, isNextCalled } = createMockReqRes(`Bearer ${fakeToken}`);

      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false, 'Bypass must strictly apply only to demo-token, not arbitrary JWTs');
      assert.equal(req.user, undefined);
    });
  });

  describe('2. Missing NODE_ENV Environment Safety', () => {
    test('disables dev bypass when NODE_ENV is unset/missing even if ALLOW_DEV_AUTH_BYPASS=true', async () => {
      delete process.env.NODE_ENV;
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';

      assert.equal(isDevAuthBypassAllowed(), false, 'Must not allow bypass when NODE_ENV is missing');
      assert.equal(env.allowDevAuthBypass, false);

      const { req, res, next, isNextCalled } = createMockReqRes('Bearer demo-token-user123');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false, 'Demo token must be rejected when NODE_ENV is missing');
      assert.equal(req.user, undefined);
    });
  });

  describe('3. Production Environment Lockdown', () => {
    test('never allows auth bypass in production even when ALLOW_DEV_AUTH_BYPASS=true', async () => {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';

      assert.equal(isDevAuthBypassAllowed(), false);
      assert.equal(env.allowDevAuthBypass, false);
      assert.equal(env.isProduction, true);

      const { req, res, next, isNextCalled } = createMockReqRes('Bearer demo-token-attacker');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false, 'Production must never authenticate demo tokens');
      assert.equal(req.user, undefined);
    });

    test('detects production platform indicators and locks down bypass', async () => {
      process.env.NODE_ENV = 'development';
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';
      process.env.RENDER = 'true';

      assert.equal(env.isProduction, true);
      assert.equal(isDevAuthBypassAllowed(), false);
      assert.equal(env.allowDevAuthBypass, false);
    });
  });

  describe('4. Explicitly Enabled Local Demo Mode', () => {
    test('accepts demo-token when ALLOW_DEV_AUTH_BYPASS=true in explicit local development', async () => {
      process.env.NODE_ENV = 'development';
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';
      delete process.env.RENDER;
      delete process.env.VERCEL;

      assert.equal(env.allowDevAuthBypass, true);

      const { req, res, next, isNextCalled } = createMockReqRes('Bearer demo-token-alice');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), true);
      assert.equal(req.user.uid, 'alice');
      assert.equal(req.user.email, 'alice@example.com');
      assert.equal(req.user.isDemo, true);
    });

    test('rejects demo-token when ALLOW_DEV_AUTH_BYPASS is not set or false', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.ALLOW_DEV_AUTH_BYPASS;

      assert.equal(env.allowDevAuthBypass, false);

      const { req, res, next, isNextCalled } = createMockReqRes('Bearer demo-token-alice');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false, 'Demo token must be rejected when bypass flag is absent');
      assert.equal(req.user, undefined);
    });
  });

  describe('5. Production Startup Verification', () => {
    test('verifyProductionFirebaseConfig fails closed in production when credentials are unconfigured', () => {
      process.env.NODE_ENV = 'production';

      assert.throws(
        () => {
          verifyProductionFirebaseConfig(null);
        },
        /Firebase Admin authentication failed to initialize in production environment/
      );
    });

    test('verifyProductionFirebaseConfig does not throw when not in production', () => {
      process.env.NODE_ENV = 'development';

      // In development, does not abort server startup
      assert.doesNotThrow(() => {
        verifyProductionFirebaseConfig(null);
      });
    });
  });

  describe('6. Authorization Header Structure Validation', () => {
    test('rejects request with missing authorization header', async () => {
      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(undefined);
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(getJsonPayload().error, 'TOKEN_MISSING');
    });

    test('rejects request with non-Bearer authorization scheme', async () => {
      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes('Basic dXNlcjpwYXNz');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(getJsonPayload().error, 'TOKEN_MISSING');
    });

    test('rejects request with empty Bearer token', async () => {
      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes('Bearer    ');
      await requireAuth(req, res, next);

      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(getJsonPayload().error, 'TOKEN_EMPTY');
    });
  });

  describe('7. Concurrent MongoDB User Sync & Data Preservation', () => {
    test('handles two simultaneous first-time user creation calls cleanly via atomic upsert', async () => {
      const origFindOne = User.findOne;
      const origFindOneAndUpdate = User.findOneAndUpdate;

      let storedUser = null;
      let upsertCalls = 0;

      User.findOne = async ({ firebaseUid }) => {
        if (storedUser && storedUser.firebaseUid === firebaseUid) {
          return storedUser;
        }
        return null;
      };

      User.findOneAndUpdate = async ({ firebaseUid }, update) => {
        upsertCalls += 1;
        // Simulate asynchronous delay during concurrent startup
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (!storedUser) {
          const inserted = update.$setOnInsert;
          storedUser = {
            _id: '507f1f77bcf86cd799439011',
            ...inserted,
            save: async () => storedUser,
          };
        }
        return storedUser;
      };

      try {
        const firebaseUser = {
          uid: 'concurrent-uid-1',
          email: 'NewUser@Example.COM',
          name: 'New User',
          firebase: { sign_in_provider: 'google.com' },
        };

        const [userA, userB] = await Promise.all([
          findOrCreateUserFromFirebase(firebaseUser),
          findOrCreateUserFromFirebase(firebaseUser),
        ]);

        assert.equal(upsertCalls, 2);
        assert.equal(userA._id, '507f1f77bcf86cd799439011');
        assert.equal(userB._id, '507f1f77bcf86cd799439011');
        assert.equal(userA.email, 'newuser@example.com');
        assert.equal(userA.name, 'New User');
        assert.equal(userA.authProvider, 'google.com');
      } finally {
        User.findOne = origFindOne;
        User.findOneAndUpdate = origFindOneAndUpdate;
      }
    });

    test('recovers safely from E11000 duplicate-key race by re-fetching existing user', async () => {
      const origFindOne = User.findOne;
      const origFindOneAndUpdate = User.findOneAndUpdate;

      let existingRecord = null;
      let findOneCalls = 0;

      User.findOne = async ({ firebaseUid }) => {
        findOneCalls += 1;
        if (findOneCalls === 1) {
          return null; // Miss on initial fast check before losing race
        }
        return existingRecord && existingRecord.firebaseUid === firebaseUid ? existingRecord : null;
      };

      User.findOneAndUpdate = async ({ firebaseUid }, update) => {
        // Simulate winner committing just milliseconds before loser hits unique index collision
        existingRecord = {
          _id: '507f1f77bcf86cd799439012',
          ...update.$setOnInsert,
          save: async () => existingRecord,
        };
        const dupError = new Error('E11000 duplicate key error collection: users index: firebaseUid_1');
        dupError.code = 11000;
        throw dupError;
      };

      try {
        const user = await findOrCreateUserFromFirebase({
          uid: 'race-uid-2',
          email: 'race@example.com',
          name: 'Race Winner',
        });

        assert.equal(user._id, '507f1f77bcf86cd799439012');
        assert.equal(user.firebaseUid, 'race-uid-2');
        assert.equal(user.email, 'race@example.com');
      } finally {
        User.findOne = origFindOne;
        User.findOneAndUpdate = origFindOneAndUpdate;
      }
    });

    test('never overwrites existing user data with empty, undefined, or synthetic claims', async () => {
      const origFindOne = User.findOne;
      let saveCalled = false;

      const existingUser = {
        _id: '507f1f77bcf86cd799439013',
        firebaseUid: 'preserve-uid-3',
        name: 'Existing Candidate',
        email: 'candidate@example.com',
        authProvider: 'google.com',
        profileId: '507f1f77bcf86cd799439099',
        onboardingCompleted: true,
        save: async () => {
          saveCalled = true;
          return existingUser;
        },
      };

      User.findOne = async () => existingUser;

      try {
        const user = await findOrCreateUserFromFirebase({
          uid: 'preserve-uid-3',
          email: '',
          name: undefined,
          displayName: '',
          // No firebase.sign_in_provider supplied
        });

        assert.equal(saveCalled, false);
        assert.equal(user.name, 'Existing Candidate');
        assert.equal(user.email, 'candidate@example.com');
        assert.equal(user.authProvider, 'google.com');
        assert.equal(user.onboardingCompleted, true);
        assert.equal(user.profileId, '507f1f77bcf86cd799439099');
      } finally {
        User.findOne = origFindOne;
      }
    });
  });

  describe('8. Firebase Error Classification & Response Sanitization', () => {
    test('expired Firebase token still returns 401 TOKEN_EXPIRED', async () => {
      const authMiddleware = createRequireAuth({
        getAuth: () => ({
          verifyIdToken: async () => {
            const err = new Error('Firebase ID token has expired.');
            err.code = 'auth/id-token-expired';
            throw err;
          },
        }),
      });

      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(
        'Bearer expired-jwt-token'
      );
      await authMiddleware(req, res, next);

      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(getJsonPayload().error, 'TOKEN_EXPIRED');
    });

    test('invalid Firebase token still returns 401 INVALID_TOKEN', async () => {
      const authMiddleware = createRequireAuth({
        getAuth: () => ({
          verifyIdToken: async () => {
            const err = new Error('Decoding Firebase ID token failed.');
            err.code = 'auth/invalid-id-token';
            throw err;
          },
        }),
      });

      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(
        'Bearer malformed-jwt-token'
      );
      await authMiddleware(req, res, next);

      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(getJsonPayload().error, 'INVALID_TOKEN');
    });

    test('transient Firebase network/timeout errors return 503 AUTH_SERVICE_UNAVAILABLE without raw error leak', async () => {
      const transientErrors = [
        Object.assign(new Error('Error while making request: connect ETIMEDOUT 142.250.1.95:443'), {
          code: 'app/network-error',
        }),
        Object.assign(new Error('socket hang up during JWKS fetch'), { code: 'ECONNRESET' }),
        new Error('Request timeout while fetching public keys from googleapis.com'),
      ];

      for (const upstreamErr of transientErrors) {
        const authMiddleware = createRequireAuth({
          getAuth: () => ({
            verifyIdToken: async () => {
              throw upstreamErr;
            },
          }),
        });

        const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(
          'Bearer valid-shaped-token'
        );
        await authMiddleware(req, res, next);

        const payload = getJsonPayload();
        assert.equal(isNextCalled(), false);
        assert.equal(getStatusCode(), 503);
        assert.equal(payload.error, 'AUTH_SERVICE_UNAVAILABLE');
        assert.equal(JSON.stringify(payload).includes('142.250.1.95'), false);
        assert.equal(JSON.stringify(payload).includes('googleapis.com'), false);
        assert.equal(JSON.stringify(payload).includes('JWKS'), false);
      }
    });

    test('unknown Firebase verification error returns 401 AUTH_FAILED without exposing raw error details', async () => {
      const sensitiveDetail = 'Internal cert store path /var/secrets/firebase-sa.json invalid';
      const authMiddleware = createRequireAuth({
        getAuth: () => ({
          verifyIdToken: async () => {
            const err = new Error(sensitiveDetail);
            err.code = 'auth/custom-unknown-failure';
            throw err;
          },
        }),
      });

      const { req, res, next, getStatusCode, getJsonPayload, isNextCalled } = createMockReqRes(
        'Bearer unknown-fail-token'
      );
      await authMiddleware(req, res, next);

      const payload = getJsonPayload();
      assert.equal(isNextCalled(), false);
      assert.equal(getStatusCode(), 401);
      assert.equal(payload.error, 'AUTH_FAILED');
      assert.equal(JSON.stringify(payload).includes('/var/secrets'), false);
      assert.equal(JSON.stringify(payload).includes(sensitiveDetail), false);
    });
  });

  describe('9. /api/auth/me Synchronization, Concurrency & Error Sanitization', () => {
    test('getCurrentUser runs Resume and Profile lookups concurrently and preserves response structure', async () => {
      const origUserFindOne = User.findOne;
      const origResumeFindOne = Resume.findOne;
      const origProfileFindOne = Profile.findOne;

      const callOrder = [];

      User.findOne = async () => ({
        _id: '507f1f77bcf86cd799439021',
        firebaseUid: 'me-uid-1',
        name: 'Sync Candidate',
        email: 'sync@example.com',
        authProvider: 'password',
        onboardingCompleted: true,
        save: async function save() {
          return this;
        },
      });

      Resume.findOne = () => ({
        sort: () => ({
          lean: async () => {
            callOrder.push('resume-start');
            await new Promise((r) => setTimeout(r, 15));
            callOrder.push('resume-end');
            return { storageUrl: 'https://cloudinary.example/resume.pdf', parsed: { rawText: 'ok' } };
          },
        }),
      });

      Profile.findOne = () => ({
        lean: async () => {
          callOrder.push('profile-start');
          await new Promise((r) => setTimeout(r, 15));
          callOrder.push('profile-end');
          return { completionPercentage: 80 };
        },
      });

      try {
        const req = {
          user: {
            uid: 'me-uid-1',
            email: 'sync@example.com',
            name: 'Sync Candidate',
          },
        };
        let statusCode = 200;
        let payload = null;
        const res = {
          status(code) {
            statusCode = code;
            return this;
          },
          json(body) {
            payload = body;
            return this;
          },
        };

        await getCurrentUser(req, res);

        assert.equal(statusCode, 200);
        assert.equal(payload.success, true);
        assert.equal(payload.data.hasResume, true);
        assert.equal(payload.data.hasProfile, true);
        assert.equal(payload.data.onboardingCompleted, true);
        assert.equal(payload.data.user.email, 'sync@example.com');
        // Both queries started before either finished -> proves concurrent Promise.all execution
        assert.deepEqual(callOrder.slice(0, 2), ['resume-start', 'profile-start']);
      } finally {
        User.findOne = origUserFindOne;
        Resume.findOne = origResumeFindOne;
        Profile.findOne = origProfileFindOne;
      }
    });

    test('/api/auth/me database failure returns 500 USER_SYNC_FAILED without exposing raw DB details', async () => {
      const origUserFindOne = User.findOne;
      const sensitiveDbMessage =
        'MongoNetworkError: failed to connect to server cluster0-shard-00-01.mongodb.net:27017';

      process.env.NODE_ENV = 'test';
      process.env.ALLOW_DEV_AUTH_BYPASS = 'true';
      delete process.env.RENDER;
      delete process.env.VERCEL;

      User.findOne = async () => {
        throw new Error(sensitiveDbMessage);
      };

      let server;
      try {
        server = app.listen(0);
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
          headers: {
            Authorization: 'Bearer demo-token-db-fail-test',
          },
        });
        const body = await response.json();

        assert.equal(response.status, 500);
        assert.equal(body.success, false);
        assert.equal(body.error, 'USER_SYNC_FAILED');
        assert.equal(JSON.stringify(body).includes('cluster0-shard'), false);
        assert.equal(JSON.stringify(body).includes('MongoNetworkError'), false);
        assert.equal(JSON.stringify(body).includes('27017'), false);
      } finally {
        User.findOne = origUserFindOne;
        if (server) server.close();
      }
    });
  });
});
