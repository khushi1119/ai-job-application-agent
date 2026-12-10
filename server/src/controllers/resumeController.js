import path from 'path';
import { createOrUpdateResume, getResumeByUserId } from '../services/resumeService.js';
import {
  uploadResumeToCloudinary,
  downloadResumeFromCloudinary,
  generateSignedResumeUrl,
} from '../services/cloudinaryService.js';
import { isCloudinaryConfigured } from '../config/cloudinary.js';
import {
  validateResumeBuffer,
  ALLOWED_EXTENSIONS,
} from '../middleware/uploadMiddleware.js';
import { extractResumeText } from '../services/extractionService.js';
import { parseResumeWithGemini } from '../services/geminiService.js';
import { createOrUpdateProfile } from '../services/profileService.js';
import { findOrCreateUserFromFirebase } from '../services/userService.js';
import Resume from '../models/Resume.js';
import { sendSuccess, sendError } from '../utils/apiResponse.js';
import { buildSafeControllerError } from '../middleware/errorHandler.js';
import { logger } from '../utils/logger.js';

// Map of active user ID -> in-flight extraction promise to prevent duplicate concurrent Gemini requests
const inFlightExtractions = new Map();

const createVersionConflictError = () => {
  const conflictErr = new Error(
    'A newer resume was uploaded while extraction was in progress. Please parse the latest resume.'
  );
  conflictErr.statusCode = 409;
  conflictErr.code = 'RESUME_VERSION_CONFLICT';
  conflictErr.skipFailedStatusUpdate = true;
  return conflictErr;
};

/**
 * Controller to upload a resume file directly to Cloudinary and persist metadata in MongoDB.
 * Route: POST /api/resumes/upload or POST /api/resumes (multipart/form-data)
 * Access: Private (Requires Bearer Firebase ID Token)
 */
export const uploadResume = async (req, res) => {
  try {
    const uploadStart = Date.now();

    if (!req.file) {
      return sendError(
        res,
        'Please select a valid resume document (.pdf or .docx) to upload',
        400,
        'FILE_MISSING'
      );
    }

    // Defense-in-depth buffer content validation
    const validation = validateResumeBuffer(
      req.file.buffer,
      req.file.originalname,
      req.file.mimetype
    );
    if (!validation.valid) {
      return sendError(res, validation.error, 400, validation.code);
    }

    // Resolve or sync MongoDB user record
    const user = await findOrCreateUserFromFirebase(req.user);

    logger.info(
      `Uploading resume file "${req.file.originalname}" (${req.file.size} bytes) for user ${user._id} to Cloudinary...`
    );

    // Concurrently upload raw buffer to Cloudinary and extract plaintext from buffer
    const [cloudinaryResult, rawText] = await Promise.all([
      uploadResumeToCloudinary(
        req.file.buffer,
        req.file.originalname,
        user._id.toString()
      ),
      extractResumeText(req.file.buffer, req.file.originalname).catch((extractErr) => {
        logger.warn('Text extraction during upload skipped or failed:', extractErr.message);
        return '';
      }),
    ]);

    // Persist or update Resume record in MongoDB
    const resume = await createOrUpdateResume({
      userId: user._id,
      fileName: req.file.originalname,
      fileType: req.file.mimetype || 'application/pdf',
      fileSize: req.file.size,
      storageUrl: cloudinaryResult.secureUrl,
      publicId: cloudinaryResult.publicId,
      rawText,
    });

    const uploadDurationMs = Date.now() - uploadStart;
    logger.info(`Resume uploaded and stored successfully in ${uploadDurationMs}ms for user ${user._id}`);

    return sendSuccess(
      res,
      { resume, uploadDurationMs },
      'Resume uploaded and stored in Cloudinary successfully',
      201
    );
  } catch (error) {
    logger.error('Error in uploadResume controller:', error);
    const { statusCode, message, code } = buildSafeControllerError(error, {
      fallbackMessage: 'Failed to upload and store resume',
      defaultCode: 'RESUME_UPLOAD_FAILED',
    });
    return sendError(res, message, statusCode, code);
  }
};

/**
 * Controller to extract raw text, parse via Gemini AI, and populate candidate profile.
 * Route: POST /api/resumes/extract
 * Access: Private (Requires Bearer Firebase ID Token)
 */
