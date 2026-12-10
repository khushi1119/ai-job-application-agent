import User from '../models/User.js';
import { logger } from '../utils/logger.js';

/**
 * Find or create a MongoDB User record from authenticated Firebase user data.
 * @param {Object} firebaseUser - Decoded Firebase ID token object from requireAuth
 * @returns {Promise<User>} The MongoDB User document
 */
export const findOrCreateUserFromFirebase = async (firebaseUser) => {
  if (!firebaseUser || !firebaseUser.uid) {
    throw new Error('Valid Firebase user data with uid is required');
  }

  const firebaseUid = String(firebaseUser.uid).trim();
  if (!firebaseUid) {
    throw new Error('Valid Firebase user data with uid is required');
  }

  const rawEmail =
    typeof firebaseUser.email === 'string' ? firebaseUser.email.trim().toLowerCase() : '';
  const fallbackEmail = rawEmail || `${firebaseUid}@app.user`;

  const rawName =
    typeof firebaseUser.name === 'string'
      ? firebaseUser.name.trim()
      : typeof firebaseUser.displayName === 'string'
      ? firebaseUser.displayName.trim()
      : '';

  const explicitAuthProvider =
    typeof firebaseUser.firebase?.sign_in_provider === 'string' &&
    firebaseUser.firebase.sign_in_provider.trim()
      ? firebaseUser.firebase.sign_in_provider.trim()
      : firebaseUser.isDemo
      ? 'demo'
      : '';
  const defaultAuthProvider = explicitAuthProvider || 'password';

  const syncExistingUserFields = async (userDoc) => {
    if (!userDoc) return userDoc;

    let hasChanges = false;

    // Only update email when Firebase provides a real non-empty email address
    if (rawEmail && userDoc.email !== rawEmail) {
      userDoc.email = rawEmail;
      hasChanges = true;
    }

    // Preserve existing non-empty user name; only backfill when currently empty
    if (rawName && !userDoc.name) {
      userDoc.name = rawName;
      hasChanges = true;
    }

    // Preserve existing provider unless missing or upgrading from default 'password'
    if (
      explicitAuthProvider &&
      (!userDoc.authProvider ||
        (userDoc.authProvider === 'password' && explicitAuthProvider !== 'password'))
    ) {
      userDoc.authProvider = explicitAuthProvider;
      hasChanges = true;
    }

    if (hasChanges && typeof userDoc.save === 'function') {
      await userDoc.save();
      logger.info(`Synchronized MongoDB user details for Firebase UID: ${firebaseUid}`);
    }

    return userDoc;
  };

  // Fast path for existing users (preserves read-only query path and test compatibility)
  let user = await User.findOne({ firebaseUid });

  if (user) {
    return syncExistingUserFields(user);
  }

  // Atomic upsert for concurrent first-time logins, with E11000 race recovery
  try {
    logger.info(`Ensuring MongoDB user record for Firebase UID: ${firebaseUid}`);
    user = await User.findOneAndUpdate(
      { firebaseUid },
      {
        $setOnInsert: {
          firebaseUid,
          name: rawName,
          email: fallbackEmail,
          authProvider: defaultAuthProvider,
          profileId: null,
          onboardingCompleted: false,
        },
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      }
    );
  } catch (error) {
    const isDuplicateKeyError =
      error?.code === 11000 ||
      error?.codeName === 'DuplicateKey' ||
      (typeof error?.message === 'string' && error.message.includes('E11000'));

    if (!isDuplicateKeyError) {
      throw error;
    }

    logger.warn(
      `Handled concurrent user creation race (E11000) for Firebase UID: ${firebaseUid}`
    );
    user = await User.findOne({ firebaseUid });
    if (!user) {
      throw error;
    }
  }

  if (!user) {
    user = await User.findOne({ firebaseUid });
  }

  return syncExistingUserFields(user);
};

/**
 * Retrieve user by Firebase UID
 * @param {string} firebaseUid
 * @returns {Promise<User|null>}
 */
export const getUserByFirebaseUid = async (firebaseUid) => {
  return User.findOne({ firebaseUid });
};

/**
 * Retrieve user by MongoDB ID
 * @param {string} id
 * @returns {Promise<User|null>}
 */
export const getUserById = async (id) => {
  return User.findById(id);
};

export default {
  findOrCreateUserFromFirebase,
  getUserByFirebaseUid,
  getUserById,
};
