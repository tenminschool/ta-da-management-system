import { useEffect, useMemo, useRef, useState } from "react";
import { rememberScroll, restoreScroll, useSticky } from "../lib/sticky.js";
import { Coins, FileDown, FileSpreadsheet, FileText, Loader2, Scissors, Wallet } from "lucide-react";
import { api, type RequestListItem } from "../api.js";
import type { Policy, SessionUser } from "../../shared/types.js";
import { cfgStr } from "../../shared/policy.js";
import { Card, Empty, Money, Notice, SearchInput, Spinner } from "./ui.js";
import { downloadExcel, downloadPdf, type ReportInput } from "../lib/reportExport.js";

/**
 * What the money did, for Administration, HR and Finance.
 *
 * Everything is worked out from the claims already on the page, so a filter
 * changes the whole report at once and nothing has to be fetched again.
 */

/** Which date a claim is counted against — the three ways people ask. */
const BASIS = {
  submitted: { label: "Submitted", of: (r: RequestListItem) => (r.submittedAt || r.createdAt || "").slice(0, 10) },
  travel: { label: "Travel date", of: (r: RequestListItem) => r.toDate || r.fromDate || "" },
  paid: { label: "Payment date", of: (r: RequestListItem) => r.paymentDate || "" },
} as const;

type Basis = keyof typeof BASIS;

/** `travel_requirement` on the 10MS record, grouped into the three options HR uses (plus "not set"). */
const TRAVEL = {
  frequent: "Frequent Branch/Field Visits required based on job role",
  occasional: "Occasional Branch/Field Visits",
  none: "No Travel Required",
  unset: "Not set on the 10MS record",
} as const;
type Travel = keyof typeof TRAVEL;

function travelBucket(raw: string | undefined): Travel {
  const t = String(raw || "").toLowerCase();
  if (t.includes("frequent")) return "frequent";
  if (t.includes("occasional")) return "occasional";
  if (t.includes("no travel")) return "none";
  return "unset";
}

interface DirectoryRow { employeeId: string; email: string; name: string; department: string; travelRequirement: string }

const PAID_STATUSES = ["paid", "completed"];

