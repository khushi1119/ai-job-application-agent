import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientRoot = path.resolve(__dirname, '..');

/**
 * Compile actual route/page JSX modules in-memory with controllable router/auth stubs
 * so Step 3 guards and pages run directly under `node --test`.
 */
async function loadRouteTestModule(entryRelativePath, envObj = globalThis.__routeTestEnv) {
  const entryPath = path.resolve(clientRoot, entryRelativePath);
  globalThis.__routeTestEnv = envObj;

  const reactStub = `
    const getR = () => globalThis.__routeTestEnv.React;
    export default new Proxy({}, {
      get: (_t, prop) => getR()[prop],
    });
    export const createContext = (...a) => getR().createContext(...a);
    export const useContext = (...a) => getR().useContext(...a);
    export const useState = (...a) => getR().useState(...a);
    export const useEffect = (...a) => getR().useEffect(...a);
    export const useRef = (...a) => getR().useRef(...a);
    export const useCallback = (...a) => getR().useCallback(...a);
  `;

  const routerStub = `
    const R = globalThis.__routeTestEnv.React;
    export const Navigate = ({ to, state, replace }) => {
      globalThis.__routeTestEnv.navigatedTo.push({ to, state, replace, via: 'Navigate' });
      return R.createElement('div', { 'data-navigate': to });
    };
    export const Outlet = () => R.createElement('div', { 'data-outlet': 'true' }, 'OUTLET_CONTENT');
    export const Link = ({ to, children, ...rest }) => R.createElement('a', { href: to, ...rest }, children);
    export const useLocation = () => globalThis.__routeTestEnv.location;
    export const useNavigate = () => (to, opts) => {
      globalThis.__routeTestEnv.navigatedTo.push({ to, ...opts, via: 'navigate' });
    };
  `;

  const authStub = `
    export const useAuth = () => globalThis.__routeTestEnv.authValue;
  `;

  const lucideStub = `
    const R = globalThis.__routeTestEnv.React;
    const icon = (name) => (props) => R.createElement('svg', { 'data-icon': name, ...props });
    export const Loader2 = icon('Loader2');
    export const AlertCircle = icon('AlertCircle');
    export const RefreshCw = icon('RefreshCw');
    export const LogOut = icon('LogOut');
    export const Mail = icon('Mail');
    export const Lock = icon('Lock');
    export const User = icon('User');
    export const Eye = icon('Eye');
    export const EyeOff = icon('EyeOff');
    export const ArrowRight = icon('ArrowRight');
    export const ArrowLeft = icon('ArrowLeft');
    export const Briefcase = icon('Briefcase');
    export const Sparkles = icon('Sparkles');
    export const CheckCircle2 = icon('CheckCircle2');
    export const Compass = icon('Compass');
    export const FileText = icon('FileText');
    export const Send = icon('Send');
    export const Sun = icon('Sun');
    export const Moon = icon('Moon');
    export const Wrench = icon('Wrench');
    export const GraduationCap = icon('GraduationCap');
    export const FolderGit2 = icon('FolderGit2');
    export const Award = icon('Award');
    export const Plus = icon('Plus');
    export const Trash2 = icon('Trash2');
    export const Save = icon('Save');
    export const LayoutDashboard = icon('LayoutDashboard');
    export const ExternalLink = icon('ExternalLink');
    export const MapPin = icon('MapPin');
    export const Phone = icon('Phone');
    export const Globe = icon('Globe');
    export const Linkedin = icon('Linkedin');
    export const Github = icon('Github');
  `;

  const motionStub = `
    const R = globalThis.__routeTestEnv.React;
    export const motion = new Proxy({}, {
      get: (_t, tag) => ({ children, initial, animate, transition, whileHover, ...rest }) =>
        R.createElement(String(tag), rest, children),
    });
    export const useReducedMotion = () => true;
  `;

  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'transform',
    tsconfigRaw: '{"compilerOptions":{"jsx":"react"}}',
    plugins: [
      {
        name: 'route-test-mocks',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'rt-react', namespace: 'rt-ns' }));
          build.onResolve({ filter: /^react-router-dom$/ }, () => ({ path: 'rt-router', namespace: 'rt-ns' }));
          build.onResolve({ filter: /context\/AuthContext\.jsx$/ }, () => ({ path: 'rt-auth', namespace: 'rt-ns' }));
          build.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'rt-lucide', namespace: 'rt-ns' }));
          build.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'rt-motion', namespace: 'rt-ns' }));
          build.onResolve({ filter: /services\/api\.js$/ }, () => ({ path: 'rt-api', namespace: 'rt-ns' }));
          build.onResolve({ filter: /components\/common\/ThemeToggle\.jsx$/ }, () => ({ path: 'rt-theme', namespace: 'rt-ns' }));

          build.onLoad({ filter: /^rt-react$/, namespace: 'rt-ns' }, () => ({ contents: reactStub, loader: 'js' }));
          build.onLoad({ filter: /^rt-router$/, namespace: 'rt-ns' }, () => ({ contents: routerStub, loader: 'js' }));
          build.onLoad({ filter: /^rt-auth$/, namespace: 'rt-ns' }, () => ({ contents: authStub, loader: 'js' }));
          build.onLoad({ filter: /^rt-lucide$/, namespace: 'rt-ns' }, () => ({ contents: lucideStub, loader: 'js' }));
          build.onLoad({ filter: /^rt-motion$/, namespace: 'rt-ns' }, () => ({ contents: motionStub, loader: 'js' }));
          build.onLoad({ filter: /^rt-api$/, namespace: 'rt-ns' }, () => ({
            contents: `
              export const profileService = { getMyProfile: async () => ({ data: {} }), updateProfile: async () => ({ data: {} }) };
              export const resumeService = { extractResume: async () => ({ data: {} }) };
            `,
            loader: 'js',
          }));
          build.onLoad({ filter: /^rt-theme$/, namespace: 'rt-ns' }, () => ({
            contents: `export const ThemeToggle = () => null; export default ThemeToggle;`,
            loader: 'js',
          }));
        },
      },
    ],
  });

  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const createBaseEnv = () => ({
  React,
  navigatedTo: [],
  location: { pathname: '/dashboard', search: '', state: null },
  authValue: {
    currentUser: null,
    mongoUser: null,
    loading: false,
    isSyncing: false,
    syncError: null,
    isConfigured: true,
    syncUser: async () => null,
    logout: async () => {},
    login: async () => ({}),
    signup: async () => ({}),
    loginWithGoogle: async () => ({}),
    formatAuthError: (e) => e?.message || 'Auth error',
  },
});

