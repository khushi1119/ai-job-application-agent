import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { sendError } from '../utils/apiResponse.js';

/**
 * Build safe client/server HTTP error payload.
 * Preserves expected client errors (4xx) and development diagnostics, while hiding
 * internal details (DB hostnames, Cloudinary messages, stack traces) on 500s in production.
 */
export const buildSafeControllerError = (
  error,
  { fallbackMessage = 'An unexpected error occurred', defaultCode = 'INTERNAL_SERVER_ERROR' } = {}
) => {
  const statusCode =
    error?.statusCode || (error?.name === 'ValidationError' ? 400 : 500);
  const isClientError = statusCode >= 400 && statusCode < 500;

  if (isClientError) {
    const code =
      typeof error?.code === 'string' && error.code.trim()
        ? error.code.trim()
        : error?.name === 'ValidationError'
          ? 'VALIDATION_ERROR'
          : 'INVALID_REQUEST';
    return {
      statusCode,
      message: error?.message || fallbackMessage,
      code,
    };
  }

  return {
    statusCode,
    message: env.isDevelopment ? error?.message || fallbackMessage : fallbackMessage,
    code: defaultCode,
  };
};

/**
 * Global error handling middleware
 */
export const errorHandler = (err, req, res, next) => {
  const statusCode = err.statusCode || (err.name === 'ValidationError' ? 400 : 500);
  const rawMessage = err.message || 'Internal Server Error';
  const isServerError = statusCode >= 500;

  logger.error(`[${req.method}] ${req.originalUrl} - ${rawMessage}`, err.stack);

  if (env.isDevelopment) {
    return sendError(res, rawMessage, statusCode, {
      stack: err.stack,
      details: err.details,
    });
  }

  if (isServerError) {
    return sendError(
      res,
      'Internal Server Error',
      statusCode,
      env.isProduction ? 'INTERNAL_SERVER_ERROR' : null
    );
  }

  const clientCode =
    typeof err.code === 'string' && err.code.trim() ? err.code.trim() : null;
  return sendError(res, rawMessage, statusCode, clientCode);
};
