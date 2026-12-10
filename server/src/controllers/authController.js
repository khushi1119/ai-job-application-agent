import { findOrCreateUserFromFirebase } from '../services/userService.js';
import Resume from '../models/Resume.js';
import Profile from '../models/Profile.js';
import { sendSuccess, sendError } from '../utils/apiResponse.js';
import { logger } from '../utils/logger.js';

/**
 * Controller to fetch or synchronize the authenticated Firebase user in MongoDB.
 * Route: GET /api/auth/me
 * Access: Private (Requires valid Firebase ID Token)
 */
export const getCurrentUser = async (req, res) => {
  try {
    const user = await findOrCreateUserFromFirebase(req.user);

    // Fetch latest resume and candidate profile concurrently as lean read-only objects
    const [latestResume, userProfile] = await Promise.all([
      Resume.findOne({ userId: user._id }).sort({ version: -1 }).lean(),
      Profile.findOne({ userId: user._id }).lean(),
    ]);

    const hasResume = Boolean(
      latestResume && (latestResume.storageUrl || latestResume.parsed?.rawText)
    );
    const hasProfile = Boolean(userProfile && (userProfile.completionPercentage || 0) >= 15);

    // onboardingCompleted is true only after profile has been confirmed/created
    const onboardingCompleted = Boolean(user.onboardingCompleted && hasProfile && hasResume);

    return sendSuccess(
      res,
      {
        user,
        hasResume,
        hasProfile,
        onboardingCompleted,
      },
      'Authenticated user profile retrieved successfully'
    );
  } catch (error) {
    logger.error('Error in getCurrentUser controller:', error);
    return sendError(
      res,
      'Failed to retrieve or synchronize user profile',
      500,
      'USER_SYNC_FAILED'
    );
  }
};

export default {
  getCurrentUser,
};

