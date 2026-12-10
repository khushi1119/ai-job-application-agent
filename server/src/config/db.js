import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

let isConnected = false;

/**
 * Strips MongoDB connection strings and embedded credentials from log/error text.
 */
export const sanitizeMongoError = (error) => {
  const raw = typeof error === 'string' ? error : error?.message || 'Database connection error';
  return raw
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"`,;)]+/gi, '[REDACTED_MONGODB_URI]')
    .replace(/\/\/[^:@/\s]+:[^@/\s]+@/g, '//***:***@');
};

export const connectDB = async (options = {}) => {
  const connectFn = options.connectFn || ((uri, opts) => mongoose.connect(uri, opts));
  const isProd = options.isProduction !== undefined ? Boolean(options.isProduction) : env.isProduction;

  if (isConnected && mongoose.connection?.readyState === 1) {
    logger.info('Using existing database connection');
    return true;
  }

  const configuredProdUri = process.env.MONGODB_URI?.trim();
  const uri = options.uri || (isProd ? configuredProdUri : configuredProdUri || env.MONGODB_URI);

  if (isProd && !uri) {
    isConnected = false;
    logger.error('MongoDB startup aborted: MONGODB_URI environment variable is missing in production.');
    throw new Error('MongoDB configuration is missing in production. Server startup aborted.');
  }

  try {
    const conn = await connectFn(uri, {
      serverSelectionTimeoutMS: 5000,
      compressors: ['zlib'],
    });

    const readyState = conn?.connection?.readyState ?? mongoose.connection?.readyState;
    isConnected = readyState === 1;

    if (!isConnected) {
      throw new Error('MongoDB connection did not reach connected state.');
    }

    const host = conn?.connection?.host || mongoose.connection?.host || 'database';
    logger.info(`MongoDB Connected: ${host}`);
    return true;
  } catch (error) {
    isConnected = false;
    const safeMessage = sanitizeMongoError(error);

    if (isProd) {
      logger.error(`MongoDB production connection failed: ${safeMessage}`);
      throw new Error('Failed to connect to MongoDB in production. Server startup aborted.');
    }

    logger.warn(`MongoDB Connection Notice: ${safeMessage}`);
    logger.warn('Server will continue running in fallback mode without active database.');
    return false;
  }
};

export const getDBStatus = () => {
  const states = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  return states[mongoose.connection?.readyState] || 'disconnected';
};