export const extractResumeData = async (req, res) => {
  try {
    const user = await findOrCreateUserFromFirebase(req.user);
    const userIdStr = user._id.toString();

    // Deduplicate concurrent extraction requests for the same candidate
    if (inFlightExtractions.has(userIdStr)) {
      logger.info(`Resume extraction already in-flight for user ${user._id}, awaiting existing task...`);
      const result = await inFlightExtractions.get(userIdStr);
      return sendSuccess(
        res,
        result,
        'Resume text extracted, parsed with Gemini AI, and profile created successfully',
        200
      );
    }

    const extractionPromise = (async () => {
      const extractStart = Date.now();
      let resume = null;
      let expectedVersion = null;

      try {
        // 1. Locate the user's latest Resume document
        resume = await Resume.findOne({ userId: user._id }).sort({ version: -1 });
        if (!resume) {
          const err = new Error('No resume found for this user. Please upload a resume first.');
          err.statusCode = 404;
          err.code = 'RESUME_NOT_FOUND';
          throw err;
        }

        expectedVersion = resume.version ?? 1;
        let rawText = (resume.parsed?.rawText || '').trim();
        const hasCachedRawText = Boolean(rawText);

        // 2. If rawText is not yet cached in MongoDB, download and extract
        if (!rawText) {
          if (!resume.storageUrl && !resume.publicId) {
            const err = new Error('Resume file storage information is missing. Please re-upload your resume.');
            err.statusCode = 400;
            err.code = 'STORAGE_URL_MISSING';
            throw err;
          }

          logger.info(`Fetching resume document (${resume.publicId || resume.storageUrl})...`);
          const fileBuffer = await downloadResumeFromCloudinary(resume.publicId, resume.storageUrl);
          rawText = await extractResumeText(fileBuffer, resume.fileName || resume.fileType);
        }

        if (!rawText || !rawText.trim()) {
          const err = new Error(
            'Could not extract readable text from the resume document. The file may be image-only or empty.'
          );
          err.statusCode = 422;
          err.code = 'EXTRACTION_EMPTY';
          throw err;
        }

        // Mark parsingStatus as processing and preserve freshly extracted rawText before calling Gemini
        const processingUpdate = {
          'parsed.parsingStatus': 'processing',
          ...(!hasCachedRawText ? { 'parsed.rawText': rawText } : {}),
        };

        const processingResult = await Resume.updateOne(
          { _id: resume._id, version: expectedVersion },
          { $set: processingUpdate }
        );

        if (!processingResult || processingResult.matchedCount === 0) {
          throw createVersionConflictError();
        }

        // 3. Send extracted text to Gemini AI for structured resume parsing
        logger.info(`Sending extracted text (${rawText.length} chars) to Gemini AI for user ${user._id}...`);
        const extractedData = await parseResumeWithGemini(rawText);

        // 4. Atomically save parsed data only if resume version has not changed concurrently
        const parsedPayload = {
          rawText,
          extractedData,
          parsingStatus: 'success',
        };

        const savedResume = await Resume.findOneAndUpdate(
          { _id: resume._id, version: expectedVersion },
          { $set: { parsed: parsedPayload } },
          { new: true }
        );

        if (!savedResume) {
          throw createVersionConflictError();
        }

        // 5. Sync candidate Profile only after version-checked resume persistence succeeds
        const profile = await createOrUpdateProfile(user._id, extractedData, false);

        const extractDurationMs = Date.now() - extractStart;
        logger.info(
          `Resume extraction and profile synchronization completed in ${extractDurationMs}ms for user ${user._id}`
        );

        return {
          resume: savedResume,
          profile,
          extractedData,
          extractDurationMs,
        };
      } catch (innerError) {
        if (resume && !innerError.skipFailedStatusUpdate) {
          try {
            await Resume.findOneAndUpdate(
              { _id: resume._id, version: expectedVersion },
              { $set: { 'parsed.parsingStatus': 'failed' } }
            );
          } catch (statusErr) {
            // Ignore status update failure
          }
        }
        throw innerError;
      }
    })();

    inFlightExtractions.set(userIdStr, extractionPromise);

    try {
      const result = await extractionPromise;
      return sendSuccess(
        res,
        result,
        'Resume text extracted, parsed with Gemini AI, and profile created successfully',
        200
      );
    } finally {
      inFlightExtractions.delete(userIdStr);
    }
  } catch (error) {
    logger.error('Error during resume extraction & Gemini parsing:', error);

    const statusCode = error.statusCode || 500;
    const errorCode =
      error.code || (statusCode === 503 ? 'AI_SERVICE_UNAVAILABLE' : 'EXTRACTION_FAILED');
    const safeMessage =
      statusCode === 503
        ? error.message ||
          'AI resume parsing service is temporarily unavailable. Your resume has been saved—please try again shortly.'
        : statusCode < 500 && error.statusCode
          ? error.message
          : 'Failed to extract and parse resume data. Please try again.';

    return sendError(res, safeMessage, statusCode, errorCode);
  }
};

/**
 * Controller to save resume metadata in MongoDB (JSON payload fallback).
 * Route: POST /api/resumes
 * Access: Private (Requires Bearer Firebase ID Token)
 */