export default function Reports({
  policy, user, onOpen,
}: {
  policy: Policy;
  user: SessionUser;
  onOpen: (id: string) => void;
}) {
  const [rows, setRows] = useState<RequestListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // Kept when a claim is opened from the dashboard and Back is pressed.
  const [basis, setBasis] = useSticky<Basis>("reports|basis", "submitted");
  const [from, setFrom] = useSticky("reports|from", "");
  const [to, setTo] = useSticky("reports|to", "");
  const [department, setDepartment] = useSticky("reports|department", "");
  /** A workplace group name, "__none" for claims saved before units were recorded, or "" for all. */
  const [unit, setUnit] = useSticky("reports|unit", "");
  const [member, setMember] = useSticky("reports|member", ""); // employeeId
  const [memberQuery, setMemberQuery] = useState("");
  const [travel, setTravel] = useSticky<"" | Travel>("reports|travel", "");
  const [directory, setDirectory] = useState<DirectoryRow[] | null>(null);
  const [directoryError, setDirectoryError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const currency = cfgStr(policy, "CURRENCY", "BDT");

  // A department someone no longer belongs to (or clearing the department
  // entirely) should not leave a stale, invisible member filter in effect.
  // Not on the first render, though: that would clear a member kept from before opening a claim.
  const filtersSeen = useRef(false);
  useEffect(() => {
    if (!filtersSeen.current) { filtersSeen.current = true; return; }
    setMember("");
    setMemberQuery("");
  }, [department, travel]); // eslint-disable-line react-hooks/exhaustive-deps

  // Everyone's travel requirement, from the 10MS directory. Read once; the claims already on the
  // page do not carry it, so this is what lets the filter group people by it.
  useEffect(() => {
    api.travelRequirements()
      .then((r) => setDirectory(r.people))
      .catch((err) => setDirectoryError((err as Error).message));
  }, []);
  const travelOf = useMemo(() => {
    const byId = new Map<string, Travel>();
    const byEmail = new Map<string, Travel>();
    (directory || []).forEach((p) => {
      const b = travelBucket(p.travelRequirement);
      if (p.employeeId) byId.set(p.employeeId, b);
      if (p.email) byEmail.set(p.email, b);
    });
    return (r: RequestListItem): Travel => byId.get(r.employeeId) ?? byEmail.get((r.email || "").toLowerCase()) ?? "unset";
  }, [directory]);
  const directoryHasTravel = (directory || []).some((p) => travelBucket(p.travelRequirement) !== "unset");

  useEffect(() => {
    api.requests("everything")
      .then((r) => setRows(r.requests))
      .catch((err) => setError((err as Error).message))
      .finally(() => { setLoading(false); restoreScroll("reports"); });
  }, []);

  const departments = useMemo(
    () => [...new Set(rows.map((r) => r.department).filter(Boolean))].sort(),
    [rows],
  );

  const units = useMemo(
    () => [...new Set(rows.map((r) => r.businessUnit).filter(Boolean))].sort(),
    [rows],
  );
  const hasNoUnit = useMemo(() => rows.some((r) => !r.businessUnit), [rows]);

  // Everything the date range and department narrow it to — kept separate
  // from the member filter so the member picker and the top-5 ranking can
  // still see the whole department, not just whoever is currently selected.
  const departmentClaims = useMemo(() => {
    const on = BASIS[basis].of;
    return rows.filter((r) => {
      if (department && r.department !== department) return false;
      if (unit && (unit === "__none" ? !!r.businessUnit : r.businessUnit !== unit)) return false;
      if (travel && travelOf(r) !== travel) return false;
      const date = on(r);
      // A claim with no date on the chosen basis has not reached that stage —
      // an unpaid claim has no payment date — so a date filter excludes it.
      if ((from || to) && !date) return false;
      if (from && date < from) return false;
      if (to && date > to) return false;
      return true;
    });
  }, [rows, basis, from, to, department, unit, travel, travelOf]);

  const claims = useMemo(
    () => (member ? departmentClaims.filter((r) => r.employeeId === member) : departmentClaims),
    [departmentClaims, member],
  );

  // Who to offer in the member search — only people who actually appear in
  // this department for the period selected, not the whole company roster.
  const departmentMembers = useMemo(() => {
    if (!department) return [];
    const byId = new Map<string, string>();
    departmentClaims.forEach((r) => { if (!byId.has(r.employeeId)) byId.set(r.employeeId, r.employeeName); });
    return [...byId.entries()]
      .map(([employeeId, name]) => ({ employeeId, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [departmentClaims, department]);
  const memberMatches = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return [];
    return departmentMembers.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 8);
  }, [departmentMembers, memberQuery]);
  const selectedMember = departmentMembers.find((m) => m.employeeId === member);

  const totals = useMemo(() => {
    const claimed = claims.reduce((s, r) => s + r.totalClaim, 0);
    const disbursed = claims
      .filter((r) => PAID_STATUSES.includes(r.status))
      .reduce((s, r) => s + (r.paidAmount || r.finalPayable), 0);
    // What approvers took off: only claims where someone set a different figure.
    const adjusted = claims
      .filter((r) => r.approvedAmount > 0)
      .reduce((s, r) => s + (r.totalClaim - r.approvedAmount), 0);
    return { count: claims.length, claimed, disbursed, adjusted };
  }, [claims]);

  const topTeams = useMemo(() => {
    const by = new Map<string, { claimed: number; count: number }>();
    for (const r of claims) {
      const key = r.department || "Unassigned";
      const t = by.get(key) || { claimed: 0, count: 0 };
      t.claimed += r.totalClaim;
      t.count += 1;
      by.set(key, t);
    }
    return [...by.entries()]
      .map(([name, t]) => ({ employeeId: undefined as string | undefined, name, ...t }))
      .sort((a, b) => b.claimed - a.claimed)
      .slice(0, 5);
  }, [claims]);

  // Ranked from the whole department, not whichever member is currently
  // selected — picking someone from the list below should not change the
  // list itself out from under you.
  const topMembers = useMemo(() => {
    const by = new Map<string, { employeeId: string; claimed: number; count: number }>();
    for (const r of departmentClaims) {
      const t = by.get(r.employeeId) || { employeeId: r.employeeId, claimed: 0, count: 0 };
      t.claimed += r.totalClaim;
      t.count += 1;
      by.set(r.employeeId, t);
    }
    return [...by.entries()]
      .map(([employeeId, t]) => ({ name: departmentClaims.find((r) => r.employeeId === employeeId)?.employeeName || employeeId, ...t }))
      .sort((a, b) => b.claimed - a.claimed)
      .slice(0, 5);
  }, [departmentClaims]);

  // With a travel requirement chosen: every person who has it (not only the five biggest claimers),
  // with how many claims they have made, so the ones who never claim are visible too.
  const travelPeople = (() => {
    if (!travel) return [];
    const byId = new Map<string, { employeeId: string; name: string; department: string; count: number; claimed: number }>();
    (directory || []).forEach((p) => {
      if (travelBucket(p.travelRequirement) !== travel) return;
      if (department && p.department !== department) return;
      if (p.employeeId) byId.set(p.employeeId, { employeeId: p.employeeId, name: p.name || p.employeeId, department: p.department, count: 0, claimed: 0 });
    });
    for (const r of departmentClaims) {
      const e = byId.get(r.employeeId) ?? { employeeId: r.employeeId, name: r.employeeName, department: r.department, count: 0, claimed: 0 };
      e.count += 1;
      e.claimed += r.totalClaim;
      byId.set(r.employeeId, e);
    }
    return [...byId.values()].sort((a, b) => b.claimed - a.claimed || a.name.localeCompare(b.name));
  })();
  const travelBiggest = travelPeople[0]?.claimed || 0;

  if (loading) return <Spinner />;
  if (error) return <Notice tone="error" items={[error]} />;

  const period = from || to ? `${from || "the beginning"} to ${to || "today"}` : "all time";
  const ranking = department ? topMembers : topTeams;

  // What the downloaded PDF and CSV are built from: the claims left after every filter above.
  const reportInput: ReportInput = {
    claims,
    currency,
    generatedBy: `${user.name} (${user.employeeId})`,
    filters: [
      ["Claims counted by", BASIS[basis].label],
      ["Period", period],
      ["Workplace group", unit === "__none" ? "Not recorded" : unit || "All workplace groups"],
      ["Department", department || "All departments"],
      ["Travel requirement", travel ? TRAVEL[travel] : "All"],
      ...(selectedMember ? [["Member", selectedMember.name] as [string, string]] : []),
    ],
    dateLabel: BASIS[basis].label,
    dateOf: BASIS[basis].of,
  };
  async function exportAs(kind: "pdf" | "excel") {
    setExporting(true);
    setExportError("");
    try {
      if (kind === "excel") await downloadExcel(reportInput);
      else await downloadPdf(reportInput);
    } catch (err) {
      setExportError((err as Error).message || "The report could not be created.");
    } finally {
      setExporting(false);
    }
  }
  const biggest = ranking[0]?.claimed || 0;

  const cards = [
    { label: "Total requests", value: String(totals.count), icon: FileText, tone: "text-slate-600 bg-slate-100" },
    { label: "Total claimed", money: totals.claimed, icon: Coins, tone: "text-brand-600 bg-brand-50" },
    { label: "Total disbursed", money: totals.disbursed, icon: Wallet, tone: "text-emerald-600 bg-emerald-50" },
    { label: "Total adjusted", money: totals.adjusted, icon: Scissors, tone: "text-amber-600 bg-amber-50" },
  ];

  return (
    <div className="space-y-5 print:space-y-4">
      {/* Title, filters and the four cards stay in place on desktop while the
          rankings and the claims table scroll underneath. */}
      <div className="z-20 space-y-3 bg-[var(--main-gray)] lg:sticky lg:top-14 lg:-mx-8 lg:px-8 lg:pb-3 lg:pt-1 print:static print:space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-base font-bold text-slate-900 sm:text-lg">Dashboard</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            {user.name} <span className="text-slate-300">·</span> {user.employeeId} <span className="text-slate-300">·</span> Band {user.band} <span className="text-slate-300">·</span> {user.gender}
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            {BASIS[basis].label.toLowerCase()} · {period}
            {unit ? ` · ${unit === "__none" ? "workplace group not recorded" : unit}` : ""}
            {department ? ` · ${department}` : " · all departments"}
            {travel ? ` · ${TRAVEL[travel]}` : ""}
          </p>
        </div>
        {/* A real report file, built from the filtered claims — not a print of this page. */}
        <div className="flex gap-2 print:hidden">
          <button className="btn-ghost !px-3 !py-1.5 text-xs" onClick={() => void exportAs("excel")} disabled={exporting}>
            <FileSpreadsheet size={14} /> Download Excel
          </button>
          <button className="btn-ghost !px-3 !py-1.5 text-xs" onClick={() => void exportAs("pdf")} disabled={exporting}>
            {exporting ? <Loader2 size={14} className="animate-spin" /> : <FileDown size={14} />} Download PDF
          </button>
        </div>
      </div>

      {/* One slim row: the filters sit above the figures on every scroll, so they stay small. */}
      <div className="card p-3 print:hidden [&_.field]:!h-8 [&_.field]:!py-0 [&_.field]:!text-xs [&_.label]:!mb-0.5 [&_.label]:!text-[11px]">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <label className="block">
            <span className="label">Count claims by</span>
            <select className="field" value={basis} onChange={(e) => setBasis(e.target.value as Basis)}>
              {Object.entries(BASIS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">From</span>
            <input type="date" className="field" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="block">
            <span className="label">To</span>
            <input type="date" className="field" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label className="block">
            <span className="label">Travel requirement</span>
            <select className="field" value={travel} onChange={(e) => setTravel(e.target.value as "" | Travel)}>
              <option value="">Everyone</option>
              {(Object.keys(TRAVEL) as Travel[]).map((k) => (
                <option key={k} value={k}>{TRAVEL[k]}</option>
              ))}
            </select>
          </label>
          {(units.length > 0 || hasNoUnit) && (
            <label className="block">
              <span className="label">Workplace group</span>
              <select className="field" value={unit} onChange={(e) => setUnit(e.target.value)}>
                <option value="">All workplace groups</option>
                {units.map((u) => (
                  <option key={u} value={u}>{u}</option>
                ))}
                {hasNoUnit && <option value="__none">Not recorded</option>}
              </select>
            </label>
          )}
          <label className="block">
            <span className="label">Department</span>
            <select className="field" value={department} onChange={(e) => setDepartment(e.target.value)}>
              <option value="">All departments</option>
              {departments.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
          </label>

          {/* Only worth offering once a department narrows the roster down —
              searching the whole company here would just duplicate the
              employee search everyone already uses to raise a claim. */}
          {department && (
            <label className="relative block">
              <span className="label">Member</span>
              {selectedMember ? (
                <div className="field flex items-center justify-between gap-2">
                  <span className="truncate text-slate-800">{selectedMember.name}</span>
                  <button
                    type="button"
                    className="shrink-0 text-xs font-semibold text-brand-600 hover:underline"
                    onClick={() => setMember("")}
                  >
                    Clear
                  </button>
                </div>
              ) : (
                <SearchInput
                  value={memberQuery}
                  onChange={setMemberQuery}
                  placeholder="Search this department by name…"
                />
              )}
              {!selectedMember && memberQuery.trim() && (
                <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-lg">
                  {memberMatches.length ? memberMatches.map((m) => (
                    <li key={m.employeeId}>
                      <button
                        type="button"
                        onClick={() => { setMember(m.employeeId); setMemberQuery(""); }}
                        className="block w-full px-4 py-2.5 text-left text-sm font-medium text-slate-800 hover:bg-slate-50"
                      >
                        {m.name}
                      </button>
                    </li>
                  )) : (
                    <li className="px-4 py-2.5 text-sm text-slate-500">Nobody in {department} matches “{memberQuery.trim()}”.</li>
                  )}
                </ul>
              )}
            </label>
          )}
        </div>
        {directoryError && (
          <p className="mt-2 text-xs text-rose-600">The travel requirement could not be read from 10MS: {directoryError}</p>
        )}
        {directory && !directoryHasTravel && (
          <p className="mt-2 text-xs text-amber-700">The 10MS directory did not return a travel requirement for anyone, so this filter has nothing to group by yet.</p>
        )}
        {(from || to || department || unit || travel || basis !== "submitted") && (
          <button
            className="mt-2 text-xs font-semibold text-brand-600 hover:underline"
            onClick={() => { setFrom(""); setTo(""); setDepartment(""); setUnit(""); setTravel(""); setBasis("submitted"); }}
          >
            Clear filters
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
        {cards.map(({ label, value, money, icon: Icon, tone }) => (
          <div key={label} className="card flex items-center gap-3 px-3 py-2.5">
            <div className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${tone}`}>
              <Icon size={15} />
            </div>
            <div className="min-w-0">
              {/* The whole figure, never cut short: it wraps onto a second line on a narrow card. */}
              <p className="whitespace-normal break-words text-base font-bold tabular-nums leading-tight text-slate-900 [overflow-wrap:anywhere] sm:text-lg">
                {value ?? `${currency} ${Number(money ?? 0).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </p>
              <p className="text-[11px] font-medium text-slate-500">{label}</p>
            </div>
          </div>
        ))}
      </div>
      </div>

      {/* Once someone has drilled down to one member, the claims table below
          already is their claims — a ranking with them as the only row on
          it would say nothing new. */}
      {travel && (
        <Card
          title={`People — ${TRAVEL[travel]}`}
          subtitle={`${travelPeople.length} ${travelPeople.length === 1 ? "person" : "people"}, ${travelPeople.filter((p) => p.count > 0).length} with claims in this period. Pick a name to see that person's claims below.`}
          actions={member ? (
            <button className="btn-ghost !px-3 !py-1.5 text-xs" onClick={() => setMember("")}>Show everyone</button>
          ) : undefined}
        >
          {!travelPeople.length ? (
            <Empty title="Nobody here" hint="No one with this travel requirement matches the department or dates chosen." />
          ) : (
            <ol className="max-h-[28rem] space-y-2 overflow-y-auto pr-1">
              {travelPeople.map((p, i) => (
                <li key={p.employeeId}>
                  <button
                    type="button"
                    onClick={() => setMember(member === p.employeeId ? "" : p.employeeId)}
                    className={`block w-full rounded-lg px-2 py-1 text-left hover:bg-slate-50 ${member === p.employeeId ? "bg-brand-50 ring-1 ring-brand-200" : ""}`}
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-sm font-medium text-slate-800">
                        <span className="mr-2 inline-block w-5 text-xs font-bold tabular-nums text-slate-400">{i + 1}</span>
                        {p.name}
                        {p.department && <span className="ml-2 text-xs font-normal text-slate-400">{p.department}</span>}
                      </span>
                      <span className="shrink-0 text-sm font-semibold text-slate-900">
                        <Money value={p.claimed} currency={currency} />
                        <span className={`ml-2 text-xs font-normal ${p.count ? "text-slate-500" : "text-slate-300"}`}>{p.count} claim(s)</span>
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-100">
                      <div className="h-full rounded-full bg-chart-1" style={{ width: `${travelBiggest && p.claimed ? Math.max(2, (p.claimed / travelBiggest) * 100) : 0}%` }} />
                    </div>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}

      {!member && !travel && (
        <Card
          title={department ? "Top 5 members by claim value" : "Top 5 teams by claim value"}
          subtitle={department ? `Who in ${department} is claiming the most over this period.` : "Who is claiming the most over this period."}
        >
          {!ranking.length ? (
            <Empty title="Nothing in this period" hint="Widen the dates or clear the department filter." />
          ) : (
            <ol className="space-y-2">
              {ranking.map((t, i) => (
                <li key={t.employeeId || t.name}>
                  <button
                    type="button"
                    disabled={!department}
                    onClick={() => t.employeeId && setMember(t.employeeId)}
                    className={`block w-full text-left ${department ? "cursor-pointer rounded-lg -mx-1 px-1 py-0.5 hover:bg-slate-50" : ""}`}
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-sm font-medium text-slate-800">
                        <span className="mr-2 inline-block w-4 text-xs font-bold tabular-nums text-slate-400">{i + 1}</span>
                        {t.name}
                      </span>
                      <span className="shrink-0 text-sm font-semibold text-slate-900">
                        <Money value={t.claimed} currency={currency} />
                        <span className="ml-2 text-xs font-normal text-slate-400">{t.count} claim(s)</span>
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-chart-1"
                        style={{ width: `${biggest ? Math.max(2, (t.claimed / biggest) * 100) : 0}%` }}
                      />
                    </div>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}

      {exportError && <Notice tone="error" items={[exportError]} />}

      <Card title="Claims in this report" subtitle={`${claims.length} claim(s), newest first.`}>
        {!claims.length ? (
          <Empty title="Nothing matches these filters" hint="Widen the dates or clear the department." />
        ) : (
          <>
          {/* Phones: a card per claim. Eight columns cannot be read sideways on
              a 390px screen, and the figures are the point of this report. */}
          <ul className="space-y-2 md:hidden">
            {claims.map((r) => (
              <li key={r.requestId}>
                <button
                  onClick={() => { rememberScroll("reports"); onOpen(r.requestId); }}
                  className="w-full rounded-lg border border-slate-200 p-3 text-left transition active:bg-slate-50"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-mono text-xs font-semibold text-slate-700">{r.requestId}</span>
                      <span className="mt-0.5 block truncate text-sm font-medium text-slate-800">{r.employeeName}</span>
                      <span className="mt-0.5 block truncate text-xs text-slate-500">
                        {r.department} · {BASIS[basis].of(r) || "—"}
                      </span>
                    </div>
                    <span className="shrink-0 text-right">
                      <span className="block text-sm font-semibold text-slate-900">
                        <Money value={r.totalClaim} currency={currency} />
                      </span>
                      <span className="mt-0.5 block text-xs text-slate-400">{r.status.replace(/_/g, " ")}</span>
                    </span>
                  </div>
                  {(r.approvedAmount > 0 || PAID_STATUSES.includes(r.status)) && (
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-slate-100 pt-2 text-xs">
                      {r.approvedAmount > 0 && (
                        <span className="text-amber-700">
                          Approved <Money value={r.approvedAmount} currency={currency} />
                        </span>
                      )}
                      {PAID_STATUSES.includes(r.status) && (
                        <span className="text-emerald-700">
                          Paid <Money value={r.paidAmount || r.finalPayable} currency={currency} />
                        </span>
                      )}
                    </div>
                  )}
                </button>
              </li>
            ))}
          </ul>

          <div className="-mx-1 hidden max-h-[65vh] overflow-auto px-1 md:block print:block print:max-h-none print:overflow-visible">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 border-b border-slate-200 bg-white text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-2 py-2 font-semibold">Request</th>
                  <th className="px-2 py-2 font-semibold">Employee</th>
                  <th className="px-2 py-2 font-semibold">Department</th>
                  <th className="px-2 py-2 font-semibold">{BASIS[basis].label}</th>
                  <th className="px-2 py-2 font-semibold">Status</th>
                  <th className="px-2 py-2 text-right font-semibold">Claimed</th>
                  <th className="px-2 py-2 text-right font-semibold">Approved</th>
                  <th className="px-2 py-2 text-right font-semibold">Paid</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {claims.map((r) => (
                  <tr
                    key={r.requestId}
                    onClick={() => { rememberScroll("reports"); onOpen(r.requestId); }}
                    className="cursor-pointer transition hover:bg-slate-50 print:cursor-auto"
                  >
                    <td className="whitespace-nowrap px-2 py-2 font-mono text-xs text-slate-600">{r.requestId}</td>
                    <td className="px-2 py-2 text-slate-800">{r.employeeName}</td>
                    <td className="px-2 py-2 text-slate-500">{r.department}</td>
                    <td className="whitespace-nowrap px-2 py-2 text-slate-500">{BASIS[basis].of(r) || "—"}</td>
                    <td className="px-2 py-2 text-slate-500">{r.status.replace(/_/g, " ")}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-slate-800">
                      <Money value={r.totalClaim} currency={currency} />
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-amber-700">
                      {r.approvedAmount > 0 ? <Money value={r.approvedAmount} currency={currency} /> : "—"}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-emerald-700">
                      {PAID_STATUSES.includes(r.status)
                        ? <Money value={r.paidAmount || r.finalPayable} currency={currency} />
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </Card>

      <p className="hidden text-xs text-slate-400 print:block">
        Generated {new Date().toLocaleString()} by {user.name}.
      </p>
    </div>
  );
}
