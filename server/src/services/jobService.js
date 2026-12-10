import mongoose from 'mongoose';
import { Job } from '../models/Job.js';
import { logger } from '../utils/logger.js';

/**
 * Safely escape regular expression special characters to prevent ReDoS
 * or query injection vulnerabilities.
 *
 * @param {string} str
 * @returns {string}
 */
export const escapeRegex = (str) => {
  if (typeof str !== 'string') return '';
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

export const MAX_PAGE_LIMIT = 50;
export const DEFAULT_PAGE_LIMIT = 10;
export const CANDIDATE_WINDOW_LIMIT = 100;
export const JOB_SCAN_BATCH_SIZE = 200;
export const SEARCH_JOBS_PROJECTION =
  '_id title company location description requirements salaryRange sourceUrl platform createdAt lastVerifiedAt status isClosed';
export const RANKING_JOBS_PROJECTION = '_id title location description createdAt isClosed status';

import { getDomainTitleRegex } from '../utils/careerDomainClassifier.js';
import {
  getSeniorityTier,
  getSeniorityLabel,
  isIndiaOrEligibleRemote,
  SENIORITY_TIERS,
} from '../utils/jobMatchingFilters.js';

const compareIdsDesc = (idA, idB) => {
  const strA = idA ? String(idA) : '';
  const strB = idB ? String(idB) : '';
  if (strA === strB) return 0;
  return strB > strA ? 1 : -1;
};

const computeSortPriority = (tier, isEligibleLocation) => {
  if (tier === SENIORITY_TIERS.TIER_1_STUDENT_ENTRY) return isEligibleLocation ? 0 : 2;
  if (tier === SENIORITY_TIERS.TIER_2_MID_LEVEL_IC) return isEligibleLocation ? 1 : 3;
  if (tier === SENIORITY_TIERS.TIER_3_SENIOR_LEAD) return isEligibleLocation ? 4 : 5;
  return 6;
};

const getSortPriority = (job) => {
  return computeSortPriority(getSeniorityTier(job), isIndiaOrEligibleRemote(job));
};

const annotateJob = (job, precomputed = null) => {
  const tier = precomputed?.seniorityTier ?? getSeniorityTier(job);
  const eligible = precomputed?.isIndiaOrEligibleRemote ?? isIndiaOrEligibleRemote(job);
  return {
    ...job,
    seniorityTier: tier,
    seniorityLabel: getSeniorityLabel(tier),
    isEntryLevel: tier === SENIORITY_TIERS.TIER_1_STUDENT_ENTRY,
    isIndiaOrEligibleRemote: eligible,
  };
};

const matchesExperienceFilter = (tier, experienceLevel) => {
  if (experienceLevel === 'entry') return tier === SENIORITY_TIERS.TIER_1_STUDENT_ENTRY;
  if (experienceLevel === 'mid') return tier === SENIORITY_TIERS.TIER_2_MID_LEVEL_IC;
  if (experienceLevel === 'senior') return tier >= SENIORITY_TIERS.TIER_3_SENIOR_LEAD;
  return true;
};

const buildCursorFilter = (baseQuery, cursor) => {
  if (!cursor || cursor.createdAt == null || cursor._id == null) {
    return baseQuery;
  }

  const cursorClause = {
    $or: [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor._id } },
    ],
  };

  return { $and: [baseQuery, cursorClause] };
};

/**
 * Scan matching jobs using deterministic { createdAt: -1, _id: -1 } cursor batches,
 * classifying and discarding descriptions immediately after each batch to minimize memory.
 */
