import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  escapeRegex,
  searchJobs,
  getJobById,
  scanAndClassifyJobs,
  MAX_PAGE_LIMIT,
  DEFAULT_PAGE_LIMIT,
  JOB_SCAN_BATCH_SIZE,
  SEARCH_JOBS_PROJECTION,
  RANKING_JOBS_PROJECTION,
} from '../src/services/jobService.js';
import { getJobs, getJob } from '../src/controllers/jobController.js';
import { requireAuth } from '../src/middleware/authMiddleware.js';
import Job from '../src/models/Job.js';

describe('Job Service & API Backend Tests', () => {
  const sampleJobs = [
    {
      _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439011'),
      title: 'Senior React Developer',
      company: 'TechCorp',
      location: 'Remote',
      description: 'Looking for a seasoned React / Node.js specialist.',
      requirements: ['React', 'TypeScript', 'Node.js'],
      salaryRange: { min: 140000, max: 180000, currency: 'USD' },
      sourceUrl: 'https://example.com/jobs/1',
      platform: 'linkedin',
      status: 'discovered',
      createdAt: new Date('2026-03-01'),
    },
    {
      _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439012'),
      title: 'Full Stack Engineer (Node.js & Python)',
      company: 'DataFlow Systems',
      location: 'San Francisco, CA',
      description: 'Build real-time event streaming architectures.',
      requirements: ['Python', 'Docker', 'AWS'],
      salaryRange: { min: 150000, max: 190000, currency: 'USD' },
      sourceUrl: 'https://example.com/jobs/2',
      platform: 'greenhouse',
      status: 'discovered',
      createdAt: new Date('2026-03-02'),
    },
    {
      _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439013'),
      title: 'Frontend Engineer',
      company: 'NextGen AI',
      location: 'New York, NY',
      description: 'Design intuitive interfaces with React & Tailwind CSS.',
      requirements: ['React', 'Tailwind', 'Next.js'],
      salaryRange: { min: 130000, max: 160000, currency: 'USD' },
      sourceUrl: 'https://example.com/jobs/3',
      platform: 'lever',
      status: 'discovered',
      createdAt: new Date('2026-03-03'),
    },
  ];

  // --- Helper regex tests ---
  describe('Regex Sanitization (escapeRegex)', () => {
    test('escapes special characters to prevent ReDoS / injection', () => {
      const malicious = 'c++ (senior|lead) [developer] {5} .*?$';
      const sanitized = escapeRegex(malicious);
      assert.equal(
        sanitized,
        'c\\+\\+ \\(senior\\|lead\\) \\[developer\\] \\{5\\} \\.\\*\\?\\$'
      );
      // Validates that constructing a RegExp from it does not fail
      assert.doesNotThrow(() => new RegExp(sanitized, 'i'));
    });

    test('handles non-string inputs safely', () => {
      assert.equal(escapeRegex(null), '');
      assert.equal(escapeRegex(undefined), '');
      assert.equal(escapeRegex(12345), '');
    });
  });

  // --- Service Tests ---
  describe('jobService.searchJobs & filtering', () => {
    test('Search by keyword (q) across title, company, description', async () => {
      let capturedQuery = null;
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      Job.find = (q) => {
        capturedQuery = q;
        return {
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: async () => [sampleJobs[0]],
              }),
            }),
          }),
        };
      };
      Job.countDocuments = async (q) => 1;

      try {
        const result = await searchJobs({ q: 'React' });
        assert.ok(capturedQuery.$or, 'Expected $or clause for keyword search');
        assert.equal(capturedQuery.$or.length, 3);
        assert.ok(capturedQuery.$or[0].title instanceof RegExp);
        assert.ok(capturedQuery.$or[1].company instanceof RegExp);
        assert.ok(capturedQuery.$or[2].description instanceof RegExp);
        assert.equal(result.jobs.length, 1);
        assert.equal(result.pagination.total, 1);
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });

    test('Location and platform filtering', async () => {
      let capturedQuery = null;
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      Job.find = (q) => {
        capturedQuery = q;
        return {
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: async () => [sampleJobs[0]],
              }),
            }),
          }),
        };
      };
      Job.countDocuments = async () => 1;

      try {
        await searchJobs({ location: 'Remote', platform: 'LinkedIn' });
        assert.ok(capturedQuery.location instanceof RegExp);
        assert.equal(capturedQuery.platform, 'linkedin');
        assert.deepEqual(capturedQuery.isClosed, { $ne: true });
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });

    test('excludes confirmed-closed jobs and preserves lastVerifiedAt in returned jobs', async () => {
      let capturedQuery = null;
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      const verifiedDate = new Date('2026-10-13T00:00:00.000Z');
      const testJobWithVerification = {
        ...sampleJobs[0],
        lastVerifiedAt: verifiedDate,
        isClosed: false,
      };

      Job.find = (q) => {
        capturedQuery = q;
        return {
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: async () => [testJobWithVerification],
              }),
            }),
          }),
        };
      };
      Job.countDocuments = async () => 1;

      try {
        const result = await searchJobs();
        assert.deepEqual(capturedQuery.isClosed, { $ne: true });
        assert.equal(result.jobs.length, 1);
        assert.equal(result.jobs[0].lastVerifiedAt, verifiedDate);
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });

    test('Pagination and total count metadata with limit cap', async () => {
      let capturedSkip = 0;
      let capturedLimit = 0;
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      Job.find = () => ({
        sort: () => ({
          skip: (s) => {
            capturedSkip = s;
            return {
              limit: (l) => {
                capturedLimit = l;
                return {
                  lean: async () => sampleJobs,
                };
              },
            };
          },
        }),
      });
      Job.countDocuments = async () => 45;

      try {
        // Request page 2 with limit 20
        const result = await searchJobs({ page: 2, limit: 20 });
        assert.equal(capturedSkip, 20); // (2 - 1) * 20
        assert.equal(capturedLimit, 20);
        assert.equal(result.pagination.page, 2);
        assert.equal(result.pagination.limit, 20);
        assert.equal(result.pagination.total, 45);
        assert.equal(result.pagination.totalPages, 3);
        assert.equal(result.pagination.hasMore, true);

        // Verify limit cap (max 50)
        await searchJobs({ page: 1, limit: 500 });
        assert.equal(capturedLimit, MAX_PAGE_LIMIT);
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });

    test('Empty job results', async () => {
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      Job.find = () => ({
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: async () => [],
            }),
          }),
        }),
      });
      Job.countDocuments = async () => 0;

      try {
        const result = await searchJobs({ q: 'nonexistent role 12345' });
        assert.deepEqual(result.jobs, []);
        assert.equal(result.pagination.total, 0);
        assert.equal(result.pagination.totalPages, 0);
        assert.equal(result.pagination.hasMore, false);
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });
  });

  describe('jobService.getJobById', () => {
    test('fetches single job by valid MongoDB ID', async () => {
      const originalFindById = Job.findById;
      const targetId = sampleJobs[0]._id.toString();

      Job.findById = (id) => ({
        lean: async () => (id === targetId ? sampleJobs[0] : null),
      });

      try {
        const result = await getJobById(targetId);
        assert.ok(result);
        assert.equal(result.title, 'Senior React Developer');
      } finally {
        Job.findById = originalFindById;
      }
    });

    test('returns null for missing job by ID', async () => {
      const originalFindById = Job.findById;
      const missingId = new mongoose.Types.ObjectId().toString();

      Job.findById = () => ({
        lean: async () => null,
      });

      try {
        const result = await getJobById(missingId);
        assert.equal(result, null);
      } finally {
        Job.findById = originalFindById;
      }
    });

    test('rejects invalid MongoDB ID format with ValidationError', async () => {
      await assert.rejects(
        async () => {
          await getJobById('invalid-mongo-id');
        },
        {
          name: 'ValidationError',
          message: 'Invalid job ID format',
          statusCode: 400,
        }
      );
    });
  });

  // --- Controller & Route Tests ---
  describe('jobController HTTP handling', () => {
    test('GET /api/jobs returns 200 with jobs and pagination metadata', async () => {
      const originalFind = Job.find;
      const originalCount = Job.countDocuments;

      Job.find = () => ({
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: async () => sampleJobs,
            }),
          }),
        }),
      });
      Job.countDocuments = async () => sampleJobs.length;

      const req = {
        query: { q: 'engineer', location: 'Remote', page: '1', limit: '10' },
      };
      let responseStatusCode = null;
      let responsePayload = null;

      const res = {
        status: (code) => {
          responseStatusCode = code;
          return res;
        },
        json: (payload) => {
          responsePayload = payload;
          return res;
        },
      };

      try {
        await getJobs(req, res);
        assert.equal(responseStatusCode, 200);
        assert.equal(responsePayload.success, true);
        assert.equal(responsePayload.data.jobs.length, 3);
        assert.equal(responsePayload.data.pagination.total, 3);
      } finally {
        Job.find = originalFind;
        Job.countDocuments = originalCount;
      }
    });

    test('GET /api/jobs/:id returns 200 when job is found', async () => {
      const target = sampleJobs[0];
      const originalFindById = Job.findById;

      Job.findById = () => ({
        lean: async () => target,
      });

      const req = { params: { id: target._id.toString() } };
      let responseStatusCode = null;
      let responsePayload = null;

      const res = {
        status: (code) => {
          responseStatusCode = code;
          return res;
        },
        json: (payload) => {
          responsePayload = payload;
          return res;
        },
      };

      try {
        await getJob(req, res);
        assert.equal(responseStatusCode, 200);
        assert.equal(responsePayload.success, true);
        assert.equal(responsePayload.data.job.title, 'Senior React Developer');
      } finally {
        Job.findById = originalFindById;
      }
    });

    test('GET /api/jobs/:id returns 404 when job is missing', async () => {
      const originalFindById = Job.findById;
      Job.findById = () => ({
        lean: async () => null,
      });

      const req = { params: { id: new mongoose.Types.ObjectId().toString() } };
      let responseStatusCode = null;
      let responsePayload = null;

      const res = {
        status: (code) => {
          responseStatusCode = code;
          return res;
        },
        json: (payload) => {
          responsePayload = payload;
          return res;
        },
      };

      try {
        await getJob(req, res);
        assert.equal(responseStatusCode, 404);
        assert.equal(responsePayload.success, false);
        assert.equal(responsePayload.message, 'Job not found');
      } finally {
        Job.findById = originalFindById;
      }
    });

    test('GET /api/jobs/:id returns 400 when invalid MongoDB ID is provided', async () => {
      const req = { params: { id: 'not-an-object-id' } };
      let responseStatusCode = null;
      let responsePayload = null;

      const res = {
        status: (code) => {
          responseStatusCode = code;
          return res;
        },
        json: (payload) => {
          responsePayload = payload;
          return res;
        },
      };

      await getJob(req, res);
      assert.equal(responseStatusCode, 400);
      assert.equal(responsePayload.success, false);
      assert.equal(responsePayload.message, 'Invalid job ID format');
      assert.equal(responsePayload.error, 'INVALID_ID');
    });

    test('Unauthorized requests to protected job endpoints return 401', async () => {
      const req = {
        headers: {}, // Missing Authorization header
      };
      let responseStatusCode = null;
      let responsePayload = null;

      const res = {
        status: (code) => {
          responseStatusCode = code;
          return res;
        },
        json: (payload) => {
          responsePayload = payload;
          return res;
        },
      };

      let nextCalled = false;
      const next = () => {
        nextCalled = true;
      };

      await requireAuth(req, res, next);
      assert.equal(nextCalled, false);
      assert.equal(responseStatusCode, 401);
      assert.equal(responsePayload.success, false);
      assert.equal(responsePayload.error, 'TOKEN_MISSING');
    });
  });

  describe('jobService >100-job Pagination, Boundaries & Sorting (H3)', () => {
    const createMockDataset = (count = 250) => {
      const items = [];
      const baseTime = new Date('2026-10-01T00:00:00.000Z').getTime();
      for (let i = 0; i < count; i += 1) {
        // Distribute entry, mid, and senior roles across all 250 items (including after index 100)
        const mod = i % 3;
        const title =
          mod === 0
            ? `Software Engineer Intern #${i}`
            : mod === 1
              ? `Backend Software Engineer #${i}`
              : `Senior Staff Engineer #${i}`;
        const location = i % 2 === 0 ? 'Bengaluru, India' : 'Remote';
        items.push({
          _id: new mongoose.Types.ObjectId(),
          title,
          company: `Company ${i}`,
          location,
          description: 'Full description payload for job listing.',
          requirements: ['Node.js', 'React'],
          salaryRange: { min: 100000, max: 150000, currency: 'USD' },
          sourceUrl: `https://example.com/job/${i}`,
          platform: 'greenhouse',
          status: 'discovered',
          isClosed: false,
          createdAt: new Date(baseTime + i * 60000), // Higher i = newer
        });
      }
      return items;
    };

    const installDatasetMocks = (dataset, { onBeforeBatch } = {}) => {
      const recordedCalls = [];
      const origFind = Job.find;
      const origCount = Job.countDocuments;

      Job.countDocuments = async () => dataset.length;

      const extractCursorClause = (query) => {
        if (!query || !Array.isArray(query.$and)) return null;
        return query.$and.find(
          (part) =>
            part &&
            Array.isArray(part.$or) &&
            part.$or.length === 2 &&
            part.$or[0]?.createdAt?.$lt !== undefined
        );
      };

      Job.find = (query = {}) => {
        const callRecord = {
          query,
          projection: null,
          sortSpec: null,
          skip: 0,
          limit: dataset.length,
        };
        recordedCalls.push(callRecord);

        const chain = {
          select(proj) {
            callRecord.projection = proj;
            return chain;
          },
          sort(spec) {
            callRecord.sortSpec = spec;
            return chain;
          },
          skip(s) {
            callRecord.skip = s;
            return chain;
          },
          limit(l) {
            callRecord.limit = l;
            return chain;
          },
          async lean() {
            if (typeof onBeforeBatch === 'function') {
              await onBeforeBatch(callRecord, dataset);
            }

            let docs = [...dataset].sort((a, b) => {
              const dateDiff = new Date(b.createdAt) - new Date(a.createdAt);
              if (dateDiff !== 0) return dateDiff;
              const strA = String(a._id);
              const strB = String(b._id);
              return strB === strA ? 0 : strB > strA ? 1 : -1;
            });

            if (query?._id?.$in) {
              const allowed = new Set(query._id.$in.map(String));
              docs = docs.filter((d) => allowed.has(String(d._id)));
            }

            const cursorClause = extractCursorClause(query);
            if (cursorClause) {
              const ltDate = new Date(cursorClause.$or[0].createdAt.$lt).getTime();
              const eqDate = new Date(cursorClause.$or[1].createdAt).getTime();
              const ltIdStr = String(cursorClause.$or[1]._id.$lt);
              docs = docs.filter((d) => {
                const dTime = new Date(d.createdAt).getTime();
                if (dTime < ltDate) return true;
                if (dTime === eqDate && String(d._id) < ltIdStr) return true;
                return false;
              });
            }

            return docs.slice(callRecord.skip, callRecord.skip + callRecord.limit);
          },
        };
        return chain;
      };

      return {
        recordedCalls,
        restore: () => {
          Job.find = origFind;
          Job.countDocuments = origCount;
        },
      };
    };

    test('paginates accurately beyond 100 jobs with fresher prioritization and two-pass hydration', async () => {
      const dataset = createMockDataset(250);
      const mockHandle = installDatasetMocks(dataset);

      try {
        // Page 11 (items 101..110) previously returned [] because of 100-item window cap
        const page11 = await searchJobs({
          prioritizeFresher: true,
          page: 11,
          limit: 10,
        });

        assert.equal(page11.jobs.length, 10, 'Page 11 must return 10 jobs rather than empty []');
        assert.equal(page11.pagination.total, 250);
        assert.equal(page11.pagination.totalPages, 25);
        assert.equal(page11.pagination.hasMore, true);
        assert.equal(page11.pagination.page, 11);

        // Verify batched lightweight ranking scan + single-page full hydration
        assert.equal(mockHandle.recordedCalls[0].projection, RANKING_JOBS_PROJECTION);
        assert.equal(mockHandle.recordedCalls[1].projection, RANKING_JOBS_PROJECTION);
        const hydrateCall = mockHandle.recordedCalls[mockHandle.recordedCalls.length - 1];
        assert.equal(hydrateCall.projection, SEARCH_JOBS_PROJECTION);
        assert.equal(hydrateCall.query._id.$in.length, 10);

        // Page 1 ranks entry-level roles ahead of mid/senior across all 250 items
        const page1 = await searchJobs({ prioritizeFresher: true, page: 1, limit: 10 });
        assert.equal(page1.jobs.length, 10);
        assert.ok(page1.jobs.every((j) => j.seniorityTier === 1));
        assert.ok(
          new Date(page1.jobs[0].createdAt) >= new Date(page1.jobs[1].createdAt),
          'Newest entry-level roles appear first'
        );

        // Exact final page boundary (page 25 of 25) and out-of-range page (page 26)
        const page25 = await searchJobs({ prioritizeFresher: true, page: 25, limit: 10 });
        assert.equal(page25.jobs.length, 10);
        assert.equal(page25.pagination.hasMore, false);
        assert.ok(page25.jobs.every((j) => j.seniorityTier === 3));

        const page26 = await searchJobs({ prioritizeFresher: true, page: 26, limit: 10 });
        assert.deepEqual(page26.jobs, []);
        assert.equal(page26.pagination.total, 250);
        assert.equal(page26.pagination.hasMore, false);
      } finally {
        mockHandle.restore();
      }
    });

    test('computes accurate total, totalPages, and sorting for experienceLevel filters across >100 jobs', async () => {
      const dataset = createMockDataset(240); // Exactly 80 entry, 80 mid, 80 senior
      const mockHandle = installDatasetMocks(dataset);

      try {
        // 80 matching entry-level jobs spread across all 240 rows -> 8 pages of 10
        const page8 = await searchJobs({
          experienceLevel: 'entry',
          prioritizeFresher: false,
          page: 8,
          limit: 10,
        });

        assert.equal(page8.pagination.total, 80);
        assert.equal(page8.pagination.totalPages, 8);
        assert.equal(page8.pagination.hasMore, false);
        assert.equal(page8.jobs.length, 10);
        assert.ok(page8.jobs.every((j) => j.seniorityTier === 1));

        // Verify createdAt descending order is preserved when prioritizeFresher is false
        const page1 = await searchJobs({
          experienceLevel: 'mid',
          prioritizeFresher: false,
          page: 1,
          limit: 10,
        });
        assert.equal(page1.pagination.total, 80);
        assert.ok(page1.jobs.every((j) => j.seniorityTier === 2));
        for (let i = 1; i < page1.jobs.length; i += 1) {
          assert.ok(
            new Date(page1.jobs[i - 1].createdAt) >= new Date(page1.jobs[i].createdAt),
            'Must preserve createdAt descending order'
          );
        }
      } finally {
        mockHandle.restore();
      }
    });

    test('handles zero-result searches cleanly for both empty DB and zero-match filters', async () => {
      const emptyHandle = installDatasetMocks([]);
      try {
        const resEmpty = await searchJobs({
          prioritizeFresher: true,
          experienceLevel: 'entry',
          page: 1,
          limit: 10,
        });
        assert.deepEqual(resEmpty.jobs, []);
        assert.deepEqual(resEmpty.pagination, {
          total: 0,
          page: 1,
          limit: 10,
          totalPages: 0,
          hasMore: false,
        });
        assert.equal(emptyHandle.recordedCalls.length, 0, 'Must skip find scan when count is 0');
      } finally {
        emptyHandle.restore();
      }

      // Non-empty DB where experienceLevel filter matches 0 docs
      const midOnly = createMockDataset(120).filter((_, idx) => idx % 3 === 1);
      const zeroMatchHandle = installDatasetMocks(midOnly);
      try {
        const resNoMatch = await searchJobs({
          experienceLevel: 'senior',
          prioritizeFresher: true,
          page: 1,
          limit: 10,
        });
        assert.deepEqual(resNoMatch.jobs, []);
        assert.deepEqual(resNoMatch.pagination, {
          total: 0,
          page: 1,
          limit: 10,
          totalPages: 0,
          hasMore: false,
        });
      } finally {
        zeroMatchHandle.restore();
      }
    });

    test('maintains deterministic _id ordering for equal createdAt and equal priorities across batch boundaries', async () => {
      const sharedTimestamp = new Date('2026-10-15T12:00:00.000Z');
      // 210 identical-priority, identical-createdAt jobs spanning the 200-item batch boundary
      const dataset = [];
      for (let i = 0; i < 210; i += 1) {
        const hexSuffix = i.toString(16).padStart(4, '0');
        dataset.push({
          _id: new mongoose.Types.ObjectId(`507f1f77bcf86cd79943${hexSuffix}`),
          title: `Software Engineer Intern #${i}`,
          company: `TieCorp ${i}`,
          location: 'Bengaluru, India',
          description: 'Entry role',
          createdAt: sharedTimestamp,
        });
      }

      const mockHandle = installDatasetMocks(dataset);
      try {
        // Boundary page straddling items 195..205 across Batch 1 (200) and Batch 2 (10)
        const boundaryPage = await searchJobs({
          prioritizeFresher: true,
          page: 20,
          limit: 10,
        });

        assert.equal(boundaryPage.jobs.length, 10);
        assert.equal(boundaryPage.pagination.total, 210);
        assert.deepEqual(mockHandle.recordedCalls[0].sortSpec, { createdAt: -1, _id: -1 });
        assert.deepEqual(mockHandle.recordedCalls[1].sortSpec, { createdAt: -1, _id: -1 });
        // Cursor scan uses skip(0) for Batch 2 rather than offset skip(200)
        assert.equal(mockHandle.recordedCalls[1].skip, 0);

        const ids = boundaryPage.jobs.map((j) => String(j._id));
        for (let i = 1; i < ids.length; i += 1) {
          assert.ok(ids[i - 1] > ids[i], 'Must sort descending by _id when priority & createdAt tie');
        }
      } finally {
        mockHandle.restore();
      }
    });

    test('concurrent insertion between cursor batches does not duplicate or skip boundary jobs', async () => {
      const dataset = createMockDataset(230);
      let injected = false;

      const mockHandle = installDatasetMocks(dataset, {
        onBeforeBatch: async (callRecord) => {
          // Right before Batch 2 runs, insert 5 brand-new jobs at the newest end
          if (!injected && callRecord.projection === RANKING_JOBS_PROJECTION && mockHandle.recordedCalls.length === 2) {
            injected = true;
            const newestTime = new Date('2026-12-01T00:00:00.000Z').getTime();
            for (let k = 0; k < 5; k += 1) {
              dataset.push({
                _id: new mongoose.Types.ObjectId(),
                title: `Concurrent New Intern #${k}`,
                company: 'LiveSync Inc',
                location: 'Remote',
                description: 'Freshly synced',
                createdAt: new Date(newestTime + k * 60000),
                isClosed: false,
                status: 'discovered',
              });
            }
          }
        },
      });

      try {
        const seenAllIds = new Set();
        // Inspect evaluated order via scanAndClassifyJobs directly across all batches
        const evaluated = await scanAndClassifyJobs({
          query: { status: { $ne: 'archived' }, isClosed: { $ne: true } },
          projection: RANKING_JOBS_PROJECTION,
          experienceLevel: 'all',
          retainFullDoc: false,
        });

        assert.equal(injected, true);
        assert.equal(evaluated.length, 230, 'Existing 230 jobs must all be scanned once without cursor shift');
        for (const item of evaluated) {
          const key = String(item._id);
          assert.equal(seenAllIds.has(key), false, 'Must not contain duplicate IDs');
          seenAllIds.add(key);
        }
      } finally {
        mockHandle.restore();
      }
    });

    test('deduplicates repeated IDs across batches and releases descriptions during chunked classification', async () => {
      const sharedDupId = new mongoose.Types.ObjectId('507f1f77bcf86cd79943ffff');
      const dataset = createMockDataset(JOB_SCAN_BATCH_SIZE + 5);
      // Force batch mock to repeat sharedDupId in Batch 2
      const origFind = Job.find;
      let batchCalls = 0;

      Job.find = () => {
        batchCalls += 1;
        const currentCall = batchCalls;
        return {
          select: () => ({
            sort: () => ({
              skip: () => ({
                limit: () => ({
                  lean: async () => {
                    if (currentCall === 1) {
                      return [
                        {
                          _id: sharedDupId,
                          title: 'Software Engineer Intern Dup',
                          location: 'Remote',
                          description: 'A'.repeat(2000),
                          createdAt: new Date('2026-10-10'),
                        },
                        ...dataset.slice(0, JOB_SCAN_BATCH_SIZE - 1),
                      ];
                    }
                    // Batch 2 repeats sharedDupId alongside 2 unseen docs
                    return [
                      {
                        _id: sharedDupId,
                        title: 'Software Engineer Intern Dup',
                        location: 'Remote',
                        description: 'A'.repeat(2000),
                        createdAt: new Date('2026-10-10'),
                      },
                      dataset[JOB_SCAN_BATCH_SIZE],
                      dataset[JOB_SCAN_BATCH_SIZE + 1],
                    ];
                  },
                }),
              }),
            }),
          }),
        };
      };

      try {
        const evaluated = await scanAndClassifyJobs({
          query: {},
          projection: RANKING_JOBS_PROJECTION,
          experienceLevel: 'all',
          retainFullDoc: false,
        });

        // 200 in batch 1 + 2 unseen in batch 2 = 202 unique jobs
        assert.equal(evaluated.length, JOB_SCAN_BATCH_SIZE + 2);
        const dupOccurrences = evaluated.filter((e) => String(e._id) === String(sharedDupId)).length;
        assert.equal(dupOccurrences, 1, 'Duplicate ID must be classified once only');

        // Verify chunked classification dropped fullDoc & descriptions immediately
        for (const item of evaluated) {
          assert.equal(item.fullDoc, null);
          assert.equal(Object.prototype.hasOwnProperty.call(item, 'description'), false);
        }
      } finally {
        Job.find = origFind;
      }
    });
  });
});
