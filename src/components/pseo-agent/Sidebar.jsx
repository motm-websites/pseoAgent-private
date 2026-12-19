import { Link, useLocation } from 'react-router-dom';
import { LayoutDashboard, Activity, Rocket, Globe, ChevronsLeft, ChevronsRight, Sparkles, FilePlus2, Coins, Layers, UserRound } from 'lucide-react';
import { useAuth } from '../../hooks/useAuth.js';

// The persistent left navigation. Two sections:
// - Global (always shown): Dashboard — the project list.
// - Project-scoped (only when `project` is given): the "PSEO" section,
//   Agent Activity + Published Pages + Publishing. Setup/Review are
//   deliberately NOT here — see the original comment history; unchanged
//   from before this visual pass.
//
// Reference pass 2 (seo-scale-agent.lovable.app — a Lovable mockup of this
// exact product, now the authoritative visual target): back to a dark
// sidebar with a SOLID-fill active item (not a subtle wash), matching that
// reference exactly — the SEMrush pass's light-sidebar direction is
// superseded here. The reference's sidebar footer also grounds a "who's
// logged in" row below the nav; reused here as a read-only identity line
// (name + avatar, real data via useAuth — no dropdown here, sign-out stays
// on the topbar's UserProfileMenu, so there's exactly one interactive
// account menu, not two). The reference's own footer also shows a "247
// credits" chip and a fabricated "Starter plan" label — both are invented
// numbers with no backing system in this app (see CreditsBadge.jsx's own
// comment), so neither is reproduced here.
function initialsFor(user) {
  const name = user?.user_metadata?.full_name?.trim();
  if (name) return name[0].toUpperCase();
  return (user?.email || '?')[0].toUpperCase();
}

function SidebarLink({ to, icon: Icon, label, active, collapsed, onClick }) {
  return (
    <Link
      to={to}
      onClick={onClick}
      title={collapsed ? label : undefined}
      className={`group relative flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
        collapsed ? 'justify-center px-0' : ''
      } ${active ? 'bg-sidebar-accent text-sidebar-accent-foreground shadow-sm' : 'text-sidebar-foreground hover:bg-gray-100 hover:text-gray-900'}`}
    >
      <Icon className="w-[18px] h-[18px] shrink-0" />
      {!collapsed && <span className="truncate">{label}</span>}
    </Link>
  );
}

// LPB has its own single, already-configured deploy target and no credit
// system of its own yet (CLAUDE.md's embed integration) — this product's
// multi-destination publish config and credits/billing don't apply to an
// LPB-embedded project, so they're hidden here. Build-time only
// (VITE_EMBED_MODE, set by the dist-embed build in deploy.yml) — the
// standalone pseo.b2botix.ai build never sets it, so this is always false
// there and both links show exactly as before. App.jsx's own route guards
// are the second layer, for a direct URL visit.
const IS_LPB_EMBED = import.meta.env.VITE_EMBED_MODE === 'lpb';

