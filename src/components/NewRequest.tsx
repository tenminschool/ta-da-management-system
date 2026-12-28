import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ArrowRight, Check, ChevronDown, FileText, FileUp, Loader2, Plus, Send, Trash2, Users, X,
} from "lucide-react";
import { api } from "../api.js";
import {
  addDays, bankPayoutAllowed, canonicalPlace, cfgNum, cfgStr, computeRequest, eligibleModes, emptyDraft, isWeekend, partyBand,
  impliedLegs, insidePerTravellerAmount, money, perDiemEndDate, personalVehicleRate, personalVehicleRateFor, rideShareVehicles, teamPayoutSplit, todayISO, type ModeOption,
} from "../../shared/policy.js";
import type { Leg, Policy, RequestDraft, RequestRecord, SessionUser, TeamMember, UnlockRequest, VehicleRegistration } from "../../shared/types.js";
import { Card, ChoiceGrid, Field, Modal, Money, MultiSelect, Notice, SearchInput, Spinner, Toggle } from "./ui.js";
import { documentName } from "../lib/files.js";
import { sendMails } from "../lib/mail.js";
import { VehicleRegisterForm } from "./VehicleRegister.js";
import { shownRequestId } from "../lib/requestId";

const STEPS = ["Travel Type", "Transportation", "Allowances", "Documents"];

