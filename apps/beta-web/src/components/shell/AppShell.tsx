import { Link, Outlet, useLocation } from "react-router-dom";
import { ChevronDown } from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { isDesktop, isSharedDesktop } from "../../lib/desktop";
import { NavRail } from "./NavRail";
import { LinkedEvidence } from "./LinkedEvidence";

const areas: Record<string, string> = { dashboard: "Dashboard", chat: "Socrates", socrates: "Socrates", memory: "Project Memory", "truth-inbox": "Truth Inbox", delivery: "Delivery", timeline: "Decision log", settings: "Settings" };

export function AppShell() {
  const { pathname } = useLocation();
  const { activeProject, user } = useAuth();
  const [, route, detail] = pathname.split("/");
  const area = route === "truth-inbox" && detail ? "Change packet" : areas[route];
  const org = activeProject?.organizationName || user?.organization?.name;
  return (
    <div className="flex h-screen overflow-hidden bg-[var(--bg-page)] text-[var(--text-default)]" style={isSharedDesktop() ? { height: "calc(100dvh - 2.25rem)" } : undefined}>
      <NavRail />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="desk-context" role="group" aria-label="Workspace context">
          <div>
            {org && <span className="desk-org">{org}</span>}
            {activeProject && <span className="desk-workspace-link">
              <Link to="/workspaces" aria-label={`Switch workspace, current workspace ${activeProject.name}`} title="Choose a workspace">
                <span>{activeProject.name}</span><ChevronDown size={14} aria-hidden="true" />
              </Link>
            </span>}
            {area && <span>{area}</span>}
          </div>
          <small>{isSharedDesktop() ? "Shared workspace" : isDesktop() ? "Local workspace" : "Web workspace"}</small>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden"><LinkedEvidence><Outlet /></LinkedEvidence></div>
      </main>
    </div>
  );
}
