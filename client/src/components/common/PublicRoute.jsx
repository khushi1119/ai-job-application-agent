import React from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { LoadingSpinner } from './LoadingSpinner.jsx';
import { AuthSyncRecovery, resolvePostAuthDestination } from './ProtectedRoute.jsx';

/**
 * Pure decision helper for PublicRoute (/login, /signup).
 * Waits for backend mongoUser sync before redirecting, and shows recovery on sync failure.
 */
export const evaluatePublicRouteDecision = ({
  loading,
  currentUser,
  mongoUser,
  isSyncing,
  syncError,
  fromLocation = null,
}) => {
  if (loading) {
    return { action: 'loading', message: 'Checking session...' };
  }

  if (!currentUser) {
    return { action: 'allow' };
  }

  if (!mongoUser) {
    if (syncError && !isSyncing) {
      return { action: 'recovery' };
    }
    return { action: 'loading', message: 'Synchronizing your account...' };
  }

  return {
    action: 'redirect',
    to: resolvePostAuthDestination(mongoUser, fromLocation),
  };
};

/**
 * PublicRoute Guard
 * Protects public-only authentication routes like /login and /signup.
 * Waits for MongoDB user sync before redirecting to dashboard/onboarding.
 */
export const PublicRoute = ({ children }) => {
  const { currentUser, mongoUser, loading, isSyncing, syncError, syncUser, logout } = useAuth();
  const location = useLocation();

  const decision = evaluatePublicRouteDecision({
    loading,
    currentUser,
    mongoUser,
    isSyncing,
    syncError,
    fromLocation: location.state?.from,
  });

  if (decision.action === 'loading') {
    return (
      <div className="min-h-[calc(100vh-160px)] flex items-center justify-center">
        <LoadingSpinner size="md" message={decision.message} />
      </div>
    );
  }

  if (decision.action === 'recovery') {
    return (
      <AuthSyncRecovery
        syncError={syncError}
        isSyncing={isSyncing}
        onRetry={syncUser}
        onSignOut={logout}
      />
    );
  }

  if (decision.action === 'redirect') {
    return <Navigate to={decision.to} replace />;
  }

  return children ? children : <Outlet />;
};

export default PublicRoute;
