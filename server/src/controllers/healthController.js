import { env } from '../config/env.js';
import { getDBStatus } from '../config/db.js';
import { sendSuccess } from '../utils/apiResponse.js';

const VALID_DB_STATES = new Set(['connected', 'disconnected', 'connecting', 'disconnecting']);

/**
 * Controller to handle API health checks
 * GET /api/health
 */
export const checkHealth = (req, res, deps = {}) => {
  const statusProvider = typeof deps?.getDBStatus === 'function' ? deps.getDBStatus : getDBStatus;

  let databaseStatus = 'disconnected';
  try {
    const resolved = statusProvider();
    if (VALID_DB_STATES.has(resolved)) {
      databaseStatus = resolved;
    }
  } catch {
    databaseStatus = 'disconnected';
  }

  const isHealthy = databaseStatus === 'connected';
  const healthData = {
    status: isHealthy ? 'healthy' : 'degraded',
    name: 'AI Job Application Agent API',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    environment: env.NODE_ENV,
    services: {
      api: 'online',
      database: databaseStatus,
    },
    version: '1.0.0',
  };

  if (isHealthy) {
    return sendSuccess(res, healthData, 'API is operational', 200);
  }

  return res.status(503).json({
    success: false,
    message: 'API is degraded: database is unavailable',
    data: healthData,
  });
};