export const scanAndClassifyJobs = async ({
  query,
  projection,
  experienceLevel,
  retainFullDoc,
}) => {
  const evaluated = [];
  const seenIds = new Set();
  let cursor = null;
  let fallbackSkip = 0;

  while (true) {
    const batchFilter = buildCursorFilter(query, cursor);
    let batchQuery = Job.find(batchFilter);
    if (typeof batchQuery.select === 'function') {
      batchQuery = batchQuery.select(projection);
    }

    const batch = await batchQuery
      .sort({ createdAt: -1, _id: -1 })
      .skip(cursor ? 0 : fallbackSkip)
      .limit(JOB_SCAN_BATCH_SIZE)
      .lean();

    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    let unseenCount = 0;
    for (const doc of batch) {
      if (doc?._id) {
        const idKey = String(doc._id);
        if (seenIds.has(idKey)) {
          continue;
        }
        seenIds.add(idKey);
      }

      unseenCount += 1;
      const tier = getSeniorityTier(doc);
      if (!matchesExperienceFilter(tier, experienceLevel)) {
        continue;
      }

      const eligible = isIndiaOrEligibleRemote(doc);
      evaluated.push({
        _id: doc._id,
        createdAt: doc.createdAt,
        seniorityTier: tier,
        isIndiaOrEligibleRemote: eligible,
        sortPriority: computeSortPriority(tier, eligible),
        fullDoc: retainFullDoc ? doc : null,
      });
    }

    if (batch.length < JOB_SCAN_BATCH_SIZE || unseenCount === 0) {
      break;
    }

    const lastDoc = batch[batch.length - 1];
    if (lastDoc?.createdAt != null && lastDoc?._id != null) {
      cursor = { createdAt: lastDoc.createdAt, _id: lastDoc._id };
    } else {
      fallbackSkip += batch.length;
    }
  }

  return evaluated;
};

/**
 * Search and filter job listings with pagination, experience level support, and domain metadata.
 *
 * @param {Object} [params] - Query options
 * @param {string} [params.q] - Keyword to search title, company, or description
 * @param {string} [params.location] - Location filter (e.g. 'Remote', 'San Francisco')
 * @param {string} [params.platform] - Platform filter (e.g. 'linkedin', 'indeed')
 * @param {string} [params.domain] - Domain filter ('tech', 'data', 'finance', 'business', 'marketing_hr', 'all')
 * @param {string} [params.experienceLevel] - Experience filter ('entry', 'mid', 'senior', 'all')
 * @param {boolean} [params.prioritizeFresher=false] - Prioritize student/entry-level roles at the top of results
 * @param {number|string} [params.page=1] - 1-indexed page number
 * @param {number|string} [params.limit=10] - Number of results per page (max 50)
 * @returns {Promise<{jobs: Array, pagination: Object}>}
 */
