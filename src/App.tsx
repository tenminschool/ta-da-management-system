import { useCallback, useEffect, useRef, useState } from "react";
import {
  Banknote, BookOpen, Car, FileText, Inbox, LayoutDashboard, ListChecks,
  Menu, Plus, Settings, ShieldCheck, User, Wallet,
} from "lucide-react";
import { useTenMSAuth } from "@tenminuteschool/auth-admin-react";
import { api, clearToken, getToken, setToken, setUnauthorizedHandler } from "./api.js";
import { HOST_OWNS_SESSION } from "./lib/embed.js";
import { clearSticky } from "./lib/sticky.js";
import type { Policy, RequestDraft, SessionUser, StatusGroup } from "../shared/types.js";
import Login from "./components/Login.js";
import { NextPaymentDateCard, PAYMENT_DATE_KEY, upcomingPaymentDate } from "./components/PaymentDate.js";
import Dashboard from "./components/Dashboard.js";
import NewRequest from "./components/NewRequest.js";
import RequestList from "./components/RequestList.js";
import RequestDetail from "./components/RequestDetail.js";
import AdminConfig from "./components/AdminConfig.js";
import Reports from "./components/Reports.js";
import VehicleRegistrations from "./components/VehicleRegistrations.js";
import VehicleRegisterPage from "./components/VehicleRegister.js";
import PolicyBook from "./components/PolicyBook.js";
import { Spinner, UserMenu } from "./components/ui.js";

/**
 * Two workspaces, never mixed: "self" is what the person claims, "desk" is
 * what they decide on for other people. Approvers switch between them; everyone
 * else only ever sees "self".
 */
type Workspace = "self" | "desk";

type View =
  | { name: "new"; editing?: { draft: RequestDraft; requestId: string; correctShare?: { requestId: string; name: string }; correctionFrom?: string } }
  | { name: "detail"; requestId: string; ack?: boolean }
  // `name` is a plain string on the catch-all, so the group has to live there
  // too — TypeScript cannot discriminate a union on a non-literal.
  | { name: string; group?: StatusGroup };

interface NavItem {
  key: string;
  label: string;
  /** Shorter label for the mobile tab bar. */
  short: string;
  icon: typeof LayoutDashboard;
  badge?: number;
}

/** The screen saved in this tab's current history entry (it survives a page refresh), if any. */
const SCREEN_KEY = "screen:last";
type SavedScreen = { tada?: boolean; view?: View; workspace?: Workspace; index?: number };
/** Also kept in sessionStorage: the 10MS sign-in library clears the history entry while it restores a session. */
function saveScreen(st: SavedScreen) {
  try { sessionStorage.setItem(SCREEN_KEY, JSON.stringify(st)); } catch { /* storage off */ }
}
function storedScreen(): SavedScreen | null {
  try { return JSON.parse(sessionStorage.getItem(SCREEN_KEY) || "null"); } catch { return null; }
}
function reloadedScreen(): { view: View; workspace: Workspace; index: number } | null {
  const fromHistory = window.history.state as SavedScreen | null;
  const st = fromHistory?.tada && fromHistory.view ? fromHistory : storedScreen();
  if (!st?.tada || !st.view) return null;
  // An email link (?request=, ?view=) decides the screen itself.
  const q = new URLSearchParams(window.location.search);
  if (q.get("request") || q.get("view")) return null;
  return { view: st.view, workspace: st.workspace === "desk" ? "desk" : "self", index: st.index ?? 0 };
}