/** A plain ISO date, read the way a person would say it — "22 Aug 2026". */
function fmtDate(date: string | undefined): string {
  if (!date) return "—";
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export default function NewRequest({
  user, policy, editing, onDone, onCancel,
}: {
  user: SessionUser;
  policy: Policy;
  /** correctionFrom: the claim was sent back for correction (the day its travel ended): the filing window does not apply. */
  editing?: { draft: RequestDraft; requestId: string; correctShare?: { requestId: string; name: string }; correctionFrom?: string } | null;
  onDone: (requestId: string) => void;
  onCancel: () => void;
}) {
  const [step, setStep] = useState(0);
  // Next/Back swaps in an entirely different set of fields; staying scrolled
  // to wherever the previous step left off — often the bottom, since that is
  // where the button just clicked lives — showed the new step's middle with
  // nothing above it to explain what was on screen.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [step]);
  const [draft, setDraft] = useState<RequestDraft>(() => {
    if (editing?.draft) return editing.draft;
    // Pre-fill the payout number from the Employees sheet so most people only
    // have to confirm it. Someone restricted from inside-city claims starts
    // on outside-city instead, rather than opening straight onto a tile
    // they're not allowed to pick.
    const start = emptyDraft(user.insideCityBlocked ? "outside" : "inside");
    return { ...start, bkashNumber: user.accountNumber || "" };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // undefined = still loading, null = never registered one.
  const [myVehicle, setMyVehicle] = useState<VehicleRegistration | null | undefined>(undefined);
  useEffect(() => {
    api.myVehicle().then((r) => setMyVehicle(r.vehicle)).catch(() => setMyVehicle(null));
  }, []);

  const currency = cfgStr(policy, "CURRENCY", "BDT");
  const set = (patch: Partial<RequestDraft>) => setDraft((d) => ({ ...d, ...patch }));

  const teamSize = draft.travelType === "team" ? draft.teamMembers.length + 1 : 1;
  // The rate a personal-vehicle claim prices against comes from this specific
  // employee's own approved registration — never a pending or rejected one —
  // so it rides along on a copy of `user` rather than changing what
  // computeRequest's signature expects.
  const effectiveUser = useMemo(
    () => ({
      ...user,
      registeredVehicle: myVehicle?.status === "approved"
        ? {
          vehicleType: myVehicle.vehicleType, model: myVehicle.model,
          fuelType: myVehicle.fuelType, mileageKmPerLitre: myVehicle.mileageKmPerLitre,
        }
        : undefined,
    }),
    [user, myVehicle],
  );
  const computation = useMemo(
    () => computeRequest(policy, draft, effectiveUser, { correctionFrom: editing?.correctionFrom }),
    [policy, draft, effectiveUser, editing?.correctionFrom],
  );
  const modes = useMemo(
    () => eligibleModes(policy, {
      band: partyBand(user.band, draft.travelType, draft.teamMembers.map((m) => m.band)),
      gender: user.gender,
      scope: draft.scope,
      travelType: draft.travelType,
      teamSize,
      teamGenders: draft.teamMembers.map((m) => m.gender),
      carSpecialApproval: draft.carSpecialApproval,
    }),
    [policy, user, draft.scope, draft.travelType, teamSize, draft.teamMembers, draft.carSpecialApproval],
  );

  // The journey the form already knows about, kept in step with it. Fares are
  // carried across so editing a date never wipes what has been typed, and any
  // extra hops added by hand are left alone at the end of the list.
  const implied = useMemo(() => impliedLegs(policy, draft, user.workplace || ""), [
    policy, user.workplace, draft.startFrom, draft.startPlace, draft.scope, draft.fromDate, draft.toDate,
    draft.city, draft.route, draft.destination, draft.destinationType, draft.tripDirection, draft.purpose,
  ]);
  const impliedKey = implied.map((l) => [l.travelDate, l.mode, l.travelFrom, l.travelTo].join("|")).join("\n");
  // How many legs were auto-generated last time this ran — e.g. switching a
  // two-way trip back to one-way shrinks the auto portion. Legs between the
  // new and old count were themselves auto-generated and are now stale, not
  // something the person added by hand, so they are dropped rather than left
  // behind as a lookalike "manual" trip with its own amount box.
  const prevAutoCountRef = useRef(0);
  useEffect(() => {
    const keepFrom = Math.max(prevAutoCountRef.current, implied.length);
    setDraft((d) => {
      const kept = d.legs.slice(keepFrom);
      const merged = implied.map((l, i) => ({
        ...l, mode: d.legs[i]?.mode || l.mode, amount: d.legs[i]?.amount ?? 0, note: d.legs[i]?.note ?? "",
        rideType: d.legs[i]?.rideType ?? "",
      }));
      return { ...d, legs: [...merged, ...kept] };
    });
    prevAutoCountRef.current = implied.length;
  }, [impliedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const insideCities = policy.cities.filter((c) => c.zone === "Inside");
  // More Ways is a chain of stops: Next stays off on the trips step until one has been added by hand.
  const needsMoreTrips = step === 1 && draft.tripDirection === "more_ways" && draft.legs.length <= implied.length;

  // One claim per person per date: asked as the dates or teammates change, so the person is told
  // straight away, with a link to the claim already covering that date. The server enforces it too.
  const [dupes, setDupes] = useState<{ requestId: string; employeeId: string; employeeName: string; date: string; fromDate: string; toDate: string; you: boolean }[]>([]);
  const teamKey = draft.travelType === "team" ? draft.teamMembers.map((m) => m.employeeId).join(",") : "";
  useEffect(() => {
    if (!draft.fromDate) { setDupes([]); return; }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api.dateCheck(draft, editing?.requestId || "")
        .then((r) => { if (!cancelled) setDupes(r.duplicates); })
        .catch(() => { if (!cancelled) setDupes([]); });
    }, 300);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [draft.fromDate, draft.toDate, draft.scope, draft.travelType, teamKey, editing?.requestId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Each teammate is paid to the bKash number on their own employee profile. The form only learns
  // whether there is one (never the number), so anyone who still has to add it is named up front.
  useEffect(() => {
    if (!teamKey) return;
    let cancelled = false;
    api.bkashStatus(draft.teamMembers.map((m) => ({ employeeId: m.employeeId, name: m.name })))
      .then(({ status }) => {
        if (cancelled) return;
        setDraft((d) => ({
          ...d,
          teamMembers: d.teamMembers.map((m) => (m.employeeId in status ? { ...m, bkashOnProfile: status[m.employeeId] } : m)),
        }));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [teamKey]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(submit: boolean) {
    setBusy(true);
    setError("");
    try {
      const res = editing?.correctShare
        ? await api.correctShare(editing.correctShare.requestId, draft)
        : editing
          ? await api.update(editing.requestId, draft, submit)
          : await api.create(draft, submit);
      await sendMails(res.mail);
      onDone(res.request.requestId);
    } catch (err) {
      setError((err as Error).message);
      setStep(STEPS.length - 1);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <button onClick={onCancel} className="rounded-lg p-2 text-slate-500 hover:bg-slate-200">
          <ArrowLeft size={18} />
        </button>
        <div>
          <h1 className="text-base font-bold text-slate-900 sm:text-lg">
            {editing?.correctShare
              ? `Correct ${editing.correctShare.name}'s share (${editing.correctShare.requestId})`
              : editing ? `Edit ${shownRequestId(editing.requestId)}` : "New travel claim"}
          </h1>
          <p className="text-xs text-slate-500">
            {editing?.correctShare
              ? `Fix ${editing.correctShare.name}'s details on team claim ${editing.requestId} and submit. Only their share is worked out again and sent back for approval; everyone else's claim stays as it is.`
              : `The system applies your Band ${user.band} policy automatically — you only enter what happened.`}
          </p>
        </div>
      </div>

      <Stepper step={step} onStep={setStep} />

      {dupes.length > 0 && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          <p className="font-semibold">These dates are already taken — you can't claim them again.</p>
          <ul className="mt-1.5 space-y-1">
            {dupes.map((d) => (
              <li key={`${d.employeeId}-${d.requestId}`}>
                {d.you ? "You are on a trip or have already claimed" : `${d.employeeName || d.employeeId} is on a trip or has already claimed`} for these dates:{" "}
                <a
                  href={`/?request=${encodeURIComponent(d.requestId)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono font-semibold underline underline-offset-2"
                >
                  {d.requestId}
                </a>
                {" "}covers {fmtDate(d.fromDate)}{d.toDate && d.toDate !== d.fromDate ? ` to ${fmtDate(d.toDate)}` : ""}.
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-xs text-rose-800/80">Pick a different date{draft.travelType === "team" ? " or take that person off this trip" : ""}.</p>
        </div>
      )}

      <div className="grid gap-4 sm:gap-5 lg:grid-cols-[1fr_20rem]">
        <div className="space-y-5">
          {step === 0 && (
            <StepTravelType
              draft={draft}
              set={set}
              insideCities={insideCities.map((c) => c.city)}
              user={user}
              policy={policy}
              computation={computation}
              correctionFrom={editing?.correctionFrom}
            />
          )}
          {step === 1 && (
            <StepTransport
              draft={draft} set={set} policy={policy} modes={modes} user={user}
              currency={currency} impliedCount={implied.length}
              myVehicle={myVehicle} onVehicleChange={setMyVehicle}
            />
          )}
          {step === 2 && (
            <StepAllowances draft={draft} set={set} policy={policy} user={user} computation={computation} currency={currency} />
          )}
          {step === 3 && (
            <StepDocuments
              draft={draft}
              set={set}
              documentTypes={policy.documentTypes}
              payable={computation.finalPayable}
              currency={currency}
              bankAllowed={bankPayoutAllowed(policy)}
              needsReceipt={computation.needsReceipt}
              user={user}
            />
          )}

          {error && <Notice tone="error" items={[error]} />}
          {needsMoreTrips && (
            <Notice tone="warn" items={["More Ways needs at least one more trip — use “Add another trip” before going on."]} />
          )}

          <div className="sticky bottom-[calc(3.75rem+env(safe-area-inset-bottom))] z-10 -mx-3 flex items-center gap-2 border-t border-slate-200 bg-slate-100/95 px-3 py-3 backdrop-blur sm:-mx-4 sm:justify-between sm:px-4 lg:bottom-0 lg:mx-0 lg:rounded-xl lg:border lg:bg-white/95 lg:shadow-sm">
            <button
              className="btn-ghost shrink-0 !px-3 sm:!px-4"
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              disabled={step === 0}
            >
              <ArrowLeft size={16} /> <span className="hidden sm:inline">Back</span>
            </button>
            <div className="flex flex-1 gap-2 sm:flex-none">
              {!editing?.correctShare && (
                <button className="btn-ghost flex-1 whitespace-nowrap sm:flex-none" onClick={() => save(false)} disabled={busy}>
                  Save draft
                </button>
              )}
              {step < STEPS.length - 1 ? (
                <button
                  className="btn-primary flex-1 sm:flex-none"
                  onClick={() => setStep((s) => s + 1)}
                  disabled={needsMoreTrips || dupes.length > 0}
                  title={dupes.length > 0 ? "This date is already claimed" : needsMoreTrips ? "Add at least one more trip for More Ways" : undefined}
                >
                  Next <ArrowRight size={16} />
                </button>
              ) : (
                <button
                  className="btn-primary flex-1 whitespace-nowrap sm:flex-none"
                  onClick={() => save(true)}
                  disabled={busy || computation.errors.length > 0 || dupes.length > 0}
                >
                  {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />} {editing?.correctShare ? "Resubmit this share" : "Submit request"}
                </button>
              )}
            </div>
          </div>
        </div>

        <LiveSummary computation={computation} currency={currency} draft={draft} user={user} policy={policy} />
      </div>
    </div>
  );
}

// ── Stepper ─────────────────────────────────────────────────────────────────

function Stepper({ step, onStep }: { step: number; onStep: (n: number) => void }) {
  return (
    <ol className="card flex gap-0.5 overflow-x-auto p-1.5 sm:gap-1 sm:p-2">
      {STEPS.map((label, i) => (
        <li key={label} className="min-w-0 flex-1">
          <button
            onClick={() => onStep(i)}
            className={`flex w-full items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition sm:gap-2 sm:px-3 ${
              i === step
                ? "bg-brand-600 text-white"
                : i < step
                  ? "text-emerald-700 hover:bg-emerald-50"
                  : "text-slate-500 hover:bg-slate-50"
            }`}
          >
            {i < step ? <Check size={14} /> : <span className="tabular-nums">{i + 1}</span>}
            <span className="hidden sm:inline">{label}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

// ── Step 1 ──────────────────────────────────────────────────────────────────

/** Under a "Travelling from: Home" choice: the address being used, or what to do when there is none. */
function HomeStart({ user }: { user: SessionUser }) {
  return user.homeAddress ? (
    <p className="text-xs text-slate-500">Home address: {user.homeAddress}</p>
  ) : (
    <Notice tone="warn" items={["Your home address is not in the system. Please update it in the system first, then come back to claim a trip from home."]} />
  );
}

function StepTravelType({
  draft, set, insideCities, user, policy, computation, correctionFrom = "",
}: {
  draft: RequestDraft;
  /** Set when the claim was sent back for correction (the day its travel ended): no filing window then. */
  correctionFrom?: string;
  set: (p: Partial<RequestDraft>) => void;
  insideCities: string[];
  user: SessionUser;
  policy: Policy;
  computation: ReturnType<typeof computeRequest>;
}) {
  // Some destinations only exist in some cities — Other Office is Dhaka-only.
  const destinationOptions = policy.destinationTypes.filter(
    (d) => !d.cities.length || d.cities.includes(draft.city),
  );
  const outside = draft.scope === "outside";
  const route = policy.routes.find((r) => r.value === draft.route);

  // "Contact HR" — a claim-window exception, asked for right where the date
  // picker refuses an older date, instead of having to be told to go find
  // someone. A pending or just-decided request for the same reason shouldn't
  // let someone spam a fresh one every time they reopen the form.
  const [myUnlocks, setMyUnlocks] = useState<UnlockRequest[]>([]);
  const [contactHrOpen, setContactHrOpen] = useState(false);
  const refreshMyUnlocks = () => api.unlockRequests("mine").then((r) => setMyUnlocks(r.requests)).catch(() => {});
  useEffect(() => { refreshMyUnlocks(); }, []);
  // Your own workplace can never be the office you went to (from home or from the office), so a
  // saved draft that still has it picked is cleared.
  useEffect(() => {
    if (draft.purpose && canonicalPlace(draft.purpose) === canonicalPlace(user.workplace || "HQ")
      && policy.otherOffices.includes(draft.purpose)) set({ purpose: "" });
  }, [draft.startFrom, draft.purpose]); // eslint-disable-line react-hooks/exhaustive-deps
  // Moving the departure or return date can leave the hotel dates outside the trip; clear those.
  useEffect(() => {
    if (draft.scope !== "outside" || !draft.fromDate) return;
    const ret = draft.toDate || draft.fromDate;
    const out = (d: string) => !!d && (d < draft.fromDate || d > ret);
    const patch: Partial<RequestDraft> = {};
    if (out(draft.checkIn)) patch.checkIn = "";
    if (out(draft.checkOut)) patch.checkOut = "";
    if (Object.keys(patch).length) set(patch);
  }, [draft.fromDate, draft.toDate]); // eslint-disable-line react-hooks/exhaustive-deps
  const latestUnlock = myUnlocks[0];
  // A declined unlock can be closed. Remembered per request in this browser, so it stays gone after a
  // refresh, while a newer decision (a different request) still shows.
  const dismissKey = latestUnlock ? `unlock-declined-dismissed:${latestUnlock.requestId}` : "";
  const [dismissedKeys, setDismissedKeys] = useState<string[]>([]);
  const declinedDismissed = !!dismissKey && (dismissedKeys.includes(dismissKey) || (() => {
    try { return localStorage.getItem(dismissKey) === "1"; } catch { return false; }
  })());
  function dismissDeclined() {
    if (!dismissKey) return;
    setDismissedKeys((k) => [...k, dismissKey]);
    try { localStorage.setItem(dismissKey, "1"); } catch { /* the notice just comes back next visit */ }
  }
  const destination = destinationOptions.find((d) => d.value === draft.destinationType);
  const destinationNeeds = destination?.needs;
  const destinationLabel = destination?.label || "";

  // A claim has to be filed within this many days of the trip ending —
  // inside city, that is the travel date itself; outside city, the return.
  // Administration can lift this per person from Configuration, which is
  // exactly what unlocks the calendar back open here too.
  const claimWindowDays = cfgNum(policy, "CLAIM_WINDOW_DAYS", 7);
  // claimUnlockFrom (Configuration's own tool) opens the window from a date
  // onward; claimUnlockExact (an approved "Contact HR" request) only ever
  // covers the one trip that was actually asked about.
  // A claim sent back for correction is not held to the window again (from its own travel date on).
  // Several single dates can be open at once, one per approved request.
  const exactDates = String(user.claimUnlockExact || "").split(",").map((d) => d.trim()).filter(Boolean).sort();
  const claimWindowUnlocked = !!user.claimUnlockFrom || exactDates.length > 0 || !!correctionFrom;
  const earliestClaimableDate = [user.claimUnlockFrom, ...exactDates, correctionFrom].filter(Boolean).sort()[0] || addDays(todayISO(), -claimWindowDays);
  const unlockHint = correctionFrom
    ? `This claim was sent back for correction, so the ${claimWindowDays}-day filing window does not apply. No need to ask HR.`
    : [
        user.claimUnlockFrom ? `Administration has unlocked late filing for you back to ${fmtDate(user.claimUnlockFrom)}.` : "",
        exactDates.length
          ? `Unlocked for you: ${exactDates.map(fmtDate).join(", ")} — other older dates still need a request.`
          : "",
      ].filter(Boolean).join(" ");
  const pendingUnlocks = myUnlocks.filter((u) => u.status === "pending");

  return (
    <>
      <Card title="What type of travel are you making?">
        <ChoiceGrid
          value={draft.scope}
          onChange={(scope) =>
            set({
              scope,
              city: scope === "inside" ? insideCities[0] || "" : "",
              // Outside-city asks for a return date; inside-city is a single day.
              toDate: scope === "inside" ? draft.fromDate : "",
              // Route belongs to outside-city, destination to inside-city;
              // neither should survive a switch to the other.
              route: "",
              destinationType: "",
              destination: "",
              purpose: "",
              transportMode: "",
              tripDirection: "one_way",
            })
          }
          options={[
            {
              value: "inside",
              label: "Inside City",
              description: `Same-city travel — ${insideCities.join(", ")}`,
              disabled: user.insideCityBlocked,
              reason: user.insideCityBlocked ? "Administration has restricted inside-city claims for you. Contact them if this needs to change." : undefined,
            },
            { value: "outside", label: "Outside City", description: "Travel to another district, with per-diem and accommodation" },
          ]}
        />

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          {draft.scope === "outside" ? (
            <>
              <Field label="Route" required>
                <select
                  className="field"
                  value={draft.route}
                  // The city is the route's end, so it is set here — except on
                  // an "Other city" route, where it is what gets typed next.
                  // Destination follows the city; it stays editable for anyone
                  // who wants to name the actual office rather than the city.
                  onChange={(e) => {
                    const picked = policy.routes.find((r) => r.value === e.target.value);
                    const touchesDhaka = picked?.from === "Dhaka" || picked?.to === "Dhaka";
                    set({
                      route: e.target.value,
                      city: picked?.to || "",
                      destination: picked?.to || "",
                      dhakaOffice: touchesDhaka ? draft.dhakaOffice : "",
                    });
                  }}
                >
                  <option value="">Select a route</option>
                  {policy.routes.map((r) => (
                    <option key={r.value} value={r.value}>{r.label}</option>
                  ))}
                </select>
              </Field>

              {route && !route.to && (
                <Field label={`${route.from} to`} required>
                  <input
                    className="field"
                    value={draft.city}
                    onChange={(e) => set({ city: e.target.value, destination: e.target.value })}
                    placeholder="Which city?"
                  />
                </Field>
              )}

              {/* Dhaka has several offices to choose between; Chattogram, so
                  far, does not. The question reads differently depending on
                  which end of the route Dhaka is. */}
              {/* Where the trip starts: the route's own 10MS office, or home. */}
              {route && route.from && (
                <Field label="Travelling from" required>
                  <select
                    className="field"
                    value={draft.startFrom === "home" ? "home" : "office"}
                    onChange={(e) => {
                      const startFrom = e.target.value === "home" ? "home" : "office";
                      set({ startFrom, dhakaOffice: startFrom === "home" && route.from === "Dhaka" && route.to !== "Dhaka" ? "" : draft.dhakaOffice });
                    }}
                  >
                    <option value="office">10MS office — {route.from}</option>
                    <option value="home">Home</option>
                  </select>
                  {draft.startFrom === "home" && <div className="mt-1.5"><HomeStart user={user} /></div>}
                </Field>
              )}

              {route && (route.to === "Dhaka" || (route.from === "Dhaka" && draft.startFrom !== "home")) && (
                <Field label={route.from === "Dhaka" ? "From which Dhaka office are you travelling?" : "Which Dhaka office are you going to?"} required>
                  <select className="field" value={draft.dhakaOffice} onChange={(e) => set({ dhakaOffice: e.target.value })}>
                    <option value="">Select an office</option>
                    {policy.otherOffices.map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                </Field>
              )}
            </>
          ) : (
          <Field label="City" required>
            <select
              className="field"
              value={draft.city}
              onChange={(e) => {
                const city = e.target.value;
                // Moving to a city where the chosen destination does not exist
                // would otherwise leave it selected but off the list.
                const stillOffered = policy.destinationTypes.some(
                  (d) => d.value === draft.destinationType && (!d.cities.length || d.cities.includes(city)),
                );
                set(stillOffered ? { city } : { city, destinationType: "", destination: "", purpose: "", visitPurpose: "" });
              }}
            >
              <option value="">Select a city</option>
              {insideCities.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </Field>
          )}

          {/* Where an inside-city trip starts: the office they work from, or home. */}
          {draft.scope === "inside" && (
            <>
              <Field label="Travelling from" required>
                <select
                  className="field"
                  value={draft.startFrom || "office"}
                  onChange={(e) => {
                    const v = e.target.value;
                    set({ startFrom: v === "home" ? "home" : v === "other" ? "other" : "office", startPlace: v === "other" ? draft.startPlace || "" : "" });
                  }}
                >
                  <option value="office">Office{user.workplace ? ` — ${user.workplace}` : ""}</option>
                  <option value="home">Home</option>
                  <option value="other">Others</option>
                </select>
                {draft.startFrom === "home" && <div className="mt-1.5"><HomeStart user={user} /></div>}
              </Field>
              {draft.startFrom === "other" && (
                <Field label="Place name" required>
                  <input
                    className="field"
                    value={draft.startPlace || ""}
                    maxLength={200}
                    placeholder="Where are you travelling from?"
                    onChange={(e) => set({ startPlace: e.target.value })}
                  />
                </Field>
              )}
            </>
          )}

          {/* Inside-city trips name where they went right here, next to the
              city. Outside-city keeps the free-text pair on Trip details. */}
          {draft.scope === "inside" && draft.city && (
            <>
              <Field label="Destination" required>
                <select
                  className="field"
                  value={draft.destinationType}
                  // Both follow-ups are cleared on a change of mind, so a name
                  // typed for a University cannot survive into an Other Office.
                  onChange={(e) => set({ destinationType: e.target.value, destination: "", purpose: "", visitPurpose: "" })}
                >
                  <option value="">Select a destination</option>
                  {destinationOptions.map((d) => (
                    <option key={d.value} value={d.value}>{d.label}</option>
                  ))}
                </select>
              </Field>

              {destinationNeeds === "name" && (
                <>
                  <Field label={`${destinationLabel} name`} required>
                    <input
                      className="field"
                      value={draft.destination}
                      onChange={(e) => set({ destination: e.target.value })}
                      placeholder={`Which ${destinationLabel.toLowerCase()}?`}
                    />
                  </Field>
                  <Field label="Purpose" required>
                    <input
                      className="field"
                      value={draft.purpose}
                      onChange={(e) => set({ purpose: e.target.value })}
                      placeholder="Partner meeting, campus activation…"
                    />
                  </Field>
                </>
              )}

              {destinationNeeds === "office" && (
                <>
                <Field label="Office name" required>
                  <select className="field" value={draft.purpose} onChange={(e) => set({ purpose: e.target.value })}>
                    <option value="">Select an office</option>
                    {policy.otherOffices.map((o) => {
                      // Your own workplace can't be the office you went to: from home it is a commute,
                      // and from the office it is where you started.
                      const own = canonicalPlace(o) === canonicalPlace(user.workplace || "HQ");
                      return <option key={o} value={o} disabled={own}>{own ? `${o} — your own workplace` : o}</option>;
                    })}
                  </select>
                </Field>
                <Field label="Purpose of visit" required>
                  <input
                    className="field"
                    value={draft.visitPurpose || ""}
                    onChange={(e) => set({ visitPurpose: e.target.value })}
                    placeholder="Meeting, training, event support…"
                  />
                </Field>
                </>
              )}

              {destinationNeeds === "purpose" && (
                <Field label="Purpose" required>
                  <input
                    className="field"
                    value={draft.purpose}
                    onChange={(e) => set({ purpose: e.target.value })}
                    placeholder="Where you went and why"
                  />
                </Field>
              )}
            </>
          )}

          <Field
            label={outside ? "Departure date" : "Travel date"}
            required
            hint={
              !outside
                ? claimWindowUnlocked
                  ? unlockHint
                  : `Claims must be filed within ${claimWindowDays} days of travel, so the calendar only goes back to ${fmtDate(earliestClaimableDate)}. Need an older date? Reach out to Administration.`
                : undefined
            }
          >
            <input
              type="date"
              className="field"
              value={draft.fromDate}
              min={!outside ? earliestClaimableDate || undefined : undefined}
              // Every claim is a reimbursement for travel that has happened, so a future date is locked.
              max={todayISO()}
              onChange={(e) => set({ fromDate: e.target.value, toDate: outside ? draft.toDate : e.target.value })}
            />
            {!outside && draft.fromDate && (
              <p className="mt-1 text-xs text-slate-500">
                {new Date(`${draft.fromDate}T00:00:00`).toLocaleDateString(undefined, { weekday: "long" })}
                {" — "}{isWeekend(draft.fromDate) ? "weekend" : "working day"}
              </p>
            )}
          </Field>
          {outside && (
            <Field label="Return date" required>
              <input
                type="date"
                className="field"
                value={draft.toDate}
                // Outside city has no filing window: the only lock is that a future date can't be chosen.
                max={todayISO()}
                onChange={(e) => set({ toDate: e.target.value })}
              />
            </Field>
          )}

          {/* Always there for an inside-city claim (not a correction, which has no window), so a
              second or third older date can be asked for even while another request is waiting. */}
          {!outside && !correctionFrom && (
            <div className="sm:col-span-2 space-y-2">
              {pendingUnlocks.length > 0 && (
                <Notice
                  tone="info"
                  items={pendingUnlocks.map((u) =>
                    `Your request to unlock ${u.requestedFrom ? fmtDate(u.requestedFrom) : "an older date"} is with HR and Administration — they have been emailed, and you'll get an email when they decide.`)}
                />
              )}
              {latestUnlock?.status === "rejected" && !declinedDismissed && (
                <div className="relative [&_li]:pr-8">
                  <Notice
                    tone="warn"
                    items={[
                      `Your last request was declined${latestUnlock.decidedBy ? ` by ${latestUnlock.decidedBy.replace(/<.*>/, "").trim()}` : ""}: ${latestUnlock.decisionRemarks}`,
                    ]}
                  />
                  <button
                    type="button"
                    onClick={dismissDeclined}
                    aria-label="Dismiss"
                    className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-lg text-amber-800/70 hover:bg-amber-100 hover:text-amber-900"
                  >
                    <X size={16} />
                  </button>
                </div>
              )}
              <button type="button" className="btn-ghost text-xs" onClick={() => setContactHrOpen(true)}>
                Contact HR — ask to unlock an older date
              </button>
            </div>
          )}
          {contactHrOpen && (
            <ContactHrModal
              defaultDate={draft.fromDate}
              onClose={() => setContactHrOpen(false)}
              onDone={() => { setContactHrOpen(false); refreshMyUnlocks(); }}
            />
          )}

          <div className="sm:col-span-2">
            <Notice
              tone="warn"
              items={[
                "Enter your travel date exactly as it happened — a manipulated or falsified date is grounds for rejecting this request.",
              ]}
            />
          </div>

          {/* Inside-city says where it went above, beside the city. */}
          {outside && (
            <>
              <Field label="Destination" hint="Set from the route you picked above.">
                <input className="field" value={draft.destination} disabled readOnly />
              </Field>
              <Field label="Purpose" required>
                <input
                  className="field"
                  value={draft.purpose}
                  onChange={(e) => set({ purpose: e.target.value })}
                  placeholder="Partner meeting, campus activation…"
                />
              </Field>
            </>
          )}
        </div>
      </Card>

      <Card title="Who is travelling?">
        <ChoiceGrid
          value={draft.travelType}
          onChange={(travelType) => set({ travelType, teamMembers: travelType === "individual" ? [] : draft.teamMembers })}
          options={[
            { value: "individual", label: "Individual", description: `Just you — Band ${user.band}` },
            { value: "team", label: "Team", description: "Add colleagues travelling with you" },
          ]}
        />
        {draft.travelType === "team" && (
          <div className="mt-5">
            <TeamPicker
              members={draft.teamMembers}
              onChange={(teamMembers) => set({ teamMembers })}
              excludeId={user.employeeId}
            />
          </div>
        )}
      </Card>

      {!outside && (
        <Card
          title="Working hours"
          subtitle="Worked out from these two times — TA, Per-Diem or both follow from them."
        >
          {/* A trip to one of our own offices is checked against the attendance
              record, so the punches are what make the claim provable. Said here,
              above the times, rather than only in the panel on the right. */}
          {destinationNeeds === "office" && (
            <div className="mb-4">
              <Notice
                tone="warn"
                items={[
                  "You must punch the card both in and out at the office. Without both punches this claim will be rejected.",
                ]}
              />
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Start time" required>
              <input type="time" className="field" value={draft.startTime} onChange={(e) => set({ startTime: e.target.value })} />
            </Field>
            <Field label="End time" required>
              <input type="time" className="field" value={draft.endTime} onChange={(e) => set({ endTime: e.target.value })} />
            </Field>
          </div>
          {draft.travelType === "team" && draft.teamMembers.length > 0 ? (
            <div className="mt-4 space-y-2">
              <p className="text-sm font-medium text-slate-700">Office meal taken? — answer for each traveller</p>
              <Toggle
                checked={draft.dualWorkstation ? true : draft.officeMealTaken}
                disabled={draft.dualWorkstation}
                onChange={(officeMealTaken) => set({ officeMealTaken })}
                label={`${user.name} (you)`}
                hint={draft.dualWorkstation ? "Assumed taken on a dual-workstation day." : undefined}
              />
              {draft.teamMembers.map((m, i) => (
                <Toggle
                  key={m.employeeId || i}
                  checked={m.officeMealTaken}
                  onChange={(officeMealTaken) =>
                    set({ teamMembers: draft.teamMembers.map((x, idx) => (idx === i ? { ...x, officeMealTaken } : x)) })
                  }
                  label={m.name || `Team member ${i + 1}`}
                />
              ))}
              <p className="text-xs text-slate-500">
                If someone's office meal was covered, {cfgNum(policy, "OFFICE_MEAL_DEDUCTION", 75)} {cfgStr(policy, "CURRENCY", "BDT")} comes
                off their own Per-Diem — the claim is adjusted per person, not for the whole team at once.
              </p>
            </div>
          ) : (
            <div className="mt-4">
              <Toggle
                checked={draft.dualWorkstation ? true : draft.officeMealTaken}
                disabled={draft.dualWorkstation}
                onChange={(officeMealTaken) => set({ officeMealTaken })}
                label="Office meal taken?"
                hint={`If the office provided a meal, ${cfgNum(policy, "OFFICE_MEAL_DEDUCTION", 75)} ${cfgStr(policy, "CURRENCY", "BDT")} is deducted from your Per-Diem — otherwise the full amount is paid.`}
              />
            </div>
          )}
        </Card>
      )}
    </>
  );
}

/**
 * "Contact HR" — raises a claim-window exception instead of leaving the
 * employee to go find someone. Administration sees the reason, decides, and
 * approving unlocks exactly this one trip's date — not an open window for
 * whatever gets filed after it.
 */
function ContactHrModal({
  defaultDate, onClose, onDone,
}: { defaultDate: string; onClose: () => void; onDone: () => void }) {
  const [requestedFrom, setRequestedFrom] = useState(defaultDate);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await api.requestUnlock(reason.trim(), requestedFrom);
      await sendMails(res.mail);
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Contact HR — ask for an older date" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          Explain why this claim needs to be filed past the usual window. Administration reviews it and, if they
          approve, unlocks exactly this travel date for you — not the days after it.
        </p>
        <Field label="The travel date this claim is for">
          <input
            type="date"
            className="field"
            value={requestedFrom}
            onChange={(e) => setRequestedFrom(e.target.value)}
          />
        </Field>
        <Field label="Why do you need this?" required>
          <textarea
            className="field min-h-24"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="What happened, and why the claim wasn't filed in time."
          />
        </Field>
        {error && <Notice tone="error" items={[error]} />}
        <div className="flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" onClick={submit} disabled={busy || !reason.trim()}>
            {busy ? "Sending…" : "Send to Administration"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function TeamPicker({
  members, onChange, excludeId,
}: { members: TeamMember[]; onChange: (m: TeamMember[]) => void; excludeId: string }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<TeamMember[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");

  const query = q.trim();

  /**
   * Debounced lookup, and the query is the ONLY dependency on purpose: adding a
   * member changes the parent's state, and if that re-ran this effect it would
   * cancel the in-flight search and blank the list. Nothing is fetched or shown
   * until the employee actually types.
   */
  useEffect(() => {
    if (!query) {
      setFound([]);
      setSearching(false);
      setError("");
      return;
    }
    let cancelled = false;
    setSearching(true);
    setError("");
    const timer = window.setTimeout(async () => {
      try {
        const { employees } = await api.employees(query);
        if (cancelled) return;
        setFound(employees.map((e) => ({
          employeeId: e.employeeId,
          name: e.name,
          department: e.department,
          designation: e.designation,
          band: e.band,
          gender: e.gender,
          email: e.email,
          // Left blank rather than pulled from their record: the search
          // endpoint answers on every keystroke, and returning someone's
          // personal payout number just for typing their name is a wider leak
          // than this picker should cause. The claimant enters it by hand.
          bkashNumber: "",
          officeMealTaken: false,
          companyTransportAmount: 0,
          companyAccommodationAmount: 0,
        })));
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  // Yourself and anyone already added are filtered out at render time, not
  // inside the fetch, so the list stays correct as members are added.
  const results = found.filter(
    (e) => e.employeeId !== excludeId && !members.some((m) => m.employeeId === e.employeeId),
  );

  return (
    <div className="space-y-3">
      <Field label="Add members" hint="Tap a name to add them. Search by employee ID or name — department, designation and band fill in automatically.">
        <SearchInput
          value={q}
          onChange={setQ}
          busy={searching}
          placeholder="Search by name or employee ID"
        />
      </Field>

      {error && <Notice tone="error" items={[error]} />}

      {/* Nothing is shown until the employee types — the roster is not a list
          to browse, it is a thing to search. */}
      {query && !error && !searching && results.length === 0 && (
        <p className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-500">
          Nobody matches “{query}”. Try the employee ID, or part of the name.
        </p>
      )}

      {query && results.length > 0 && (
        <ul className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 bg-white">
          {results.map((r) => (
            <li key={r.employeeId}>
              <button
                type="button"
                onClick={() => {
                  onChange([...members, r]);
                  setQ("");
                }}
                className="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm hover:bg-slate-50"
              >
                <span>
                  <span className="font-medium text-slate-800">{r.name}</span>
                  <span className="ml-2 text-xs text-slate-500">{r.employeeId} · {r.designation}</span>
                </span>
                <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">
                  Band {r.band}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {members.length > 0 && (
        <>
          {/* Phones: a card per member — five columns will not fit. */}
          <ul className="space-y-2 sm:hidden">
            {members.map((m) => (
              <li key={m.employeeId} className="flex items-start justify-between gap-2 rounded-xl border border-slate-200 p-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-800">{m.name}</p>
                  <p className="mt-0.5 text-xs text-slate-500">{m.employeeId} · Band {m.band}</p>
                  <p className="truncate text-xs text-slate-400">{m.designation} · {m.department}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onChange(members.filter((x) => x.employeeId !== m.employeeId))}
                  className="shrink-0 rounded-lg p-2 text-slate-400 active:bg-rose-50 active:text-rose-600"
                  aria-label={`Remove ${m.name}`}
                >
                  <Trash2 size={16} />
                </button>
              </li>
            ))}
          </ul>

          <div className="hidden overflow-x-auto rounded-xl border border-slate-200 sm:block">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2 font-semibold">Employee</th>
                  <th className="px-3 py-2 font-semibold">Department</th>
                  <th className="px-3 py-2 font-semibold">Designation</th>
                  <th className="px-3 py-2 font-semibold">Band</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {members.map((m) => (
                  <tr key={m.employeeId}>
                    <td className="px-3 py-2">
                      <span className="font-medium text-slate-800">{m.name}</span>
                      <span className="ml-2 text-xs text-slate-400">{m.employeeId}</span>
                    </td>
                    <td className="px-3 py-2 text-slate-600">{m.department}</td>
                    <td className="px-3 py-2 text-slate-600">{m.designation}</td>
                    <td className="px-3 py-2 text-slate-600">{m.band}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => onChange(members.filter((x) => x.employeeId !== m.employeeId))}
                        className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <p className="flex items-center gap-2 text-xs text-slate-500">
        <Users size={14} /> {members.length + 1} traveller(s) including you.
      </p>
    </div>
  );
}

// ── Step 3 ──────────────────────────────────────────────────────────────────

function StepTransport({
  draft, set, policy, modes, user, currency, impliedCount, myVehicle, onVehicleChange,
}: {
  draft: RequestDraft;
  set: (p: Partial<RequestDraft>) => void;
  policy: Policy;
  modes: ModeOption[];
  user: SessionUser;
  currency: string;
  impliedCount: number;
  myVehicle: VehicleRegistration | null | undefined;
  onVehicleChange: (v: VehicleRegistration) => void;
}) {
  const inside = draft.scope === "inside";
  const juniorMale = inside && !String(user.gender).toLowerCase().startsWith("f") &&
    modes.some((m) => m.mode === "Car" && !m.enabled && m.reason.includes("pre-approval"));
  const anyLegNeedsReceipt = draft.legs.some((l) => modes.find((m) => m.mode === l.mode)?.requiresReceipt);

  return (
    <>
      <Card
        title="One way, or there and back?"
        subtitle={`Only the modes your Band ${user.band} policy allows are offered per trip below${draft.travelType === "team" ? `, adjusted for a team of ${draft.teamMembers.length + 1}` : ""}.`}
      >
        <ChoiceGrid
          columns={3}
          value={draft.tripDirection}
          onChange={(tripDirection) =>
            set({
              tripDirection: tripDirection as RequestDraft["tripDirection"],
              // Stepping back out of More Ways drops whatever extra stops
              // were chained on — One way and Two way have no "add" button
              // to remove them with otherwise.
              legs: tripDirection === "more_ways" ? draft.legs : draft.legs.slice(0, impliedCount),
            })
          }
          options={
            inside
              ? [
                  { value: "one_way", label: "One way", description: "Office to the destination — a single fare." },
                  { value: "two_way", label: "Two way", description: "Office to the destination, and back to office — two fares." },
                  { value: "more_ways", label: "More Ways", description: "Several stops in one trip — add each leg as you go." },
                ]
              : [
                  { value: "one_way", label: "One way", description: "Departure only — a single ticket." },
                  { value: "two_way", label: "Two way", description: "There and back — two tickets." },
                  { value: "more_ways", label: "More Ways", description: "Several stops on the way — add each leg as you go." },
                ]
          }
        />
      </Card>

      <LegsEditor
        draft={draft}
        set={set}
        currency={currency}
        autoCount={impliedCount}
        // One way and Two way are exactly the fare(s) the trip implies —
        // nothing to add by hand. More Ways is a chain of stops the
        // traveller builds up themselves, so each new leg starts where the
        // last one left off rather than blank.
        chained={draft.tripDirection === "more_ways"}
        legModes={modes}
        policy={policy}
        band={partyBand(user.band, draft.travelType, draft.teamMembers.map((m) => m.band))}
        gender={user.gender}
        myVehicle={myVehicle}
        homeAddress={draft.startFrom === "home" ? user.homeAddress : undefined}
        onVehicleChange={onVehicleChange}
        title={inside ? "Trips taken" : "Travel tickets"}
        subtitle={
          anyLegNeedsReceipt
            ? "Pick each trip's mode and enter what it cost — reimbursed against actual receipts where one is issued."
            : "Pick each trip's mode and enter what it cost — no receipt needed for the modes used so far."
        }
      />

      {juniorMale && (
        <Toggle
          checked={draft.carSpecialApproval}
          onChange={(carSpecialApproval) => set({ carSpecialApproval })}
          label="Car was pre-approved for this trip"
          hint="Attach the approval mail in the Documents step — Administration will verify it."
        />
      )}

      {inside && (
      <Card title="Any exception?">
        <div className="space-y-3">
          <Toggle
            checked={draft.exceptionClaimed}
            onChange={(exceptionClaimed) =>
              set({ exceptionClaimed, exceptionReason: exceptionClaimed ? draft.exceptionReason : "" })
            }
            label="I had to travel outside my band's transport policy"
            hint="Only when the trip genuinely left no choice — a late-night journey where a car was the safe option, for example. Ticking this opens every mode your band would otherwise not allow."
          />
          {draft.exceptionClaimed && (
            <>
              <Field label="Why was this necessary?" required>
                <textarea
                  className="field min-h-20"
                  value={draft.exceptionReason}
                  onChange={(e) => set({ exceptionReason: e.target.value })}
                  placeholder="Returned from the Uttara shoot at 1:30am — no CNG or rickshaw available at that hour, so a car was the only safe way home."
                />
              </Field>
              <Notice
                tone="warn"
                items={[
                  "An approver reads this and decides. Without a reason that stands up, the claim comes back — so say what happened, when, and why the usual option was not available.",
                ]}
              />
            </>
          )}
        </div>
      </Card>
      )}
    </>
  );
}

// ── Personal vehicle: register once, HR/Admin approve, then claim against it ──

/** Priced per traveller, not per trip — kept in step with the same set in policy.ts. */
const PER_TRAVELLER_MODES = new Set(["Bus", "Train", "Flight"]);

function LegsEditor({
  draft, set, currency, title, subtitle, autoCount, chained = false, legModes, policy, band, gender = "", myVehicle, onVehicleChange, homeAddress,
}: {
  draft: RequestDraft;
  /** The claimant's gender: a woman alone may also take a CNG on ride sharing. */
  gender?: string;
  /** The band the trip is judged by: the traveller's own, or the team's most senior. */
  band: string;
  set: (p: Partial<RequestDraft>) => void;
  currency: string;
  title: string;
  subtitle: string;
  /** How many leading trips the form worked out for itself. */
  autoCount: number;
  /** More Ways only: lets a trip be added by hand, each one chained from the last. */
  chained?: boolean;
  legModes?: ModeOption[];
  policy: Policy;
  myVehicle: VehicleRegistration | null | undefined;
  onVehicleChange: (v: VehicleRegistration) => void;
  /** Shown in small print under a trip that starts or ends at Home. */
  homeAddress?: string;
}) {
  const legs = draft.legs;
  const teamSize = draft.travelType === "team" ? draft.teamMembers.length + 1 : 1;
  const update = (i: number, patch: Partial<Leg>) =>
    set({ legs: legs.map((l, idx) => (idx === i ? { ...l, ...patch } : l)) });
  const remove = (i: number) => set({ legs: legs.filter((_, idx) => idx !== i) });

  const [vehicleModalFor, setVehicleModalFor] = useState<number | null>(null);
  const [rentACarModalFor, setRentACarModalFor] = useState<number | null>(null);

  function changeMode(i: number, mode: string) {
    if (mode === "PersonalVehicle") {
      update(i, { mode, amount: 0 });
      setVehicleModalFor(i);
    } else if (mode === "RentACar") {
      update(i, { mode, amount: 0 });
      setRentACarModalFor(i);
    } else if (mode === "CompanyVehicle") {
      update(i, { mode, amount: 0, note: "Company vehicle — no reimbursement." });
    } else if (mode === "RideSharing") {
      // A bike is the usual ride, and the only one allowed on your own.
      update(i, { mode, rideType: leg(i).rideType || "Bike" });
    } else {
      update(i, { mode, rideType: "" });
    }
  }
  const leg = (i: number) => legs[i];

  // Pathao / Uber: a team, or Bands A and B (as set in Config), may take a bike, CNG or car; else a bike.
  const rideTypes = rideShareVehicles(policy, band, draft.travelType, gender);
  // Moving to a trip that no longer allows a CNG or car (a team trip turned solo) resets it to a bike.
  useEffect(() => {
    if (legs.some((l) => l.mode === "RideSharing" && l.rideType && !rideTypes.includes(l.rideType))) {
      set({ legs: legs.map((l) => (l.mode === "RideSharing" && !rideTypes.includes(l.rideType || "") ? { ...l, rideType: "Bike" } : l)) });
    }
  }, [rideTypes.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const rideSelect = (l: Leg, i: number) => l.mode !== "RideSharing" ? null : (
    <div className="mt-2 flex items-center gap-2 text-sm">
      <span className="text-xs font-semibold text-slate-500">Vehicle</span>
      <select className="field !w-auto" value={l.rideType || ""} onChange={(e) => update(i, { rideType: e.target.value })}>
        <option value="">Choose…</option>
        {rideTypes.map((t) => <option key={t} value={t}>{t}</option>)}
      </select>
      <span className="text-xs text-slate-400">
        {rideTypes.length > 1 ? `Pathao / Uber ${rideTypes.map((t) => (t === "CNG" ? t : t.toLowerCase())).join(rideTypes.length > 2 ? ", " : " or ").replace(/, (?=[^,]*$)/, " or ")}` : "Pathao / Uber bike only"}
      </span>
    </div>
  );

  const modeSelect = (leg: Leg, i: number) => (
    <select className="field" value={leg.mode} onChange={(e) => changeMode(i, e.target.value)}>
      <option value="">Mode</option>
      {(legModes || []).filter((m) => m.enabled).map((m) => (
        <option key={m.mode} value={m.mode}>{m.label}</option>
      ))}
    </select>
  );

  // What this leg's amount box actually is depends on the mode picked —
  // most are a plain fare, but the three "special" ones each hand off to
  // their own picker instead of a raw number.
  const amountCell = (leg: Leg, i: number) => {
    if (leg.mode === "CompanyVehicle") {
      return <p className="field flex items-center text-slate-400">Free — no cost</p>;
    }
    if (leg.mode === "PersonalVehicle" || leg.mode === "RentACar") {
      return (
        <button
          type="button"
          className="field flex items-center justify-between text-left"
          onClick={() => (leg.mode === "PersonalVehicle" ? setVehicleModalFor(i) : setRentACarModalFor(i))}
        >
          <span className={leg.amount > 0 ? "font-medium text-slate-800" : "text-slate-400"}>
            {leg.amount > 0 ? <Money value={leg.amount} currency={currency} /> : "Enter details"}
          </span>
          <ChevronDown size={14} className="-rotate-90 text-slate-400" />
        </button>
      );
    }
    const perTraveller = teamSize > 1 && PER_TRAVELLER_MODES.has(leg.mode);
    return (
      <div>
        <input
          type="number"
          inputMode="decimal"
          min={0}
          className="field"
          placeholder={perTraveller ? `Per ticket (${currency})` : `Amount (${currency})`}
          value={leg.amount || ""}
          onChange={(e) => update(i, { amount: Number(e.target.value) })}
        />
        {perTraveller && leg.amount > 0 && (
          <p className="mt-1 text-xs text-slate-500">
            {leg.amount} × {teamSize} travellers = <Money value={leg.amount * teamSize} currency={currency} />
          </p>
        )}
      </div>
    );
  };

  const legTotal = legs.reduce((sum, l) => {
    if (l.mode === "CompanyVehicle") return sum;
    const multiplier = teamSize > 1 && PER_TRAVELLER_MODES.has(l.mode) ? teamSize : 1;
    return sum + (Number(l.amount) || 0) * multiplier;
  }, 0);

  return (
    <Card
      title={title}
      subtitle={subtitle}
      actions={
        chained && (
          <button
            className="btn-ghost !px-3 !py-1.5 text-xs"
            onClick={() =>
              set({
                legs: [
                  ...legs,
                  {
                    travelDate: draft.fromDate,
                    // Chained trips continue from wherever the last leg left
                    // off, defaulting to the same mode too — both are still
                    // editable, but most multi-stop errands stay on one.
                    mode: legs[legs.length - 1]?.mode || "",
                    travelFrom: legs[legs.length - 1]?.travelTo || "",
                    travelTo: "",
                    amount: 0,
                    note: "",
                  },
                ],
              })
            }
          >
            <Plus size={14} /> Add another trip
          </button>
        )
      }
    >
      {!legs.length ? (
        <p className="py-6 text-center text-sm text-slate-400">
          Choose your dates and destination first — the trip is filled in from those.
        </p>
      ) : (
        <div className="space-y-3">
          {legs.map((leg, i) => (
            <div key={i} className="rounded-xl border border-slate-200 p-3">
              {i < autoCount ? (
                /* Worked out from the trip already described, so there is
                   nothing here to re-enter but the mode and the fare. */
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-slate-800">
                      {leg.travelFrom || "—"} → {leg.travelTo || "—"}
                    </p>
                    <p className="text-xs text-slate-500">{leg.travelDate || "—"}</p>
                    {homeAddress && (leg.travelFrom === "Home" || leg.travelTo === "Home") && (
                      <p className="truncate text-xs text-slate-400">Home: {homeAddress}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <div className="w-36">{modeSelect(leg, i)}</div>
                    <div className="w-40">{amountCell(leg, i)}</div>
                  </div>
                  {leg.mode === "RideSharing" && <div className="basis-full">{rideSelect(leg, i)}</div>}
                </div>
              ) : (
                /* A More Ways stop: same day, continuing from wherever the
                   last leg ended — only where it goes next is new. */
                <>
                  <div className="mb-2 flex items-center justify-between sm:hidden">
                    <span className="text-xs font-bold text-slate-500">Trip {i + 1}</span>
                    <button
                      onClick={() => remove(i)}
                      className="rounded-lg p-2 text-slate-400 active:bg-rose-50 active:text-rose-600"
                      aria-label="Remove trip"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  {/* Laid out like the trips above it: where it goes on the left (wide enough to
                      type in), mode and fare on the right, wrapping underneath when space runs out. */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-[14rem] flex-1">
                      <div className="flex items-center gap-2">
                        <span className="max-w-[45%] shrink-0 truncate text-sm font-semibold text-slate-800" title={leg.travelFrom}>
                          {leg.travelFrom || "—"}
                        </span>
                        <span className="shrink-0 text-slate-400">→</span>
                        <input
                          className="field min-w-0 flex-1"
                          placeholder="Where next?"
                          value={leg.travelTo}
                          onChange={(e) => update(i, { travelTo: e.target.value })}
                        />
                      </div>
                      <p className="mt-1 text-xs text-slate-500">{leg.travelDate || "—"}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <div className="w-36">{modeSelect(leg, i)}</div>
                      <div className="w-40">{amountCell(leg, i)}</div>
                      <button
                        onClick={() => remove(i)}
                        className="hidden rounded-lg p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600 sm:block"
                        aria-label="Remove trip"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                  {rideSelect(leg, i)}
                </>
              )}
            </div>
          ))}
          <p className="text-right text-sm font-semibold text-slate-700">
            Total: <Money value={legTotal} currency={currency} />
          </p>
        </div>
      )}

      {vehicleModalFor !== null && (
        <PersonalVehicleLegModal
          policy={policy}
          currency={currency}
          myVehicle={myVehicle}
          onVehicleChange={onVehicleChange}
          initial={legs[vehicleModalFor]}
          onClose={() => setVehicleModalFor(null)}
          onSave={(patch) => { update(vehicleModalFor, patch); setVehicleModalFor(null); }}
        />
      )}

      {rentACarModalFor !== null && (
        <RentACarLegModal
          policy={policy}
          currency={currency}
          initial={legs[rentACarModalFor]}
          // Everyone on the trip shares the car, so this follows the team selected, not a typed number.
          headcount={draft.travelType === "team" ? draft.teamMembers.length + 1 : 1}
          onClose={() => setRentACarModalFor(null)}
          onSave={(patch, headcount) => {
            update(rentACarModalFor, patch);
            set({ rentACarHeadcount: headcount });
            setRentACarModalFor(null);
          }}
        />
      )}
    </Card>
  );
}

function PersonalVehicleLegModal({
  policy, currency, myVehicle, onVehicleChange, initial, onClose, onSave,
}: {
  policy: Policy;
  currency: string;
  myVehicle: VehicleRegistration | null | undefined;
  onVehicleChange: (v: VehicleRegistration) => void;
  initial: Leg;
  onClose: () => void;
  onSave: (patch: Partial<Leg>) => void;
}) {
  const [travelFrom, setTravelFrom] = useState(initial.travelFrom);
  const [travelTo, setTravelTo] = useState(initial.travelTo);
  const [km, setKm] = useState(0);
  const [editing, setEditing] = useState(false);

  if (myVehicle === undefined) {
    return (
      <Modal title="Personal vehicle" onClose={onClose}>
        <Spinner label="Checking your vehicle registration…" />
      </Modal>
    );
  }

  if (editing || !myVehicle || myVehicle.status !== "approved") {
    const submitted = (v: VehicleRegistration) => { setEditing(false); onVehicleChange(v); };
    return (
      <Modal title={myVehicle ? "Update your vehicle" : "Register your vehicle"} onClose={onClose}>
        <div className="space-y-4">
          {myVehicle?.status === "pending" && (
            <Notice tone="warn" items={["Still waiting on HR or Admin to approve this — you can claim against it once they do."]} />
          )}
          {myVehicle?.status === "rejected" && (
            <Notice
              tone="error"
              items={[`Not approved${myVehicle.reviewNote ? ` — ${myVehicle.reviewNote}` : ""}. Update the details and submit again.`]}
            />
          )}
          {!myVehicle && (
            <Notice tone="info" items={["Register your vehicle once here and HR or Admin approval unlocks every personal-vehicle trip after that."]} />
          )}
          <VehicleRegisterForm policy={policy} initial={myVehicle} onSubmitted={submitted} />
        </div>
      </Modal>
    );
  }

  // Approved.
  const rate = personalVehicleRate(policy);
  const tripAmount = money(km * rate);

  return (
    <Modal title="Personal vehicle trip" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          {myVehicle.vehicleType} — {myVehicle.model} · {myVehicle.fuelType}, {myVehicle.mileageKmPerLitre} km/l.{" "}
          <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => setEditing(true)}>
            Update vehicle details
          </button>
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Travel from" required>
            <input className="field" value={travelFrom} onChange={(e) => setTravelFrom(e.target.value)} />
          </Field>
          <Field label="Travel to" required>
            <input className="field" value={travelTo} onChange={(e) => setTravelTo(e.target.value)} />
          </Field>
          <Field label="Total KM" required>
            <input type="number" min={0} className="field" value={km || ""} onChange={(e) => setKm(Number(e.target.value))} />
          </Field>
        </div>
        {km > 0 && (
          <p className="rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
            {km} km × {rate} {currency}/km ={" "}
            <span className="font-semibold text-slate-900"><Money value={tripAmount} currency={currency} /></span>
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn-primary"
            disabled={!travelFrom.trim() || !travelTo.trim() || !(km > 0)}
            onClick={() => onSave({
              travelFrom, travelTo, amount: tripAmount,
              note: `${km} km via ${myVehicle.vehicleType} (${myVehicle.model}).`,
            })}
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

function RentACarLegModal({
  policy, currency, initial, headcount, onClose, onSave,
}: {
  policy: Policy;
  currency: string;
  initial: Leg;
  headcount: number;
  onClose: () => void;
  onSave: (patch: Partial<Leg>, headcount: number) => void;
}) {
  const [amount, setAmount] = useState(initial.amount || 0);
  const head = headcount;
  const limit = cfgNum(policy, "RENT_A_CAR_LIMIT", 6000);
  const minHead = cfgNum(policy, "RENT_A_CAR_MIN_HEADCOUNT", 3);

  return (
    <Modal title="Rent-a-car" onClose={onClose}>
      <div className="space-y-4">
        <Notice
          tone="warn"
          items={[`Cannot exceed ${currency} ${limit} one way, and needs at least ${minHead} employees pooling together.`]}
        />
        <Field label={`Amount (${currency})`} required>
          <input
            type="number"
            min={0}
            max={limit}
            className="field"
            value={amount || ""}
            onChange={(e) => setAmount(Math.min(Number(e.target.value), limit))}
          />
        </Field>
        <Field label="Employees sharing the car" hint="Filled in from the team members you selected.">
          <input type="number" className="field bg-slate-50" value={head} readOnly />
        </Field>
        <div className="flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn-primary"
            disabled={!(amount > 0) || !(head >= minHead)}
            onClick={() => onSave({ amount, note: `Rent-a-car pooled across ${head} employees.` }, head)}
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Step 4 ──────────────────────────────────────────────────────────────────

function StepAllowances({
  draft, set, policy, user, computation, currency,
}: {
  draft: RequestDraft;
  set: (p: Partial<RequestDraft>) => void;
  policy: Policy;
  user: SessionUser;
  computation: ReturnType<typeof computeRequest>;
  currency: string;
}) {
  const inside = draft.scope === "inside";
  const minHours = cfgNum(policy, "PER_DIEM_MIN_HOURS", 5);
  // The trip's most senior traveller sets the accommodation limit; see partyBand.
  const tripBandName = partyBand(user.band, draft.travelType, draft.teamMembers.map((m) => m.band));
  const tripBand = policy.bands.find((b) => b.band === tripBandName);
  // Per-Diem is each person's own band, so the rate shown stays the claimant's.
  const band = policy.bands.find((b) => b.band === user.band);

  // A hotel bill above the band limit snaps to the limit, the way a rent-a-car fare does. Only once
  // both dates are in, because the limit is per night and a bill typed first would be cut to one night.
  const accLimit = computation.accommodationLimit;
  const accCapped = draft.scope === "outside" && draft.accommodationType === "hotel" && !!draft.checkIn && !!draft.checkOut && accLimit > 0;
  useEffect(() => {
    if (accCapped && draft.accommodationAmount > accLimit) set({ accommodationAmount: accLimit });
  }, [accCapped, accLimit, draft.accommodationAmount]); // eslint-disable-line react-hooks/exhaustive-deps

  if (inside) {
    return (
      <>
        <Card
          title="Per-Diem"
          subtitle={`You worked ${computation.workingHours} hour(s). Eligibility is decided by the system, not by you.`}
        >
          <Notice
            tone={computation.perDiemEligible ? "info" : "warn"}
            items={[
              computation.perDiemEligible
                ? `Per-Diem of ${currency} ${computation.perDiemAmount} is approved automatically (≥ ${minHours} hours).`
                : `No Per-Diem and no lunch allowance — you worked under ${minHours} hour(s).`,
            ]}
          />
        </Card>
      </>
    );
  }

  // Outside city.
  return (
    <>
      <Card title="Per-Diem" subtitle="Loaded automatically from your band — no manual calculation.">
        <div className="grid gap-3 sm:grid-cols-4">
          <Stat label="Trip length" value={`${computation.tripDays} day(s)`} />
          <Stat label="Per-Diem days" value={`${computation.perDiemDays} day(s)`} />
          <Stat label="Weekday rate" value={`${currency} ${band?.outsideTAWeekday ?? 0}`} />
          <Stat label="Weekend rate" value={`${currency} ${band?.outsideTAWeekend ?? 0}`} />
        </div>
        <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {draft.accommodationType === "hotel" && draft.checkOut ? (
            <>
              <b>Per-Diem runs from the day after departure to the hotel check-out date</b> ({perDiemEndDate(draft)}) ={" "}
              {computation.perDiemDays} day(s). The departure day is not counted (leaving at night, you arrive the next day),
              and with a hotel the return date is not used: coming back the morning after check-out adds no day.
            </>
          ) : computation.tripDays > 1 ? (
            <>
              <b>Per-Diem days = trip length − 1</b> ({computation.tripDays} − 1 = {computation.perDiemDays}). The departure
              day is not counted: leaving at night, you arrive the next day. So Per-Diem runs from the day after departure up to
              the return day.{draft.accommodationType === "hotel" ? " Once you enter the hotel check-out date, Per-Diem counts to that date instead." : ""}
            </>
          ) : (
            <>A trip that leaves and returns on the same day is paid <b>1 day</b> of Per-Diem.</>
          )}
        </p>
        <p className="mt-3 rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
          {computation.weekdayDays} weekday + {computation.weekendDays} weekend ={" "}
          <span className="font-semibold text-slate-900">
            <Money value={computation.perDiemAmount} currency={currency} />
          </span>
          . This already covers local transport and 3 meals, so no separate TA is claimed.
        </p>
      </Card>

      <Card title="Accommodation" subtitle={`Actual hotel bill, up to ${currency} ${tripBand?.accommodationLimit ?? 0} per night${draft.travelType === "team" ? " per traveller" : ""} for Band ${tripBandName}${tripBandName !== user.band ? " (the most senior traveller)" : ""}. A bill above the limit is claimed at the limit.`}>
        {(
          <>
            <ChoiceGrid
              value={draft.accommodationType}
              // Switching to Personal clears any hotel figures already entered,
              // so nothing is claimed for a stay with no bill.
              onChange={(v) =>
                set(
                  v === "personal"
                    ? { accommodationType: "personal", hotelName: "", checkIn: "", checkOut: "", accommodationAmount: 0 }
                    : { accommodationType: "hotel" },
                )
              }
              options={[
                { value: "hotel", label: "Hotel", description: "Stayed at a hotel — claim the bill." },
                { value: "personal", label: "Personal", description: "Stayed with family or friends — no hotel bill to claim." },
              ]}
            />
            {draft.accommodationType !== "personal" && (
              <div className="mt-5 grid gap-4 sm:grid-cols-2">
                <Field label="Hotel name" required>
                  <input className="field" value={draft.hotelName} onChange={(e) => set({ hotelName: e.target.value })} />
                </Field>
                <Field label={`Amount (${currency})`} required>
                  <input
                    type="number"
                    min={0}
                    className="field"
                    value={draft.accommodationAmount || ""}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      set({ accommodationAmount: accCapped ? Math.min(v, accLimit) : v });
                    }}
                  />
                </Field>
                {/* The hotel stay has to fall inside the trip: only days from departure to return can be
                    picked, and check-out can't be before check-in. */}
                <Field label="Check-in" required hint={draft.fromDate ? `Between ${draft.fromDate} and ${draft.toDate || draft.fromDate}.` : "Pick your departure and return dates first."}>
                  <input
                    type="date"
                    className="field"
                    value={draft.checkIn}
                    min={draft.fromDate || undefined}
                    max={draft.checkOut || draft.toDate || draft.fromDate || undefined}
                    disabled={!draft.fromDate}
                    onChange={(e) => set({ checkIn: e.target.value })}
                  />
                </Field>
                <Field label="Check-out" required>
                  <input
                    type="date"
                    className="field"
                    value={draft.checkOut}
                    min={draft.checkIn || draft.fromDate || undefined}
                    max={draft.toDate || draft.fromDate || undefined}
                    disabled={!draft.fromDate}
                    onChange={(e) => set({ checkOut: e.target.value })}
                  />
                </Field>
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-slate-50 px-4 py-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-bold text-slate-800">{value}</p>
    </div>
  );
}

// ── Step 5 ──────────────────────────────────────────────────────────────────

interface Upload {
  name: string;
  link: string;
  sizeBytes: number;
}

function StepDocuments({
  draft, set, documentTypes, payable, currency, bankAllowed, needsReceipt, user,
}: {
  draft: RequestDraft;
  set: (p: Partial<RequestDraft>) => void;
  documentTypes: string[];
  payable: number;
  currency: string;
  bankAllowed: boolean;
  /** False for a rickshaw fare or a personal-vehicle claim — neither issues one. */
  needsReceipt: boolean;
  user: SessionUser;
}) {
  // Names are only known for files uploaded in this session; a claim being
  // edited comes back with links alone, so those fall back to the URL.
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [progress, setProgress] = useState<{ name: string; pct: number }[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [maxBytes, setMaxBytes] = useState(50 * 1024 * 1024);
  const [enabled, setEnabled] = useState(true);
  const [dragging, setDragging] = useState(false);
  // Nothing to attach for a rickshaw fare or a personal-vehicle trip, so the
  // picker starts hidden rather than merely optional — an empty required-look
  // upload box was the thing people kept asking about. One click brings it
  // back for anyone who genuinely wants to attach something anyway.
  const [showUploader, setShowUploader] = useState(needsReceipt);

  // The claimant is paid only to the bKash number on their employee profile. It is shown, never
  // typed in; without one there, the claim can't go ahead until the profile is updated.
  function myBkashField(required: boolean) {
    return (
      <Field label="Your personal bKash number" required={required} hint="From your employee profile.">
        {user.accountNumber ? (
          <div className="field bg-slate-50 font-mono text-slate-800">{user.accountNumber}</div>
        ) : (
          <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            Your bKash number is not on your employee profile. Please update the bKash number in your
            Employee Profile — you can't claim until it is there.
          </p>
        )}
      </Field>
    );
  }

  useEffect(() => {
    api.uploadConfig()
      .then((c) => { setEnabled(c.enabled); setMaxBytes(c.maxBytes); })
      .catch(() => {});
  }, []);

  const maxMB = Math.round(maxBytes / 1024 / 1024);
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;
  const nameFor = (link: string) => uploads.find((u) => u.link === link)?.name || documentName(link);

  async function accept(list: FileList | null) {
    if (!list?.length) return;
    const files = Array.from(list);
    setErrors([]);

    const tooBig = files.filter((f) => f.size > maxBytes);
    if (tooBig.length) {
      setErrors(tooBig.map((f) => `${f.name} is ${mb(f.size)} — the limit is ${maxMB} MB.`));
    }
    const queue = files.filter((f) => f.size <= maxBytes);
    if (!queue.length) return;

    setProgress(queue.map((f) => ({ name: f.name, pct: 0 })));

    // Sequential on purpose: several 50 MB files at once would fight for
    // bandwidth and make every progress bar crawl.
    for (const file of queue) {
      try {
        const saved = await api.upload(file, draft.documentLinks.length + uploads.length, (fraction) => {
          setProgress((p) => p.map((x) => (x.name === file.name ? { ...x, pct: Math.round(fraction * 100) } : x)));
        });
        setUploads((u) => [...u, { name: saved.name, link: saved.link, sizeBytes: saved.sizeBytes }]);
        set({ documentLinks: [...draft.documentLinks, saved.link] });
        draft = { ...draft, documentLinks: [...draft.documentLinks, saved.link] };
      } catch (err) {
        setErrors((e) => [...e, `${file.name}: ${(err as Error).message}`]);
      } finally {
        setProgress((p) => p.filter((x) => x.name !== file.name));
      }
    }
  }

  function remove(link: string) {
    set({ documentLinks: draft.documentLinks.filter((l) => l !== link) });
    setUploads((u) => u.filter((x) => x.link !== link));
  }

  return (
    <>
      <Card
        title="Documents"
        subtitle={
          needsReceipt || showUploader
            ? "Attach tickets, bills, receipts, invoices, hotel bills or approval mail. Files are renamed with your employee ID, last name and date."
            : "Not required for this claim."
        }
      >
        <div className="space-y-4">
          {!needsReceipt && !showUploader && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-slate-50 px-4 py-3">
              <button type="button" className="btn-ghost !px-3 !py-1.5 text-xs" onClick={() => setShowUploader(true)}>
                Attach something anyway
              </button>
            </div>
          )}

          {(needsReceipt || showUploader) && (
            <>
              {!needsReceipt && (
                <Notice
                  tone="info"
                  items={["Still not required for this claim — attach one only if you have something worth keeping on file."]}
                />
              )}
              <Field
                label="Document types"
                required={needsReceipt}
                hint="Pick every type your files cover — you can select more than one."
              >
                <MultiSelect
                  options={documentTypes}
                  value={draft.documentTypes}
                  onChange={(documentTypes) => set({ documentTypes })}
                  placeholder="Select document types…"
                />
              </Field>

              {!enabled && (
                <Notice tone="warn" items={["File uploads are not available on this deployment."]} />
              )}

              <label
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => { e.preventDefault(); setDragging(false); accept(e.dataTransfer.files); }}
                className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition ${
                  dragging ? "border-brand-500 bg-brand-50" : "border-slate-300 bg-slate-50 hover:bg-slate-100"
                }`}
              >
                <FileUp size={22} className="text-slate-400" />
                <span className="text-sm font-semibold text-slate-700">Choose files, or drag them here</span>
                <span className="text-xs text-slate-500">
                  Image, PDF, Word, Excel, CSV — any type · up to {maxMB} MB each · pick as many as you need
                </span>
                <input
                  type="file"
                  multiple
                  className="hidden"
                  disabled={!enabled}
                  onChange={(e) => { accept(e.target.files); e.target.value = ""; }}
                />
              </label>
            </>
          )}

          {progress.length > 0 && (
            <ul className="space-y-2 rounded-xl border border-slate-200 p-3">
              {progress.map((p) => (
                <li key={p.name}>
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="min-w-0 flex-1 truncate font-medium text-slate-700">{p.name}</span>
                    <span className="shrink-0 tabular-nums text-slate-500">{p.pct}%</span>
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200">
                    <div className="h-full rounded-full bg-brand-600 transition-all" style={{ width: `${p.pct}%` }} />
                  </div>
                </li>
              ))}
            </ul>
          )}

          {errors.length > 0 && <Notice tone="error" items={errors} />}

          {draft.documentLinks.length > 0 && (
            <ul className="min-w-0 divide-y divide-slate-100 rounded-xl border border-slate-200">
              {draft.documentLinks.map((link) => {
                const up = uploads.find((u) => u.link === link);
                return (
                  <li key={link} className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-sm">
                    <FileText size={15} className="shrink-0 text-slate-400" />
                    <span className="min-w-0 flex-1">
                      <a
                        href={link}
                        target="_blank"
                        rel="noreferrer"
                        className="block truncate font-medium text-slate-700 hover:underline"
                        title={nameFor(link)}
                      >
                        {nameFor(link)}
                      </a>
                      {up && <span className="text-xs text-slate-400">{mb(up.sizeBytes)}</span>}
                    </span>
                    <button
                      onClick={() => remove(link)}
                      className="shrink-0 rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      aria-label="Remove"
                    >
                      <Trash2 size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>

      <Card
        title={draft.travelType === "team" ? "Where the payment goes" : "Your personal bKash number"}
        subtitle={
          draft.travelType === "team"
            ? `Team travel — each traveller is paid separately. ${draft.teamMembers.length + 1} numbers are needed.`
            : `Finance pays the approved amount here.${payable > 0 ? ` Right now that is ${currency} ${payable}.` : ""}`
        }
      >
        {/* Bank payment stays hidden until an administrator turns it on in
            Configuration, and bKash is simply the only option until then. */}
        {bankAllowed && (
          <div className="mb-5">
            <ChoiceGrid
              value={draft.payoutMethod}
              onChange={(payoutMethod) => set({ payoutMethod: payoutMethod as RequestDraft["payoutMethod"] })}
              options={[
                { value: "bkash", label: "bKash", description: "Paid to your personal bKash number." },
                { value: "bank", label: "Bank account", description: "Paid into your bank account." },
              ]}
            />
          </div>
        )}

        {draft.travelType === "team" && draft.payoutMethod !== "bank" && (
          <div className="mb-5 space-y-3 rounded-xl bg-slate-50 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Team payout numbers</p>
            {myBkashField(payable > 0)}
            {draft.teamMembers.map((m, i) => {
              const who = m.name || `Team member ${i + 1}`;
              return (
                <Field key={m.employeeId || i} label={`${who}'s bKash number`} required={payable > 0} hint="From their employee profile.">
                  {m.bkashNumber ? (
                    <div className="field bg-slate-50 font-mono text-slate-800">{m.bkashNumber}</div>
                  ) : m.bkashOnProfile === true ? (
                    <div className="field bg-slate-50 text-slate-600">On their employee profile — used when the claim is submitted</div>
                  ) : m.bkashOnProfile === false ? (
                    <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                      {who}'s bKash number is not on their employee profile. Ask them to update the bKash number in
                      their Employee Profile — this team claim can't be submitted until it is there.
                    </p>
                  ) : (
                    <div className="field bg-slate-50 text-slate-400">Checking their employee profile…</div>
                  )}
                </Field>
              );
            })}
          </div>
        )}

        {draft.payoutMethod === "bank" && bankAllowed ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Bank name" required={payable > 0}>
              <input className="field" value={draft.bankName} onChange={(e) => set({ bankName: e.target.value })} />
            </Field>
            <Field label="Account name" required={payable > 0} hint="Exactly as the bank has it.">
              <input className="field" value={draft.bankAccountName} onChange={(e) => set({ bankAccountName: e.target.value })} />
            </Field>
            <Field label="Account number" required={payable > 0}>
              <input className="field" inputMode="numeric" value={draft.bankAccountNumber} onChange={(e) => set({ bankAccountNumber: e.target.value })} />
            </Field>
            <Field label="Routing number" required={payable > 0}>
              <input className="field" inputMode="numeric" value={draft.bankRoutingNumber} onChange={(e) => set({ bankRoutingNumber: e.target.value })} />
            </Field>
            <Field label="Branch" required={payable > 0}>
              <input className="field" value={draft.bankBranch} onChange={(e) => set({ bankBranch: e.target.value })} />
            </Field>
          </div>
        ) : (
          draft.travelType !== "team" && myBkashField(payable > 0)
        )}
      </Card>

      <Card title="Note for the approvers">
        <textarea
          className="field min-h-24"
          value={draft.employeeNote}
          onChange={(e) => set({ employeeNote: e.target.value })}
          placeholder="Anything your line manager, Administration or Finance should know."
        />
      </Card>
    </>
  );
}

// ── Live summary rail ───────────────────────────────────────────────────────

function LiveSummary({
  computation, currency, draft, user, policy,
}: { computation: ReturnType<typeof computeRequest>; currency: string; draft: RequestDraft; user: SessionUser; policy: Policy }) {
  // Collapsed by default on phones: the running total stays visible without
  // pushing the actual form off the screen. Always open from lg up.
  const [open, setOpen] = useState(false);

  // Per-Diem is the only line split per traveller — everything else
  // (transport, accommodation, rent-a-car…) is a single receipt or a flat
  // amount for the whole group, so only this one gets an itemised breakdown.
  // Each person's own cut comes from their own "office meal taken?" answer —
  // never a team total divided evenly, or one person's answer would look
  // like it changed everyone's amount.
  const isTeam = draft.travelType === "team" && draft.teamMembers.length > 0;
  const ownPerDiem = (mealTaken: boolean) => insidePerTravellerAmount(policy, computation.workingHours, mealTaken);
  const requesterPerDiem = ownPerDiem(draft.dualWorkstation ? true : draft.officeMealTaken);

  // Inside city each traveller's Per-Diem depends on their own meal answer, so it is itemised;
  // outside city it is the same for everyone and is covered by the per-person shares below.
  const teamPerDiemBreakdown = isTeam && draft.scope === "inside" && (computation.perDiemAmount > 0 || computation.lunchAllowance > 0);

  // What each traveller is actually paid on a team claim — the same split the server makes on submit.
  const shares = isTeam
    ? teamPayoutSplit({
        ...draft,
        employeeId: user.employeeId,
        employeeName: user.name,
        band: user.band,
        taAmount: computation.taAmount,
        perDiemAmount: computation.perDiemAmount,
        perDiemDays: computation.perDiemDays,
        lunchAllowance: computation.lunchAllowance,
        accommodationAmount: computation.accommodationAmount,
        otherAmount: computation.otherAmount,
        totalClaim: computation.totalClaim,
        advanceRequested: computation.advanceRequested,
        finalPayable: computation.finalPayable,
        approvedAmount: 0,
      } as unknown as RequestRecord, policy)
    : [];
  const breakdownLabel = computation.perDiemAmount > 0 ? "Per-Diem" : "Lunch allowance";
  const breakdownTotal = computation.perDiemAmount > 0 ? computation.perDiemAmount : computation.lunchAllowance;

  const lines: [string, number][] = [
    // Rent-a-car and Flight are trips too now, so their cost is already
    // folded into Transportation — showing them again here would look like
    // it was charged twice.
    ["Transportation", computation.taAmount],
    ...(teamPerDiemBreakdown ? [] : [
      ["Per-Diem", computation.perDiemAmount] as [string, number],
      ["Lunch allowance", computation.lunchAllowance] as [string, number],
    ]),
    ["Accommodation", computation.accommodationAmount],
    ["Other", computation.otherAmount],
  ];
  const hasLines = lines.some(([, v]) => v > 0) || teamPerDiemBreakdown;

  const body = (
    <>
      <div className="space-y-2 px-4 py-4 text-sm sm:px-5">
        {teamPerDiemBreakdown && (
          <div>
            <span className="mb-1 block text-slate-600">{breakdownLabel}</span>
            <div className="space-y-1 border-l-2 border-slate-100 pl-3">
              <div className="flex justify-between gap-3 text-xs">
                <span className="text-slate-500">{user.name} (you)</span>
                <span className="text-slate-700"><Money value={requesterPerDiem} currency={currency} /></span>
              </div>
              {draft.teamMembers.map((m, i) => (
                <div key={m.employeeId || i} className="flex justify-between gap-3 text-xs">
                  <span className="text-slate-500">{m.name || `Team member ${i + 1}`}</span>
                  <span className="text-slate-700"><Money value={ownPerDiem(m.officeMealTaken)} currency={currency} /></span>
                </div>
              ))}
            </div>
            <div className="mt-1.5 flex justify-between gap-3">
              <span className="text-xs font-medium text-slate-500">{breakdownLabel} total</span>
              <span className="font-medium text-slate-800"><Money value={breakdownTotal} currency={currency} /></span>
            </div>
          </div>
        )}
        {lines.filter(([, v]) => v > 0).map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <span className="text-slate-600">{label}</span>
            <span className="font-medium text-slate-800"><Money value={value} currency={currency} /></span>
          </div>
        ))}
        {!hasLines && <p className="text-slate-400">Nothing calculated yet.</p>}
        <div className="mt-3 flex justify-between gap-3 border-t border-slate-200 pt-3">
          <span className="font-semibold text-slate-700">{isTeam ? "Team total" : "Total claim"}</span>
          <span className="font-bold text-slate-900"><Money value={computation.totalClaim} currency={currency} /></span>
        </div>
        {computation.advanceRequested > 0 && (
          <>
            <div className="flex justify-between gap-3">
              <span className="text-slate-600">Less advance</span>
              <span className="font-medium text-rose-600">
                − <Money value={computation.advanceRequested} currency={currency} />
              </span>
            </div>
            <div className="flex justify-between gap-3 border-t border-slate-200 pt-2">
              <span className="font-semibold text-slate-700">Final payable</span>
              <span className="font-bold text-emerald-600"><Money value={computation.finalPayable} currency={currency} /></span>
            </div>
          </>
        )}
        {isTeam && computation.totalClaim > 0 && (
          <div className="mt-3 border-t border-slate-200 pt-3">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">Each person gets</span>
            <div className="space-y-1">
              {shares.map((s, i) => (
                <div key={s.employeeId || i} className="flex justify-between gap-3">
                  <span className="min-w-0 text-slate-600">{i === 0 ? `${s.name} (you)` : s.name || `Team member ${i}`}</span>
                  <span className="shrink-0 font-medium text-slate-800"><Money value={s.amount} currency={currency} /></span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="space-y-3 px-4 pb-4 sm:px-5">
        <Notice tone="error" title="Fix before submitting" items={computation.errors} />
        <Notice tone="warn" title="Needs attention" items={computation.warnings} />
        <Notice tone="info" title="How this was calculated" items={computation.notes} />
      </div>
    </>
  );

  return (
    <aside className="order-first lg:sticky lg:top-6 lg:order-none lg:self-start">
      <div className="card overflow-hidden">
        {/* Phone header doubles as the toggle; desktop is a plain title. */}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex w-full items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3 text-left lg:cursor-default lg:px-5"
        >
          <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Live calculation</span>
          <span className="flex items-center gap-2">
            <span className="text-sm font-bold text-slate-900 lg:hidden">
              <Money value={computation.totalClaim} currency={currency} />
            </span>
            {computation.errors.length > 0 && (
              <span className="flex size-5 items-center justify-center rounded-full bg-rose-500 text-[10px] font-bold text-white lg:hidden">
                {computation.errors.length}
              </span>
            )}
            <ChevronDown
              size={16}
              className={`text-slate-400 transition-transform lg:hidden ${open ? "rotate-180" : ""}`}
            />
          </span>
        </button>

        <div className={open ? "block" : "hidden lg:block"}>{body}</div>
      </div>
    </aside>
  );
}
