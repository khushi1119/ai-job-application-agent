import React from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { AlertCircle, RefreshCw, LogOut } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.jsx';
import { LoadingSpinner } from './LoadingSpinner.jsx';

const AUTH_ONLY_PATHS = new Set(['/login', '/signup', '/forgot-password']);

/**
 * Resolve the single deterministic destination path for a synced authenticated user.
 */
export const resolvePostAuthDestination = (mongoUser, fromLocation = null) => {
  if (!mongoUser) {
    return null;
  }

  if (!mongoUser.hasResume) {
    return '/onboarding/resume';
  }

  if (!mongoUser.onboardingCompleted) {
    if (
      fromLocation &&
      typeof fromLocation === 'object' &&
      typeof fromLocation.pathname === 'string' &&
      fromLocation.pathname.startsWith('/onboarding/')
    ) {
      return `${fromLocation.pathname}${fromLocation.search || ''}${fromLocation.hash || ''}`;
    }
    return '/onboarding/profile';
  }

  if (typeof fromLocation === 'string' && fromLocation.trim() && !AUTH_ONLY_PATHS.has(fromLocation.trim())) {
    return fromLocation.trim();
  }

  if (
    fromLocation &&
    typeof fromLocation === 'object' &&
    typeof fromLocation.pathname === 'string' &&
    fromLocation.pathname &&
    !AUTH_ONLY_PATHS.has(fromLocation.pathname)
  ) {
    return `${fromLocation.pathname}${fromLocation.search || ''}${fromLocation.hash || ''}`;
  }

  return '/dashboard';
};

/**
 * Shared fail-closed recovery view rendered when Firebase auth is present
 * but backend MongoDB synchronization failed.
 */
export const AuthSyncRecovery = ({
  syncError,
  isSyncing = false,
  onRetry,
  onSignOut,
  title = 'Unable to verify workspace session',
}) => {
  const handleRetry = async () => {
    if (isSyncing || !onRetry) return;
    try {
      await onRetry();
    } catch {
      // Errors are surfaced via AuthContext syncError
    }
  };

  const handleSignOut = async () => {
    if (!onSignOut) return;
    try {
      await onSignOut();
    } catch {
      // Ignore sign-out errors during recovery fallback
    }
  };

  return (
    <div className="min-h-screen bg-[#F6F8FC] dark:bg-[#070D18] flex items-center justify-center p-4 transition-colors">
      <div className="max-w-md w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-6 sm:p-8 text-center">
        <div className="w-11 h-11 rounded-2xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 border border-amber-200/80 dark:border-amber-900/60 flex items-center justify-center mx-auto mb-4">
          <AlertCircle className="w-5 h-5" />
        </div>
        <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 tracking-tight">
          {title}
        </h2>
        <p className="mt-2 text-xs sm:text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
          {syncError?.message ||
            'We could not synchronize your account with the server. Please retry your connection or sign out and sign in again.'}
        </p>

        <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
          <button
            type="button"
            onClick={handleRetry}
            disabled={isSyncing}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs sm:text-sm font-semibold transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
            {isSyncing ? 'Retrying...' : 'Retry Connection'}
          </button>
          <button
            type="button"
            onClick={handleSignOut}
            disabled={isSyncing}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold transition-colors"
          >
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
};

/**
 * Pure decision helper for ProtectedRoute (fail-closed when mongoUser is missing).
 */
export const evaluateProtectedRouteDecision = ({
  loading,
  currentUser,
  mongoUser,
  isSyncing,
  syncError,
}) => {
  if (loading) return { action: 'loading', message: 'Loading workspace...' };
  if (!currentUser) return { action: 'redirect', to: '/login' };

  if (!mongoUser) {
    if (syncError && !isSyncing) {
      return { action: 'recovery' };
    }
    return { action: 'loading', message: 'Verifying workspace access...' };
  }

  if (!mongoUser.hasResume) {
    return { action: 'redirect', to: '/onboarding/resume' };
  }

  if (!mongoUser.onboardingCompleted) {
    return { action: 'redirect', to: '/onboarding/profile' };
  }

  return { action: 'allow' };
};

/**
 * ProtectedRoute Guard
 * Protects dashboard routes requiring authentication and completed onboarding.
 * Fails closed whenever Firebase auth exists without a synchronized MongoDB user.
 */
export const ProtectedRoute = ({ children }) => {
  const { currentUser, mongoUser, loading, isSyncing, syncError, syncUser, logout } = useAuth();
  const location = useLocation();

  const decision = evaluateProtectedRouteDecision({
    loading,
    currentUser,
    mongoUser,
    isSyncing,
    syncError,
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

export default ProtectedRoute;
