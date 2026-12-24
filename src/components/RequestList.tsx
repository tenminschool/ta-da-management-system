import { useEffect, useMemo, useState } from "react";
import { rememberScroll, restoreScroll, useSticky } from "../lib/sticky.js";
import { ChevronRight, Download, FileSpreadsheet, RotateCcw, UploadCloud, X } from "lucide-react";
import { api, type RequestListItem } from "../api.js";
import { STATUS_GROUPS, STATUS_LABEL, type StatusGroup } from "../../shared/types.js";
import { downloadCSV } from "../lib/csv.js";
import { Card, Empty, Money, Notice, ProgressBar, SearchInput, Spinner, StatusBadge } from "./ui.js";
import PaymentReconcileModal from "./PaymentReconcile.js";
import { shownRequestId } from "../lib/requestId";

/** The business-unit filter value for claims saved before units were recorded. */
const NO_UNIT = "__none";

/** Colours that tie a group claim's rows together, cycled per group on screen. */
const GROUP_TONES = [
  { bar: "border-l-sky-500", head: "bg-sky-50 text-sky-800", chip: "bg-sky-100 text-sky-800" },
  { bar: "border-l-violet-500", head: "bg-violet-50 text-violet-800", chip: "bg-violet-100 text-violet-800" },
  { bar: "border-l-amber-500", head: "bg-amber-50 text-amber-800", chip: "bg-amber-100 text-amber-800" },
  { bar: "border-l-emerald-500", head: "bg-emerald-50 text-emerald-800", chip: "bg-emerald-100 text-emerald-800" },
  { bar: "border-l-rose-500", head: "bg-rose-50 text-rose-800", chip: "bg-rose-100 text-rose-800" },
];
type Tone = (typeof GROUP_TONES)[number];

/** What the list draws: a group's header line, or one claim (tinted when it is part of a group). */
type Line =
  | { kind: "head"; groupId: string; owner: string; ownerId: string; size: number; shown: number; tone: Tone }
  | { kind: "row"; r: RequestListItem; tone?: Tone; owner?: boolean; last?: boolean };

/** Keeps the list's order, but pulls every claim of one group claim together, the filer's first. */
function arrange(rows: RequestListItem[]): Line[] {
  const byGroup = new Map<string, RequestListItem[]>();
  for (const r of rows) if (r.groupId) byGroup.set(r.groupId, [...(byGroup.get(r.groupId) || []), r]);
  const lines: Line[] = [];
  const done = new Set<string>();
  let n = 0;
  for (const r of rows) {
    if (!r.groupId) { lines.push({ kind: "row", r }); continue; }
    if (done.has(r.groupId)) continue;
    done.add(r.groupId);
    const tone = GROUP_TONES[n++ % GROUP_TONES.length];
    const members = [...byGroup.get(r.groupId)!].sort(
      (a, b) => Number(b.requestId === b.groupId) - Number(a.requestId === a.groupId),
    );
    lines.push({
      kind: "head", groupId: r.groupId, owner: r.groupOwnerName, ownerId: r.groupOwnerId,
      size: r.groupSize || members.length, shown: members.length, tone,
    });
    members.forEach((m, i) =>
      lines.push({ kind: "row", r: m, tone, owner: m.requestId === m.groupId, last: i === members.length - 1 }));
  }
  return lines;
}

function GroupHead({ line }: { line: Extract<Line, { kind: "head" }> }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <span className="font-bold uppercase tracking-wide">Group claim {shownRequestId(line.groupId)}</span>
      <span>· {line.size} {line.size === 1 ? "person" : "people"}</span>
      {line.shown < line.size && <span className="opacity-70">({line.shown} shown here)</span>}
      <span>· Filed by <span className="font-semibold">{line.owner || "—"}</span>{line.ownerId ? ` (${line.ownerId})` : ""}</span>
    </span>
  );
}

function RoleBadge({ owner, tone }: { owner?: boolean; tone: Tone }) {
  return owner ? (
    <span className={`ml-1.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${tone.chip}`}>FILED BY · OWNER</span>
  ) : (
    <span className="ml-1.5 rounded bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-500 ring-1 ring-slate-200">MEMBER</span>
  );
}