export const saveResume = async (req, res) => {
  try {
    const { fileName, fileType, fileSize, storageUrl, publicId } = req.body;

    if (!fileName) {
      return sendError(res, 'File name is required', 400, 'FILE_NAME_REQUIRED');
    }

    const ext = path.extname(fileName || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return sendError(
        res,
        `Invalid file extension (${ext || 'none'}). Only PDF (.pdf) and Word (.docx) documents are allowed.`,
        400,
        'INVALID_FILE_TYPE'
      );
    }

    if (publicId !== undefined && publicId !== null && typeof publicId !== 'string') {
      return sendError(
        res,
        'Invalid Cloudinary publicId format.',
        400,
        'INVALID_PUBLIC_ID'
      );
    }

    const normalizedPublicId = typeof publicId === 'string' ? publicId.trim() : '';

    // Resolve or sync MongoDB user record
    const user = await findOrCreateUserFromFirebase(req.user);

    const expectedPrefix = `resumes/${user._id}/`;
    if (
      normalizedPublicId &&
      (!normalizedPublicId.startsWith(expectedPrefix) ||
        normalizedPublicId.includes('..') ||
        normalizedPublicId.length <= expectedPrefix.length)
    ) {
      return sendError(
        res,
        'Forbidden: You are not authorized to reference a Cloudinary asset belonging to another user.',
        403,
        'FORBIDDEN_PUBLIC_ID'
      );
    }

    const resume = await createOrUpdateResume({
      userId: user._id,
      fileName,
      fileType: fileType || 'application/pdf',
      fileSize: Number(fileSize) || 0,
      storageUrl: storageUrl || '',
      publicId: normalizedPublicId,
    });

    return sendSuccess(
      res,
      { resume },
      'Resume metadata saved successfully',
      201
    );
  } catch (error) {
    logger.error('Error in saveResume controller:', error);
    const { statusCode, message, code } = buildSafeControllerError(error, {
      fallbackMessage: 'Failed to save resume metadata',
      defaultCode: 'RESUME_SAVE_FAILED',
    });
    return sendError(res, message, statusCode, code);
  }
};

/**
 * Controller to fetch current authenticated user's resume document.
 * Route: GET /api/resumes/me
 * Access: Private (Requires Bearer Firebase ID Token)
 */
export const getMyResume = async (req, res) => {
  try {
    const user = await findOrCreateUserFromFirebase(req.user);
    const resumeDoc = await getResumeByUserId(user._id);

    if (!resumeDoc) {
      return sendSuccess(
        res,
        { resume: null },
        'No resume document found for user'
      );
    }

    const resume = resumeDoc.toObject ? resumeDoc.toObject() : { ...resumeDoc };

    // If Cloudinary is configured and publicId exists, generate a fresh time-limited signed URL
    if (resume.publicId && isCloudinaryConfigured) {
      const signedUrl = generateSignedResumeUrl(resume.publicId, 3600);
      if (signedUrl) {
        resume.storageUrl = signedUrl;
      }
    }

    return sendSuccess(
      res,
      { resume },
      'Resume retrieved successfully'
    );
  } catch (error) {
    logger.error('Error in getMyResume controller:', error);
    const { statusCode, message, code } = buildSafeControllerError(error, {
      fallbackMessage: 'Failed to retrieve resume document',
      defaultCode: 'RESUME_FETCH_FAILED',
    });
    return sendError(res, message, statusCode, code);
  }
};

/**
 * Controller to securely download/view current authenticated user's resume document directly.
 * Route: GET /api/resumes/download
 * Access: Private (Requires Bearer Firebase ID Token)
 */
export const downloadMyResume = async (req, res) => {
  try {
    const user = await findOrCreateUserFromFirebase(req.user);
    const resume = await getResumeByUserId(user._id);

    if (!resume) {
      return sendError(
        res,
        'No resume document found for this user',
        404,
        'RESUME_NOT_FOUND'
      );
    }

    if (!resume.publicId && !resume.storageUrl) {
      return sendError(
        res,
        'Resume file location is missing',
        404,
        'STORAGE_URL_MISSING'
      );
    }

    const fileBuffer = await downloadResumeFromCloudinary(resume.publicId, resume.storageUrl);

    res.setHeader('Content-Type', resume.fileType || 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(resume.fileName || 'resume.pdf')}"`
    );
    return res.send(fileBuffer);
  } catch (error) {
    logger.error('Error in downloadMyResume controller:', error);
    return sendError(res, 'Failed to download resume file', 500, 'DOWNLOAD_FAILED');
  }
};

export default {
  uploadResume,
  extractResumeData,
  saveResume,
  getMyResume,
  downloadMyResume,
};

