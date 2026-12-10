import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env.js';
import app, { isOriginAllowed, corsOptions } from '../src/app.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { getJobs, getJob } from '../src/controllers/jobController.js';
import { getProfile, updateProfile } from '../src/controllers/profileController.js';
import { saveResume, getMyResume } from '../src/controllers/resumeController.js';
import {
  createApplicationHandler,
  getApplicationsHandler,
} from '../src/controllers/applicationController.js';
import { saveJobHandler, getSavedJobsHandler } from '../src/controllers/savedJobController.js';
import User from '../src/models/User.js';
import Profile from '../src/models/Profile.js';
import Resume from '../src/models/Resume.js';
import Application from '../src/models/Application.js';
import SavedJob from '../src/models/SavedJob.js';
import Job from '../src/models/Job.js';

describe('CORS & Security Headers Hardening Tests', () => {
  let origNodeEnv;
  let origClientUrl;
  let origAllowedOrigins;
  let origAllowProdLocalhost;

  beforeEach(() => {
    origNodeEnv = process.env.NODE_ENV;
    origClientUrl = process.env.CLIENT_URL;
    origAllowedOrigins = process.env.ALLOWED_ORIGINS;
    origAllowProdLocalhost = process.env.ALLOW_PRODUCTION_LOCALHOST;
  });

  afterEach(() => {
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;

    if (origClientUrl !== undefined) process.env.CLIENT_URL = origClientUrl;
    else delete process.env.CLIENT_URL;

    if (origAllowedOrigins !== undefined) process.env.ALLOWED_ORIGINS = origAllowedOrigins;
    else delete process.env.ALLOWED_ORIGINS;

    if (origAllowProdLocalhost !== undefined) process.env.ALLOW_PRODUCTION_LOCALHOST = origAllowProdLocalhost;
    else delete process.env.ALLOW_PRODUCTION_LOCALHOST;
  });

  describe('1. Security Headers & Disabled X-Powered-By', () => {
    test('X-Powered-By is disabled on Express app', () => {
      assert.equal(app.get('x-powered-by'), false, 'x-powered-by must be disabled');
    });

    test('HTTP response includes Helmet security headers and excludes X-Powered-By', async () => {
      let server;
      try {
        server = app.listen(0);
        const port = server.address().port;
        const res = await fetch(`http://127.0.0.1:${port}/`);

        assert.equal(res.status, 200);
        // Header assertions
        assert.equal(res.headers.get('x-powered-by'), null, 'Must NOT contain x-powered-by header');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
        assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.ok(res.headers.get('referrer-policy'), 'Must include Referrer-Policy header');
      } finally {
        if (server) server.close();
      }
    });
  });

  describe('2. Production CORS Origin Restrictions', () => {
    test('production allows only explicitly configured CLIENT_URL and ALLOWED_ORIGINS', () => {
      process.env.NODE_ENV = 'production';
      process.env.CLIENT_URL = 'https://ai-job-agent.production.app';
      process.env.ALLOWED_ORIGINS = 'https://admin.production.app, https://mobile.production.app';
      delete process.env.ALLOW_PRODUCTION_LOCALHOST;

      const origins = env.ALLOWED_ORIGINS;
      assert.ok(origins.includes('https://ai-job-agent.production.app'));
      assert.ok(origins.includes('https://admin.production.app'));
      assert.ok(origins.includes('https://mobile.production.app'));

      assert.equal(isOriginAllowed('https://ai-job-agent.production.app'), true);
      assert.equal(isOriginAllowed('https://admin.production.app'), true);
      assert.equal(isOriginAllowed('https://mobile.production.app'), true);
    });

    test('production strictly rejects localhost origins by default', () => {
      process.env.NODE_ENV = 'production';
      process.env.CLIENT_URL = 'https://ai-job-agent.production.app';
      delete process.env.ALLOW_PRODUCTION_LOCALHOST;

      assert.equal(isOriginAllowed('http://localhost:5173'), false, 'Must reject localhost:5173 in prod');
      assert.equal(isOriginAllowed('http://127.0.0.1:5173'), false, 'Must reject 127.0.0.1:5173 in prod');
      assert.equal(isOriginAllowed('http://localhost:3000'), false, 'Must reject localhost:3000 in prod');
    });

    test('production rejects unauthorized / malicious third-party origins', () => {
      process.env.NODE_ENV = 'production';
      process.env.CLIENT_URL = 'https://ai-job-agent.production.app';
      delete process.env.ALLOW_PRODUCTION_LOCALHOST;

      assert.equal(isOriginAllowed('https://malicious-attacker.xyz'), false);
      assert.equal(isOriginAllowed('https://evil.com'), false);
      assert.equal(isOriginAllowed('https://phishing-job-agent.com'), false);
    });

    test('production allows localhost ONLY when ALLOW_PRODUCTION_LOCALHOST=true is explicitly configured', () => {
      process.env.NODE_ENV = 'production';
      process.env.CLIENT_URL = 'https://ai-job-agent.production.app';
      process.env.ALLOW_PRODUCTION_LOCALHOST = 'true';

      assert.equal(isOriginAllowed('http://localhost:5173'), true);
      assert.equal(isOriginAllowed('http://127.0.0.1:5173'), true);
      assert.equal(isOriginAllowed('https://evil.com'), false);
    });
  });

  describe('3. Development CORS Behavior', () => {
    test('development allows local development Vite/React origins by default', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.ALLOW_PRODUCTION_LOCALHOST;

      assert.equal(isOriginAllowed('http://localhost:5173'), true);
      assert.equal(isOriginAllowed('http://127.0.0.1:5173'), true);
      assert.equal(isOriginAllowed('http://localhost:3000'), true);
    });

    test('development rejects unauthorized external web origins', () => {
      process.env.NODE_ENV = 'development';

      assert.equal(isOriginAllowed('https://malicious-website.com'), false);
      assert.equal(isOriginAllowed('https://attacker.org'), false);
    });

    test('allows requests with no origin (e.g. mobile apps, curl, server-to-server)', () => {
      assert.equal(isOriginAllowed(undefined), true);
      assert.equal(isOriginAllowed(null), true);
      assert.equal(isOriginAllowed(''), true);
    });
  });

  describe('4. CORS Middleware Credentials & Wildcard Safety', () => {
    test('corsOptions preserves credentials: true and never sets wildcard origin', () => {
      assert.equal(corsOptions.credentials, true, 'Must preserve credentials: true for authenticated sessions');
      assert.equal(typeof corsOptions.origin, 'function', 'Origin must be a validation function, not a wildcard string');
    });

    test('corsOptions origin callback succeeds for allowed origin and errors for disallowed origin', () => {
      process.env.NODE_ENV = 'development';

      // Allowed origin
      corsOptions.origin('http://localhost:5173', (err, allow) => {
        assert.equal(err, null);
        assert.equal(allow, true);
      });

      // Disallowed origin returns 403 error
      corsOptions.origin('https://evil.com', (err, allow) => {
        assert.ok(err instanceof Error);
        assert.equal(err.statusCode, 403);
        assert.match(err.message, /not allowed by CORS/);
      });

      // No origin (curl/mobile/health) succeeds
      corsOptions.origin(null, (err, allow) => {
        assert.equal(err, null);
        assert.equal(allow, true);
      });
    });

    test('preflight OPTIONS request succeeds with exact origin and credentials header', async () => {
      process.env.NODE_ENV = 'development';
      let server;
      try {
        server = app.listen(0);
        const port = server.address().port;

        // Preflight OPTIONS request with valid dev origin
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'http://localhost:5173',
            'Access-Control-Request-Method': 'GET',
          },
        });

        assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173');
        assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
        assert.notEqual(res.headers.get('access-control-allow-origin'), '*', 'Must never return wildcard with credentials');
      } finally {
        if (server) server.close();
      }
    });

    test('preflight OPTIONS request for disallowed origin returns 403 error', async () => {
      process.env.NODE_ENV = 'development';
      let server;
      try {
        server = app.listen(0);
        const port = server.address().port;

        const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://evil.com',
            'Access-Control-Request-Method': 'GET',
          },
        });

        assert.equal(res.status, 403);
        assert.equal(res.headers.get('access-control-allow-origin'), null);
      } finally {
        if (server) server.close();
      }
    });
  });

  describe('5. Production Error Sanitization (errorHandler & Controllers)', () => {
    const createMockRes = () => {
      let statusCode = 200;
      let body = null;
      return {
        res: {
          status(code) {
            statusCode = code;
            return this;
          },
          json(payload) {
            body = payload;
            return this;
          },
        },
        getStatus: () => statusCode,
        getBody: () => body,
      };
    };

    const sensitiveLeakText =
      'MongoNetworkError: failed connecting to cluster0-shard-00-01.mongodb.net:27017 with cloudinary_secret=abc';

    test('global errorHandler hides internal 500 error details and stack in production, preserves 4xx client messages and dev diagnostics', () => {
      const origRender = process.env.RENDER;
      const origVercel = process.env.VERCEL;
      try {
        delete process.env.RENDER;
        delete process.env.VERCEL;

        // 1. Production 500 hides internal details and stack
        process.env.NODE_ENV = 'production';
        const prodErr = new Error(sensitiveLeakText);
        prodErr.stack = 'Error: secret\n at Object.<anonymous> (/var/app/secret.js:12:4)';
        prodErr.details = { internalHost: '10.0.0.9' };

        const prod500 = createMockRes();
        errorHandler(prodErr, { method: 'GET', originalUrl: '/api/jobs' }, prod500.res, () => {});
        assert.equal(prod500.getStatus(), 500);
        assert.equal(prod500.getBody().message, 'Internal Server Error');
        assert.equal(prod500.getBody().error, 'INTERNAL_SERVER_ERROR');
        assert.equal(JSON.stringify(prod500.getBody()).includes('cluster0-shard'), false);
        assert.equal(JSON.stringify(prod500.getBody()).includes('/var/app/secret.js'), false);

        // 2. Production 403 client error preserves client message without stack
        const corsErr = new Error('Origin https://evil.com not allowed by CORS');
        corsErr.statusCode = 403;
        const prod403 = createMockRes();
        errorHandler(corsErr, { method: 'GET', originalUrl: '/api/health' }, prod403.res, () => {});
        assert.equal(prod403.getStatus(), 403);
        assert.equal(prod403.getBody().message, 'Origin https://evil.com not allowed by CORS');

        // 3. Development 500 preserves dev diagnostics
        process.env.NODE_ENV = 'development';
        const dev500 = createMockRes();
        errorHandler(prodErr, { method: 'GET', originalUrl: '/api/jobs' }, dev500.res, () => {});
        assert.equal(dev500.getStatus(), 500);
        assert.equal(dev500.getBody().message, sensitiveLeakText);
        assert.ok(dev500.getBody().error.stack.includes('/var/app/secret.js'));
      } finally {
        if (origRender !== undefined) process.env.RENDER = origRender;
        else delete process.env.RENDER;
        if (origVercel !== undefined) process.env.VERCEL = origVercel;
        else delete process.env.VERCEL;
      }
    });

    test('controllers sanitize unexpected 500 errors in production while keeping expected 4xx errors', async () => {
      process.env.NODE_ENV = 'production';

      const origUserFindOne = User.findOne;
      const origProfileFindOne = Profile.findOne;
      const origProfileFindOneAndUpdate = Profile.findOneAndUpdate;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;
      const origJobFindById = Job.findById;
      const origApplicationFind = Application.find;
      const origSavedJobFind = SavedJob.find;

      const mockUser = {
        _id: '507f1f77bcf86cd799439088',
        firebaseUid: 'h1-test-uid',
        email: 'h1@example.com',
        name: 'H1 User',
        authProvider: 'password',
        save: async function save() {
          return this;
        },
      };

      User.findOne = async () => mockUser;
      Profile.findOne = () => {
        throw new Error(sensitiveLeakText);
      };
      Resume.findOne = () => ({
        sort: () => {
          throw new Error(sensitiveLeakText);
        },
      });
      Job.find = () => {
        throw new Error(sensitiveLeakText);
      };
      Job.findById = () => {
        throw new Error(sensitiveLeakText);
      };
      Application.find = () => {
        throw new Error(sensitiveLeakText);
      };
      SavedJob.find = () => {
        throw new Error(sensitiveLeakText);
      };

      try {
        const reqUser = { uid: 'h1-test-uid', email: 'h1@example.com' };

        // Profile 500 + ValidationError 400 preservation
        const p500 = createMockRes();
        await getProfile({ user: reqUser }, p500.res);
        assert.equal(p500.getStatus(), 500);
        assert.equal(p500.getBody().error, 'PROFILE_FETCH_FAILED');
        assert.equal(JSON.stringify(p500.getBody()).includes('cluster0-shard'), false);

        const validationErr = new Error('Skills must be an array');
        validationErr.name = 'ValidationError';
        Profile.findOne = async () => {
          throw validationErr;
        };
        const p400 = createMockRes();
        await updateProfile({ user: reqUser, body: {} }, p400.res);
        assert.equal(p400.getStatus(), 400);
        assert.equal(p400.getBody().error, 'VALIDATION_ERROR');
        assert.equal(p400.getBody().message, 'Skills must be an array');

        // Resume 500 + client 400 preservation
        const r500 = createMockRes();
        await getMyResume({ user: reqUser }, r500.res);
        assert.equal(r500.getStatus(), 500);
        assert.equal(r500.getBody().error, 'RESUME_FETCH_FAILED');
        assert.equal(JSON.stringify(r500.getBody()).includes('cloudinary_secret'), false);

        const r400 = createMockRes();
        await saveResume({ user: reqUser, body: {} }, r400.res);
        assert.equal(r400.getStatus(), 400);
        assert.equal(r400.getBody().error, 'FILE_NAME_REQUIRED');

        // Job 500 + client 400 preservation
        const j500 = createMockRes();
        await getJobs({ user: null, query: {} }, j500.res);
        assert.equal(j500.getStatus(), 500);
        assert.equal(j500.getBody().error, 'JOBS_FETCH_FAILED');
        assert.equal(JSON.stringify(j500.getBody()).includes('cluster0-shard'), false);

        const j400 = createMockRes();
        await getJob({ params: { id: 'not-valid' } }, j400.res);
        assert.equal(j400.getStatus(), 400);
        assert.equal(j400.getBody().error, 'INVALID_ID');

        // Application 500 + client 400 preservation
        const a500 = createMockRes();
        await getApplicationsHandler({ user: reqUser, query: {} }, a500.res);
        assert.equal(a500.getStatus(), 500);
        assert.equal(a500.getBody().error, 'APPLICATIONS_FETCH_FAILED');
        assert.equal(JSON.stringify(a500.getBody()).includes('cluster0-shard'), false);

        const a400 = createMockRes();
        await createApplicationHandler({ user: reqUser, body: { jobTitle: 'Engineer' } }, a400.res);
        assert.equal(a400.getStatus(), 400);
        assert.equal(a400.getBody().error, 'COMPANY_REQUIRED');

        // SavedJob 500 + client 400 preservation
        const s500 = createMockRes();
        await getSavedJobsHandler({ user: reqUser }, s500.res);
        assert.equal(s500.getStatus(), 500);
        assert.equal(s500.getBody().error, 'SAVED_JOBS_FETCH_FAILED');
        assert.equal(JSON.stringify(s500.getBody()).includes('cluster0-shard'), false);

        const s400 = createMockRes();
        await saveJobHandler({ user: reqUser, body: {} }, s400.res);
        assert.equal(s400.getStatus(), 400);
        assert.equal(s400.getBody().error, 'JOB_ID_REQUIRED');
      } finally {
        User.findOne = origUserFindOne;
        Profile.findOne = origProfileFindOne;
        Profile.findOneAndUpdate = origProfileFindOneAndUpdate;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
        Job.findById = origJobFindById;
        Application.find = origApplicationFind;
        SavedJob.find = origSavedJobFind;
      }
    });
  });
});