export default function RequestList({
  scope, title, subtitle, onOpen, refreshKey, showEmployee = true, showFilters = false,
  group, onClearGroup, quickFilters, selectable = false,
}: {
  scope: string;
  title: string;
  subtitle: string;
  onOpen: (id: string) => void;
  refreshKey?: number;
  /** Hidden on personal lists, where every row is the same person. */
  showEmployee?: boolean;
  /** The full filter bar — for the oversight register, not personal lists. */
  showFilters?: boolean;
  /** Opened from a dashboard card: show only that card's claims. */
  group?: StatusGroup;
  onClearGroup?: () => void;
  /** One-tap filters above the list, e.g. Finance's own queue. */
  quickFilters?: { key: string; label: string; statuses: string[] }[];
  /** Tick claims off and export them — Finance building a payment file. */
  selectable?: boolean;
}) {
  const [rows, setRows] = useState<RequestListItem[]>([]);
  const [loading, setLoading] = useState(true);
  // Filters stay as they were when a claim is opened from this list and Back is pressed.
  const listKey = `${scope}|${title}`;
  const [q, setQ] = useSticky(`${listKey}|q`, "");
  const [status, setStatus] = useSticky(`${listKey}|status`, "");
  const [department, setDepartment] = useSticky(`${listKey}|department`, "");
  /** A workplace group name, NO_UNIT for claims saved before units were recorded, or "" for all. */
  const [unit, setUnit] = useSticky(`${listKey}|unit`, "");
  const [travelScope, setTravelScope] = useSticky(`${listKey}|travel`, "");
  const [waiting, setWaiting] = useSticky(`${listKey}|waiting`, "");
  const [quick, setQuick] = useSticky(`${listKey}|quick`, "");
  /** "" for every claim, "single" for one-person claims, "group" for team-trip claims. */
  const [claimType, setClaimType] = useSticky(`${listKey}|claimType`, "");
  const open = (id: string) => { rememberScroll(listKey); onOpen(id); };
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ tone: "warn" | "error"; text: string } | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    setLoading(true);
    api.requests(scope)
      .then((r) => setRows(r.requests))
      .finally(() => { setLoading(false); restoreScroll(listKey); });
  }, [scope, refreshKey, reload]);

  // Filter options come from the data itself, so a new department in the sheet
  // shows up here without any code change.
  const departments = useMemo(
    () => [...new Set(rows.map((r) => r.department).filter(Boolean))].sort(),
    [rows],
  );
  const units = useMemo(
    () => [...new Set(rows.map((r) => r.businessUnit).filter(Boolean))].sort(),
    [rows],
  );
  const hasNoUnit = useMemo(() => rows.some((r) => !r.businessUnit), [rows]);
  const waitingOptions = useMemo(
    () => [...new Set(rows.map((r) => r.waitingOn).filter(Boolean))].sort(),
    [rows],
  );

  const groupStatuses = group ? (STATUS_GROUPS[group].statuses as readonly string[]) : null;
  const quickStatuses = quick ? quickFilters?.find((f) => f.key === quick)?.statuses ?? null : null;

  // Everything but the quick buttons: what those buttons count, so their numbers follow the
  // workplace group, search and other filters.
  const beforeType = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (groupStatuses && !groupStatuses.includes(r.status)) return false;
      if (status && r.status !== status) return false;
      if (department && r.department !== department) return false;
      if (unit && (unit === NO_UNIT ? !!r.businessUnit : r.businessUnit !== unit)) return false;
      if (travelScope && r.scope !== travelScope) return false;
      if (waiting && r.waitingOn !== waiting) return false;
      if (!needle) return true;
      return [r.requestId, r.employeeName, r.employeeId, r.email, r.city, r.destination, r.purpose, r.department, r.groupId, r.groupOwnerName]
        .some((v) => String(v || "").toLowerCase().includes(needle));
    });
  }, [rows, q, status, department, unit, travelScope, waiting, groupStatuses]);
  const beforeQuick = useMemo(
    () => (claimType ? beforeType.filter((r) => (claimType === "group") === !!r.groupId) : beforeType),
    [beforeType, claimType],
  );
  const filtered = useMemo(
    () => (quickStatuses ? beforeQuick.filter((r) => quickStatuses.includes(r.status)) : beforeQuick),
    [beforeQuick, quickStatuses],
  );

  const lines = useMemo(() => arrange(filtered), [filtered]);

  const activeFilters = [status, department, unit, travelScope, waiting, quick, claimType, q.trim()].filter(Boolean).length;
  const pickedRows = filtered.filter((r) => picked.has(r.requestId));
  const allPicked = !!filtered.length && pickedRows.length === filtered.length;
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const totalValue = filtered.reduce((s, r) => s + r.finalPayable, 0);

  /** The bKash bulk-disbursement file, built from whichever rows are ticked. */
  async function exportPaymentFile() {
    setExporting(true);
    setExportNotice(null);
    try {
      const { blob, filename, skipped, skippedTravellers } = await api.paymentExport(pickedRows.map((r) => r.requestId));
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      const notes: string[] = [];
      if (skipped.length) {
        notes.push(`${skipped.length} of ${pickedRows.length} claim(s) were left out of the file — no bKash number to pay: ${skipped.join(", ")}.`);
      }
      if (skippedTravellers.length) {
        notes.push(`${skippedTravellers.length} traveller(s) on a team claim have no bKash number, so their share was left out: ${skippedTravellers.join(", ")}.`);
      }
      if (notes.length) setExportNotice({ tone: "warn", text: notes.join(" ") });
    } catch (err) {
      setExportNotice({ tone: "error", text: (err as Error).message });
    } finally {
      setExporting(false);
    }
  }

  function reset() {
    setQuick("");
    setPicked(new Set());
    setExportNotice(null);
    setQ("");
    setStatus("");
    setDepartment("");
    setUnit("");
    setTravelScope("");
    setWaiting("");
    setClaimType("");
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      <div>
        <h1 className="text-lg font-bold text-slate-900 sm:text-xl">{title}</h1>
        <p className="mt-1 text-sm text-slate-500">{subtitle}</p>
      </div>

      <Card>
        <div className="mb-4 space-y-2">
          {group && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700">
              {STATUS_GROUPS[group].label} only
              {onClearGroup && (
                <button onClick={onClearGroup} className="rounded-full p-0.5 hover:bg-brand-100" aria-label="Show all claims">
                  <X size={12} />
                </button>
              )}
            </span>
          )}
          {/* One grid for the search and every filter, so each gets a sensible width on any screen. */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-4">
            <SearchInput
              className="min-w-0 sm:col-span-2"
              value={q}
              onChange={setQ}
              placeholder={showFilters ? "Name, employee ID, request ID, city or purpose" : "Search ID, city or purpose"}
            />
            <select className="field min-w-0" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
              <option value="">All statuses</option>
              {Object.entries(STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>

            {(showFilters || selectable) && (units.length > 0 || hasNoUnit) && (
              <select
                className="field min-w-0"
                value={unit}
                // What is ticked must stay what is on screen, so a new unit starts a fresh selection.
                onChange={(e) => { setUnit(e.target.value); setPicked(new Set()); }}
                aria-label="Workplace group"
              >
                <option value="">All workplace groups</option>
                {units.map((u) => (
                  <option key={u} value={u}>{u}</option>
                ))}
                {hasNoUnit && <option value={NO_UNIT}>Workplace group not recorded</option>}
              </select>
            )}

            {showFilters && (
              <>
                <select className="field min-w-0" value={department} onChange={(e) => setDepartment(e.target.value)} aria-label="Department">
                  <option value="">All departments</option>
                  {departments.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
                <select className="field min-w-0" value={waiting} onChange={(e) => setWaiting(e.target.value)} aria-label="Stage">
                  <option value="">Any stage</option>
                  {waitingOptions.map((w) => (
                    <option key={w} value={w}>Waiting on: {w}</option>
                  ))}
                </select>
                <select className="field min-w-0" value={travelScope} onChange={(e) => setTravelScope(e.target.value)} aria-label="Inside or outside city">
                  <option value="">Inside & outside</option>
                  <option value="inside">Inside city</option>
                  <option value="outside">Outside city</option>
                </select>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-500">Claim type</span>
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5">
              {([["", "All"], ["single", "Single claim"], ["group", "Group claim"]] as const).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => { setClaimType(k); setPicked(new Set()); }}
                  className={`flex h-8 items-center rounded-md px-3 text-xs font-semibold transition ${
                    claimType === k ? "bg-white text-slate-900 shadow-sm" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {label}
                  <span className="ml-1.5 tabular-nums opacity-60">
                    {k ? beforeType.filter((r) => (k === "group") === !!r.groupId).length : beforeType.length}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {quickFilters?.length && (
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
              {[{ key: "", label: "All" }, ...quickFilters].map((f) => (
                <button
                  key={f.key}
                  // Changing what is on screen clears the selection: exporting
                  // a row you can no longer see would be a nasty surprise.
                  onClick={() => { setQuick(f.key); setPicked(new Set()); }}
                  className={`flex h-9 shrink-0 items-center rounded-lg px-3 text-xs font-semibold transition ${
                    quick === f.key ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  {f.label}
                  <span className="ml-1.5 tabular-nums opacity-70">
                    {f.key
                      ? beforeQuick.filter((r) => quickFilters.find((x) => x.key === f.key)!.statuses.includes(r.status)).length
                      : beforeQuick.length}
                  </span>
                </button>
              ))}
            </div>
          ) || null}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
            <span>
              <span className="font-semibold text-slate-700">{filtered.length}</span> of {rows.length} claim(s)
            </span>
            <span>·</span>
            <span>
              Total payable <span className="font-semibold text-slate-700"><Money value={totalValue} /></span>
            </span>
            {activeFilters > 0 && (
              <button onClick={reset} className="ml-auto inline-flex items-center gap-1 font-semibold text-brand-600 hover:underline">
                <RotateCcw size={12} /> Clear filters
              </button>
            )}
          </div>
        </div>

        {selectable && !!filtered.length && (
          <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-slate-50 px-3 py-2.5">
            <label className="-my-1 flex min-h-11 cursor-pointer items-center gap-2 py-1 text-sm font-medium text-slate-700">
              <input
                type="checkbox"
                className="size-5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 sm:size-4"
                checked={allPicked}
                ref={(el) => { if (el) el.indeterminate = pickedRows.length > 0 && !allPicked; }}
                onChange={(e) => setPicked(e.target.checked ? new Set(filtered.map((r) => r.requestId)) : new Set())}
              />
              Select all
            </label>
            <span className="text-xs text-slate-500">
              {pickedRows.length ? `${pickedRows.length} selected · ` : ""}
              <Money value={pickedRows.reduce((sum, r) => sum + r.finalPayable, 0)} /> payable
            </span>
            <div className="ml-auto flex gap-2">
              <button
                className="btn-ghost !px-3 !py-1.5 text-xs"
                disabled={!pickedRows.length}
                onClick={() => downloadCSV(`claims-${new Date().toISOString().slice(0, 10)}.csv`, pickedRows)}
              >
                <Download size={14} /> Download CSV
              </button>
              <button
                className="btn-primary !px-3 !py-1.5 text-xs"
                disabled={!pickedRows.length || exporting}
                onClick={exportPaymentFile}
                title="The bKash bulk-disbursement workbook — Wallet No and Principal Amount filled in, everything else left as it is."
              >
                <FileSpreadsheet size={14} /> {exporting ? "Building…" : "Download payment file"}
              </button>
              <button
                className="btn-success !px-3 !py-1.5 text-xs"
                onClick={() => setReconciling(true)}
                title="Upload the bKash/eMoney settlement export from a payout run — matching claims are marked paid after you review them."
              >
                <UploadCloud size={14} /> Reconcile from file
              </button>
            </div>
          </div>
        )}

        {exportNotice && <Notice tone={exportNotice.tone} items={[exportNotice.text]} />}

        {loading ? (
          <Spinner />
        ) : !filtered.length ? (
          <Empty
            title={rows.length ? "Nothing matches these filters" : "Nothing here yet"}
            hint={rows.length ? "Try clearing a filter." : "Requests will appear as they are created."}
          />
        ) : (
          <>
            {/* Phones: one tappable card per claim — tables don't fit a phone. */}
            <ul className="space-y-2 md:hidden">
              {lines.map((line) => line.kind === "head" ? (
                <li key={`g-${line.groupId}`} className={`rounded-lg border-l-4 px-3 py-2 ${line.tone.bar} ${line.tone.head}`}>
                  <GroupHead line={line} />
                </li>
              ) : ((r) => (
                <li key={r.requestId} className={`flex items-start gap-2 ${line.tone ? `-mt-1 border-l-4 pl-2 ${line.tone.bar}` : ""}`}>
                  {selectable && (
                    <label className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
                      <input
                        type="checkbox"
                        className="size-5 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                        checked={picked.has(r.requestId)}
                        onChange={() => toggle(r.requestId)}
                        aria-label={`Select ${r.requestId}`}
                      />
                    </label>
                  )}
                  <button
                    onClick={() => open(r.requestId)}
                    className="w-full min-w-0 rounded-xl border border-slate-200 p-3 text-left transition active:bg-slate-50"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-mono text-xs font-semibold text-slate-700">{shownRequestId(r.requestId)}</span>
                        {r.isMine && <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-500">YOU</span>}
                        {line.tone && <RoleBadge owner={line.owner} tone={line.tone} />}
                        {showEmployee && (
                          <span className="mt-0.5 block truncate text-sm font-medium text-slate-800">
                            {r.employeeName} <span className="text-xs font-normal text-slate-400">{r.employeeId}</span>
                          </span>
                        )}
                        <span className="mt-0.5 block truncate text-xs text-slate-500">
                          {r.department} · {r.scope === "inside" ? "Inside" : "Outside"} · {r.city} · {r.fromDate}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <span className="text-sm font-bold text-slate-800">
                          <Money value={r.finalPayable} />
                        </span>
                        <ChevronRight size={16} className="text-slate-300" />
                      </div>
                    </div>
                    <div className="mt-2.5 flex items-center gap-3">
                      <StatusBadge status={r.status} />
                      <div className="min-w-0 flex-1">
                        <ProgressBar status={r.status} />
                      </div>
                    </div>
                    {r.waitingOn && (
                      <p className="mt-1.5 text-xs text-slate-500">Waiting on: <span className="font-medium text-slate-700">{r.waitingOn}</span></p>
                    )}
                  </button>
                </li>
              ))(line.r))}
            </ul>

            {/* Tablet and up: the full table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    {selectable && <th className="w-12 px-1 py-2.5" />}
                    <th className="px-3 py-2.5 font-semibold">Request</th>
                    {showEmployee && <th className="px-3 py-2.5 font-semibold">Employee</th>}
                    <th className="px-3 py-2.5 font-semibold">Travel</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    {showFilters && <th className="px-3 py-2.5 font-semibold">Waiting on</th>}
                    <th className="px-3 py-2.5 font-semibold">Progress</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Payable</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lines.map((line) => line.kind === "head" ? (
                    <tr key={`g-${line.groupId}`} className={line.tone.head}>
                      <td colSpan={99} className={`border-l-4 px-3 py-2 ${line.tone.bar}`}>
                        <GroupHead line={line} />
                      </td>
                    </tr>
                  ) : ((r) => (
                    <tr
                      key={r.requestId}
                      onClick={() => open(r.requestId)}
                      className={`cursor-pointer transition hover:bg-slate-50 ${line.tone ? `border-l-4 ${line.tone.bar}` : ""}`}
                    >
                      {selectable && (
                        <td className="px-1 py-1" onClick={(e) => e.stopPropagation()}>
                          <label className="flex size-10 cursor-pointer items-center justify-center">
                            <input
                              type="checkbox"
                              className="size-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                              checked={picked.has(r.requestId)}
                              onChange={() => toggle(r.requestId)}
                              aria-label={`Select ${r.requestId}`}
                            />
                          </label>
                        </td>
                      )}
                      <td className="px-3 py-3">
                        <span className="font-mono text-xs font-semibold text-slate-700">{shownRequestId(r.requestId)}</span>
                        {r.isMine && <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-500">YOU</span>}
                        {line.tone && <RoleBadge owner={line.owner} tone={line.tone} />}
                        <span className="mt-0.5 block text-xs text-slate-400">{r.fromDate}</span>
                      </td>
                      {showEmployee && (
                        <td className="px-3 py-3">
                          <span className="font-medium text-slate-800">{r.employeeName}</span>
                          <span className="mt-0.5 block text-xs text-slate-400">
                            {[r.employeeId, `Band ${r.band}`, r.department, r.businessUnit].filter(Boolean).join(" · ")}
                          </span>
                        </td>
                      )}
                      <td className="px-3 py-3 text-slate-600">
                        {r.scope === "inside" ? "Inside city" : "Outside city"}
                        <span className="mt-0.5 block text-xs text-slate-400">
                          {r.city}{r.destination ? ` · ${r.destination}` : ""}
                        </span>
                      </td>
                      <td className="px-3 py-3"><StatusBadge status={r.status} /></td>
                      {showFilters && (
                        <td className="px-3 py-3 text-slate-600">
                          {r.waitingOn || "—"}
                          {r.lastAction && (
                            <span className="mt-0.5 block text-xs text-slate-400">{r.lastAction}</span>
                          )}
                        </td>
                      )}
                      <td className="w-40 px-3 py-3"><ProgressBar status={r.status} /></td>
                      <td className="px-3 py-3 text-right font-semibold text-slate-800">
                        <Money value={r.finalPayable} />
                      </td>
                    </tr>
                  ))(line.r))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>

      {reconciling && (
        <PaymentReconcileModal
          onClose={() => setReconciling(false)}
          onDone={() => { setPicked(new Set()); setReload((n) => n + 1); }}
        />
      )}
    </div>
  );
}