const sharedEnv = createBaseEnv();
const protectedMod = await loadRouteTestModule('src/components/common/ProtectedRoute.jsx', sharedEnv);
const onboardingMod = await loadRouteTestModule('src/components/common/OnboardingRoute.jsx', sharedEnv);
const publicMod = await loadRouteTestModule('src/components/common/PublicRoute.jsx', sharedEnv);
const loginMod = await loadRouteTestModule('src/pages/auth/LoginPage.jsx', sharedEnv);
const signupMod = await loadRouteTestModule('src/pages/auth/SignupPage.jsx', sharedEnv);
const profileSetupMod = await loadRouteTestModule('src/pages/onboarding/ProfileSetupPage.jsx', sharedEnv);

const {
  ProtectedRoute,
  AuthSyncRecovery,
  evaluateProtectedRouteDecision,
  resolvePostAuthDestination,
} = protectedMod;
const { OnboardingRoute, evaluateOnboardingRouteDecision } = onboardingMod;
const { PublicRoute, evaluatePublicRouteDecision } = publicMod;
const { LoginPage } = loginMod;
const { SignupPage } = signupMod;
const { resolveProfileSaveOutcome } = profileSetupMod;

describe('Route Guard & Navigation Reliability Tests (Phase 3.4 Step 3)', () => {
  describe('1. ProtectedRoute Fail-Closed & Onboarding Redirects', () => {
    test('blocks dashboard access and shows recovery UI when Firebase user exists but sync failed', () => {
      sharedEnv.navigatedTo = [];
      sharedEnv.location = { pathname: '/dashboard', search: '', state: null };
      sharedEnv.authValue = {
        ...createBaseEnv().authValue,
        currentUser: { uid: 'u1', email: 'u1@example.com' },
        mongoUser: null,
        loading: false,
        isSyncing: false,
        syncError: { message: 'Service temporarily unavailable', status: 503 },
      };

      const html = renderToStaticMarkup(
        React.createElement(ProtectedRoute, null, React.createElement('div', null, 'SECRET_DASHBOARD'))
      );

      assert.equal(html.includes('SECRET_DASHBOARD'), false, 'Dashboard must never mount when mongoUser is null');
      assert.equal(html.includes('Unable to verify workspace session'), true);
      assert.equal(html.includes('Retry Connection'), true);
      assert.equal(html.includes('Sign Out'), true);
      assert.equal(sharedEnv.navigatedTo.length, 0);
    });

    test('shows loading spinner instead of dashboard while mongoUser sync is in progress', () => {
      sharedEnv.navigatedTo = [];
      sharedEnv.authValue = {
        ...createBaseEnv().authValue,
        currentUser: { uid: 'u1' },
        mongoUser: null,
        loading: false,
        isSyncing: true,
        syncError: null,
      };

      const html = renderToStaticMarkup(
        React.createElement(ProtectedRoute, null, React.createElement('div', null, 'SECRET_DASHBOARD'))
      );

      assert.equal(html.includes('SECRET_DASHBOARD'), false);
      assert.equal(html.includes('Verifying workspace access...'), true);
    });

    test('routes unauthenticated, incomplete, and completed users accurately without loops', () => {
      assert.deepEqual(
        evaluateProtectedRouteDecision({ loading: false, currentUser: null, mongoUser: null }),
        { action: 'redirect', to: '/login' }
      );
      assert.deepEqual(
        evaluateProtectedRouteDecision({
          loading: false,
          currentUser: { uid: 'u1' },
          mongoUser: { hasResume: false, onboardingCompleted: false },
        }),
        { action: 'redirect', to: '/onboarding/resume' }
      );
      assert.deepEqual(
        evaluateProtectedRouteDecision({
          loading: false,
          currentUser: { uid: 'u1' },
          mongoUser: { hasResume: true, hasProfile: false, onboardingCompleted: false },
        }),
        { action: 'redirect', to: '/onboarding/profile' }
      );
      assert.deepEqual(
        evaluateProtectedRouteDecision({
          loading: false,
          currentUser: { uid: 'u1' },
          mongoUser: { hasResume: true, hasProfile: true, onboardingCompleted: true },
        }),
        { action: 'allow' }
      );
    });
  });

  describe('2. OnboardingRoute Guard & Sync Recovery', () => {
    test('fails closed with recovery card when mongoUser sync failed on onboarding route', () => {
      sharedEnv.navigatedTo = [];
      sharedEnv.location = { pathname: '/onboarding/resume', search: '', state: null };
      sharedEnv.authValue = {
        ...createBaseEnv().authValue,
        currentUser: { uid: 'u2' },
        mongoUser: null,
        loading: false,
        isSyncing: false,
        syncError: { message: 'Gateway timeout', status: 504 },
      };

      const html = renderToStaticMarkup(
        React.createElement(OnboardingRoute, null, React.createElement('div', null, 'ONBOARDING_FORM'))
      );

      assert.equal(html.includes('ONBOARDING_FORM'), false);
      assert.equal(html.includes('Retry Connection'), true);
      assert.equal(html.includes('Sign Out'), true);
    });

    test('enforces onboarding step alignment and allows edit/reupload routes without loops', () => {
      assert.deepEqual(
        evaluateOnboardingRouteDecision({
          loading: false,
          currentUser: { uid: 'u2' },
          mongoUser: { hasResume: false, hasProfile: false, onboardingCompleted: false },
          pathname: '/onboarding/profile',
        }),
        { action: 'redirect', to: '/onboarding/resume' }
      );
      assert.deepEqual(
        evaluateOnboardingRouteDecision({
          loading: false,
          currentUser: { uid: 'u2' },
          mongoUser: { hasResume: true, hasProfile: true, onboardingCompleted: false },
          pathname: '/onboarding/resume',
        }),
        { action: 'redirect', to: '/onboarding/profile' }
      );
      assert.deepEqual(
        evaluateOnboardingRouteDecision({
          loading: false,
          currentUser: { uid: 'u2' },
          mongoUser: { hasResume: true, hasProfile: true, onboardingCompleted: true },
          pathname: '/onboarding/resume',
          search: '?reupload=true',
        }),
        { action: 'allow' }
      );
      assert.deepEqual(
        evaluateOnboardingRouteDecision({
          loading: false,
          currentUser: { uid: 'u2' },
          mongoUser: { hasResume: true, hasProfile: true, onboardingCompleted: true },
          pathname: '/onboarding/resume',
        }),
        { action: 'redirect', to: '/dashboard' }
      );
    });
  });

  describe('3. PublicRoute & Post-Auth Destination Resolution', () => {
    test('waits for sync before redirecting out of /login or /signup and renders recovery on syncError', () => {
      assert.deepEqual(
        evaluatePublicRouteDecision({
          loading: false,
          currentUser: { uid: 'u3' },
          mongoUser: null,
          isSyncing: true,
          syncError: null,
        }),
        { action: 'loading', message: 'Synchronizing your account...' }
      );

      assert.deepEqual(
        evaluatePublicRouteDecision({
          loading: false,
          currentUser: { uid: 'u3' },
          mongoUser: null,
          isSyncing: false,
          syncError: null,
        }),
        { action: 'loading', message: 'Synchronizing your account...' }
      );

      assert.deepEqual(
        evaluatePublicRouteDecision({
          loading: false,
          currentUser: { uid: 'u3' },
          mongoUser: null,
          isSyncing: false,
          syncError: { message: 'Sync failed' },
        }),
        { action: 'recovery' }
      );

      sharedEnv.navigatedTo = [];
      sharedEnv.location = {
        pathname: '/login',
        search: '',
        state: { from: { pathname: '/dashboard/jobs', search: '?q=react' } },
      };
      sharedEnv.authValue = {
        ...createBaseEnv().authValue,
        currentUser: { uid: 'u3' },
        mongoUser: { hasResume: true, hasProfile: true, onboardingCompleted: true },
        isSyncing: false,
      };

      renderToStaticMarkup(React.createElement(PublicRoute));
      assert.equal(sharedEnv.navigatedTo.length, 1);
      assert.equal(sharedEnv.navigatedTo[0].to, '/dashboard/jobs?q=react');
    });

    test('resolvePostAuthDestination routes incomplete users to onboarding and completed users to intended/dashboard target', () => {
      assert.equal(
        resolvePostAuthDestination(
          { hasResume: false, onboardingCompleted: false },
          { pathname: '/dashboard/applications' }
        ),
        '/onboarding/resume'
      );
      assert.equal(
        resolvePostAuthDestination(
          { hasResume: true, onboardingCompleted: false },
          { pathname: '/dashboard/applications' }
        ),
        '/onboarding/profile'
      );
      assert.equal(
        resolvePostAuthDestination(
          { hasResume: true, onboardingCompleted: true },
          { pathname: '/dashboard/saved', search: '?page=2' }
        ),
        '/dashboard/saved?page=2'
      );
      assert.equal(
        resolvePostAuthDestination(
          { hasResume: true, onboardingCompleted: true },
          { pathname: '/login' }
        ),
        '/dashboard'
      );
    });
  });

  describe('4. LoginPage & SignupPage Sync Wait, Single Navigation & Recovery', () => {
    const runAuthPageWithHooks = (Component, authStateOverrides, locationOverride) => {
      const effects = [];
      const refs = [];
      let stateIdx = 0;
      const states = [];
      let refIdx = 0;

      const localEnv = {
        ...createBaseEnv(),
        navigatedTo: [],
        location: locationOverride || { pathname: '/login', search: '', state: null },
        authValue: { ...createBaseEnv().authValue, ...authStateOverrides },
        React: {
          ...React,
          useState: (init) => {
            const idx = stateIdx++;
            if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
            return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
          },
          useRef: (init) => {
            const idx = refIdx++;
            if (!(idx in refs)) refs[idx] = { current: init };
            return refs[idx];
          },
          useEffect: (fn) => {
            effects.push(fn);
          },
        },
      };

      const previousEnv = globalThis.__routeTestEnv;
      globalThis.__routeTestEnv = localEnv;
      try {
        const tree = Component({});
        const html = renderToStaticMarkup(tree);
        for (const eff of effects) eff();
        // Simulate re-render firing useEffect again to verify no duplicate navigation
        effects.length = 0;
        stateIdx = 0;
        refIdx = 0;
        Component({});
        for (const eff of effects) eff();
        return { html, navigatedTo: localEnv.navigatedTo };
      } finally {
        globalThis.__routeTestEnv = previousEnv;
      }
    };

    test('LoginPage does not navigate while sync is in progress, navigates once when mongoUser completes', () => {
      const syncingRun = runAuthPageWithHooks(LoginPage, {
        currentUser: { uid: 'u-login' },
        mongoUser: null,
        isSyncing: true,
      });
      assert.equal(syncingRun.navigatedTo.length, 0);

      const syncedRun = runAuthPageWithHooks(
        LoginPage,
        {
          currentUser: { uid: 'u-login' },
          mongoUser: { hasResume: false, onboardingCompleted: false },
          isSyncing: false,
        },
        { pathname: '/login', search: '', state: { from: { pathname: '/dashboard' } } }
      );
      assert.equal(syncedRun.navigatedTo.length, 1, 'Must navigate at most once across re-renders');
      assert.equal(syncedRun.navigatedTo[0].to, '/onboarding/resume');
    });

    test('SignupPage routes new user to /onboarding/resume once after sync and shows recovery on syncError', () => {
      const recoveryRun = runAuthPageWithHooks(SignupPage, {
        currentUser: { uid: 'u-sign' },
        mongoUser: null,
        isSyncing: false,
        syncError: { message: 'MongoDB unavailable' },
      });
      assert.equal(recoveryRun.navigatedTo.length, 0);
      assert.equal(recoveryRun.html.includes('Retry Connection'), true);
      assert.equal(recoveryRun.html.includes('Sign Out'), true);

      const completedRun = runAuthPageWithHooks(SignupPage, {
        currentUser: { uid: 'u-sign' },
        mongoUser: { hasResume: false, onboardingCompleted: false },
        isSyncing: false,
        syncError: null,
      });
      assert.equal(completedRun.navigatedTo.length, 1);
      assert.equal(completedRun.navigatedTo[0].to, '/onboarding/resume');
    });

    test('AuthSyncRecovery triggers Retry Connection and Sign Out handlers cleanly', async () => {
      let retryCalls = 0;
      let signOutCalls = 0;

      const element = AuthSyncRecovery({
        syncError: { message: 'Backend unreachable' },
        isSyncing: false,
        onRetry: async () => {
          retryCalls += 1;
        },
        onSignOut: async () => {
          signOutCalls += 1;
        },
      });

      const buttons = [];
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'button') buttons.push(node);
        const children = node.props?.children;
        if (Array.isArray(children)) children.forEach(walk);
        else if (children) walk(children);
      };
      walk(element);

      assert.equal(buttons.length, 2);
      await buttons[0].props.onClick();
      await buttons[1].props.onClick();

      assert.equal(retryCalls, 1);
      assert.equal(signOutCalls, 1);
    });
  });

  describe('5. ProfileSetupPage Post-Save Sync Handling', () => {
    test('navigates to /dashboard only when onboarding was incomplete and fresh sync confirms onboardingCompleted', () => {
      assert.deepEqual(
        resolveProfileSaveOutcome({
          wasOnboardingIncomplete: true,
          hasSyncUserFn: true,
          syncedUser: { _id: 'u1', onboardingCompleted: true },
        }),
        { action: 'navigate_dashboard' }
      );
    });

    test('blocks /dashboard redirect and reports error if syncUser fails after profile save', () => {
      const outcome = resolveProfileSaveOutcome({
        wasOnboardingIncomplete: true,
        hasSyncUserFn: true,
        syncedUser: null,
      });
      assert.equal(outcome.action, 'sync_error');
      assert.ok(outcome.message.includes('profile was saved'));
    });

    test('stays on page when already onboarded or when backend keeps onboardingCompleted false', () => {
      assert.deepEqual(
        resolveProfileSaveOutcome({
          wasOnboardingIncomplete: false,
          hasSyncUserFn: true,
          syncedUser: { _id: 'u1', onboardingCompleted: true },
        }),
        { action: 'stay' }
      );
      assert.deepEqual(
        resolveProfileSaveOutcome({
          wasOnboardingIncomplete: true,
          hasSyncUserFn: true,
          syncedUser: { _id: 'u1', onboardingCompleted: false },
        }),
        { action: 'stay' }
      );
    });
  });
});