export const searchJobs = async (params = {}) => {
  const { q, location, platform, domain, experienceLevel, prioritizeFresher, page, limit } = params;

  const query = {
    status: { $ne: 'archived' },
    isClosed: { $ne: true },
  };

  const andConditions = [];

  // 1. Text keyword search across title, company, and description
  if (q && typeof q === 'string' && q.trim().length > 0) {
    const escapedKeyword = escapeRegex(q.trim());
    const keywordRegex = new RegExp(escapedKeyword, 'i');
    andConditions.push({
      $or: [
        { title: keywordRegex },
        { company: keywordRegex },
        { description: keywordRegex },
      ],
    });
  }

  // 2. Career domain filter
  if (domain && typeof domain === 'string' && domain.trim().toLowerCase() !== 'all') {
    const domainRegex = getDomainTitleRegex(domain.trim().toLowerCase());
    if (domainRegex) {
      andConditions.push({ title: domainRegex });
    }
  }

  if (andConditions.length === 1) {
    Object.assign(query, andConditions[0]);
  } else if (andConditions.length > 1) {
    query.$and = andConditions;
  }

  // 3. Location filter (case-insensitive substring match)
  if (location && typeof location === 'string' && location.trim().length > 0) {
    const escapedLoc = escapeRegex(location.trim());
    query.location = new RegExp(escapedLoc, 'i');
  }

  // 4. Platform filter (normalized enum match)
  if (platform && typeof platform === 'string' && platform.trim().length > 0) {
    query.platform = platform.trim().toLowerCase();
  }

  // 5. Pagination normalization
  const parsedPage = parseInt(page, 10);
  const pageNum = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const parsedLimit = parseInt(limit, 10);
  const limitNum =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(MAX_PAGE_LIMIT, parsedLimit)
      : DEFAULT_PAGE_LIMIT;

  const skip = (pageNum - 1) * limitNum;

  // 6. Query execution, filtering, sorting, and accurate pagination
  let jobs = [];
  let total = 0;
  const needsInMemorySeniorityOrOrder = Boolean(
    prioritizeFresher || (experienceLevel && experienceLevel !== 'all')
  );

  if (needsInMemorySeniorityOrOrder) {
    const totalCount = await Job.countDocuments(query);

    if (totalCount > 0) {
      // For small catalogs (<= 100), load full projection once; for larger catalogs (> 100),
      // cursor-scan lightweight fields per batch and release descriptions before next batch.
      const useTwoPassHydration = totalCount > CANDIDATE_WINDOW_LIMIT;
      const scanProjection = useTwoPassHydration
        ? RANKING_JOBS_PROJECTION
        : SEARCH_JOBS_PROJECTION;

      const evaluated = await scanAndClassifyJobs({
        query,
        projection: scanProjection,
        experienceLevel,
        retainFullDoc: !useTwoPassHydration,
      });

      if (prioritizeFresher) {
        evaluated.sort((a, b) => {
          if (a.sortPriority !== b.sortPriority) return a.sortPriority - b.sortPriority;
          const dateDiff = new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
          if (dateDiff !== 0) return dateDiff;
          return compareIdsDesc(a._id, b._id);
        });
      }

      total = evaluated.length;
      const pageEntries = evaluated.slice(skip, skip + limitNum);

      if (pageEntries.length > 0) {
        if (!useTwoPassHydration) {
          jobs = pageEntries.map((entry) => annotateJob(entry.fullDoc, entry));
        } else {
          const pageIds = pageEntries.map((entry) => entry._id).filter(Boolean);
          let hydratedById = new Map();

          if (pageIds.length > 0) {
            let hydrateQuery = Job.find({ _id: { $in: pageIds } });
            if (typeof hydrateQuery.select === 'function') {
              hydrateQuery = hydrateQuery.select(SEARCH_JOBS_PROJECTION);
            }
            const hydratedDocs = await hydrateQuery
              .sort({ createdAt: -1, _id: -1 })
              .skip(0)
              .limit(pageIds.length)
              .lean();

            for (const doc of hydratedDocs || []) {
              if (doc?._id) {
                hydratedById.set(String(doc._id), doc);
              }
            }
          }

          jobs = pageEntries
            .map((entry) => {
              const doc = entry._id ? hydratedById.get(String(entry._id)) : null;
              return doc ? annotateJob(doc, entry) : null;
            })
            .filter(Boolean);
        }
      }
    }
  } else {
    let rawQuery = Job.find(query);
    if (typeof rawQuery.select === 'function') {
      rawQuery = rawQuery.select(SEARCH_JOBS_PROJECTION);
    }

    const [rawJobs, count] = await Promise.all([
      rawQuery
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Job.countDocuments(query),
    ]);

    total = count;
    jobs = (rawJobs || []).map((j) => annotateJob(j));
  }

  const totalPages = Math.ceil(total / limitNum) || 0;
  const hasMore = pageNum < totalPages;

  return {
    jobs,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
      hasMore,
    },
  };
};

/**
 * Retrieve a single job listing by MongoDB ID.
 *
 * @param {string|mongoose.Types.ObjectId} id - MongoDB ObjectId string
 * @returns {Promise<Object|null>} Job document or null
 */
export const getJobById = async (id) => {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    const error = new Error('Invalid job ID format');
    error.name = 'ValidationError';
    error.statusCode = 400;
    throw error;
  }

  return Job.findById(id).lean();
};

export default {
  escapeRegex,
  searchJobs,
  getJobById,
  MAX_PAGE_LIMIT,
  DEFAULT_PAGE_LIMIT,
};
