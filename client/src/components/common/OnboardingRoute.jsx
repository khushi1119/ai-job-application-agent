import React from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { LoadingSpinner } from './LoadingSpinner.jsx';
import { AuthSyncRecovery } from './ProtectedRoute.jsx';

/**
 * Pure decision helper for OnboardingRoute (fail-closed when mongoUser is missing).
 */
export const evaluateOnboardingRouteDecision = ({
  loading,
  currentUser,
  mongoUser,
  isSyncing,
  syncError,
  pathname = '',
  search = '',
}) => {
  if (loading) return { action: 'loading', message: 'Loading onboarding...' };
  if (!currentUser) return { action: 'redirect', to: '/login' };

  if (!mongoUser) {
    if (syncError && !isSyncing) {
      return { action: 'recovery' };
    }
    return { action: 'loading', message: 'Synchronizing account...' };
  }

  const isProfileRoute = pathname.includes('/onboarding/profile');
  const isResumeRoute = pathname.includes('/onboarding/resume');
  const isReupload = search.includes('reupload=true');

  if (mongoUser.onboardingCompleted === true && !isProfileRoute && !isReupload) {
    return { action: 'redirect', to: '/dashboard' };
  }

  if (!mongoUser.hasResume && isProfileRoute) {
    return { action: 'redirect', to: '/onboarding/resume' };
  }

  if (mongoUser.hasResume && mongoUser.hasProfile && isResumeRoute && !isReupload) {
    return { action: 'redirect', to: '/onboarding/profile' };
  }

  return { action: 'allow' };
};

/**
 * OnboardingRoute Guard
 * Protects onboarding routes like /onboarding/resume and /onboarding/profile.
 * Fails closed with recovery UI if backend synchronization failed.
 */
export const OnboardingRoute = ({ children }) => {
  const { currentUser, mongoUser, loading, isSyncing, syncError, syncUser, logout } = useAuth();
  const location = useLocation();

  const decision = evaluateOnboardingRouteDecision({
    loading,
    currentUser,
    mongoUser,
    isSyncing,
    syncError,
    pathname: location.pathname,
    search: location.search,
  });

  if (decision.action === 'loading') {
    return (
      <div className="min-h-screen bg-[#F6F8FC] dark:bg-[#070D18] flex items-center justify-center">
        <LoadingSpinner size="lg" message={decision.message} />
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
    if (decision.to === '/login') {
      return <Navigate to="/login" state={{ from: location }} replace />;
    }
    return <Navigate to={decision.to} replace />;
  }

  return children ? children : <Outlet />;
};

export default OnboardingRoute;