export default function App() {
  const { user: tenmsUser, loading: authLoading, auth, refresh: refreshSession } = useTenMSAuth();
  const [user, setUser] = useState<SessionUser | null>(null);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [booting, setBooting] = useState(true);
  // A refresh keeps the browser's history entry, so the screen shown before it (tab, claim, filters)
  // is read back from there instead of always starting on the dashboard.
  const [workspace, setWorkspace] = useState<Workspace>(() => reloadedScreen()?.workspace ?? "self");
  const [view, setView] = useState<View>(() => reloadedScreen()?.view ?? { name: "dashboard" });
  // Where a claim was opened from, so Back returns there instead of always going home.
  const [backTo, setBackTo] = useState<View | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [inbox, setInbox] = useState(0);
  const [signInError, setSignInError] = useState("");

  // A link from a notification email arrives as /?request=TA-PER-DIEM-16-11-2026-45. It is read once,
  // here, before sign-in, so it survives the sign-in step and still opens that claim after.
  const pendingRequest = useRef(new URLSearchParams(window.location.search).get("request") || "");
  const pendingView = useRef(new URLSearchParams(window.location.search).get("view") || "");
  // ...&ack=received comes from the payment email's "Yes, I received it" button.
  const pendingAck = useRef(new URLSearchParams(window.location.search).get("ack") === "received");

  const bootstrap = useCallback(async (signedIn: SessionUser) => {
    setUser(signedIn);
    const [p, r] = await Promise.all([api.policy(), api.requests("mine").catch(() => null)]);
    setPolicy(p);
    if (r) setInbox(r.inbox);
  }, []);

  useEffect(() => {
    // /?view=admin — from the "unlock request" email — opens the page where HR and admin decide it.
    if (user && policy && pendingView.current === "admin") {
      pendingView.current = "";
      if (user.roles.some((r) => ["admin", "hr"].includes(r))) {
        setWorkspace("desk");
        setView({ name: "admin" });
      }
      const url = new URL(window.location.href);
      url.searchParams.delete("view");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (user && policy && pendingView.current === "desk-vehicles") {
      pendingView.current = "";
      if (user.roles.some((r) => ["admin", "hr"].includes(r))) {
        setWorkspace("desk");
        setView({ name: "desk-vehicles" });
      }
      const url = new URL(window.location.href);
      url.searchParams.delete("view");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (!user || !policy || !pendingRequest.current) return;
    const requestId = pendingRequest.current;
    pendingRequest.current = "";
    const approver = user.roles.some((r) => ["admin", "hr", "finance"].includes(r)) || !!user.managesOthers;
    setWorkspace(approver ? "desk" : "self");
    // Confirming a payment is the employee's own job, so that link opens it on their side.
    const ack = pendingAck.current;
    pendingAck.current = false;
    if (ack) setWorkspace("self");
    setView({ name: "detail", requestId, ack });
    // Drop the parameters so a refresh or a copied address does not reopen it or confirm again.
    const url = new URL(window.location.href);
    url.searchParams.delete("request");
    url.searchParams.delete("ack");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, [user, policy]);

  /**
   * This app's own token rejected mid-session. It is first re-issued from the
   * 10MS session the SDK still holds (inside HQ the sign-in popup cannot work,
   * so that is the only way back); only if that fails does the sign-in screen
   * show. It must never navigate or reload: a reload would re-exchange the
   * same provider session, fail the same way and reload again — which is what
   * made the page flicker when embedded in another site.
   */
  const signedIn = useRef(false);
  signedIn.current = !!user;
  useEffect(() => {
    setUnauthorizedHandler(() => {
      // Start-up handles a rejected token itself, below.
      if (!signedIn.current) return;
      void (async () => {
        try {
          const accessToken = await auth.getAccessToken();
          if (accessToken) {
            const { token, user: u } = await api.tenmsLogin(accessToken);
            setToken(token);
            await bootstrap(u);
            return;
          }
        } catch {
          /* falls through to the sign-in screen */
        }
        setUser(null);
        setPolicy(null);
        setView({ name: "dashboard" });
        setWorkspace("self");
        setSignInError("Your session has expired.");
      })();
    });
  }, [auth, bootstrap]);

  /**
   * Restores a session on load. An app token is used directly; otherwise, if
   * the SDK already has a 10 Minute School session (a returning visit, or a
   * cross-app handoff the provider just processed), it is silently exchanged
   * for one. Waits for the provider's own check to settle first so a handoff
   * in flight is not mistaken for "signed out".
   */
  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    (async () => {
      try {
        if (getToken()) {
          try {
            const { user: u, token: refreshed } = await api.me();
            // The server re-reads the person's 10MS permissions on every page load and hands back
            // a token carrying them, so a granted or removed permission lands without a new sign-in.
            if (refreshed) setToken(refreshed);
            if (!cancelled) await bootstrap(u);
            return;
          } catch (err) {
            // A stale app token is no reason to sign out when HQ has just handed over a fresh
            // 10MS session: fall through and exchange that instead.
            if ((err as { code?: string }).code !== "APP_SESSION") throw err;
          }
        }
        if (tenmsUser) {
          const accessToken = await auth.getAccessToken();
          if (accessToken) {
            const { token, user: u } = await api.tenmsLogin(accessToken);
            if (cancelled) return;
            setToken(token);
            await bootstrap(u);
            return;
          }
        }
      } catch (err) {
        clearToken();
        if (cancelled) return;
        // Say why. Silently falling back to a bare sign-in screen is how
        // "you are not in the Employees sheet" became invisible.
        setSignInError((err as Error).message);
        // A provider session that this app cannot exchange is worse than none:
        // it is retried on every load and never improves. Drop it so the next
        // attempt starts clean.
        if ((err as { status?: number }).status === 401) {
          await auth.logout().catch(() => {});
          refreshSession();
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();

    return () => { cancelled = true; };
  }, [authLoading, tenmsUser, auth, bootstrap, refreshSession]);

  // (Hooks: kept above the early returns below, so they run on every render.)
  // Every screen change is a step in the browser's history, so the browser's or phone's Back (and
  // the ← on a claim) returns to exactly the screen before — the same tab, with its filters.
  const restoringHistory = useRef(false);
  const historyIndex = useRef(reloadedScreen()?.index ?? 0);
  useEffect(() => {
    if (!user) return;
    // A payment-confirmation link's "ack" is acted on once, never replayed from history.
    const shown = view.name === "detail" ? { name: "detail", requestId: (view as { requestId: string }).requestId } : view;
    if (restoringHistory.current) {
      restoringHistory.current = false;
      saveScreen({ tada: true, view: shown as View, workspace, index: historyIndex.current });
      return;
    }
    const current = window.history.state as { tada?: boolean; view?: unknown; workspace?: string; index?: number } | null;
    if (!current?.tada) {
      // Nothing of this app's behind this entry any more, so Back on a claim must not step out of it.
      historyIndex.current = 0;
      window.history.replaceState({ tada: true, view: shown, workspace, index: historyIndex.current }, "");
      saveScreen({ tada: true, view: shown as View, workspace, index: historyIndex.current });
      return;
    }
    if (JSON.stringify(current.view) === JSON.stringify(shown) && current.workspace === workspace) {
      saveScreen({ tada: true, view: shown as View, workspace, index: current.index ?? 0 });
      return;
    }
    historyIndex.current = (current.index ?? historyIndex.current) + 1;
    window.history.pushState({ tada: true, view: shown, workspace, index: historyIndex.current }, "");
    saveScreen({ tada: true, view: shown as View, workspace, index: historyIndex.current });
  }, [view, workspace, user]);
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const st = e.state as { tada?: boolean; view?: View; workspace?: Workspace; index?: number } | null;
      if (!st?.tada || !st.view) return;
      restoringHistory.current = true;
      historyIndex.current = st.index ?? 0;
      if (st.workspace) setWorkspace(st.workspace);
      setView(st.view);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (booting || authLoading) return <Spinner label="Starting up…" />;
  if (!user) {
    return (
      <Login
        notice={signInError}
        onSignedIn={(u) => {
          setSignInError("");
          setBooting(true);
          bootstrap(u).finally(() => setBooting(false));
        }}
      />
    );
  }
  if (!policy) return <Spinner label="Loading policy…" />;

  // "Do you approve anything?" — a role from the sheet, or reports of your own.
  const isFinance = user.roles.includes("finance");
  const isAdmin = user.roles.some((r) => ["admin", "hr"].includes(r));
  const isApprover = isAdmin || isFinance || !!user.managesOthers;

  const selfNav: NavItem[] = [
    { key: "new", label: "New Request", short: "New", icon: Plus },
    { key: "dashboard", label: "Dashboard", short: "Home", icon: LayoutDashboard },
    { key: "my-requests", label: "My Requests", short: "Claims", icon: FileText },
    { key: "my-payments", label: "My Payments", short: "Paid", icon: Wallet },
    { key: "my-vehicle", label: "Register your Vehicle", short: "Vehicle", icon: Car },
    { key: "policy-book", label: "Policy Book", short: "Policy", icon: BookOpen },
  ];

  const deskNav: NavItem[] = ([
    { key: "desk-reports", label: "Dashboard", short: "Home", icon: LayoutDashboard, show: isAdmin || isFinance },
    { key: "desk-all", label: "All Claims", short: "All", icon: ListChecks, show: true },
    { key: "desk-pending", label: "Pending Approvals", short: "Pending", icon: Inbox, show: true, badge: inbox },
    { key: "desk-vehicles", label: "Vehicle Registrations", short: "Vehicles", icon: Car, show: isAdmin },
    { key: "desk-payments", label: "Payments", short: "Pay", icon: Banknote, show: isFinance || isAdmin },
    // Policy configuration is admin-only; HR keeps the unlock and block tools that live on the same page.
    { key: "admin", label: user.roles.includes("admin") ? "Configuration" : "Unlocks & Blocks", short: user.roles.includes("admin") ? "Config" : "Unlocks", icon: Settings, show: isAdmin },
  ] as (NavItem & { show: boolean })[]).filter((n) => n.show).map(({ show: _show, ...n }) => n);

  const nav = workspace === "self" ? selfNav : deskNav;
  // The phone tab bar only has room for a few — the rest stay in the drawer.
  const mobileNav = nav.slice(0, 4);

  // A dashboard card arrives as "my-requests:returned" — the list it opens is
  // the same one the sidebar opens, just narrowed to that card.
  const go = (name: string) => {
    const [view, group] = name.split(":");
    setView(group ? { name: view, group: group as StatusGroup } : { name: view });
    setMenuOpen(false);
  };
  const refresh = () => setRefreshKey((k) => k + 1);
  // Opening a claim from one that is already open keeps the original place to go back to.
  const openDetail = (requestId: string) => {
    if (view.name !== "detail") setBackTo(view);
    setView({ name: "detail", requestId });
  };

  async function signOut() {
    clearSticky();
    clearToken();
    try {
      await auth.logout();
    } finally {
      // The provider does not observe storage on its own.
      refreshSession();
      // Re-render into the signed-out state rather than navigating: embedded in
      // another site, navigating only reloads the frame, and the handoff token
      // in the URL would sign the person straight back in.
      setUser(null);
      setPolicy(null);
      setWorkspace("self");
      setView({ name: "dashboard" });
      setSignInError("");
      // The next person to sign in on this tab starts on the dashboard, not on this person's screen.
      window.history.replaceState(null, "");
      try { sessionStorage.removeItem(SCREEN_KEY); } catch { /* storage off */ }
    }
  }

  // Landing on the desk means landing on its first screen, whatever that is for
  // this person — a line manager has no Dashboard.
  const deskHome = deskNav[0]?.key || "desk-all";

  const switchWorkspace = (next: Workspace) => {
    setWorkspace(next);
    setView({ name: next === "self" ? "dashboard" : deskHome });
    setMenuOpen(false);
  };

  const WorkspaceSwitch = ({ compact = false }: { compact?: boolean }) => (
    <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
      <button
        onClick={() => switchWorkspace("self")}
        className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition ${
          workspace === "self" ? "bg-white text-brand-700 shadow-sm" : "text-slate-500"
        }`}
      >
        <User size={13} /> {compact ? "Mine" : "My Claims"}
      </button>
      <button
        onClick={() => switchWorkspace("desk")}
        className={`relative flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition ${
          workspace === "desk" ? "bg-white text-brand-700 shadow-sm" : "text-slate-500"
        }`}
      >
        <ShieldCheck size={13} /> Approvals
        {inbox > 0 && workspace !== "desk" && (
          <span className="absolute -right-0.5 -top-0.5 flex size-4 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white">
            {inbox}
          </span>
        )}
      </button>
    </div>
  );

  return (
    <div className="flex min-h-full flex-col">
      {/* Navbar — full width, its own row above the sidebar rather than sharing a border with it */}
      <header className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-3 border-b border-slate-200 bg-white/95 px-3 backdrop-blur sm:px-4 lg:px-8">
        <button
          className="-ml-1 shrink-0 rounded-lg p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 lg:hidden"
          onClick={() => setMenuOpen(true)}
          aria-label="Open menu"
        >
          <Menu size={20} />
        </button>

        <div className="flex shrink-0 items-center gap-2.5">
          <img
            src="/logo.png"
            alt="10 Minute School"
            width={32}
            height={32}
            className="size-8 shrink-0 rounded-lg object-contain"
          />
          <span className="hidden text-sm font-semibold tracking-tight text-slate-800 sm:inline">
            TA &amp; Per-Diem
          </span>
        </div>

        <div aria-hidden className="hidden h-5 w-px shrink-0 bg-slate-200 sm:block" />

        <div className="min-w-0 flex-1">
          <span className="hidden truncate text-sm font-semibold tracking-tight text-slate-500 sm:inline">
            {nav.find((n) => n.key === view.name)?.label ?? (workspace === "self" ? "My Claims" : "Approval Desk")}
          </span>
        </div>

        {/* Inside HQ (?source=hq) the host shows who is signed in, so the account menu is hidden;
            the band and gender appear beside the greeting on the dashboard instead. */}
        {!HOST_OWNS_SESSION && (
        <UserMenu
          name={tenmsUser?.name || user.name}
          email={user.email}
          subtitle={[user.band ? `Band ${user.band}` : "", user.gender, user.businessUnit].filter(Boolean).join(" · ") || undefined}
          details={[user.designation, user.workplace, user.department].filter(Boolean) as string[]}
          picture={user.picture}
          onSignOut={() => void signOut()}
        />
        )}
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Sidebar — a drawer on phones, always-on from lg up */}
        <aside
          className={`fixed inset-x-0 top-14 bottom-0 left-0 z-50 flex w-72 max-w-[85vw] shrink-0 flex-col border-r border-slate-200 bg-white transition-transform duration-200 lg:sticky lg:top-14 lg:self-start lg:inset-auto lg:h-[calc(100dvh-3.5rem)] lg:w-64 lg:max-w-none lg:translate-x-0 ${
            menuOpen ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          {isApprover && (
          <div className="border-b border-slate-200 p-3">
            <p className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Workspace</p>
            <WorkspaceSwitch />
          </div>
        )}

        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3">
          {nav.map(({ key, label, icon: Icon, badge }) => (
            <button
              key={key}
              onClick={() => go(key)}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${
                key === "new"
                  ? "mb-2 bg-slate-900 text-white shadow-sm hover:bg-slate-800"
                  : view.name === key ? "bg-brand-50 text-brand-700" : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              <Icon size={16} />
              <span className="flex-1 text-left">{label}</span>
              {badge ? (
                <span className="whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-700">{badge}</span>
              ) : null}
            </button>
          ))}
        </nav>
      </aside>

      {menuOpen && (
        <div
          className="fixed inset-x-0 top-14 bottom-0 z-40 bg-slate-900/40 lg:hidden"
          onClick={() => setMenuOpen(false)}
        />
      )}

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Workspace switch is worth a permanent slot on phones */}
        {isApprover && (
          <div className="border-b border-slate-200 bg-white px-3 py-2 lg:hidden">
            <WorkspaceSwitch compact />
          </div>
        )}

        <main className="mx-auto w-full max-w-6xl flex-1 p-3 pb-24 sm:p-4 lg:p-8 lg:pb-8">
          {/* ── My Claims workspace ── */}
          {view.name === "dashboard" && (
            <Dashboard
              user={user}
              paymentDate={upcomingPaymentDate(policy)}
              onOpen={openDetail}
              onGoto={go}
            />
          )}

          {view.name === "new" && (
            <NewRequest
              user={user}
              policy={policy}
              editing={(view as { editing?: { draft: RequestDraft; requestId: string; correctShare?: { requestId: string; name: string } } }).editing}
              onDone={(requestId) => { refresh(); setBackTo({ name: "my-requests" }); setView({ name: "detail", requestId }); }}
              onCancel={() => setView({ name: "dashboard" })}
            />
          )}

          {view.name === "my-requests" && (
            <RequestList
              scope="mine"
              showEmployee={false}
              refreshKey={refreshKey}
              group={(view as { group?: StatusGroup }).group}
              title="My Requests"
              subtitle="Every claim you have raised, with its live status."
              onOpen={openDetail}
              onClearGroup={() => setView({ name: "my-requests" })}
            />
          )}

          {view.name === "my-payments" && (
            <RequestList
              scope="mine_payments"
              showEmployee={false}
              refreshKey={refreshKey}
              title="My Payments"
              subtitle="Your claims that reached payment — processing, paid and completed."
              onOpen={openDetail}
            />
          )}

          {view.name === "my-vehicle" && <VehicleRegisterPage policy={policy} />}
          {view.name === "policy-book" && <PolicyBook />}

          {/* ── Approval Desk workspace ── */}
          {view.name === "desk-pending" && (
            <RequestList
              scope="pending"
              refreshKey={refreshKey}
              showFilters
              title="Pending Approvals"
              subtitle="Other people's requests waiting on your decision right now."
              onOpen={openDetail}
            />
          )}

          {view.name === "desk-vehicles" && <VehicleRegistrations policy={policy} canDelete={isAdmin} />}

          {view.name === "desk-payments" && (
            <>
            <NextPaymentDateCard
              policy={policy}
              onSaved={(date) => setPolicy((p) => (p ? { ...p, config: { ...p.config, [PAYMENT_DATE_KEY]: date } } : p))}
            />
            <RequestList
              scope="desk_payments"
              refreshKey={refreshKey}
              selectable
              quickFilters={[
                { key: "finance_review", label: "Pending approval", statuses: ["finance_review"] },
                { key: "payment_processing", label: "Pending payment", statuses: ["payment_processing"] },
                { key: "paid", label: "Paid", statuses: ["paid", "completed"] },
              ]}
              title="Payments"
              subtitle="Claims waiting on Finance — to approve, to pay, and already paid."
              onOpen={openDetail}
            />
            </>
          )}

          {view.name === "desk-reports" && (
            <Reports policy={policy} user={user} onOpen={openDetail} />
          )}

          {view.name === "desk-all" && (
            <RequestList
              // Admin / Finance / HR get the full register including their own
              // claims; a line manager still only sees their reports'.
              scope={isAdmin || isFinance ? "everything" : "desk"}
              showFilters
              refreshKey={refreshKey}
              title="All Claims"
              subtitle="Every claim you oversee, newest first. Filter by department, stage or person."
              onOpen={openDetail}
            />
          )}

          {view.name === "admin" && <AdminConfig canEditPolicy={user.roles.includes("admin")} />}

          {view.name === "detail" && (
            <RequestDetail
              requestId={(view as { requestId: string }).requestId}
              autoAck={!!(view as { ack?: boolean }).ack}
              user={user}
              policy={policy}
              onBack={() => {
                // Back to the screen this claim was opened from, filters and all.
                if (historyIndex.current > 0) window.history.back();
                else setView(backTo ?? { name: workspace === "self" ? "dashboard" : deskHome });
              }}
              onEdit={(draft, requestId, correctShare, correctionFrom) => {
                setWorkspace("self");
                setView({ name: "new", editing: { draft, requestId, correctShare, correctionFrom } });
              }}
              onChanged={() => {
                refresh();
                api.requests("mine").then((r) => setInbox(r.inbox)).catch(() => {});
              }}
            />
          )}
        </main>

        {/* Phone tab bar */}
        <nav className="fixed inset-x-0 bottom-0 z-30 grid auto-cols-fr grid-flow-col border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
          {mobileNav.map(({ key, short, icon: Icon, badge }) => (
            <button
              key={key}
              onClick={() => go(key)}
              className={`relative flex flex-col items-center gap-0.5 py-2.5 text-[11px] font-semibold transition ${
                view.name === key ? "text-brand-700" : "text-slate-500"
              }`}
            >
              <Icon size={18} />
              {short}
              {badge ? (
                <span className="absolute right-1/4 top-1.5 flex size-4 items-center justify-center rounded-full bg-amber-500 text-[9px] font-bold text-white">
                  {badge}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>
      </div>
    </div>
  );
}
