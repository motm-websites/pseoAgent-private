import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useAuth } from './hooks/useAuth.js';
import Home from './pages/Home.jsx';
import Contact from './pages/Contact.jsx';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import PseoAgentSetup from './pages/PseoAgentSetup.jsx';
import PseoAgentSelectWebsite from './pages/PseoAgentSelectWebsite.jsx';
import PseoAgentAddPages from './pages/PseoAgentAddPages.jsx';
import PseoAgentAutomatedPages from './pages/PseoAgentAutomatedPages.jsx';
import PseoAgentReview from './pages/PseoAgentReview.jsx';
import PseoAgentPreferences from './pages/PseoAgentPreferences.jsx';
import PseoAgentCredits from './pages/PseoAgentCredits.jsx';
import PseoAgentRun from './pages/PseoAgentRun.jsx';
import PseoAgentConnections from './pages/PseoAgentConnections.jsx';
import PseoAgentPublishedPages from './pages/PseoAgentPublishedPages.jsx';
import PseoAgentProfile from './pages/PseoAgentProfile.jsx';

function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-6 h-6 text-gray-400 animate-spin" />
      </div>
    );
  }
  return user ? children : <Navigate to="/login" replace />;
}

// true only for the build embedded inside Landing Page Builder (VITE_EMBED_MODE
// set at build time, see .github/workflows/deploy.yml's dist-embed step) —
// the standalone pseo.b2botix.ai build never sets this, so it's false there
// and every route below behaves exactly as it always has.
const IS_LPB_EMBED = import.meta.env.VITE_EMBED_MODE === 'lpb';

// Routes this product's own credits/billing and multi-destination-publish
// config don't apply to an LPB-embedded project (LPB has its own, single,
// already-configured deploy target, and credits are bypassed entirely for
// it — see server/billing/creditCharge.js). Hidden from the Sidebar in LPB
// mode already; this is the second layer, so typing the URL directly
// doesn't reach it either.
function HiddenInEmbed({ children }) {
  return IS_LPB_EMBED ? <Navigate to="/" replace /> : children;
}

// "/" now serves the public marketing homepage to a signed-out visitor
// instead of redirecting straight to /login — a signed-in visitor still
// lands on the real multi-project Dashboard, unchanged. Every other route's
// path is untouched.
function RootRoute() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-6 h-6 text-gray-400 animate-spin" />
      </div>
    );
  }
  return user ? <Dashboard /> : <Home />;
}

// The entire router for this standalone, multi-project product — PSEO
// Agent routes plus /login. "/" is now the multi-project Dashboard (list +
// switch between the user's own websites; PseoAgentHome.jsx's old pitch
// content is folded into Dashboard's own empty state for a brand-new
// account, so that file is no longer routed to but is left in place, not
// deleted). No old Landing Page Builder route of any kind.
// /add-page is the "Add New Page" entry point (Sidebar.jsx/Dashboard.jsx) —
// deliberately separate from /setup ("Add New Website"): it picks among the
// user's ALREADY-connected websites (PseoAgentSelectWebsite.jsx, reusing
// fetchProjects()) and hands off to the existing /projects/:id/add-pages
// flow below, never creating a new website itself.
// /projects/:id/review is the mandatory keyword-review gate
// PseoAgentSetup.jsx navigates to instead of straight to /projects/:id —
// nothing generates/publishes until the user finalizes their keyword
// selection there.
export default function App() {
  return (
    <BrowserRouter basename={IS_LPB_EMBED ? '/seo' : '/'}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/contact" element={<Contact />} />
        <Route path="/" element={<RootRoute />} />
        <Route
          path="/setup"
          element={
            <RequireAuth>
              <PseoAgentSetup />
            </RequireAuth>
          }
        />
        <Route
          path="/add-page"
          element={
            <RequireAuth>
              <PseoAgentSelectWebsite />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/add-pages"
          element={
            <RequireAuth>
              <PseoAgentAddPages />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/automated-pages"
          element={
            <RequireAuth>
              <PseoAgentAutomatedPages />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/preferences"
          element={
            <RequireAuth>
              <PseoAgentPreferences />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/review"
          element={
            <RequireAuth>
              <PseoAgentReview />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id"
          element={
            <RequireAuth>
              <PseoAgentRun />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/connections"
          element={
            <RequireAuth>
              <HiddenInEmbed>
                <PseoAgentConnections />
              </HiddenInEmbed>
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/published-pages"
          element={
            <RequireAuth>
              <PseoAgentPublishedPages />
            </RequireAuth>
          }
        />
        <Route
          path="/credits"
          element={
            <RequireAuth>
              <HiddenInEmbed>
                <PseoAgentCredits />
              </HiddenInEmbed>
            </RequireAuth>
          }
        />
        {/* SCRUM-166: name and email. Not in the LPB embed, which has its own Settings page. */}
        <Route
          path="/profile"
          element={
            <RequireAuth>
              <HiddenInEmbed>
                <PseoAgentProfile />
              </HiddenInEmbed>
            </RequireAuth>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
