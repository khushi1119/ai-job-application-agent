import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { logger } from '../src/utils/logger.js';
import {
  hasUsableProfileData,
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
  getRecommendedJobsForUser,
  DEFAULT_MIN_SCORE,
  getInFlightRequestCount,
  prewarmPythonRecommender,
  prewarmActiveJobsCatalog,
  refreshActiveJobsCatalog,
  fetchActiveJobsCatalog,
  invalidateActiveJobsCache,
  getCachedActiveJobs,
  getActiveJobsCatalogStatus,
  ACTIVE_JOBS_CACHE_TTL_MS,
  RECOMMENDATION_JOBS_PROJECTION,
} from '../src/services/recommendationService.js';
import { getRecommendedJobs } from '../src/controllers/jobController.js';
import Profile from '../src/models/Profile.js';
import Resume from '../src/models/Resume.js';
import Job from '../src/models/Job.js';
import User from '../src/models/User.js';
import {
  searchJobs,
  CANDIDATE_WINDOW_LIMIT,
  JOB_SCAN_BATCH_SIZE,
  SEARCH_JOBS_PROJECTION,
} from '../src/services/jobService.js';

describe('ML Job Recommendation Service & Controller Tests', () => {
  before(async () => {
    // Pre-warm Python environment and scikit-learn cache so concurrent test suites don't hit cold-start timeouts
    await prewarmPythonRecommender();
  });

  beforeEach(() => {
    invalidateActiveJobsCache();
  });

  const userAId = new mongoose.Types.ObjectId('607f1f77bcf86cd799439001');
  const userBId = new mongoose.Types.ObjectId('607f1f77bcf86cd799439002');
  const job1Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
  const job2Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');

  const mockJob1 = {
    _id: job1Id,
    title: 'Frontend Engineer',
    company: 'Stripe',
    location: 'Remote',
    description: 'Build user interfaces using React, Next.js, and TypeScript.',
    requirements: ['React', 'TypeScript', 'Tailwind CSS'],
    salaryRange: { min: 140000, max: 180000, currency: 'USD' },
    sourceUrl: 'https://stripe.com/jobs/1',
    platform: 'greenhouse',
    status: 'discovered',
  };

  const mockJob2 = {
    _id: job2Id,
    title: 'Executive Pastry Chef',
    company: 'Artisan Bakery',
    location: 'New York, NY',
    description: 'Bake bread, design dessert menus, supervise culinary staff.',
    requirements: ['Pastry arts degree', 'Food safety certified'],
    salaryRange: { min: 60000, max: 75000, currency: 'USD' },
    sourceUrl: 'https://bakery.com/jobs/2',
    platform: 'lever',
    status: 'discovered',
  };

  describe('hasUsableProfileData helper', () => {
    test('returns true when skills exist', () => {
      assert.equal(hasUsableProfileData({ skills: ['JavaScript', 'React'] }), true);
    });

    test('returns true when summary exists', () => {
      assert.equal(hasUsableProfileData({ skills: [], summary: 'Experienced software engineer' }), true);
    });

    test('returns true when experience or projects exist', () => {
      assert.equal(hasUsableProfileData({ skills: [], experience: [{ role: 'Developer' }] }), true);
      assert.equal(hasUsableProfileData({ skills: [], projects: [{ title: 'App' }] }), true);
    });

    test('returns true when resume has rawText fallback', () => {
      assert.equal(
        hasUsableProfileData(null, { parsed: { rawText: 'Extensive background in React and Node.' } }),
        true
      );
    });

    test('returns false when profile and resume are empty or null', () => {
      assert.equal(hasUsableProfileData(null, null), false);
      assert.equal(hasUsableProfileData({ skills: [], summary: '' }, null), false);
      assert.equal(hasUsableProfileData({}, { parsed: { rawText: '' } }), false);
    });
  });

  describe('Path Resolution', () => {
    test('resolves a valid Python executable path (local dev compatibility)', () => {
      const pythonPath = resolvePythonExecutable();
      assert.ok(typeof pythonPath === 'string' && pythonPath.length > 0);
      assert.ok(fs.existsSync(pythonPath) || pythonPath === 'python' || pythonPath === 'python3');
    });

    test('resolves existing recommender script path even when cwd is unrelated', () => {
      const scriptPath = resolveRecommenderScript({ cwd: os.tmpdir() });
      assert.ok(scriptPath.endsWith('ml\\recommender.py') || scriptPath.endsWith('ml/recommender.py'));
      assert.equal(fs.existsSync(scriptPath), true);
    });

    test('accepts valid configured PYTHON_PATH and RECOMMENDER_SCRIPT_PATH', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-path-valid-'));
      const fakePython = path.join(tempDir, 'python-bin');
      const fakeScript = path.join(tempDir, 'custom_recommender.py');
      fs.writeFileSync(fakePython, '');
      fs.writeFileSync(fakeScript, '');

      try {
        const resolvedPython = resolvePythonExecutable({ env: { PYTHON_PATH: fakePython } });
        const resolvedScript = resolveRecommenderScript({ env: { RECOMMENDER_SCRIPT_PATH: fakeScript } });
        assert.equal(resolvedPython, path.resolve(fakePython));
        assert.equal(resolvedScript, path.resolve(fakeScript));
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('rejects invalid configured PYTHON_PATH with sanitized ML_PYTHON_NOT_FOUND error', async () => {
      const missingPython = path.join(os.tmpdir(), 'nonexistent-secret-dir', 'python-missing');
      assert.throws(
        () => resolvePythonExecutable({ env: { PYTHON_PATH: missingPython } }),
        (err) => {
          assert.equal(err.code, 'ML_PYTHON_NOT_FOUND');
          assert.equal(err.statusCode, 500);
          assert.doesNotMatch(err.message, /nonexistent-secret-dir/);
          return true;
        }
      );

      await assert.rejects(
        () => invokePythonRecommender({ candidate: { skills: ['react'] }, jobs: [{ id: '1', title: 'Dev' }] }, { pythonPath: missingPython }),
        (err) => err.code === 'ML_PYTHON_NOT_FOUND' && err.statusCode === 500
      );
    });

    test('rejects invalid configured RECOMMENDER_SCRIPT_PATH and missing script paths instead of returning nonexistent path', async () => {
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-path-empty-'));
      const missingScript = path.join(emptyDir, 'missing_recommender.py');

      try {
        assert.throws(
          () => resolveRecommenderScript({ env: { RECOMMENDER_SCRIPT_PATH: missingScript } }),
          (err) => {
            assert.equal(err.code, 'ML_SCRIPT_NOT_FOUND');
            assert.equal(err.statusCode, 500);
            assert.doesNotMatch(err.message, /missing_recommender\.py/);
            return true;
          }
        );

        assert.throws(
          () =>
            resolveRecommenderScript({
              env: {},
              repoRoot: emptyDir,
              serverRoot: emptyDir,
              cwd: emptyDir,
            }),
          (err) => err.code === 'ML_SCRIPT_NOT_FOUND' && err.statusCode === 500
        );

        await assert.rejects(
          () => invokePythonRecommender({ candidate: { skills: ['react'] }, jobs: [{ id: '1', title: 'Dev' }] }, { scriptPath: missingScript }),
          (err) => err.code === 'ML_SCRIPT_NOT_FOUND' && err.statusCode === 500
        );
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    test('resolves both repository-root and backend-root ML paths deterministically', () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-roots-'));
      const fakeRepo = path.join(tempRoot, 'repo');
      const fakeServer = path.join(fakeRepo, 'server');
      const binRel = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');

      try {
        // 1. Repository-root layout (<repo>/ml/...)
        const repoPy = path.join(fakeRepo, 'ml', '.venv', binRel);
        const repoScript = path.join(fakeRepo, 'ml', 'recommender.py');
        fs.mkdirSync(path.dirname(repoPy), { recursive: true });
        fs.writeFileSync(repoPy, '');
        fs.writeFileSync(repoScript, '');

        assert.equal(
          resolvePythonExecutable({ env: {}, repoRoot: fakeRepo, serverRoot: fakeServer, cwd: os.tmpdir() }),
          path.resolve(repoPy)
        );
        assert.equal(
          resolveRecommenderScript({ env: {}, repoRoot: fakeRepo, serverRoot: fakeServer, cwd: os.tmpdir() }),
          path.resolve(repoScript)
        );

        // 2. Backend-root layout (<repo>/server/ml/...) when repo-root ml/ is absent
        fs.rmSync(path.join(fakeRepo, 'ml'), { recursive: true, force: true });
        const serverPy = path.join(fakeServer, 'ml', '.venv', binRel);
        const serverScript = path.join(fakeServer, 'ml', 'recommender.py');
        fs.mkdirSync(path.dirname(serverPy), { recursive: true });
        fs.writeFileSync(serverPy, '');
        fs.writeFileSync(serverScript, '');

        assert.equal(
          resolvePythonExecutable({ env: {}, repoRoot: fakeRepo, serverRoot: fakeServer, cwd: os.tmpdir() }),
          path.resolve(serverPy)
        );
        assert.equal(
          resolveRecommenderScript({ env: {}, repoRoot: fakeRepo, serverRoot: fakeServer, cwd: os.tmpdir() }),
          path.resolve(serverScript)
        );
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });

  describe('Live Python Subprocess Execution (invokePythonRecommender)', () => {
    test('successfully computes similarity and ranks jobs via real Python virtualenv', async () => {
      const payload = {
        candidate: {
          skills: ['React', 'TypeScript', 'Next.js'],
          summary: 'Frontend engineer specializing in React and modern UI.',
        },
        jobs: [
          {
            id: job1Id.toString(),
            title: mockJob1.title,
            company: mockJob1.company,
            description: mockJob1.description,
            requirements: mockJob1.requirements,
          },
          {
            id: job2Id.toString(),
            title: mockJob2.title,
            company: mockJob2.company,
            description: mockJob2.description,
            requirements: mockJob2.requirements,
          },
        ],
        options: { topK: 10 },
      };

      const result = await invokePythonRecommender(payload);
      assert.equal(result.success, true);
      assert.equal(result.totalEvaluated, 2);
      assert.ok(Array.isArray(result.recommendations));
      assert.equal(result.recommendations.length, 2);

      // Frontend engineer should score strictly higher than Chef
      const topRec = result.recommendations[0];
      const bottomRec = result.recommendations[1];
      assert.equal(topRec.jobId, job1Id.toString());
      assert.ok(topRec.score > bottomRec.score);
      assert.ok(topRec.matchPercentage > bottomRec.matchPercentage);
      assert.ok(topRec.matchedSkills.includes('React'));
    });

    test('gracefully handles empty candidate profile without throwing', async () => {
      const payload = {
        candidate: { skills: [], summary: '' },
        jobs: [
          {
            id: job1Id.toString(),
            title: mockJob1.title,
            description: mockJob1.description,
          },
        ],
      };

      const result = await invokePythonRecommender(payload);
      assert.equal(result.success, true);
      assert.equal(result.emptyCandidate, true);
      assert.deepEqual(result.recommendations, []);
    });

    test('proves rawText from parsed resume is included alongside structured skills and enhances score', async () => {
      const devOpsJob = {
        id: 'job-devops-1',
        title: 'Platform Infrastructure Engineer',
        description: 'Manage production systems with Kubernetes clusters, Docker containers, and CI/CD pipelines.',
        requirements: ['Kubernetes', 'Docker'],
      };

      const payloadWithoutRawText = {
        candidate: {
          skills: ['React'],
          summary: 'Frontend developer',
          rawText: '',
        },
        jobs: [devOpsJob],
        options: { topK: 1, minScore: 0.0 },
      };

      const payloadWithRawText = {
        candidate: {
          skills: ['React'],
          summary: 'Frontend developer',
          rawText: 'Experienced with Kubernetes clusters, Docker containerization, and microservices deployment.',
        },
        jobs: [devOpsJob],
        options: { topK: 1, minScore: 0.0 },
      };

      const resultWithout = await invokePythonRecommender(payloadWithoutRawText);
      const resultWith = await invokePythonRecommender(payloadWithRawText);

      assert.equal(resultWithout.success, true);
      assert.equal(resultWith.success, true);

      const scoreWithout = resultWithout.recommendations[0].score;
      const scoreWith = resultWith.recommendations[0].score;

      assert.ok(
        scoreWith > scoreWithout,
        `Expected score with rawText (${scoreWith}) to be strictly greater than without (${scoreWithout})`
      );
    });
  });

  describe('getRecommendedJobsForUser service', () => {
    test('returns emptyProfile: true without running ML when user profile is empty', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;

      Profile.findOne = () => ({ lean: async () => null });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });

      try {
        const result = await getRecommendedJobsForUser(userAId);
        assert.equal(result.emptyProfile, true);
        assert.deepEqual(result.jobs, []);
        assert.equal(result.totalEvaluated, 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
      }
    });

    test('user data isolation: fetches strictly the authenticated user profile and jobs', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      let capturedProfileQuery = null;

      Profile.findOne = (query) => {
        capturedProfileQuery = query;
        return {
          lean: async () => ({
            userId: userAId,
            skills: ['React', 'TypeScript'],
            summary: 'React developer',
          }),
        };
      };

      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });

      let capturedJobQuery = null;
      let capturedJobSelect = null;

      const verifiedDate = new Date('2026-10-13T00:00:00.000Z');
      const verifiedMockJob1 = {
        ...mockJob1,
        lastVerifiedAt: verifiedDate,
      };

      Job.find = (q) => {
        capturedJobQuery = q;
        return {
          select: (sel) => {
            capturedJobSelect = sel;
            return {
              lean: async () => [verifiedMockJob1, mockJob2],
            };
          },
        };
      };

      try {
        const result = await getRecommendedJobsForUser(userAId, { topK: 5 });
        assert.equal(capturedProfileQuery.userId.toString(), userAId.toString());
        assert.deepEqual(capturedJobQuery.isClosed, { $ne: true });
        assert.ok(capturedJobSelect.includes('lastVerifiedAt'));
        assert.equal(result.emptyProfile, false);
        assert.ok(result.jobs.length > 0);

        // Top recommendation must be Frontend Engineer with lastVerifiedAt preserved
        assert.equal(result.jobs[0]._id.toString(), job1Id.toString());
        assert.equal(result.jobs[0].lastVerifiedAt, verifiedDate);
        assert.ok(result.jobs[0].matchScore > 0);
        assert.ok(result.jobs[0].matchPercentage > 0);
        assert.ok(result.jobs[0].matchedSkills.includes('React'));

        // Crucial security check: Ensure NO private resume text or candidate email is attached to job objects
        for (const job of result.jobs) {
          assert.equal(job.rawText, undefined);
          assert.equal(job.email, undefined);
          assert.equal(job.phone, undefined);
          assert.equal(job.userId, undefined);
        }
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('respects bounded topK option', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1, mockJob2],
        }),
      });

      try {
        const result = await getRecommendedJobsForUser(userAId, { topK: 1 });
        assert.equal(result.jobs.length, 1);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('filters jobs by India and open remote by default, excluding foreign on-site jobs', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const indiaJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Full Stack Engineer',
        company: 'Bangalore Tech Labs',
        location: 'Bengaluru, Karnataka, India',
        description: 'Build web applications using React and Node.js.',
        requirements: ['React', 'Node.js'],
      };
      const remoteJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Frontend Developer',
        company: 'Global Distributed',
        location: 'Remote',
        description: 'Build user interfaces with React and TypeScript worldwide.',
        requirements: ['React'],
      };
      const foreignJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Software Engineer',
        company: 'London Corp',
        location: 'London, United Kingdom',
        description: 'On-site engineering in Central London using React.',
        requirements: ['React'],
      };

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'Node.js'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [indiaJob, remoteJob, foreignJob],
        }),
      });

      try {
        const defaultResult = await getRecommendedJobsForUser(userAId, { minScore: 0 });
        assert.equal(defaultResult.totalEvaluated, 2); // only India and Remote evaluated
        const returnedIds = defaultResult.jobs.map((j) => j._id.toString());
        assert.ok(returnedIds.includes(indiaJob._id.toString()));
        assert.ok(returnedIds.includes(remoteJob._id.toString()));
        assert.ok(!returnedIds.includes(foreignJob._id.toString()));

        // With locationPreference: 'all', all 3 should be evaluated
        const allResult = await getRecommendedJobsForUser(userAId, { locationPreference: 'all', minScore: 0 });
        assert.equal(allResult.totalEvaluated, 3);
        const allReturnedIds = allResult.jobs.map((j) => j._id.toString());
        assert.ok(allReturnedIds.includes(foreignJob._id.toString()));
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('freshers: excludes Tier 3 Senior/Staff and Tier 4 Leadership while preserving and ranking Tier 1 ahead of Tier 2', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const internJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Frontend Engineering Intern',
        company: 'Startup India',
        location: 'Bengaluru, India',
        description: 'Software engineering internship for students. Learn React, modern web development, and team collaboration.',
        requirements: ['React', 'JavaScript'],
      };
      const midJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Frontend Developer',
        company: 'Tech Solutions India',
        location: 'Bengaluru, India',
        description: 'Build user interfaces with React, modern web standards, and JavaScript APIs.',
        requirements: ['React', 'JavaScript'],
      };
      const seniorJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Senior Staff Frontend Architect',
        company: 'Enterprise India',
        location: 'Remote',
        description: 'Senior staff architect leading React architecture, TypeScript design systems, and frontend team direction.',
        requirements: ['React', 'TypeScript', 'System Design'],
      };
      const managerJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Engineering Manager - Frontend',
        company: 'Global Corp',
        location: 'Bengaluru, India',
        description: 'Lead and manage frontend engineering teams, oversee hiring, and set technical roadmaps.',
        requirements: ['Engineering Management', 'React'],
      };

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'JavaScript'], summary: 'Student looking for internship' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [managerJob, seniorJob, midJob, internJob],
        }),
      });

      try {
        const result = await getRecommendedJobsForUser(userAId, { minScore: 0 });
        // Tier 3 (Senior/Staff) and Tier 4 (Leadership) must be excluded for freshers
        assert.equal(result.jobs.length, 2);
        assert.equal(result.personalization.isFresher, true);

        // Tier 1 (Intern) must be ranked ahead of Tier 2 (Mid-level)
        assert.equal(result.jobs[0]._id.toString(), internJob._id.toString());
        assert.equal(result.jobs[0].seniorityTier, 1);
        assert.equal(result.jobs[1]._id.toString(), midJob._id.toString());
        assert.equal(result.jobs[1].seniorityTier, 2);

        // Ensure Senior and Manager roles are not present
        const returnedIds = result.jobs.map((j) => j._id.toString());
        assert.ok(!returnedIds.includes(seniorJob._id.toString()));
        assert.ok(!returnedIds.includes(managerJob._id.toString()));

        // Actual ML similarity scores must remain honest
        assert.ok(typeof result.jobs[0].matchScore === 'number');
        assert.ok(typeof result.jobs[1].matchScore === 'number');
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('experienced candidates: preserves and includes Tier 3 Senior/Staff roles in recommendations', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const midJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Frontend Developer',
        company: 'Tech Solutions India',
        location: 'Bengaluru, India',
        description: 'Build user interfaces with React, modern web standards, and JavaScript APIs.',
        requirements: ['React', 'JavaScript'],
      };
      const seniorJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Senior Staff Frontend Architect',
        company: 'Enterprise India',
        location: 'Remote',
        description: 'Senior staff architect leading React architecture, TypeScript design systems, and frontend team direction.',
        requirements: ['React', 'TypeScript', 'System Design'],
      };

      Profile.findOne = () => ({
        lean: async () => ({
          skills: ['React', 'TypeScript', 'System Design'],
          summary: 'Senior Frontend Engineer with 5+ years experience building large scale applications.',
          experience: [
            {
              role: 'Senior Software Engineer',
              company: 'Tech Corp',
              startDate: new Date('2019-01-01'),
              endDate: new Date('2024-01-01'),
              current: false,
            },
          ],
        }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [seniorJob, midJob],
        }),
      });

      try {
        const result = await getRecommendedJobsForUser(userAId, { minScore: 0 });
        assert.equal(result.personalization.isFresher, false);
        // Senior job must be preserved for experienced candidate
        assert.equal(result.jobs.length, 2);
        const returnedIds = result.jobs.map((j) => j._id.toString());
        assert.ok(returnedIds.includes(seniorJob._id.toString()));
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('preserves senior and staff jobs in Search All Jobs (jobService.searchJobs)', async () => {
      const origFind = Job.find;
      const origCount = Job.countDocuments;

      const mockJobs = [
        { _id: new mongoose.Types.ObjectId(), title: 'Software Engineer Intern', location: 'Bangalore, India', createdAt: new Date() },
        { _id: new mongoose.Types.ObjectId(), title: 'Frontend Developer', location: 'Bangalore, India', createdAt: new Date() },
        { _id: new mongoose.Types.ObjectId(), title: 'Senior Staff Frontend Architect', location: 'Bangalore, India', createdAt: new Date() },
      ];

      Job.find = () => {
        const queryObj = {
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: async () => mockJobs,
              }),
            }),
          }),
        };
        queryObj.select = () => queryObj;
        return queryObj;
      };
      Job.countDocuments = async () => 3;

      try {
        const result = await searchJobs({ domain: 'tech', page: 1, limit: 10 });
        assert.equal(result.jobs.length, 3);
        const seniorJob = result.jobs.find((j) => j.title === 'Senior Staff Frontend Architect');
        assert.ok(seniorJob, 'Senior Staff job must remain searchable in All Jobs');
        assert.equal(seniorJob.seniorityTier, 3);
      } finally {
        Job.find = origFind;
        Job.countDocuments = origCount;
      }
    });

    test('filters out low-relevance background noise using minScore threshold', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const relevantJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Junior React Developer',
        company: 'Dev Co',
        location: 'Remote',
        description: 'Build user interfaces with React, Redux, and modern JavaScript.',
        requirements: ['React', 'Redux', 'JavaScript'],
      };
      const unrelatedJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Agricultural Sales Associate',
        company: 'Agri World',
        location: 'Pune, India',
        description: 'Responsible for agricultural fertilizer sales, vendor negotiation, and farm client relationships.',
        requirements: ['Sales experience', 'Driving license'],
      };

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'JavaScript', 'Redux'], summary: 'Frontend web developer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [relevantJob, unrelatedJob],
        }),
      });

      try {
        // Calibrated minScore (e.g. DEFAULT_MIN_SCORE = 0.05). Unrelated job should be dropped
        const result = await getRecommendedJobsForUser(userAId, { minScore: DEFAULT_MIN_SCORE });
        const ids = result.jobs.map((j) => j._id.toString());
        assert.ok(ids.includes(relevantJob._id.toString()));
        assert.ok(!ids.includes(unrelatedJob._id.toString()));
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('returns empty recommendation list with clear message when no jobs qualify above threshold', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      // Only unrelated jobs available in eligible location
      const unrelatedJob = {
        _id: new mongoose.Types.ObjectId(),
        title: 'Agricultural Sales Associate',
        company: 'Agri World',
        location: 'Pune, India',
        description: 'Responsible for agricultural fertilizer sales, vendor negotiation, and farm client relationships.',
        requirements: ['Sales experience', 'Driving license'],
      };

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'JavaScript'], summary: 'Frontend web developer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [unrelatedJob],
        }),
      });

      try {
        const result = await getRecommendedJobsForUser(userAId, { minScore: DEFAULT_MIN_SCORE });
        assert.equal(result.emptyProfile, false);
        assert.equal(result.jobs.length, 0);
        assert.deepEqual(result.jobs, []);
        assert.ok(result.message.includes('No sufficiently relevant openings'));
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('fails safely on Python subprocess timeout without fabricating recommendations', async () => {
      // Simulate extreme short timeout (1ms) to verify timeout rejection
      const payload = {
        candidate: { skills: ['React'] },
        jobs: [{ id: '123', title: 'Developer', description: 'React dev' }],
      };

      await assert.rejects(
        async () => {
          await invokePythonRecommender(payload, { timeoutMs: 1 });
        },
        /ML recommender timed out/
      );
    });
  });

  describe('HTTP Controller getRecommendedJobs', () => {
    const mockUserDoc = {
      _id: userAId,
      firebaseUid: 'mock-firebase-uid-123',
      email: 'mock-firebase-uid-123@app.user',
      name: 'Test User',
      authProvider: 'password',
      save: async () => {},
    };

    test('returns 200 with recommended jobs array', async () => {
      const origUserFindOne = User.findOne;
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const fallbackUserDoc = {
        _id: userAId,
        firebaseUid: 'mock-firebase-uid-123',
        email: 'test@example.com',
        name: 'Test User',
        authProvider: 'password',
        save: async () => {},
      };

      User.findOne = async () => fallbackUserDoc;
      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1, mockJob2],
        }),
      });

      const req = {
        user: { uid: 'mock-firebase-uid-123' },
        query: { topK: '10' },
      };

      let responseStatus = null;
      let responsePayload = null;
      const res = {
        status: (code) => {
          responseStatus = code;
          return {
            json: (payload) => {
              responsePayload = payload;
              return payload;
            },
          };
        },
      };

      try {
        await getRecommendedJobs(req, res);
        assert.equal(responseStatus, 200);
        assert.equal(responsePayload.success, true);
        assert.ok(Array.isArray(responsePayload.data.jobs));
        assert.ok(responsePayload.data.jobs.length > 0);
        assert.equal(responsePayload.data.emptyProfile, false);
      } finally {
        User.findOne = origUserFindOne;
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('returns 200 with emptyProfile: true when candidate has no profile', async () => {
      const origUserFindOne = User.findOne;
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;

      const fallbackUserDoc = {
        _id: userAId,
        firebaseUid: 'mock-firebase-uid-123',
        email: 'test@example.com',
        name: 'Test User',
        authProvider: 'password',
        save: async () => {},
      };

      User.findOne = async () => fallbackUserDoc;
      Profile.findOne = () => ({ lean: async () => null });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });

      const req = {
        user: { uid: 'mock-firebase-uid-123' },
        query: {},
      };

      let responseStatus = null;
      let responsePayload = null;
      const res = {
        status: (code) => {
          responseStatus = code;
          return {
            json: (payload) => {
              responsePayload = payload;
              return payload;
            },
          };
        },
      };

      try {
        await getRecommendedJobs(req, res);
        assert.equal(responseStatus, 200);
        assert.equal(responsePayload.success, true);
        assert.equal(responsePayload.data.emptyProfile, true);
        assert.deepEqual(responsePayload.data.jobs, []);
      } finally {
        User.findOne = origUserFindOne;
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
      }
    });
  });

  describe('Concurrency, In-Flight Deduplication & Cancellation Tests', () => {
    test('coalesces concurrent requests for the same user into a single in-flight process', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1],
        }),
      });

      try {
        assert.equal(getInFlightRequestCount(), 0);

        // Launch 2 concurrent calls for the exact same userId
        const [res1, res2] = await Promise.all([
          getRecommendedJobsForUser(userAId, { topK: 1 }),
          getRecommendedJobsForUser(userAId, { topK: 1 }),
        ]);

        // Both callers should receive valid recommendation results
        assert.equal(res1.jobs.length, 1);
        assert.equal(res2.jobs.length, 1);
        assert.equal(res1.jobs[0]._id.toString(), mockJob1._id.toString());
        assert.equal(res2.jobs[0]._id.toString(), mockJob1._id.toString());

        // In-flight map must be completely clean after completion
        assert.equal(getInFlightRequestCount(), 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('cleans up in-flight request entry after successful execution without stale caching', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1],
        }),
      });

      try {
        const firstResult = await getRecommendedJobsForUser(userAId);
        assert.ok(firstResult.jobs.length > 0);
        assert.equal(getInFlightRequestCount(), 0);

        // Next call should run fresh and also clean up
        const secondResult = await getRecommendedJobsForUser(userAId);
        assert.ok(secondResult.jobs.length > 0);
        assert.equal(getInFlightRequestCount(), 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('cleans up in-flight request map immediately when ML recommender fails', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => {
            throw new Error('Database connection failed');
          },
        }),
      });

      try {
        await assert.rejects(
          async () => {
            await getRecommendedJobsForUser(userAId);
          },
          /Database connection failed/
        );

        // Map must be cleared and not retain failed error permanently
        assert.equal(getInFlightRequestCount(), 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('cancels safely: aborting one subscriber does not abort the shared process for another active subscriber', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1],
        }),
      });

      const abortCtrl1 = new AbortController();

      try {
        const call1 = getRecommendedJobsForUser(userAId, { signal: abortCtrl1.signal });
        const call2 = getRecommendedJobsForUser(userAId);

        // Abort the first request while in flight
        abortCtrl1.abort();

        // Call 1 should reject due to abort
        await assert.rejects(call1, (err) => err.name === 'AbortError' || /aborted/i.test(err.message));

        // Call 2 should succeed because it was still subscribed and shared process continued
        const res2 = await call2;
        assert.ok(res2.jobs.length > 0);
        assert.equal(getInFlightRequestCount(), 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('terminates child process and cleans up when all subscribers abort', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1],
        }),
      });

      const abortCtrl = new AbortController();

      try {
        const call = getRecommendedJobsForUser(userAId, { signal: abortCtrl.signal });
        abortCtrl.abort();

        await assert.rejects(call, (err) => err.name === 'AbortError' || /aborted/i.test(err.message));
        assert.equal(getInFlightRequestCount(), 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('prewarmPythonRecommender resolves safely without errors', async () => {
      await assert.doesNotReject(async () => {
        await prewarmPythonRecommender();
      });
    });
  });

  describe('Active Jobs Catalog In-Memory Caching & Projection Tests', () => {
    beforeEach(() => {
      invalidateActiveJobsCache();
    });

    test('fetchActiveJobsCatalog caches results in memory and avoids second database call', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: (projection) => {
            assert.equal(projection, RECOMMENDATION_JOBS_PROJECTION);
            return {
              lean: async () => [mockJob1, mockJob2],
            };
          },
        };
      };

      try {
        const first = await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1);
        assert.equal(first.length, 2);

        const second = await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1); // Served from in-memory cache!
        assert.deepEqual(second, first);
        assert.ok(getCachedActiveJobs() !== null);
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache();
      }
    });

    test('invalidateActiveJobsCache purges cached jobs and forces fresh database fetch', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => [mockJob1],
          }),
        };
      };

      try {
        await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1);

        invalidateActiveJobsCache();
        assert.equal(getCachedActiveJobs(), null);

        await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 2);
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache();
      }
    });

    test('fetchActiveJobsCatalog supports forceRefresh to bypass valid cache', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => [mockJob1],
          }),
        };
      };

      try {
        await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1);
        assert.ok(getCachedActiveJobs() !== null);

        await fetchActiveJobsCatalog({ forceRefresh: true });
        assert.equal(dbCalls, 2);
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache();
      }
    });

    test('ACTIVE_JOBS_CACHE_TTL_MS is set to exactly 5 minutes', () => {
      assert.equal(ACTIVE_JOBS_CACHE_TTL_MS, 5 * 60 * 1000);
    });

    test('searchJobs applies SEARCH_JOBS_PROJECTION and scans with JOB_SCAN_BATCH_SIZE', async () => {
      let selectArg = null;
      let limitArg = null;
      const origJobFind = Job.find;
      const origCount = Job.countDocuments;

      Job.find = () => ({
        select: (proj) => {
          selectArg = proj;
          return {
            sort: () => ({
              skip: () => ({
                limit: (lim) => {
                  limitArg = lim;
                  return {
                    lean: async () => [mockJob1],
                  };
                },
              }),
            }),
          };
        },
      });
      Job.countDocuments = async () => 1;

      try {
        const res = await searchJobs({ prioritizeFresher: true });
        assert.equal(selectArg, SEARCH_JOBS_PROJECTION);
        assert.equal(limitArg, JOB_SCAN_BATCH_SIZE);
        assert.equal(JOB_SCAN_BATCH_SIZE, 200);
        assert.equal(CANDIDATE_WINDOW_LIMIT, 100);
        assert.equal(res.jobs.length, 1);
      } finally {
        Job.find = origJobFind;
        Job.countDocuments = origCount;
      }
    });

    test('prewarmActiveJobsCatalog pre-warms catalog asynchronously without throwing errors', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => [mockJob1, mockJob2],
          }),
        };
      };

      try {
        const jobs = await prewarmActiveJobsCatalog();
        assert.equal(dbCalls, 1);
        assert.equal(jobs.length, 2);
        assert.equal(getActiveJobsCatalogStatus().isCached, true);
        assert.equal(getActiveJobsCatalogStatus().count, 2);
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache({ reset: true });
      }
    });

    test('stale-while-revalidate serves last known-good catalog immediately and triggers background refresh', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;

      // 1. Initial population with mockJob1
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => [mockJob1],
          }),
        };
      };

      try {
        const initial = await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1);
        assert.equal(initial.length, 1);

        // 2. Mark cache stale (simulate expiry or post-sync)
        invalidateActiveJobsCache({ reset: false });
        assert.equal(getActiveJobsCatalogStatus().isStale, true);

        // Update Job.find to return newly synced mockJob1 + mockJob2
        Job.find = () => {
          dbCalls++;
          return {
            select: () => ({
              lean: async () => [mockJob1, mockJob2],
            }),
          };
        };

        // 3. Stale-while-revalidate: immediate return of stale known-good data
        const servedStale = await fetchActiveJobsCatalog();
        assert.equal(servedStale.length, 1, 'Must serve last known-good catalog immediately');
        assert.equal(servedStale[0].title, mockJob1.title);

        // Allow background revalidation to settle
        await new Promise((resolve) => setTimeout(resolve, 30));

        // 4. Verify background refresh completed and updated cache
        assert.equal(dbCalls, 2);
        const revalidated = getCachedActiveJobs();
        assert.equal(revalidated.length, 2, 'Cache must reflect revalidated listings after background refresh');
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache({ reset: true });
      }
    });

    test('refresh failure preserves last known-good catalog and does not wipe cache', async () => {
      const origJobFind = Job.find;

      // 1. Initial population with valid catalog
      Job.find = () => ({
        select: () => ({
          lean: async () => [mockJob1],
        }),
      });

      try {
        const initial = await fetchActiveJobsCatalog();
        assert.equal(initial.length, 1);

        // 2. Mock a catastrophic database failure during refresh
        Job.find = () => ({
          select: () => ({
            lean: async () => {
              throw new Error('Atlas cluster connection timeout');
            },
          }),
        });

        // 3. Force refresh should safely return last known-good catalog
        const fallback = await refreshActiveJobsCatalog();
        assert.equal(fallback.length, 1);
        assert.equal(fallback[0].title, mockJob1.title);
        assert.equal(getCachedActiveJobs()?.length, 1, 'Valid cache must NOT be wiped on refresh error');
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache({ reset: true });
      }
    });

    test('concurrent refreshes share a single in-flight database promise', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              return [mockJob1, mockJob2];
            },
          }),
        };
      };

      try {
        // Trigger 5 concurrent requests simultaneously on a cold cache
        const results = await Promise.all([
          fetchActiveJobsCatalog(),
          fetchActiveJobsCatalog(),
          fetchActiveJobsCatalog(),
          fetchActiveJobsCatalog(),
          fetchActiveJobsCatalog(),
        ]);

        assert.equal(dbCalls, 1, 'All parallel callers must coalesce into exactly 1 database retrieval');
        for (const res of results) {
          assert.equal(res.length, 2);
        }
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache({ reset: true });
      }
    });

    test('invalidateActiveJobsCache with refreshInBackground triggers background revalidation', async () => {
      let dbCalls = 0;
      const origJobFind = Job.find;
      Job.find = () => {
        dbCalls++;
        return {
          select: () => ({
            lean: async () => [mockJob1, mockJob2],
          }),
        };
      };

      try {
        // Initial catalog
        await fetchActiveJobsCatalog();
        assert.equal(dbCalls, 1);

        // Post-sync invalidation
        invalidateActiveJobsCache({ refreshInBackground: true });
        await new Promise((resolve) => setTimeout(resolve, 30));

        assert.equal(dbCalls, 2);
        assert.equal(getCachedActiveJobs()?.length, 2);
      } finally {
        Job.find = origJobFind;
        invalidateActiveJobsCache({ reset: true });
      }
    });
  });

  describe('Phase 3.3B: JavaScript TF-IDF Fallback & Python Parity', () => {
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

    const fixedParityPayload = {
      candidate: {
        skills: ['React.js', 'Node.js', 'TypeScript', 'PostgreSQL', 'AWS', 'team', 'go', 'UI'],
        summary: 'Full-stack software engineer building scalable web applications.',
        education: [{ degree: 'B.Tech', fieldOfStudy: 'Computer Science', institution: 'State Tech' }],
        experience: [
          {
            role: 'Software Engineer',
            company: 'CloudCo',
            technologies: ['React', 'Kubernetes', 'k8s'],
            highlights: ['Built GraphQL and REST APIs using NodeJS and Express'],
          },
        ],
        projects: [
          {
            title: 'AI Job Tracker',
            description: 'Modern ReactJS frontend with Postgres database and Amazon Web Services hosting.',
            technologies: ['React', 'PostgreSQL'],
          },
        ],
        rawText: 'Experienced in Golang programming, TypeScript, UI design, and Docker.',
      },
      jobs: [
        {
          id: '507f1f77bcf86cd799439101',
          title: 'Full Stack Software Engineer (React / NodeJS)',
          company: 'TechOne',
          location: 'Bengaluru, India',
          description: 'Build responsive UI interfaces with React.js, TypeScript, Node.js, PostgreSQL, and AWS.',
          requirements: ['React', 'TypeScript', 'PostgreSQL', 'UI'],
        },
        {
          id: '507f1f77bcf86cd799439102',
          title: 'Platform Engineer (Kubernetes & Golang)',
          company: 'InfraTwo',
          location: 'Remote',
          description: 'Manage k8s clusters and Golang services on Amazon Web Services.',
          requirements: ['Kubernetes', 'Golang', 'AWS'],
        },
        {
          id: '507f1f77bcf86cd799439103',
          title: 'Retail Culinary Sous Chef',
          company: 'HospitalityCo',
          location: 'Mumbai, India',
          description: 'Prepare seasonal menus, manage kitchen inventory, and supervise catering events.',
          requirements: ['Culinary', 'Hospitality', 'Food Safety'],
        },
      ],
      options: { topK: 10, minScore: 0.05 },
    };

    test('skill alias normalization matches Python SKILL_ALIASES exactly', () => {
      const normalized = normalizeMlText(
        'Built ReactJS and Node.js apps with Next.js, Vue.js, AngularJS, PostgreSQL, k8s, Golang, MongoDB, Amazon Web Services, and Google Cloud Platform'
      );
      assert.match(normalized, /\breact\b/);
      assert.match(normalized, /\bnode\b/);
      assert.match(normalized, /\bnext\b/);
      assert.match(normalized, /\bvue\b/);
      assert.match(normalized, /\bangular\b/);
      assert.match(normalized, /\bpostgres\b/);
      assert.match(normalized, /\bkubernetes\b/);
      assert.match(normalized, /\bgo\b/);
      assert.match(normalized, /\bmongodb\b/);
      assert.match(normalized, /\baws\b/);
      assert.match(normalized, /\bgcp\b/);
    });

    test('stopword handling filters English stopwords before building unigrams and bigrams', () => {
      const tokens = tokenizeForTfIdf('the quick and brown fox in the forest');
      assert.ok(tokens.includes('quick'));
      assert.ok(tokens.includes('brown'));
      assert.ok(tokens.includes('fox'));
      assert.ok(tokens.includes('forest'));
      assert.ok(tokens.includes('quick brown'), 'Bigrams must connect consecutive non-stopwords');
      assert.ok(!tokens.includes('the'));
      assert.ok(!tokens.includes('and'));

      // All-stopword input produces empty token list
      assert.deepEqual(tokenizeForTfIdf('the and or for with to of in on'), []);
    });

    test('matched-skill extraction mirrors Python word boundaries, 2-letter rules, and non-skill filtering', () => {
      const matched = extractMatchedSkills(
        ['React', 'UI', 'go', 'c', 'team', 'communication', 'React', 'Kubernetes'],
        'role requires golang programming, ui design, react, and kubernetes with great team communication'
      );
      assert.deepEqual(matched, ['React', 'UI', 'go', 'Kubernetes']);
    });

    test('JavaScript TF-IDF & cosine similarity scores relevant matches higher and enforces minScore/topK without mutating inputs', () => {
      const snapshot = JSON.stringify(fixedParityPayload);
      const res = computeTfIdfCosineRecommendations(fixedParityPayload);

      assert.equal(JSON.stringify(fixedParityPayload), snapshot, 'Payload objects must not be mutated');
      assert.equal(res.success, true);
      assert.equal(res.totalEvaluated, 3);
      assert.equal(res.recommendations[0].jobId, '507f1f77bcf86cd799439101');
      assert.ok(res.recommendations[0].score > res.recommendations[1].score);
      assert.equal(
        res.recommendations.some((r) => r.jobId === '507f1f77bcf86cd799439103'),
        false,
        'Unrelated culinary job must be excluded by minScore'
      );

      // topK limit check
      const limited = computeTfIdfCosineRecommendations({
        ...fixedParityPayload,
        options: { topK: 1, minScore: 0.01 },
      });
      assert.equal(limited.recommendations.length, 1);

      // high minScore check
      const strict = computeTfIdfCosineRecommendations({
        ...fixedParityPayload,
        options: { topK: 10, minScore: 0.99 },
      });
      assert.equal(strict.recommendations.length, 0);
    });

    test('Python and JavaScript scorers demonstrate tight scoring & ranking parity on fixed fixtures', async () => {
      const pyResult = await invokePythonRecommender(fixedParityPayload);
      const jsResult = computeTfIdfCosineRecommendations(fixedParityPayload);

      assert.equal(pyResult.success, true);
      assert.equal(jsResult.success, true);
      assert.equal(jsResult.totalEvaluated, pyResult.totalEvaluated);
      assert.equal(jsResult.totalMatches, pyResult.totalMatches);
      assert.deepEqual(
        jsResult.recommendations.map((r) => r.jobId),
        pyResult.recommendations.map((r) => r.jobId)
      );

      for (let i = 0; i < pyResult.recommendations.length; i++) {
        const pyRec = pyResult.recommendations[i];
        const jsRec = jsResult.recommendations[i];
        assert.deepEqual(jsRec.matchedSkills, pyRec.matchedSkills);
        const diff = Math.abs(jsRec.score - pyRec.score);
        assert.ok(diff <= 0.005, `Expected score parity <= 0.005 for job ${pyRec.jobId}, got Python=${pyRec.score}, JS=${jsRec.score}`);
      }
    });

    test('identifies structured scikit-learn/numpy ImportError reliably without misclassifying unrelated errors', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-struct-err-'));
      const missingDepScript = path.join(tempDir, 'missing_dep.mjs');
      const unrelatedErrScript = path.join(tempDir, 'unrelated_err.mjs');
      const processingErrScript = path.join(tempDir, 'processing_err.mjs');

      // Reproduces ml/recommender.py structured ImportError output + exit(1)
      fs.writeFileSync(
        missingDepScript,
        `process.stderr.write("ERROR: Missing scikit-learn or dependencies: No module named 'numpy'\\n");
         process.stdout.write(JSON.stringify({ success: false, error: "scikit-learn is not installed in the Python environment" }));
         process.exit(1);`
      );
      // Unrelated crash exit(1) without structured missing-dependency output
      fs.writeFileSync(
        unrelatedErrScript,
        `process.stderr.write("ZeroDivisionError: division by zero\\n");
         process.exit(1);`
      );
      // Structured vectorization/algorithm error (must NOT trigger fallback)
      fs.writeFileSync(
        processingErrScript,
        `process.stdout.write(JSON.stringify({ success: false, error: "Vectorization error: invalid matrix shape" }));
         process.exit(1);`
      );

      try {
        await assert.rejects(
          () =>
            invokePythonRecommender(
              { candidate: { skills: ['react'] }, jobs: [{ id: '1', title: 'Dev' }] },
              { pythonPath: process.execPath, scriptPath: missingDepScript }
            ),
          (err) => err.code === 'ML_MISSING_DEPENDENCY' && err.statusCode === 500
        );

        await assert.rejects(
          () =>
            invokePythonRecommender(
              { candidate: { skills: ['react'] }, jobs: [{ id: '1', title: 'Dev' }] },
              { pythonPath: process.execPath, scriptPath: unrelatedErrScript }
            ),
          (err) => err.code === 'ML_EXECUTION_FAILED' && !shouldUseJsFallback(err)
        );

        await assert.rejects(
          () =>
            invokePythonRecommender(
              { candidate: { skills: ['react'] }, jobs: [{ id: '1', title: 'Dev' }] },
              { pythonPath: process.execPath, scriptPath: processingErrScript }
            ),
          (err) => err.code === 'ML_PROCESSING_ERROR' && !shouldUseJsFallback(err)
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('uses Python as primary when available and avoids fallback', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'], summary: 'Frontend engineer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [
            { ...mockJob1, isClosed: false },
            { ...mockJob2, isClosed: false },
          ],
        }),
      });

      let pythonCalls = 0;
      try {
        const result = await getRecommendedJobsForUser(userAId, {
          locationPreference: 'all',
          invokePython: async () => {
            pythonCalls++;
            return {
              success: true,
              recommendations: [
                { jobId: job1Id.toString(), score: 0.7777, matchPercentage: 78, matchedSkills: ['React'] },
              ],
              totalEvaluated: 2,
            };
          },
        });

        assert.equal(pythonCalls, 1);
        assert.equal(result.jobs.length, 1);
        assert.equal(result.jobs[0].matchScore, 0.7777, 'Must return exact Python score when Python succeeds');
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('triggers JS fallback cleanly when Python executable, script, spawn, or scikit-learn is missing, preserving domain/seniority ranking', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const fresherEntryJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439201'),
        title: 'Junior React Frontend Engineer',
        company: 'StartupA',
        location: 'Bengaluru, India',
        description: 'Build UI interfaces with React and TypeScript.',
        requirements: ['React', 'TypeScript'],
        sourceUrl: 'https://example.com/jr-react',
        platform: 'greenhouse',
        status: 'discovered',
        isClosed: false,
      };
      const seniorReactJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439202'),
        title: 'Senior Staff React Frontend Engineer (8+ years)',
        company: 'BigCo',
        location: 'Bengaluru, India',
        description: 'Architect React TypeScript frontend systems.',
        requirements: ['React', 'TypeScript'],
        sourceUrl: 'https://example.com/sr-react',
        platform: 'greenhouse',
        status: 'discovered',
        isClosed: false,
      };
      const financeJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439203'),
        title: 'Senior Chartered Accountant',
        company: 'AuditCo',
        location: 'Mumbai, India',
        description: 'Statutory auditing, GST, and balance sheet compliance.',
        requirements: ['Audit', 'GST'],
        sourceUrl: 'https://example.com/audit',
        platform: 'lever',
        status: 'discovered',
        isClosed: false,
      };

      Profile.findOne = () => ({
        lean: async () => ({
          skills: ['React', 'TypeScript'],
          summary: 'Recent computer science graduate passionate about frontend web development.',
          education: [{ degree: 'B.Tech', fieldOfStudy: 'Computer Science', graduationYear: 2026 }],
          experience: [],
        }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [seniorReactJob, fresherEntryJob, financeJob],
        }),
      });

      const triggerCodes = ['ML_PYTHON_NOT_FOUND', 'ML_SCRIPT_NOT_FOUND', 'ML_SPAWN_FAILED', 'ML_MISSING_DEPENDENCY'];

      try {
        for (const code of triggerCodes) {
          invalidateActiveJobsCache({ reset: true });
          const result = await getRecommendedJobsForUser(userAId, {
            invokePython: async () => {
              const err = new Error(`Simulated ${code}`);
              err.code = code;
              err.statusCode = 500;
              throw err;
            },
          });

          assert.equal(result.emptyProfile, false);
          assert.equal(result.personalization.detectedDomain, 'tech');
          assert.equal(result.personalization.isFresher, true);
          assert.equal(result.jobs.length, 1, `Code ${code}: senior job must still be filtered for fresher`);
          assert.equal(result.jobs[0]._id.toString(), fresherEntryJob._id.toString());
          assert.ok(result.jobs[0].matchScore > 0);
          assert.ok(result.jobs[0].matchedSkills.includes('React'));
        }
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('does NOT trigger JS fallback on unrelated execution errors, invalid input, timeouts, or aborts', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'] }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [{ ...mockJob1, isClosed: false }],
        }),
      });

      const nonFallbackCases = [
        Object.assign(new Error('Random Python crash'), { code: 'ML_EXECUTION_FAILED', statusCode: 500 }),
        Object.assign(new Error('Malformed JSON input'), { code: 'ML_PROCESSING_ERROR', statusCode: 500 }),
        Object.assign(new Error('ML recommender timed out after 12000ms'), { code: 'ML_TIMEOUT', statusCode: 504 }),
        Object.assign(new Error('ML recommendation aborted'), { name: 'AbortError', statusCode: 499 }),
        new TypeError('Unexpected programming bug'),
      ];

      try {
        for (const simulatedError of nonFallbackCases) {
          invalidateActiveJobsCache({ reset: true });
          await assert.rejects(
            () =>
              getRecommendedJobsForUser(userAId, {
                locationPreference: 'all',
                invokePython: async () => {
                  throw simulatedError;
                },
              }),
            (err) => err === simulatedError
          );
        }

        // Invalid missing userId must throw 400 without invoking recommendation engine
        await assert.rejects(
          () => getRecommendedJobsForUser(null),
          (err) => err.statusCode === 400
        );
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('controller returns standard 200 API response structure when real missing script triggers JS fallback', async () => {
      const origUserFindOne = User.findOne;
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;
      const origScriptEnv = process.env.RECOMMENDER_SCRIPT_PATH;

      const fallbackUserDoc = {
        _id: userAId,
        firebaseUid: 'mock-firebase-uid-123',
        email: 'test@example.com',
        name: 'Test User',
        authProvider: 'password',
        save: async () => {},
      };

      User.findOne = async () => fallbackUserDoc;
      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'], summary: 'Frontend developer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [{ ...mockJob1, isClosed: false }],
        }),
      });

      process.env.RECOMMENDER_SCRIPT_PATH = path.join(os.tmpdir(), 'definitely-missing-recommender.py');
      invalidateActiveJobsCache({ reset: true });

      const req = {
        user: { uid: 'mock-firebase-uid-123', email: 'test@example.com' },
        query: { locationPreference: 'all', topK: '10' },
      };
      const res = createMockRes();

      try {
        await getRecommendedJobs(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.ok(Array.isArray(res.body.data.jobs));
        assert.equal(res.body.data.jobs.length, 1);
        assert.equal(res.body.data.jobs[0]._id.toString(), job1Id.toString());
        assert.equal(typeof res.body.data.jobs[0].matchScore, 'number');
        assert.equal(typeof res.body.data.jobs[0].matchPercentage, 'number');
        assert.ok(res.body.data.personalization);
      } finally {
        if (origScriptEnv !== undefined) process.env.RECOMMENDER_SCRIPT_PATH = origScriptEnv;
        else delete process.env.RECOMMENDER_SCRIPT_PATH;
        User.findOne = origUserFindOne;
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('roundHalfToEven matches Python 3 banker rounding on exact boundaries', () => {
      assert.equal(roundHalfToEven(0.5), 0);
      assert.equal(roundHalfToEven(1.5), 2);
      assert.equal(roundHalfToEven(2.5), 2);
      assert.equal(roundHalfToEven(3.5), 4);
      assert.equal(roundHalfToEven(0.245 * 100), 24);
      assert.equal(roundHalfToEven(0.255 * 100), 26);
      assert.equal(roundHalfToEven(0.12345, 4), 0.1234);
      assert.equal(roundHalfToEven(0.12355, 4), 0.1236);
    });

    test('max_features=10000 pruning matches scikit-learn across frequency cutoffs and applies deterministic code-point tie-breaking', async () => {
      // 1. Parity test across Python & JS above vs below max_features=10000 frequency cutoff:
      // Each of 58 noise jobs has 100 unique tokens repeated 3x -> >10,000 features with corpus tf=3.
      // 'aa000keep' appears 4x (kept in both Python & JS); 'zz999drop' appears 2x (pruned in both).
      const cutoffNoiseJobs = [];
      let idx = 0;
      for (let j = 0; j < 58; j++) {
        const words = [];
        for (let w = 0; w < 100; w++) {
          words.push(`w${String(idx++).padStart(4, '0')}`);
        }
        cutoffNoiseJobs.push({
          id: `noise-${j}`,
          title: '',
          description: [...words, ...words, ...words].join(' '),
          requirements: [],
        });
      }

      const cutoffPayload = {
        candidate: {
          summary: 'aa000keep aa000keep aa000keep zz999drop',
        },
        jobs: [
          { id: 'tie-keep-job', title: '', description: 'aa000keep', requirements: [] },
          { id: 'tie-drop-job', title: '', description: 'zz999drop', requirements: [] },
          ...cutoffNoiseJobs,
        ],
        options: { topK: 10, minScore: 0.01 },
      };

      const pyResult = await invokePythonRecommender(cutoffPayload);
      const jsCutoffResult = computeTfIdfCosineRecommendations(cutoffPayload);

      assert.deepEqual(
        jsCutoffResult.recommendations.map((r) => r.jobId),
        pyResult.recommendations.map((r) => r.jobId)
      );
      assert.deepEqual(jsCutoffResult.recommendations.map((r) => r.jobId), ['tie-keep-job']);

      // 2. Deterministic JS code-point ascending tie-break when all features share tf=2:
      const tiedNoiseJobs = [];
      let tieIdx = 0;
      for (let j = 0; j < 58; j++) {
        const words = [];
        for (let w = 0; w < 100; w++) {
          words.push(`t${String(tieIdx++).padStart(4, '0')}`);
        }
        tiedNoiseJobs.push({
          id: `tnoise-${j}`,
          title: '',
          description: [...words, ...words].join(' '),
          requirements: [],
        });
      }

      const jsTieResult = computeTfIdfCosineRecommendations({
        candidate: { summary: 'aa000keep zz999drop' },
        jobs: [
          { id: 'tie-keep-job', title: '', description: 'aa000keep', requirements: [] },
          { id: 'tie-drop-job', title: '', description: 'zz999drop', requirements: [] },
          ...tiedNoiseJobs,
        ],
        options: { topK: 10, minScore: 0.01 },
      });

      assert.deepEqual(jsTieResult.recommendations.map((r) => r.jobId), ['tie-keep-job']);
    });

    test('deterministic exact minScore boundaries and equal-score ordering match between Python and JS', async () => {
      const equalScorePayload = {
        candidate: {
          skills: ['React', 'TypeScript'],
          summary: 'Frontend engineer building React applications.',
        },
        jobs: [
          { id: 'equal-a', title: 'React Engineer', description: 'React TypeScript frontend developer', requirements: ['React'] },
          { id: 'equal-b', title: 'React Engineer', description: 'React TypeScript frontend developer', requirements: ['React'] },
          { id: 'equal-c', title: 'React Engineer', description: 'React TypeScript frontend developer', requirements: ['React'] },
        ],
        options: { topK: 10, minScore: 0.0 },
      };

      const pyEqual = await invokePythonRecommender(equalScorePayload);
      const jsEqual = computeTfIdfCosineRecommendations(equalScorePayload);

      // Identical documents must preserve exact input order and produce equal scores
      assert.deepEqual(
        jsEqual.recommendations.map((r) => r.jobId),
        ['equal-a', 'equal-b', 'equal-c']
      );
      assert.deepEqual(
        pyEqual.recommendations.map((r) => r.jobId),
        ['equal-a', 'equal-b', 'equal-c']
      );

      // Deterministic exact minScore boundary test using a fixed 2-doc fixture where exact score is known
      const exactBoundaryPayload = {
        candidate: { summary: 'alpha beta' },
        jobs: [
          { id: 'exact-hit', title: '', description: 'alpha beta', requirements: [] },
        ],
        options: { topK: 5, minScore: 0.0 },
      };

      const atZero = computeTfIdfCosineRecommendations(exactBoundaryPayload);
      assert.equal(atZero.recommendations.length, 1);
      assert.equal(atZero.recommendations[0].score, 1.0);
      assert.equal(atZero.recommendations[0].matchPercentage, 100);

      // Compute exact boundary just below/above an asymmetric partial match
      const partialPayload = {
        candidate: { summary: 'react node' },
        jobs: [{ id: 'partial-job', title: '', description: 'react python', requirements: [] }],
        options: { topK: 5, minScore: 0.0 },
      };
      const basePy = await invokePythonRecommender(partialPayload);
      const baseJs = computeTfIdfCosineRecommendations(partialPayload);
      assert.equal(baseJs.recommendations[0].score, basePy.recommendations[0].score);

      // Filter strictly at rounded score boundary vs above
      const exactScore = baseJs.recommendations[0].score;
      const belowThreshold = computeTfIdfCosineRecommendations({
        ...partialPayload,
        options: { topK: 5, minScore: Number((exactScore - 0.01).toFixed(4)) },
      });
      const aboveThreshold = computeTfIdfCosineRecommendations({
        ...partialPayload,
        options: { topK: 5, minScore: Number((exactScore + 0.01).toFixed(4)) },
      });
      assert.equal(belowThreshold.recommendations.length, 1);
      assert.equal(aboveThreshold.recommendations.length, 0);
    });

    test('experienced-candidate seniority ranking demotes internships below mid/senior roles through JS fallback', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      const internJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439301'),
        title: 'React Frontend Engineering Intern',
        company: 'InternCo',
        location: 'Bengaluru, India',
        description: 'Build UI features using React, TypeScript, Node.js, and Tailwind CSS.',
        requirements: ['React', 'TypeScript', 'Node.js'],
        sourceUrl: 'https://example.com/intern-react',
        platform: 'greenhouse',
        status: 'discovered',
        isClosed: false,
      };
      const midLevelJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439302'),
        title: 'Frontend Software Engineer',
        company: 'MidCo',
        location: 'Bengaluru, India',
        description: 'Build UI features using React and TypeScript.',
        requirements: ['React', 'TypeScript'],
        sourceUrl: 'https://example.com/mid-react',
        platform: 'greenhouse',
        status: 'discovered',
        isClosed: false,
      };
      const seniorJob = {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439303'),
        title: 'Senior React Frontend Engineer (5+ years)',
        company: 'SeniorCo',
        location: 'Bengaluru, India',
        description: 'Lead React and TypeScript web architecture.',
        requirements: ['React', 'TypeScript'],
        sourceUrl: 'https://example.com/senior-react',
        platform: 'greenhouse',
        status: 'discovered',
        isClosed: false,
      };

      // Profile with multi-year work experience -> isCandidateStudentOrFresher(profile) === false
      Profile.findOne = () => ({
        lean: async () => ({
          skills: ['React', 'TypeScript', 'Node.js'],
          summary: 'Experienced Senior Frontend Engineer with 6 years building production React apps.',
          experience: [
            {
              role: 'Senior Frontend Engineer',
              company: 'TechCorp',
              startDate: '2018-01-01',
              endDate: '2024-01-01',
              technologies: ['React', 'TypeScript'],
              highlights: ['Architected enterprise React applications'],
            },
          ],
        }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [internJob, seniorJob, midLevelJob],
        }),
      });

      invalidateActiveJobsCache({ reset: true });

      try {
        const result = await getRecommendedJobsForUser(userAId, {
          invokePython: async () => {
            const err = new Error('Python missing');
            err.code = 'ML_PYTHON_NOT_FOUND';
            err.statusCode = 500;
            throw err;
          },
        });

        assert.equal(result.personalization.isFresher, false);
        assert.equal(result.jobs.length, 3, 'Experienced candidates retain Tier 1, 2, and 3');
        assert.deepEqual(
          result.jobs.map((j) => j.seniorityTier),
          [2, 3, 1],
          'Mid (Tier 2) and Senior (Tier 3) must rank ahead of Intern (Tier 1 -> score 4) for experienced users'
        );
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });
  });

  describe('Phase 3.3C: Error Sanitization & Subprocess Termination Safety', () => {
    const createMockRes = () => ({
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
    });

    const createMockChild = ({ exitOnSigterm = true } = {}) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.killCalls = [];
      child.kill = (sig = 'SIGTERM') => {
        child.killCalls.push(sig);
        if (sig === 'SIGTERM' && exitOnSigterm && child.exitCode === null) {
          child.signalCode = 'SIGTERM';
          child.exitCode = 143;
          queueMicrotask(() => {
            child.emit('exit', 143, 'SIGTERM');
            child.emit('close', 143, 'SIGTERM');
          });
        } else if (sig === 'SIGKILL' && child.exitCode === null) {
          child.signalCode = 'SIGKILL';
          child.exitCode = 137;
          queueMicrotask(() => {
            child.emit('exit', 137, 'SIGKILL');
            child.emit('close', 137, 'SIGKILL');
          });
        }
        return true;
      };
      return child;
    };

    test('strips Python tracebacks, filesystem paths, executable paths, and retains redacted server diagnostics on ML_EXECUTION_FAILED', async (t) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-sanitize-err-'));
      const crashScript = path.join(tempDir, 'secret_recommender_path.py');
      const fakeExec = process.execPath;

      fs.writeFileSync(
        crashScript,
        `process.stderr.write(
          'Traceback (most recent call last):\\n' +
          '  File "/opt/render/project/src/ml/recommender.py", line 142, in main\\n' +
          '    Bearer secretTokenABC123 mongodb://admin:SuperSecret@cluster0.net/db\\n' +
          'RuntimeError: unexpected matrix crash at ' + process.execPath + '\\n'
        );
        process.exit(1);`
      );

      const errorLogs = [];
      t.mock.method(logger, 'error', (msg, meta) => {
        errorLogs.push(`${msg} ${meta || ''}`);
      });

      const origUserFindOne = User.findOne;
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;
      const origPyEnv = process.env.PYTHON_PATH;
      const origScriptEnv = process.env.RECOMMENDER_SCRIPT_PATH;

      User.findOne = async () => ({
        _id: userAId,
        firebaseUid: 'mock-firebase-uid-123',
        email: 'test@example.com',
        save: async () => {},
      });
      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'], summary: 'Frontend developer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [{ ...mockJob1, isClosed: false }],
        }),
      });

      process.env.PYTHON_PATH = fakeExec;
      process.env.RECOMMENDER_SCRIPT_PATH = crashScript;
      invalidateActiveJobsCache({ reset: true });

      const req = {
        user: { uid: 'mock-firebase-uid-123', email: 'test@example.com' },
        query: { locationPreference: 'all', topK: '5' },
      };
      const res = createMockRes();

      try {
        await getRecommendedJobs(req, res);

        assert.equal(res.statusCode, 500);
        assert.equal(res.body.success, false);
        assert.equal(res.body.error, 'ML_EXECUTION_FAILED');
        assert.equal(res.body.message, 'ML recommendation engine failed to complete');

        const serialized = JSON.stringify(res.body);
        assert.doesNotMatch(serialized, /Traceback|RuntimeError|\/opt\/render|secret_recommender_path|node\.exe/i);
        assert.doesNotMatch(serialized, new RegExp(fakeExec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.doesNotMatch(serialized, /SuperSecret|secretTokenABC123|mongodb:\/\//i);

        // Server diagnostics preserve useful error info while redacting embedded secrets
        const combinedLogs = errorLogs.join('\n');
        assert.match(combinedLogs, /exited with code 1/i);
        assert.match(combinedLogs, /RuntimeError/);
        assert.doesNotMatch(combinedLogs, /SuperSecret|secretTokenABC123/);
        assert.match(combinedLogs, /\[REDACTED_URI\]/);
      } finally {
        if (origPyEnv !== undefined) process.env.PYTHON_PATH = origPyEnv;
        else delete process.env.PYTHON_PATH;
        if (origScriptEnv !== undefined) process.env.RECOMMENDER_SCRIPT_PATH = origScriptEnv;
        else delete process.env.RECOMMENDER_SCRIPT_PATH;
        User.findOne = origUserFindOne;
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('spawn error hides Python executable path from API response', async () => {
      const mockChild = createMockChild();
      queueMicrotask(() => {
        const spawnErr = new Error('spawn /usr/local/secret-venv/bin/python ENOENT');
        spawnErr.code = 'ENOENT';
        mockChild.emit('error', spawnErr);
      });

      await assert.rejects(
        () =>
          invokePythonRecommender(
            { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
            {
              pythonPath: process.execPath,
              scriptPath: resolveRecommenderScript(),
              spawnFn: () => mockChild,
            }
          ),
        (err) => {
          assert.equal(err.code, 'ML_SPAWN_FAILED');
          assert.equal(err.statusCode, 500);
          assert.doesNotMatch(err.message, /secret-venv|ENOENT|\/usr\/local/);
          return true;
        }
      );
    });

    test('controller sanitizes unexpected uncoded internal errors containing paths or tracebacks', async () => {
      const origUserFindOne = User.findOne;
      User.findOne = async () => {
        throw new Error('Database crash at C:\\Users\\admin\\server\\src\\secret.js\nTraceback line 99');
      };

      const req = { user: { uid: 'u1' }, query: {} };
      const res = createMockRes();

      try {
        await getRecommendedJobs(req, res);
        assert.equal(res.statusCode, 500);
        assert.equal(res.body.success, false);
        assert.equal(res.body.error, 'RECOMMENDATION_FAILED');
        assert.equal(res.body.message, 'Failed to generate job recommendations');
        assert.doesNotMatch(JSON.stringify(res.body), /C:\\Users|secret\.js|Traceback/i);
      } finally {
        User.findOne = origUserFindOne;
      }
    });

    test('timeout sends SIGTERM, avoids SIGKILL when child exits promptly, and preserves ML_TIMEOUT (504)', async () => {
      const mockChild = createMockChild({ exitOnSigterm: true });

      await assert.rejects(
        () =>
          invokePythonRecommender(
            { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
            {
              pythonPath: process.execPath,
              scriptPath: resolveRecommenderScript(),
              timeoutMs: 25,
              killGraceMs: 40,
              spawnFn: () => mockChild,
            }
          ),
        (err) => err.code === 'ML_TIMEOUT' && err.statusCode === 504
      );

      // Wait past killGraceMs to prove cleared timer does NOT fire SIGKILL after exit
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(mockChild.killCalls, ['SIGTERM']);
    });

    test('timeout escalates to SIGKILL only when child ignores SIGTERM beyond grace period', async () => {
      const mockChild = createMockChild({ exitOnSigterm: false });

      await assert.rejects(
        () =>
          invokePythonRecommender(
            { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
            {
              pythonPath: process.execPath,
              scriptPath: resolveRecommenderScript(),
              timeoutMs: 20,
              killGraceMs: 35,
              spawnFn: () => mockChild,
            }
          ),
        (err) => err.code === 'ML_TIMEOUT' && err.statusCode === 504
      );

      assert.deepEqual(mockChild.killCalls, ['SIGTERM']);

      // After grace period elapses, SIGKILL is sent once cleanly
      await new Promise((r) => setTimeout(r, 70));
      assert.deepEqual(mockChild.killCalls, ['SIGTERM', 'SIGKILL']);
    });

    test('abort sends SIGTERM once, cleans up safely, and never triggers JS fallback', async () => {
      const mockChild = createMockChild({ exitOnSigterm: true });
      const abortController = new AbortController();

      const promise = invokePythonRecommender(
        { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
        {
          pythonPath: process.execPath,
          scriptPath: resolveRecommenderScript(),
          timeoutMs: 5000,
          killGraceMs: 40,
          signal: abortController.signal,
          spawnFn: () => mockChild,
        }
      );

      setTimeout(() => abortController.abort(), 15);

      await assert.rejects(
        () => promise,
        (err) => err.name === 'AbortError' && err.statusCode === 499
      );

      await new Promise((r) => setTimeout(r, 75));
      assert.deepEqual(mockChild.killCalls, ['SIGTERM']);
    });

    test('existing JS fallback still operates cleanly when Python executable is missing after Phase 3.3C hardening', async () => {
      const origProfileFindOne = Profile.findOne;
      const origResumeFindOne = Resume.findOne;
      const origJobFind = Job.find;

      Profile.findOne = () => ({
        lean: async () => ({ skills: ['React', 'TypeScript'], summary: 'Frontend engineer' }),
      });
      Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
      Job.find = () => ({
        select: () => ({
          lean: async () => [{ ...mockJob1, isClosed: false }],
        }),
      });
      invalidateActiveJobsCache({ reset: true });

      try {
        const result = await getRecommendedJobsForUser(userAId, {
          locationPreference: 'all',
          pythonPath: path.join(os.tmpdir(), 'nonexistent-py-33c'),
        });
        assert.equal(result.jobs.length, 1);
        assert.equal(result.jobs[0]._id.toString(), job1Id.toString());
        assert.ok(result.jobs[0].matchScore > 0);
      } finally {
        Profile.findOne = origProfileFindOne;
        Resume.findOne = origResumeFindOne;
        Job.find = origJobFind;
      }
    });

    test('sanitizeForServerLog redacts HTTP query tokens, KEY=value secrets, Base64 Bearer tokens, paths, and multiline PEM blocks cleanly', () => {
      const multilineInput = [
        'Failed calling https://api.example.com/v1/jobs?token=tok_123&api_key=AIzaSecret99&access_token=acc_1&password=pw_1&secret=sec_1',
        'Env dump: GEMINI_API_KEY="gem_secret_1" CLOUDINARY_API_SECRET=cld_sec_2 MONGODB_URI=mongodb+srv://u:p@cluster0.mongodb.net/db',
        'Auth header: Bearer abc+def/ghi==',
        'Windows path: C:\\Users\\tiwar\\server\\ml\\recommender.py and C:\\Program Files\\nodejs\\node.exe and Unix path: /opt/render/project/ml/recommender.py',
        '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\nABCDEF123456==\n-----END PRIVATE KEY-----',
        'Ordinary diagnostic: RuntimeError exit code=1 at line 42',
      ].join('\n');

      const sanitized = sanitizeForServerLog(multilineInput);

      assert.doesNotMatch(sanitized, /tok_123|AIzaSecret99|acc_1|pw_1|sec_1/);
      assert.doesNotMatch(sanitized, /gem_secret_1|cld_sec_2|u:p@cluster0/);
      assert.doesNotMatch(sanitized, /abc\+def\/ghi==/);
      assert.doesNotMatch(sanitized, /C:\\Users\\tiwar|Program Files|node\.exe|\/opt\/render\/project/);
      assert.doesNotMatch(sanitized, /MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC/);
      assert.match(sanitized, /https:\/\/api\.example\.com\/v1\/jobs\?token=\[REDACTED\]/);
      assert.match(sanitized, /Bearer \[REDACTED\]/);
      assert.match(sanitized, /\[REDACTED_PATH\]/);
      assert.match(sanitized, /\[REDACTED_PRIVATE_KEY\]/);
      assert.match(sanitized, /RuntimeError exit code=1 at line 42/);
      assert.ok(sanitized.length <= 2000);
    });

    test('sanitizeForServerLog redacts Windows paths with spaced directories and preserves outside diagnostics', () => {
      const inputs = [
        {
          raw: 'spawn failed for C:\\Program Files\\nodejs\\node.exe (ENOENT exit code=1)',
          forbidden: /Program Files|nodejs|node\.exe/,
          preserved: /spawn failed for \[REDACTED_PATH\] \(ENOENT exit code=1\)/,
        },
        {
          raw: '  File "C:\\Users\\test\\AppData\\Local\\Temp\\script.py", line 88, in main',
          forbidden: /Users\\test|AppData|Local|Temp|script\.py/,
          preserved: /File "\[REDACTED_PATH\]", line 88, in main/,
        },
        {
          raw: 'Error at Object.<anonymous> (C:\\project\\server\\src\\service.js:42:10) ML_EXECUTION_FAILED',
          forbidden: /project|server|service\.js/,
          preserved: /Error at Object\.<anonymous> \(\[REDACTED_PATH\]:42:10\) ML_EXECUTION_FAILED/,
        },
        {
          raw: 'Process failed in C:\\Program Files\\My Application\\app.exe with status=500 while handling request',
          forbidden: /Program Files|My Application|app\.exe/,
          preserved: /Process failed in \[REDACTED_PATH\] with status=500 while handling request/,
        },
      ];

      for (const sample of inputs) {
        const sanitized = sanitizeForServerLog(sample.raw);
        assert.doesNotMatch(sanitized, sample.forbidden);
        assert.match(sanitized, sample.preserved);
      }

      // Ordinary text and error codes without filesystem paths must remain untouched
      const plain = 'ML_TIMEOUT after 12000ms: HTTP status 504 returned by recommendation controller';
      assert.equal(sanitizeForServerLog(plain), plain);
    });

    test('controller and prewarm debug logging sanitize upstream secrets and paths', async (t) => {
      const origUserFindOne = User.findOne;
      User.findOne = async () => {
        const err = new Error(
          'Upstream failure at C:\\Users\\admin\\db.js Bearer tok+1/2== https://svc.local/sync?api_key=leakKey123 MONGODB_URI=mongodb://user:pass99@host/db'
        );
        err.code = 'UPSTREAM_ERR';
        throw err;
      };

      const loggedErrors = [];
      const loggedDebugs = [];
      t.mock.method(logger, 'error', (msg, meta) => loggedErrors.push(`${msg} ${meta || ''}`));
      t.mock.method(logger, 'debug', (msg, meta) => loggedDebugs.push(`${msg} ${meta || ''}`));

      const req = { user: { uid: 'u1' }, query: {} };
      const res = createMockRes();

      try {
        await getRecommendedJobs(req, res);
        assert.equal(res.statusCode, 500);
        const errLog = loggedErrors.join('\n');
        assert.match(errLog, /\[UPSTREAM_ERR\]/);
        assert.doesNotMatch(errLog, /leakKey123|pass99|tok\+1\/2==|C:\\Users\\admin/);

        // Trigger prewarm asset-error debug log
        await prewarmPythonRecommender({
          force: true,
          pythonPath: path.join(os.tmpdir(), 'missing-prewarm-dir', 'python'),
        });
        const debugLog = loggedDebugs.join('\n');
        assert.match(debugLog, /ML recommender pre-warm skipped/i);
        assert.doesNotMatch(debugLog, /missing-prewarm-dir/);
      } finally {
        User.findOne = origUserFindOne;
      }
    });

    test('prewarmPythonRecommender cleans up timers and safely terminates child on synchronous stdin failure without post-exit SIGKILL', async () => {
      const mockChild = createMockChild({ exitOnSigterm: true });
      mockChild.stdin.end = () => {
        throw new Error('EPIPE broken stdin');
      };

      await prewarmPythonRecommender({
        force: true,
        pythonPath: process.execPath,
        scriptPath: resolveRecommenderScript(),
        killGraceMs: 25,
        timeoutMs: 5000,
        spawnFn: () => mockChild,
      });

      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(mockChild.killCalls, ['SIGTERM']);
    });

    test('handles asynchronous stdin EPIPE on early child exit without crashing and preserves ML_MISSING_DEPENDENCY + JS fallback', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-epipe-real-'));
      const earlyExitScript = path.join(tempDir, 'early_exit_missing_sklearn.js');

      // Exit immediately without reading stdin so writing a >150KB payload triggers kernel EPIPE
      fs.writeFileSync(
        earlyExitScript,
        `process.stdout.write(JSON.stringify({ success: false, error: 'scikit-learn is not installed in the Python environment' }));
         process.exit(1);`
      );

      const largeJobs = Array.from({ length: 180 }, (_, idx) => ({
        id: `job-epipe-${idx}`,
        title: idx === 0 ? 'React Frontend Engineer' : `General Role ${idx}`,
        company: 'Acme Corp',
        description: `${'React TypeScript Nodejs '.repeat(40)} role ${idx}`,
        requirements: ['React', 'TypeScript'],
      }));

      let uncaughtCount = 0;
      const onUncaught = () => {
        uncaughtCount += 1;
      };
      process.on('uncaughtException', onUncaught);

      try {
        await assert.rejects(
          () =>
            invokePythonRecommender(
              { candidate: { skills: ['React', 'TypeScript'], summary: 'React Engineer' }, jobs: largeJobs },
              {
                pythonPath: process.execPath,
                scriptPath: earlyExitScript,
                timeoutMs: 5000,
              }
            ),
          (err) => err.code === 'ML_MISSING_DEPENDENCY' && err.statusCode === 500
        );

        // Verify getRecommendedJobsForUser falls back cleanly to JS TF-IDF without crashing
        const origProfileFindOne = Profile.findOne;
        const origResumeFindOne = Resume.findOne;
        const origJobFind = Job.find;

        Profile.findOne = () => ({
          lean: async () => ({ skills: ['React', 'TypeScript'], summary: 'Frontend engineer' }),
        });
        Resume.findOne = () => ({ sort: () => ({ lean: async () => null }) });
        Job.find = () => ({
          select: () => ({
            lean: async () => [{ ...mockJob1, isClosed: false }],
          }),
        });
        invalidateActiveJobsCache({ reset: true });

        try {
          const recResult = await getRecommendedJobsForUser(userAId, {
            locationPreference: 'all',
            pythonPath: process.execPath,
            scriptPath: earlyExitScript,
          });
          assert.equal(recResult.jobs.length, 1);
          assert.equal(recResult.jobs[0]._id.toString(), job1Id.toString());
        } finally {
          Profile.findOne = origProfileFindOne;
          Resume.findOne = origResumeFindOne;
          Job.find = origJobFind;
        }

        // Wait a tick for any late socket WriteWrap error events
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(uncaughtCount, 0, 'Must never throw uncaughtException on async stdin EPIPE');
      } finally {
        process.removeListener('uncaughtException', onUncaught);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('invokePythonRecommender safely handles mock async stdin EPIPE before and after close, and lingering broken pipes', async () => {
      // 1. EPIPE emitted before close + post-close nextTick EPIPE must not double-settle or crash
      const mockChildEarly = createMockChild({ exitOnSigterm: false });
      mockChildEarly.stdin.end = () => {
        queueMicrotask(() => {
          const epipeErr = new Error('write EPIPE');
          epipeErr.code = 'EPIPE';
          mockChildEarly.stdin.emit('error', epipeErr);
        });
        setTimeout(() => {
          mockChildEarly.stdout.push('{"success":false,"error":"No module named sklearn"}');
          mockChildEarly.exitCode = 1;
          mockChildEarly.emit('exit', 1, null);
          mockChildEarly.emit('close', 1, null);
          // Second delayed EPIPE after close/settlement must still be caught safely
          process.nextTick(() => {
            const lateEpipe = new Error('write EPIPE late');
            lateEpipe.code = 'EPIPE';
            mockChildEarly.stdin.emit('error', lateEpipe);
          });
        }, 10);
      };

      await assert.rejects(
        () =>
          invokePythonRecommender(
            { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
            {
              pythonPath: process.execPath,
              scriptPath: resolveRecommenderScript(),
              timeoutMs: 5000,
              killGraceMs: 25,
              spawnFn: () => mockChildEarly,
            }
          ),
        (err) => err.code === 'ML_MISSING_DEPENDENCY' && err.statusCode === 500
      );
      assert.deepEqual(mockChildEarly.killCalls, []);

      // 2. Lingering child after async stdin EPIPE triggers SIGTERM cleanup and fails cleanly with ML_EXECUTION_FAILED
      const mockChildLinger = createMockChild({ exitOnSigterm: true });
      let stdinWriteCount = 0;
      mockChildLinger.stdin.end = () => {
        stdinWriteCount += 1;
        queueMicrotask(() => {
          const epipeErr = new Error('write EPIPE');
          epipeErr.code = 'EPIPE';
          mockChildLinger.stdin.emit('error', epipeErr);
        });
      };

      await assert.rejects(
        () =>
          invokePythonRecommender(
            { candidate: { skills: ['React'] }, jobs: [{ id: '1', title: 'Dev' }] },
            {
              pythonPath: process.execPath,
              scriptPath: resolveRecommenderScript(),
              timeoutMs: 5000,
              killGraceMs: 30,
              spawnFn: () => mockChildLinger,
            }
          ),
        (err) => err.code === 'ML_EXECUTION_FAILED' && err.statusCode === 500
      );

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(stdinWriteCount, 1);
      assert.deepEqual(mockChildLinger.killCalls, ['SIGTERM']);
    });

    test('prewarmPythonRecommender handles asynchronous stdin EPIPE on early exit and lingering child cleanly', async () => {
      // 1. Early-exit child emitting async EPIPE + close(1) resolves cleanly without kill
      const mockPrewarmEarly = createMockChild({ exitOnSigterm: true });
      mockPrewarmEarly.stdin.end = () => {
        queueMicrotask(() => {
          const epipeErr = new Error('write EPIPE');
          epipeErr.code = 'EPIPE';
          mockPrewarmEarly.stdin.emit('error', epipeErr);
        });
        setTimeout(() => {
          mockPrewarmEarly.exitCode = 1;
          mockPrewarmEarly.emit('exit', 1, null);
          mockPrewarmEarly.emit('close', 1, null);
        }, 10);
      };

      await prewarmPythonRecommender({
        force: true,
        pythonPath: process.execPath,
        scriptPath: resolveRecommenderScript(),
        killGraceMs: 25,
        timeoutMs: 5000,
        spawnFn: () => mockPrewarmEarly,
      });
      assert.deepEqual(mockPrewarmEarly.killCalls, []);

      // 2. Lingering child emitting async EPIPE triggers bounded SIGTERM cleanup without post-exit SIGKILL
      const mockPrewarmLinger = createMockChild({ exitOnSigterm: true });
      mockPrewarmLinger.stdin.end = () => {
        queueMicrotask(() => {
          const epipeErr = new Error('write EPIPE');
          epipeErr.code = 'EPIPE';
          mockPrewarmLinger.stdin.emit('error', epipeErr);
        });
      };

      await prewarmPythonRecommender({
        force: true,
        pythonPath: process.execPath,
        scriptPath: resolveRecommenderScript(),
        killGraceMs: 25,
        timeoutMs: 5000,
        spawnFn: () => mockPrewarmLinger,
      });

      await new Promise((r) => setTimeout(r, 70));
      assert.deepEqual(mockPrewarmLinger.killCalls, ['SIGTERM']);
    });
  });
});