export default function Sidebar({ project, activeTab, collapsed, onToggleCollapse, mobileOpen, onCloseMobile }) {
  const location = useLocation();
  const { user } = useAuth();
  const dashboardActive = location.pathname === '/';

  return (
    <>
      {/* Mobile backdrop — clicking it closes the slide-over sidebar, same
          two-step-dismiss convention (click outside) used by every other
          dropdown in this app. */}
      {mobileOpen && <div className="fixed inset-0 bg-gray-950/50 z-30 sm:hidden" onClick={onCloseMobile} />}

      <aside
        className={`fixed sm:static inset-y-0 left-0 z-40 bg-sidebar border-r border-sidebar-border flex flex-col shrink-0 transition-[width,transform] duration-200 ${
          collapsed ? 'sm:w-16' : 'sm:w-60'
        } w-60 ${mobileOpen ? 'translate-x-0' : '-translate-x-full'} sm:translate-x-0`}
      >
        <div className={`flex h-16 items-center border-b border-sidebar-border px-4 ${collapsed ? 'justify-center px-0' : ''}`}>
          <Link to="/" className="flex items-center gap-2.5 min-w-0">
            <span className="flex w-9 h-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-primary text-white">
              <Sparkles className="w-[18px] h-[18px]" />
            </span>
            {!collapsed && (
              <span className="leading-tight min-w-0">
                <span className="block truncate text-sm font-semibold text-gray-900 tracking-tight">QuickSEO</span>
                <span className="block truncate text-[11px] text-sidebar-foreground">AI page builder</span>
              </span>
            )}
          </Link>
        </div>

        <nav className="flex-1 px-2.5 py-4 space-y-0.5 overflow-y-auto">
          <SidebarLink to="/" icon={LayoutDashboard} label="Dashboard" active={dashboardActive} collapsed={collapsed} onClick={onCloseMobile} />
          {/* "Add New Page" — deliberately its own, clearly-labeled global
              link, distinct from "Add website"/"New strategy" (which create
              a brand-new website): this is the entry point for adding
              another page to a website the user already has. Always visible
              here (not project-scoped), same reasoning as Dashboard above —
              reachable from anywhere in the app, not just from a specific
              project's own pages. */}
          <SidebarLink
            to="/add-page"
            icon={FilePlus2}
            label="Add New Page"
            active={location.pathname === '/add-page'}
            collapsed={collapsed}
            onClick={onCloseMobile}
          />

          {project && (
            <>
              <div className={`px-2.5 pt-5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/60 ${collapsed ? 'text-center' : ''}`}>
                {collapsed ? '·' : 'PSEO'}
              </div>
              <SidebarLink
                to={`/projects/${project.id}`}
                icon={Activity}
                label="Agent Activity"
                active={activeTab === 'activity'}
                collapsed={collapsed}
                onClick={onCloseMobile}
              />
              {/* Bulk pages and daily drip ("Spread over days"). */}
              <SidebarLink
                to={`/projects/${project.id}/automated-pages`}
                icon={Layers}
                label="Automated Pages"
                active={activeTab === 'automated'}
                collapsed={collapsed}
                onClick={onCloseMobile}
              />
              <SidebarLink
                to={`/projects/${project.id}/published-pages`}
                icon={Globe}
                label="Published Pages"
                active={activeTab === 'published'}
                collapsed={collapsed}
                onClick={onCloseMobile}
              />
              {!IS_LPB_EMBED && (
                <SidebarLink
                  to={`/projects/${project.id}/connections`}
                  icon={Rocket}
                  label="Publishing"
                  active={activeTab === 'publishing'}
                  collapsed={collapsed}
                  onClick={onCloseMobile}
                />
              )}
            </>
          )}
          {/* Credit system — right after Publishing (account-level, so it is
              also shown when no project is open). Hidden in the LPB embed —
              see IS_LPB_EMBED's own comment above. */}
          {!IS_LPB_EMBED && (
            <SidebarLink to="/credits" icon={Coins} label="Credits" active={location.pathname === '/credits'} collapsed={collapsed} onClick={onCloseMobile} />
          )}
          {/* SCRUM-166: name and email settings (the LPB embed has its own). */}
          {!IS_LPB_EMBED && (
            <SidebarLink to="/profile" icon={UserRound} label="Profile" active={location.pathname === '/profile'} collapsed={collapsed} onClick={onCloseMobile} />
          )}
        </nav>

        <div className="border-t border-sidebar-border p-2.5 space-y-2">
          <button
            type="button"
            onClick={onToggleCollapse}
            className={`hidden sm:flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-gray-100 hover:text-gray-900 ${
              collapsed ? 'justify-center' : ''
            }`}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? (
              <ChevronsRight className="w-4 h-4" />
            ) : (
              <>
                <ChevronsLeft className="w-4 h-4" /> Collapse
              </>
            )}
          </button>

          {user && (
            <div className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 ${collapsed ? 'justify-center px-0' : ''}`}>
              <span className="flex w-7 h-7 shrink-0 items-center justify-center rounded-full bg-blue-100 text-xs font-semibold text-blue-700">
                {initialsFor(user)}
              </span>
              {!collapsed && (
                <span className="min-w-0">
                  <span className="block truncate text-xs font-medium text-gray-900">{user.user_metadata?.full_name || user.email}</span>
                  {user.user_metadata?.full_name && (
                    <span className="block truncate text-[11px] text-sidebar-foreground">{user.email}</span>
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
