"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Home, Database, BookOpen, Settings, Shield, LogOut, Building2 } from "lucide-react";

type Org = { id: string; name: string };
type OrgInfo = {
  orgs: Org[]; activeOrgId: string | null; isPlatformOwner: boolean; isSuper: boolean; canAssign: boolean;
  isWsAdmin?: boolean; workspaces?: Org[]; activeWorkspaceId?: string | null;
};

// Cache the org/role payload so the sidebar renders the right nav instantly on
// every client-side navigation instead of refetching and flickering. Backed by
// a module variable (survives route changes) and sessionStorage (survives reload).
const CACHE_KEY = "cg_orginfo";
let orgCache: OrgInfo | null = null;
function readCache(): OrgInfo | null {
  if (orgCache) return orgCache;
  try { const s = sessionStorage.getItem(CACHE_KEY); if (s) { orgCache = JSON.parse(s); return orgCache; } } catch { /* ignore */ }
  return null;
}
function writeCache(v: OrgInfo) {
  orgCache = v;
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(v)); } catch { /* ignore */ }
}

/** Keep the cached active client in step after switching (Portfolio, create client). */
export function setCachedActiveOrg(id: string, name?: string) {
  const cur = readCache();
  if (!cur) return;
  const orgs = name && !cur.orgs.some((o) => o.id === id) ? [...cur.orgs, { id, name }] : cur.orgs;
  writeCache({ ...cur, orgs, activeOrgId: id });
}

function useOrgInfo(): OrgInfo | null {
  const [info, setInfo] = useState<OrgInfo | null>(() => (typeof window !== "undefined" ? readCache() : null));
  useEffect(() => {
    let alive = true;
    fetch("/api/orgs").then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (!d || !alive) return;
      const next: OrgInfo = {
        orgs: d.orgs || [], activeOrgId: d.activeOrgId || null,
        isPlatformOwner: !!d.isPlatformOwner, isSuper: !!d.isSuper, canAssign: !!d.canAssign,
        isWsAdmin: !!d.isWsAdmin, workspaces: d.workspaces || [], activeWorkspaceId: d.activeWorkspaceId || null,
      };
      writeCache(next); setInfo(next);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return info;
}

// Routes that live inside a client workspace (top bar + tabs).
export const CLIENT_ROUTES = ["/setup", "/summary", "/findings", "/workbooks", "/reports", "/history", "/client-settings"];
export const isClientRoute = (p: string) => CLIENT_ROUTES.some((r) => p === r || p.startsWith(r + "/"));

// adminOnly: platform owners and workspace Admins. platformOnly: platform owners.
type NavItem = { label: string; href: string; icon: typeof Home; match?: (p: string) => boolean; adminOnly?: boolean; platformOnly?: boolean };
type NavSection = { title: string; items: NavItem[] };

const SECTIONS: NavSection[] = [
  { title: "Workspace", items: [{ label: "Portfolio", href: "/portfolio", icon: Home }] },
  {
    title: "Data",
    items: [
      { label: "References", href: "/references", icon: Database },
      { label: "Rule library", href: "/rules", icon: BookOpen },
    ],
  },
  {
    title: "Account",
    items: [
      { label: "Settings", href: "/settings", icon: Settings },
      { label: "Admin", href: "/admin", icon: Shield, adminOnly: true },
      { label: "Workspaces", href: "/workspaces", icon: Building2, platformOnly: true },
    ],
  },
];

// Brand blue (from the Converge ribbon mark) used for the active state.
const ACTIVE = "bg-[#eaf2ff] text-[#0f172a] font-semibold";
const IDLE = "text-[#475569] hover:bg-[#eef1f5] hover:text-[#0f172a] font-medium";
const Bar = () => <span className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-r bg-[#197ff9]" />;

function NavRow({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <Link href={item.href} className={`relative flex items-center gap-3 pl-4 pr-3 py-2.5 rounded-lg text-[13.5px] transition-colors ${active ? ACTIVE : IDLE}`}>
      {active && <Bar />}
      <Icon size={17} className={active ? "text-[#197ff9]" : "text-[#64748b]"} /> {item.label}
    </Link>
  );
}

function ClientSubItem({ name }: { name: string }) {
  const short = name.length > 22 ? name.slice(0, 21) + "…" : name;
  return (
    <Link href="/summary" title={name} className={`relative flex items-center pl-[46px] pr-3 py-2 rounded-lg text-[12.5px] ${ACTIVE}`}>
      <Bar /> {short}
    </Link>
  );
}

export function AppSidebar() {
  const pathname = usePathname() || "";
  const router = useRouter();
  const info = useOrgInfo();
  const isOwner = !!info?.isPlatformOwner;
  const isAdmin = isOwner || !!info?.isWsAdmin;
  const workspaces = info?.workspaces || [];
  const activeWs = workspaces.find((w) => w.id === info?.activeWorkspaceId) || null;
  const [switching, setSwitching] = useState(false);
  const switchWorkspace = async (id: string) => {
    setSwitching(true);
    await fetch("/api/workspaces", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "switch", workspace_id: id }) });
    try { sessionStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
    orgCache = null;
    window.location.href = "/portfolio";
  };
  const inClient = isClientRoute(pathname);
  const activeName = inClient ? info?.orgs.find((o) => o.id === info.activeOrgId)?.name : undefined;

  const logout = async () => {
    try { sessionStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
    orgCache = null;
    await createClient().auth.signOut();
    router.push("/auth/login");
    router.refresh();
  };

  return (
    <aside className="w-[232px] shrink-0 bg-[#f7f8fa] text-[#0f172a] border-r border-[#e5e7eb] flex flex-col min-h-screen">
      <Link href="/portfolio" className="flex items-center justify-start px-4 h-16">
        <img src="/logo-signin.png" alt="Converge" className="w-[44px] h-[44px] object-contain" />
      </Link>
      {isOwner && workspaces.length > 0 ? (
        <div className="px-4 pb-2">
          <label className="block text-[10.5px] font-semibold uppercase tracking-wider text-[#94a3b8] pb-1" htmlFor="ws-switch">Workspace</label>
          <select id="ws-switch" disabled={switching} value={info?.activeWorkspaceId || ""} onChange={(e) => switchWorkspace(e.target.value)}
            className="w-full border border-[#cbd5e1] rounded-md bg-white px-2 py-1.5 text-[13px] text-[#0f172a]">
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </div>
      ) : activeWs ? (
        <div className="px-4 pb-2 text-[12px] text-[#64748b] truncate" title={activeWs.name}>{activeWs.name}</div>
      ) : null}
      <nav className="flex-1 px-3 pt-2 flex flex-col gap-4 overflow-y-auto">
        {SECTIONS.map((section) => (
          <div key={section.title} className="flex flex-col gap-0.5">
            <div className="px-4 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[#94a3b8]">{section.title}</div>
            {section.items.filter((i) => (!i.adminOnly || isAdmin) && (!i.platformOnly || isOwner)).map((item) => {
              const active = item.match ? item.match(pathname) : pathname === item.href || pathname.startsWith(item.href + "/");
              return <NavRow key={item.href} item={item} active={active} />;
            })}
            {section.title === "Workspace" && activeName && <ClientSubItem name={activeName} />}
          </div>
        ))}
      </nav>
      <button onClick={logout} className="flex items-center gap-2.5 px-5 py-4 text-[13px] text-[#475569] hover:text-[#0f172a] border-t border-[#e5e7eb]">
        <LogOut size={16} /> Sign out
      </button>
    </aside>
  );
}
