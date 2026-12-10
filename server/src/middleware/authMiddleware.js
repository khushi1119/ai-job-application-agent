import { getFirebaseAuth } from '../config/firebase.js';
import { sendError } from '../utils/apiResponse.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const TRANSIENT_FIREBASE_ERROR_CODES = new Set([
  'app/network-error',
  'auth/internal-error',
  'app/internal-error',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ESOCKETTIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);

const TRANSIENT_FIREBASE_MESSAGE_PATTERNS = [
  'network-error',
  'network error',
  'etimedout',
  'econnreset',
  'econnrefused',
  'enotfound',
  'esockettimedout',
  'timed out',
  'timeout',
  'socket hang up',
  'failed to fetch',
  'fetching public keys',
  'service unavailable',
];

const sanitizeAuthDiagnostic = (error) => {
  const code = error?.code || error?.errorInfo?.code || error?.cause?.code;
  const rawMessage = typeof error?.message === 'string' ? error.message : '';

  const scrubbedMessage = rawMessage
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(/([a-zA-Z]+:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1[REDACTED]:[REDACTED]@')
    .slice(0, 300);

  if (code && scrubbedMessage) {
    return `${code} (${scrubbedMessage})`;
  }
  return code || scrubbedMessage || 'Unknown auth verification error';
};

export const isTransientFirebaseAuthError = (error) => {
  if (!error) return false;

  const code = error.code || error.errorInfo?.code || error.cause?.code || '';
  if (TRANSIENT_FIREBASE_ERROR_CODES.has(code)) {
    return true;
  }

  const lowerMessage = typeof error.message === 'string' ? error.message.toLowerCase() : '';
  const lowerCauseMessage =
    typeof error.cause?.message === 'string' ? error.cause.message.toLowerCase() : '';
  const combined = `${lowerMessage} ${lowerCauseMessage}`;

  return TRANSIENT_FIREBASE_MESSAGE_PATTERNS.some((pattern) => combined.includes(pattern));
};

/**
 * Factory for authentication middleware that verifies Firebase ID tokens.
 * Preserves standard 3-argument Express middleware signature.
 */
export const createRequireAuth = ({ getAuth = getFirebaseAuth } = {}) => {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return sendError(
        res,
        'Unauthorized: Missing or malformed authorization header',
        401,
        'TOKEN_MISSING'
      );
    }

    const token = authHeader.split('Bearer ')[1].trim();

    if (!token) {
      return sendError(
        res,
        'Unauthorized: Bearer token is empty',
        401,
        'TOKEN_EMPTY'
      );
    }

    // 1. Explicit Development Demo Bypass (Only when ALLOW_DEV_AUTH_BYPASS=true in local dev/test environment)
    if (env.allowDevAuthBypass && token.startsWith('demo-token-')) {
      const mockUid = token.replace('demo-token-', '').trim() || 'demo-user-123';
      req.user = {
        uid: mockUid,
        email: `${mockUid}@example.com`,
        name: 'Demo User',
        picture: '',
        isDemo: true,
      };
      return next();
    }

    const auth = getAuth();

    // If Firebase Admin credentials are not configured in environment
    if (!auth) {
      return sendError(
        res,
        'Authentication service is unconfigured. Please configure Firebase Admin credentials in server/.env',
        503,
        'AUTH_UNCONFIGURED'
      );
    }

    try {
      const decodedToken = await auth.verifyIdToken(token);
      req.user = decodedToken;
      return next();
    } catch (error) {
      logger.warn(`Firebase token verification failed: ${sanitizeAuthDiagnostic(error)}`);

      if (error.code === 'auth/id-token-expired') {
        return sendError(
          res,
          'Unauthorized: Authentication token has expired',
          401,
          'TOKEN_EXPIRED'
        );
      }

      if (
        error.code === 'auth/argument-error' ||
        error.code === 'auth/invalid-id-token' ||
        error.code === 'auth/invalid-argument'
      ) {
        return sendError(
          res,
          'Unauthorized: Invalid authentication token format',
          401,
          'INVALID_TOKEN'
        );
      }

      if (error.code === 'auth/id-token-revoked') {
        return sendError(
          res,
          'Unauthorized: Authentication token has been revoked',
          401,
          'TOKEN_REVOKED'
        );
      }

      if (isTransientFirebaseAuthError(error)) {
        return sendError(
          res,
          'Authentication service temporarily unavailable. Please try again.',
          503,
          'AUTH_SERVICE_UNAVAILABLE'
        );
      }

      return sendError(
        res,
        'Unauthorized: Failed to authenticate token',
        401,
        'AUTH_FAILED'
      );
    }
  };
};

/**
 * Authentication middleware that verifies Firebase ID tokens.
 * Expected header: Authorization: Bearer <id_token>
 */
export const requireAuth = createRequireAuth();

export default requireAuth;
