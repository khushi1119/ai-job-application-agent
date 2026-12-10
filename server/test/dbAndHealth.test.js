import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { connectDB, getDBStatus, sanitizeMongoError } from '../src/config/db.js';
import { checkHealth } from '../src/controllers/healthController.js';
import { logger } from '../src/utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const getEphemeralPort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });

const assertPortNotListening = (port) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.on('connect', () => {
      socket.destroy();
      reject(new Error(`Expected port ${port} not to be listening, but connection succeeded`));
    });
    socket.on('error', () => {
      socket.destroy();
      resolve();
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve();
    });
  });

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

describe('Phase 3.2: MongoDB Startup & Health Check Reliability', () => {
  let origNodeEnv;
  let origMongoUri;
  let origReadyStateDesc;

  beforeEach(() => {
    origNodeEnv = process.env.NODE_ENV;
    origMongoUri = process.env.MONGODB_URI;
    origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  });

  afterEach(() => {
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;

    if (origMongoUri !== undefined) process.env.MONGODB_URI = origMongoUri;
    else delete process.env.MONGODB_URI;

    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
    } else {
      delete mongoose.connection.readyState;
    }
  });

  describe('1. MongoDB Startup Behavior (connectDB)', () => {
    test('succeeds in production when MONGODB_URI is configured and connection reaches readyState=1', async () => {
      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb+srv://produser:prodpass@cluster.example.net/appdb';

      let capturedUri = null;
      const connected = await connectDB({
        connectFn: async (uri) => {
          capturedUri = uri;
          return { connection: { readyState: 1, host: 'cluster.example.net' } };
        },
      });

      assert.equal(connected, true);
      assert.equal(capturedUri, 'mongodb+srv://produser:prodpass@cluster.example.net/appdb');
    });

    test('fails closed in production when initial MongoDB connection fails and redacts credentials in logs', async (t) => {
      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb+srv://secretUser:secretPass99@cluster0.mongodb.net/prod';

      const loggedErrors = [];
      t.mock.method(logger, 'error', (msg, meta) => {
        loggedErrors.push(`${msg} ${meta || ''}`);
      });

      await assert.rejects(
        () =>
          connectDB({
            connectFn: async () => {
              throw new Error(
                'Authentication failed for mongodb+srv://secretUser:secretPass99@cluster0.mongodb.net/prod'
              );
            },
          }),
        (err) => {
          assert.match(err.message, /Failed to connect to MongoDB in production/i);
          assert.doesNotMatch(err.message, /secretUser|secretPass99|cluster0\.mongodb\.net/);
          return true;
        }
      );

      const combinedLogs = loggedErrors.join('\n');
      assert.doesNotMatch(combinedLogs, /secretUser|secretPass99|cluster0\.mongodb\.net/);
      assert.match(combinedLogs, /\[REDACTED_MONGODB_URI\]/);
    });

    test('fails closed in production when MONGODB_URI env var is missing', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.MONGODB_URI;

      let connectCalled = false;
      await assert.rejects(
        () =>
          connectDB({
            connectFn: async () => {
              connectCalled = true;
              return { connection: { readyState: 1, host: 'localhost' } };
            },
          }),
        /MongoDB configuration is missing in production/i
      );

      assert.equal(connectCalled, false);
    });

    test('fails closed in production if connect resolves without readyState === 1', async () => {
      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb://mock-host:27017/prod';

      await assert.rejects(
        () =>
          connectDB({
            connectFn: async () => ({ connection: { readyState: 0, host: 'mock-host' } }),
          }),
        /Failed to connect to MongoDB in production/i
      );
    });

    test('preserves development fallback behavior without crashing when DB is unavailable', async (t) => {
      process.env.NODE_ENV = 'development';
      const warnings = [];
      t.mock.method(logger, 'warn', (msg) => warnings.push(msg));

      const connected = await connectDB({
        connectFn: async () => {
          throw new Error('connect ECONNREFUSED mongodb://devuser:devpass@127.0.0.1:27017/app');
        },
      });

      assert.equal(connected, false);
      const warningText = warnings.join('\n');
      assert.match(warningText, /fallback mode without active database/i);
      assert.doesNotMatch(warningText, /devuser|devpass/);
    });

    test('sanitizeMongoError strips mongodb URIs and basic credentials', () => {
      const sanitized = sanitizeMongoError(
        new Error('Bad URI mongodb://admin:SuperSecret123@db.internal:27017/prod?tls=true')
      );
      assert.doesNotMatch(sanitized, /admin|SuperSecret123|db\.internal/);
      assert.match(sanitized, /\[REDACTED_MONGODB_URI\]/);
    });
  });

  describe('2. Health Endpoint Behavior (checkHealth & /api/health)', () => {
    test('returns HTTP 200 with healthy status when database is connected', () => {
      const res = createMockRes();
      checkHealth({}, res, { getDBStatus: () => 'connected' });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.message, 'API is operational');
      assert.equal(res.body.data.status, 'healthy');
      assert.equal(res.body.data.services.api, 'online');
      assert.equal(res.body.data.services.database, 'connected');
      assert.equal(res.body.data.version, '1.0.0');
    });

    test('returns HTTP 503 with degraded status when database is disconnected', () => {
      const res = createMockRes();
      checkHealth({}, res, { getDBStatus: () => 'disconnected' });

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.data.status, 'degraded');
      assert.equal(res.body.data.services.api, 'online');
      assert.equal(res.body.data.services.database, 'disconnected');
    });

    test('returns HTTP 503 with degraded status when database is still connecting or disconnecting', () => {
      for (const state of ['connecting', 'disconnecting']) {
        const res = createMockRes();
        checkHealth({}, res, { getDBStatus: () => state });

        assert.equal(res.statusCode, 503);
        assert.equal(res.body.success, false);
        assert.equal(res.body.data.status, 'degraded');
        assert.equal(res.body.data.services.database, state);
      }
    });

    test('health response does not expose internal error messages, credentials, or connection strings', () => {
      const res = createMockRes();
      checkHealth({}, res, {
        getDBStatus: () => {
          throw new Error('mongodb+srv://user:TopSecretPass@cluster0.mongodb.net failed');
        },
      });

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.data.status, 'degraded');
      assert.equal(res.body.data.services.database, 'disconnected');

      const serialized = JSON.stringify(res.body);
      assert.doesNotMatch(serialized, /TopSecretPass|mongodb\+srv|cluster0\.mongodb\.net|user/);
    });

    test('HTTP GET /api/health integrates with Express and reflects readyState 200 vs 503', async () => {
      process.env.NODE_ENV = 'test';
      let server;
      try {
        server = app.listen(0);
        const port = server.address().port;

        // Disconnected state -> 503 degraded
        Object.defineProperty(mongoose.connection, 'readyState', {
          configurable: true,
          value: 0,
        });
        assert.equal(getDBStatus(), 'disconnected');
        const degradedRes = await fetch(`http://127.0.0.1:${port}/api/health`);
        const degradedJson = await degradedRes.json();

        assert.equal(degradedRes.status, 503);
        assert.equal(degradedJson.success, false);
        assert.equal(degradedJson.data.status, 'degraded');
        assert.equal(degradedJson.data.services.database, 'disconnected');

        // Connected state -> 200 healthy
        Object.defineProperty(mongoose.connection, 'readyState', {
          configurable: true,
          value: 1,
        });
        assert.equal(getDBStatus(), 'connected');
        const healthyRes = await fetch(`http://127.0.0.1:${port}/api/health`);
        const healthyJson = await healthyRes.json();

        assert.equal(healthyRes.status, 200);
        assert.equal(healthyJson.success, true);
        assert.equal(healthyJson.data.status, 'healthy');
        assert.equal(healthyJson.data.services.database, 'connected');
      } finally {
        if (server) server.close();
      }
    });
  });

  describe('3. Subprocess Integration: Actual server.js Production Startup Path', () => {
    test('aborts startup with exit code 1, does not start HTTP listener, and leaks no credentials when MONGODB_URI is missing in production', async () => {
      const serverEntryPath = path.resolve(__dirname, '../src/server.js');
      const ephemeralPort = await getEphemeralPort();
      const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-job-agent-startup-'));

      // Isolated child environment: omits MONGODB_URI and all production secrets;
      // running inside an empty temporary cwd ensures dotenv never loads server/.env.
      const childEnv = {
        PATH: process.env.PATH || '',
        NODE_ENV: 'production',
        PORT: String(ephemeralPort),
      };
      if (process.env.SystemRoot) childEnv.SystemRoot = process.env.SystemRoot;
      if (process.env.ComSpec) childEnv.ComSpec = process.env.ComSpec;

      try {
        const result = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [serverEntryPath], {
            cwd: emptyCwd,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });

          let stdout = '';
          let stderr = '';
          let timedOut = false;

          const killTimer = setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGKILL');
            } catch (_) {}
          }, 15000);

          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.on('error', (err) => {
            clearTimeout(killTimer);
            reject(err);
          });
          child.on('close', (code, signal) => {
            clearTimeout(killTimer);
            resolve({ code, signal, stdout, stderr, timedOut });
          });
        });

        assert.equal(result.timedOut, false, 'server.js startup must terminate promptly on production DB failure');
        assert.equal(result.signal, null);
        assert.equal(result.code, 1, `Expected exit code 1, got ${result.code}. Output:\n${result.stdout}\n${result.stderr}`);

        const combinedOutput = `${result.stdout}\n${result.stderr}`;
        assert.match(combinedOutput, /MongoDB configuration is missing in production|MONGODB_URI environment variable is missing in production/i);
        assert.doesNotMatch(combinedOutput, /Server running in/i, 'HTTP server must never start listening');
        assert.doesNotMatch(combinedOutput, /Health check available at/i, 'HTTP server must never start listening');
        assert.doesNotMatch(combinedOutput, /mongodb(?:\+srv)?:\/\//i, 'Output must not contain MongoDB connection strings');
        assert.doesNotMatch(combinedOutput, /\/\/[^:@/\s]+:[^@/\s]+@/, 'Output must not contain embedded credentials');

        await assertPortNotListening(ephemeralPort);
      } finally {
        fs.rmSync(emptyCwd, { recursive: true, force: true });
      }
    });
  });
});
