/**
 * The policy engine.
 *
 * Pure functions only — no I/O — so the Express API and the React client run
 * exactly the same rules. The client uses it to hide ineligible options and
 * preview amounts live; the server re-runs it on submit and is authoritative.
 *
 * Nothing here hard-codes a rate, a limit or a band's transport list: every
 * number comes out of the `Policy` object, which is loaded from the
 * admin-editable Config / BandPolicy tabs.
 */

import type {
  BandPolicy, ClaimType, Computation, Leg, Policy, RequestDraft, RequestRecord, Scope, SessionUser,
} from "./types.js";

// ── small helpers ───────────────────────────────────────────────────────────

export function cfgNum(policy: Policy, key: string, fallback: number): number {
  const raw = policy.config[key];
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) ? n : fallback;
}

export function cfgStr(policy: Policy, key: string, fallback = ""): string {
  const raw = policy.config[key];
  return raw === undefined || raw === "" ? fallback : raw;
}

export function money(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * A place name reduced to what identifies it, so "10MS HQ", "HQ" and "10 Minute School Head Office"
 * count as the same place, and "Mirpur LC" as "Mirpur Learning Center".
 */
export function canonicalPlace(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/10\s*minutes?\s*school|10\s*ms/g, " ")
    .replace(/head\s*quarters?|head\s*office/g, "hq")
    .replace(/learning\s*(center|centre)/g, "lc")
    .replace(/[^a-z0-9]+/g, "");
}

/** Seniority, most senior first. */
const BAND_SENIORITY = ["A", "B", "C1", "C2", "D", "E"];

/**
 * The band a trip is judged by. Alone, it is the traveller's own. On a team trip it is the most
 * senior band in the party, so the submitter being junior never costs the team an entitlement the
 * senior traveller has (accommodation limit, flight, car pool, transport options). Per-Diem is
 * the exception: each person is still paid at their own band's rate.
 */
export function partyBand(userBand: string, travelType: string, memberBands: string[] = []): string {
  if (travelType !== "team") return userBand;
  const rank = (b: string) => {
    const i = BAND_SENIORITY.indexOf(String(b || "").trim().toUpperCase());
    return i === -1 ? BAND_SENIORITY.length : i;
  };
  return [userBand, ...memberBands].reduce((best, b) => (b && rank(b) < rank(best) ? b : best), userBand);
}

export function bandPolicy(policy: Policy, band: string): BandPolicy | undefined {
  return policy.bands.find((b) => b.band.toUpperCase() === String(band || "").toUpperCase());
}

/** Bangladesh weekend: Friday and Saturday. */
export function isWeekend(date: string | Date): boolean {
  const d = typeof date === "string" ? new Date(`${date}T00:00:00`) : date;
  if (Number.isNaN(d.getTime())) return false;
  const day = d.getDay();
  return day === 5 || day === 6;
}

/** Inclusive day span between two ISO dates, split into weekday / weekend. */
/** Today, as the plain date the sheet stores. */
export function todayISO(): string {
  // The organisation's own calendar day, not the server/browser's — a raw
  // toISOString() reflects UTC, so a submission in the small hours of the
  // morning in Bangladesh (UTC+6) would see "yesterday" and every date-window
  // check (the 7-day claim window, notice periods, all of it) would be off by
  // a day for as long as UTC hasn't rolled over yet.
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
}

/** Whole days from one plain date to another; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00`).getTime();
  const b = new Date(`${to}T00:00:00`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * Shifts a plain ISO date by a number of calendar days — negative moves it
 * earlier. Done entirely in UTC (construct with a trailing Z, shift with
 * setUTCDate, read back with toISOString) rather than the browser's local
 * timezone — a local midnight in Bangladesh (UTC+6) re-serialised through
 * toISOString() lands on the previous UTC day, quietly shifting every date
 * this feeds (the claim-window calendar's earliest pickable date, among
 * others) a day too early for anyone browsing from a positive UTC offset.
 */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daySpan(fromDate: string, toDate: string): { total: number; weekday: number; weekend: number } {
  const from = new Date(`${fromDate}T00:00:00`);
  const to = new Date(`${toDate || fromDate}T00:00:00`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) {
    return { total: 0, weekday: 0, weekend: 0 };
  }
  let weekday = 0;
  let weekend = 0;
  const cur = new Date(from);
  while (cur <= to) {
    if (isWeekend(cur)) weekend += 1;
    else weekday += 1;
    cur.setDate(cur.getDate() + 1);
  }
  return { total: weekday + weekend, weekday, weekend };
}

/**
 * The days an outside-city Per-Diem is paid for: trip length − 1. The departure day is not
 * counted (leaving at night, you arrive the next day), so the paid days run from the day after
 * departure up to the return day — the same as the number of nights away. A trip that comes
 * back the same day still earns one day.
 */
export function outsidePerDiemSpan(fromDate: string, toDate: string): { total: number; weekday: number; weekend: number } {
  const to = toDate || fromDate;
  if (!fromDate || daysBetween(fromDate, to) < 0) return { total: 0, weekday: 0, weekend: 0 };
  return daysBetween(fromDate, to) >= 1 ? daySpan(addDays(fromDate, 1), to) : daySpan(fromDate, fromDate);
}

/**
 * The last day an outside-city Per-Diem runs to. With a hotel it is the hotel's check-out date:
 * coming back the morning after check-out does not add a day. With a personal stay (no bill to
 * date it) it is the return date. Never later than the return date.
 */
export function perDiemEndDate(t: { accommodationType: string; checkOut: string; toDate: string; fromDate: string }): string {
  const ret = t.toDate || t.fromDate;
  if (t.accommodationType !== "hotel" || !t.checkOut) return ret;
  return t.checkOut < ret ? t.checkOut : ret;
}

/** Business days (Sun–Thu) strictly between today and a future date. */
export function businessDaysUntil(target: string, from: Date = new Date()): number {
  const end = new Date(`${target}T00:00:00`);
  if (Number.isNaN(end.getTime())) return 0;
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  if (end <= start) return 0;
  let count = 0;
  const cur = new Date(start);
  cur.setDate(cur.getDate() + 1);
  while (cur <= end) {
    if (!isWeekend(cur)) count += 1;
    cur.setDate(cur.getDate() + 1);
  }
  return count;
}

/** Adds N business days to a date, returning an ISO date string. */
export function addBusinessDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return "";
  let left = days;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    if (!isWeekend(d)) left -= 1;
  }
  return d.toISOString().slice(0, 10);
}

/** Decimal hours between two HH:MM times; an end before the start wraps midnight. */
export function workingHours(start: string, end: string): number {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  if ([sh, sm, eh, em].some((v) => !Number.isFinite(v))) return 0;
  let mins = eh * 60 + em - (sh * 60 + sm);
  if (mins < 0) mins += 24 * 60;
  return Math.round((mins / 60) * 100) / 100;
}

/** Config key: the bands whose ride sharing (Pathao / Uber) may be a CNG or car even when travelling alone. */
export const RIDE_SHARE_ANY_VEHICLE_BANDS_KEY = "RIDE_SHARING_ANY_VEHICLE_BANDS";

/**
 * The vehicles a ride-sharing trip may be. A team can take a bike, CNG or car. Alone it is a bike,
 * except for the bands named in RIDE_SHARING_ANY_VEHICLE_BANDS (A and B unless Admin changes it),
 * who may also take a CNG or car, and for a woman of any band, who may also take a CNG.
 * On a team trip `band` is the team's most senior band.
 */
export function rideShareVehicles(policy: Policy, band: string, travelType: string, gender = ""): string[] {
  const all = ["Bike", "CNG", "Car"];
  if (travelType === "team") return all;
  const bands = cfgStr(policy, RIDE_SHARE_ANY_VEHICLE_BANDS_KEY, "A,B")
    .split(",").map((b) => b.trim().toUpperCase()).filter(Boolean);
  if (bands.includes(String(band || "").trim().toUpperCase())) return all;
  return isFemaleGender(gender) ? ["Bike", "CNG"] : ["Bike"];
}

/** Config key for the flat personal-vehicle rate, BDT per km. */
export const PERSONAL_VEHICLE_RATE_KEY = "PERSONAL_VEHICLE_RATE_PER_KM";
/** Used when the Config row is missing or blank. */
export const PERSONAL_VEHICLE_RATE_DEFAULT = 20;

/** The flat BDT per km an administrator sets in Config (20 unless changed): 5 km at 20 = 100. */
export function personalVehicleRate(policy: Policy): number {
  const n = cfgNum(policy, PERSONAL_VEHICLE_RATE_KEY, PERSONAL_VEHICLE_RATE_DEFAULT);
  return n > 0 ? n : PERSONAL_VEHICLE_RATE_DEFAULT;
}

/**
 * BDT per km for a personal-vehicle claim: the flat Config rate. Null until the person has an
 * approved bike registered, so nobody claims a personal-vehicle trip without one.
 */
export function personalVehicleRateFor(policy: Policy, user: SessionUser): number | null {
  const v = user.registeredVehicle;
  // Only a bike can be claimed as a personal vehicle — a car registered earlier is not priced.
  if (!v || v.vehicleType !== "Bike") return null;
  return personalVehicleRate(policy);
}

/**
 * One traveller's outside-city Per-Diem, from THEIR OWN band: weekdays at the band's weekday rate
 * plus weekend days at its weekend rate. On a team trip each person is paid their own band's rate,
 * so two travellers of different bands do not get the same figure.
 */
export function outsidePerDiemFor(policy: Policy, bandName: string, fromDate: string, toDate: string): number {
  const b = bandPolicy(policy, bandName);
  const span = outsidePerDiemSpan(fromDate, toDate);
  return money(span.weekday * (b?.outsideTAWeekday ?? 0) + span.weekend * (b?.outsideTAWeekend ?? 0));
}

/**
 * Whether a new claim waits until the person, and every teammate on it, has no claim left that is
 * not yet paid and confirmed received.
 * On unless an administrator sets SETTLE_BEFORE_NEW_CLAIM to No.
 */
export function settleBeforeNewClaim(policy: Policy): boolean {
  return String(cfgStr(policy, "SETTLE_BEFORE_NEW_CLAIM", "Yes")).trim().toLowerCase() !== "no";
}

/** Whether administrators have opened bank payment as an alternative to bKash. */
export function bankPayoutAllowed(policy: Policy): boolean {
  return String(cfgStr(policy, "ALLOW_BANK_PAYOUT", "No")).trim().toLowerCase() === "yes";
}

export function cityZone(policy: Policy, city: string): "Inside" | "Outside" | "" {
  return policy.cities.find((c) => c.city === city)?.zone ?? "";
}

// ── transport eligibility ───────────────────────────────────────────────────

export interface EligibilityContext {
  band: string;
  gender: string;
  scope: Scope;
  travelType: "individual" | "team";
  /** Total travellers including the requester. */
  teamSize: number;
  /** Genders of the other travellers, so the party can be assessed as a whole. */
  teamGenders?: string[];
  /** Transport taken outside band policy because the trip demanded it. */
  exceptionClaimed?: boolean;
  carSpecialApproval: boolean;
}

export interface ModeOption {
  mode: string;
  label: string;
  enabled: boolean;
  /** Why a visible-but-locked option is locked. Empty when enabled. */
  reason: string;
  requiresReceipt: boolean;
}

/**
 * The set of transport options a given employee may pick, already filtered by
 * band, gender and team size. Options the policy forbids outright are dropped;
 * options that merely need an extra condition come back disabled with a reason,
 * so the employee understands the rule instead of hunting for a missing button.
 */
const isFemaleGender = (g: string | undefined): boolean =>
  String(g || "").toLowerCase().startsWith("f");

/**
 * Whether a woman is travelling — as the claimant, or anywhere in the team.
 *
 * Every mode of transport opens for her regardless of band, flight aside, and
 * that holds for the whole party: a team is only as safe as its least safe
 * journey, so one female traveller opens the options for the trip.
 */
export function femaleTravelling(gender: string, travelType: string, teamGenders: string[] = []): boolean {
  if (isFemaleGender(gender)) return true;
  return travelType === "team" && teamGenders.some(isFemaleGender);
}

export function eligibleModes(policy: Policy, ctx: EligibilityContext): ModeOption[] {
  const band = bandPolicy(policy, ctx.band);
  const spec = (mode: string) => policy.modes.find((m) => m.mode === mode);
  const label = (mode: string) => spec(mode)?.label || mode;
  const out: ModeOption[] = [];
  const push = (mode: string, enabled: boolean, reason = "") => {
    const s = spec(mode);
    if (!s) return;
    out.push({ mode, label: label(mode), enabled, reason, requiresReceipt: s.requiresReceipt });
  };

  if (ctx.scope === "inside") {
    // An exception opens the same doors a female traveller has: the band list
    // stops narrowing the options, and the reason goes to the approver.
    const female = femaleTravelling(ctx.gender, ctx.travelType, ctx.teamGenders) || !!ctx.exceptionClaimed;
    const allowed = (isFemaleGender(ctx.gender) ? band?.modesFemale : band?.modesMale) ?? [];
    const teamMin = cfgNum(policy, "TEAM_CAR_MIN_MEMBERS", 3);

    // No separate Bike option: a bike is taken through Ride Sharing (Pathao / Uber), or as your own
    // registered bike under Personal Vehicle.
    for (const mode of ["Rickshaw", "CNG", "Car"]) {
      // A woman travelling may take any of these whatever her band says, and
      // whatever the team is short of.
      const inBand = female || allowed.includes(mode);
      if (mode === "Car") {
        // Car is the only option with conditions layered on top of the band list.
        if (female) {
          push("Car", true);
        } else if (ctx.travelType === "team") {
          if (ctx.teamSize >= teamMin) push("Car", true);
          else push("Car", false, `Car needs at least ${teamMin} travellers — currently ${ctx.teamSize}.`);
        } else if (inBand) {
          push("Car", true);
        } else if (ctx.carSpecialApproval) {
          push("Car", true, "");
        } else {
          push("Car", false, "Your band needs pre-approval for Car. Tick “Car pre-approved” to claim it.");
        }
        continue;
      }
      // A rickshaw seats two. Three travellers cannot share one, whatever the
      // band list says.
      if (mode === "Rickshaw" && ctx.teamSize > 2) {
        push("Rickshaw", false, `Rickshaw seats two — there are ${ctx.teamSize} of you.`);
        continue;
      }
      if (inBand) push(mode, true);
    }

    // Any other inside-city mode an administrator added under Lists → TransportMode (Metro Rail,
    // say) is offered when the band's list names it, by its value or its label. Spaces and case
    // don't matter, so "Metro Rail" in BandPolicy matches a "MetroRail" row.
    const key = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
    const handled = new Set(["Rickshaw", "Bike", "CNG", "Car", "CompanyVehicle", "PersonalVehicle", "RideSharing"]);
    // A woman travelling, or a claimed exception, gets the female list for these too.
    const extraAllowed = new Set([...allowed, ...(female ? band?.modesFemale ?? [] : [])].map(key));
    for (const s of policy.modes) {
      if (s.scope === "Outside" || handled.has(s.mode)) continue;
      if (extraAllowed.has(key(s.mode)) || extraAllowed.has(key(s.label))) push(s.mode, true);
    }

    push("CompanyVehicle", true);
    push("PersonalVehicle", true);
    push("RideSharing", true);
    // Which vehicles the ride may be, said in the option itself.
    const rs = out.find((o) => o.mode === "RideSharing");
    if (rs) rs.label = `Ride Sharing — ${rideShareVehicles(policy, ctx.band, ctx.travelType, ctx.gender).join(" / ")} (Pathao / Uber)`;
    return out;
  }

  // Outside city. A personal vehicle is an inside-city option only.
  for (const s of policy.modes) {
    if (s.scope === "Inside") continue;
    if (s.mode === "PersonalVehicle") continue;
    if (s.mode === "Flight") {
      if (band?.flightEligible) push("Flight", true);
      else push("Flight", false, `Flight is not available for Band ${ctx.band}.`);
      continue;
    }
    if (s.mode === "RentACar") {
      const minTravellers = cfgNum(policy, "RENT_A_CAR_MIN_HEADCOUNT", 3);
      if (ctx.travelType !== "team") {
        push("RentACar", false, "Rent-a-car needs a team pooling together — not available for individual travel.");
      } else if (ctx.teamSize < minTravellers) {
        push("RentACar", false, `Rent-a-car needs at least ${minTravellers} travellers — currently ${ctx.teamSize}.`);
      } else if (band?.carPoolEligible || femaleTravelling(ctx.gender, ctx.travelType, ctx.teamGenders) || ctx.exceptionClaimed) {
        push("RentACar", true);
      } else {
        push("RentACar", false, `Rent-a-car pooling is not available for Band ${ctx.band}.`);
      }
      continue;
    }
    push(s.mode, true);
  }
  return out;
}

// ── the calculation ─────────────────────────────────────────────────────────


/**
 * Turns a draft plus the employee's profile into every amount, note, warning
 * and blocking error. Callers show `errors` as hard blocks (submit disabled)
 * and `warnings` as things an approver will have to look at.
 */
/**
 * Priced per traveller — each person needs their own seat/ticket, so the
 * amount entered for one of these legs is per head, multiplied out by the
 * party size. Everything else (a shared rickshaw or CNG, a pooled
 * rent-a-car, a personal or company vehicle) is one cost for the whole
 * party regardless of how many are on the trip.
 */
export const PER_TRAVELLER_MODES = new Set(["Bus", "Train", "Flight"]);

/**
 * One inside-city traveller's own Per-Diem — never a team total divided evenly. Under the
 * minimum hours nothing is paid: no Per-Diem and no lunch allowance. Shared
 * by computeRequest and by the client's live preview / claim-summary
 * displays, so a per-traveller figure shown anywhere always means the same
 * thing: what THIS person's own answer actually earned them.
 */
export function insidePerTravellerAmount(policy: Policy, hours: number, officeMealTaken: boolean): number {
  const minHours = cfgNum(policy, "PER_DIEM_MIN_HOURS", 5);
  if (hours >= minHours) {
    const perHead = cfgNum(policy, "PER_DIEM_AMOUNT", 250);
    const mealDeduction = cfgNum(policy, "OFFICE_MEAL_DEDUCTION", 75);
    return Math.max(0, money(perHead - (officeMealTaken ? mealDeduction : 0)));
  }
  return 0;
}

/**
 * `correctionFrom`: the claim is being resubmitted after it was sent back for correction, and this is
 * the day its travel ended. The filing window does not apply to a correction (it was filed on time
 * before it came back), as long as the date is not moved earlier than that day.
 */
export interface ComputeOptions { correctionFrom?: string }

export function computeRequest(policy: Policy, rawDraft: RequestDraft, user: SessionUser, opts: ComputeOptions = {}): Computation {
  // Every claim is a reimbursement, outside city included: no company arrangement and no advance,
  // whatever an older draft or a hand-made request says.
  // The claimant's bKash number is always the one on their employee profile; it is never typed in.
  const draft: RequestDraft = {
    ...rawDraft, arrangement: "self", advanceWanted: false, advanceType: "", advanceRequested: 0,
    bkashNumber: user.accountNumber || "",
  };
  const notes: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const band = bandPolicy(policy, user.band);
  if (!band) errors.push(`No policy is configured for Band "${user.band}". Contact Administration.`);
  // What the trip is entitled to is judged by its most senior traveller; see partyBand.
  const tripBandName = partyBand(user.band, draft.travelType, draft.teamMembers.map((m) => m.band));
  const tripBand = bandPolicy(policy, tripBandName);

  // An administrator can restrict one person from raising new inside-city
  // claims specifically — they can still see every claim as normal, and
  // outside-city travel is untouched.
  if (draft.scope === "inside" && user.insideCityBlocked) {
    errors.push("You can't apply for inside-city travel. Contact Administration if this needs to change.");
  }

  const span = daySpan(draft.fromDate, draft.toDate || draft.fromDate);
  const tripDays = span.total;
  const hours = workingHours(draft.startTime, draft.endTime);

  const teamSize = draft.travelType === "team" ? draft.teamMembers.length + 1 : 1;
  // Company Arrangement is paid by the company directly — transport,
  // accommodation, nothing here is out of the employee's pocket to reclaim.
  const companyArranged = draft.scope === "outside" && draft.arrangement === "company";

  // ── Transportation ────────────────────────────────────────────────────────
  // Every mode is picked per trip now, so there is nothing left to branch on
  // here — a leg's own amount (already worked out, per-vehicle or per-ticket,
  // by whichever picker asked for it) is all this adds up. A company vehicle
  // leg is zeroed out regardless of what is stored against it, in case
  // anything ever slips through the picker with a stray amount — the same
  // goes for every leg at once under Company Arrangement.
  let fuelRate = 0;
  const legTotal = companyArranged ? 0 : draft.legs.reduce((sum, l) => {
    if (l.mode === "CompanyVehicle") return sum;
    const multiplier = teamSize > 1 && PER_TRAVELLER_MODES.has(l.mode) ? teamSize : 1;
    return sum + (Number(l.amount) || 0) * multiplier;
  }, 0);
  const taAmount = money(legTotal);
  if (draft.scope === "inside" && legTotal > 0) {
    notes.push("Inside-city transport is reimbursed against actual receipts where one is issued.");
  } else if (draft.scope === "outside" && legTotal > 0) {
    notes.push("Intercity travel is reimbursed at actual against tickets/receipts.");
  }
  if (draft.legs.some((l) => l.mode === "CompanyVehicle")) {
    notes.push("A company vehicle leg is not reimbursed.");
  }
  if (draft.legs.some((l) => l.mode === "PersonalVehicle")) {
    // The rate itself was already worked out per-leg from the employee's own
    // approved vehicle — this just gates the trip on that vehicle existing.
    if (!user.registeredVehicle) {
      errors.push("Register your vehicle and get it approved by HR or Admin before claiming a personal-vehicle trip.");
    } else if (user.registeredVehicle.vehicleType !== "Bike") {
      errors.push("Only a personal bike can be claimed — a car is not reimbursed as a personal vehicle.");
    } else {
      const rate = personalVehicleRateFor(policy, user);
      if (rate !== null) fuelRate = rate;
    }
  }

  // ── Per-Diem and lunch ────────────────────────────────────────────────────
  let perDiemEligible = false;
  let perDiemDays = 0;
  // The weekday/weekend split the Per-Diem is paid on (outside city: trip length − 1).
  let perDiemSpan = span;
  let perDiemAmount = 0;
  let lunchEligible = false;
  let lunchAllowance = 0;

  // A dual-workstation day always counts as a company-meal day.
  const officeMeal = draft.dualWorkstation ? true : draft.officeMealTaken;

  if (draft.scope === "outside") {
    const taken = policy.routes.find((r) => r.value === draft.route);
    if (taken) {
      notes.push(
        `Outside-city travel ${taken.from} to ${draft.city || taken.to} — per-diem, accommodation and intercity fare rules apply instead of the inside-city ones.`,
      );
    }
    // Paid from the day after departure (the departure day is not counted, see outsidePerDiemSpan)
    // to the hotel check-out date, or to the return date for a personal stay.
    const perDiemEnd = perDiemEndDate(draft);
    const byCheckOut = perDiemEnd !== (draft.toDate || draft.fromDate);
    const pd = outsidePerDiemSpan(draft.fromDate, perDiemEnd);
    perDiemEligible = pd.total > 0;
    perDiemDays = pd.total;
    perDiemSpan = pd;
    // Each traveller is paid at their own band's rate.
    const perHead = money(pd.weekday * (band?.outsideTAWeekday ?? 0) + pd.weekend * (band?.outsideTAWeekend ?? 0));
    const travellerBands = [user.band, ...draft.teamMembers.map((m) => m.band)];
    perDiemAmount = money(
      travellerBands.reduce((sum, b) => sum + outsidePerDiemFor(policy, b, draft.fromDate, perDiemEnd), 0),
    );
    if (perDiemEligible) {
      notes.push(
        byCheckOut
          ? `Per-Diem is paid for ${pd.total} day(s): from the day after departure to the hotel check-out date (${perDiemEnd}), not the return date.`
          : tripDays > 1
            ? `Per-Diem is paid for ${pd.total} day(s): the ${tripDays}-day trip minus 1, because the departure day is not counted.`
            : "Per-Diem is paid for 1 day: a same-day trip still earns one day.",
      );
      if (teamSize > 1) {
        const parts = travellerBands.map((b) => `Band ${b} ${outsidePerDiemFor(policy, b, draft.fromDate, perDiemEnd)}`);
        notes.push(
          `Outside-city Per-Diem, each traveller at their own band's rate: ${parts.join(" + ")} = ${perDiemAmount}. ` +
          "This already covers local transport and 3 meals.",
        );
      } else {
        notes.push(
          `Outside-city Per-Diem for Band ${user.band}: ${pd.weekday} weekday × ${band?.outsideTAWeekday ?? 0} + ${pd.weekend} weekend × ${band?.outsideTAWeekend ?? 0} = ${perHead} each` +
          ". This already covers local transport and 3 meals.",
        );
      }
    }
  } else {
    const minHours = cfgNum(policy, "PER_DIEM_MIN_HOURS", 5);
    // "Office meal taken?" is answered per traveller on a team claim — one
    // person's lunch being covered says nothing about anyone else's — so
    // each person's own cut is worked out from their own answer, not a
    // single toggle applied to the whole party.
    const travellerMeals = [officeMeal, ...draft.teamMembers.map((m) => m.officeMealTaken)];
    if (hours >= minHours) {
      perDiemEligible = true;
      perDiemDays = 1;
      const perHead = cfgNum(policy, "PER_DIEM_AMOUNT", 250);
      const mealDeduction = cfgNum(policy, "OFFICE_MEAL_DEDUCTION", 75);
      perDiemAmount = money(
        travellerMeals.reduce((sum, mealTaken) => sum + insidePerTravellerAmount(policy, hours, mealTaken), 0),
      );
      const anyMeal = travellerMeals.some(Boolean);
      notes.push(
        `Worked ${hours} hours (≥ ${minHours}) — Per-Diem ${perHead} each` +
        (anyMeal ? `, minus ${mealDeduction} for whoever had the office meal` : "") +
        (teamSize > 1 ? ` — ${teamSize} travellers, ${perDiemAmount} total` : "") +
        " approved automatically.",
      );
    } else if (hours > 0) {
      // Under the threshold nothing is paid for the day: no Per-Diem and no lunch allowance.
      notes.push(`Worked ${hours} hours (< ${minHours}) — no Per-Diem and no lunch allowance.`);
    }
  }

  if (draft.dualWorkstation) {
    notes.push(`Dual workstation (${draft.dualWorkstationType || "unspecified"}) — TA and Per-Diem are allowed, company meal is assumed, duplicate meal claims are blocked.`);
    if (!draft.dualWorkstationType) errors.push("Select a dual-workstation reason.");
  }

  // ── Accommodation ─────────────────────────────────────────────────────────
  const nights = draft.checkIn && draft.checkOut
    ? Math.max(1, Math.round((new Date(`${draft.checkOut}T00:00:00`).getTime() - new Date(`${draft.checkIn}T00:00:00`).getTime()) / 86_400_000))
    : 0;
  const perNightLimit = tripBand?.accommodationLimit ?? 0;
  // The limit is per traveller per night, so a team's hotel bill is judged against everyone's share.
  const accommodationLimit = money(perNightLimit * (nights || 1) * teamSize);
  // Company Arrangement is paid by the company directly — the employee has
  // nothing to claim, so no hotel details are asked for or required.
  let accommodationAmount = draft.accommodationType === "personal" || companyArranged
    ? 0
    : money(Number(draft.accommodationAmount) || 0);

  if (draft.scope === "outside" && !companyArranged && draft.accommodationType === "hotel") {
    if (!draft.hotelName.trim()) errors.push("Hotel name is required.");
    if (!(Number(draft.accommodationAmount) > 0)) errors.push("Enter the hotel amount.");
    if (!draft.checkIn || !draft.checkOut) errors.push("Check-in and check-out dates are required.");
  }
  // A hotel stay has to fall inside the trip, from the departure date to the return date.
  if (draft.scope === "outside" && draft.accommodationType === "hotel" && draft.fromDate) {
    const ret = draft.toDate || draft.fromDate;
    const outsideTrip = (d: string) => !!d && (d < draft.fromDate || d > ret);
    if (outsideTrip(draft.checkIn) || outsideTrip(draft.checkOut)) {
      errors.push(`Hotel check-in and check-out must be between your departure (${draft.fromDate}) and return (${ret}) dates.`);
    }
    if (draft.checkIn && draft.checkOut && draft.checkOut < draft.checkIn) {
      errors.push("Hotel check-out can't be before check-in.");
    }
  }
  if (accommodationAmount > 0) {
    if (draft.scope !== "outside") {
      errors.push("Accommodation can only be claimed for outside-city travel.");
      accommodationAmount = 0;
    } else {
      // A chosen hotel stay is already checked above; this covers a figure entered without choosing.
      if (draft.accommodationType !== "hotel") {
        if (!draft.hotelName) errors.push("Hotel name is required for an accommodation claim.");
        if (!draft.checkIn || !draft.checkOut) errors.push("Check-in and check-out dates are required for an accommodation claim.");
      }
      if (accommodationAmount > accommodationLimit && accommodationLimit > 0) {
        // Not an error: the claim is simply held at the limit, the way a rent-a-car fare is.
        warnings.push(
          `Accommodation ${accommodationAmount} is over the Band ${tripBandName} limit of ${perNightLimit}/night × ${nights || 1} night(s)${teamSize > 1 ? ` × ${teamSize} travellers` : ""} = ${accommodationLimit}, so ${accommodationLimit} is claimed.`,
        );
        accommodationAmount = accommodationLimit;
      } else if (accommodationLimit > 0) {
        notes.push(`Accommodation within the Band ${tripBandName} limit (${perNightLimit}/night × ${nights || 1}${teamSize > 1 ? ` × ${teamSize} travellers` : ""} = ${accommodationLimit}).`);
      }
    }
  }

  // ── Rent-a-car / car pool ─────────────────────────────────────────────────
  // Picked per trip like everything else now, so its rules apply per leg —
  // "the 6000 limit" was always a one-way limit, which is exactly what one
  // rent-a-car leg is.
  const rentACarLegs = draft.legs.filter((l) => l.mode === "RentACar");
  const rentACarAmount = money(rentACarLegs.reduce((s, l) => s + (Number(l.amount) || 0), 0));
  if (rentACarLegs.length) {
    const minHead = cfgNum(policy, "RENT_A_CAR_MIN_HEADCOUNT", 3);
    const limit = cfgNum(policy, "RENT_A_CAR_LIMIT", 6000);
    const head = Number(draft.rentACarHeadcount) || 0;
    const femaleParty = femaleTravelling(user.gender, draft.travelType, draft.teamMembers.map((m) => m.gender));
    if (draft.travelType !== "team") {
      errors.push("Rent-a-car needs a team pooling together — not available for individual travel.");
    } else if (teamSize < minHead) {
      errors.push(`Rent-a-car needs at least ${minHead} travellers on the trip — there are ${teamSize}.`);
    } else if (!tripBand?.carPoolEligible && !femaleParty) {
      errors.push(`Rent-a-car pooling is not available for Band ${tripBandName}, the most senior band in the team.`);
    } else if (head < minHead) {
      errors.push(`Rent-a-car needs at least ${minHead} employees — ${head} entered. Request rejected by policy.`);
    } else if (rentACarLegs.some((l) => Number(l.amount) > limit)) {
      errors.push(`Rent-a-car cannot exceed ${limit} one-way — check each rent-a-car leg.`);
    } else {
      notes.push(`Rent-a-car pooled across ${head} employees, within the ${limit} one-way limit.`);
    }
  }

  // ── Flight ────────────────────────────────────────────────────────────────
  const flightLegs = draft.legs.filter((l) => l.mode === "Flight");
  const flightAmount = money(flightLegs.reduce((s, l) => s + (Number(l.amount) || 0) * (teamSize > 1 ? teamSize : 1), 0));
  if (flightLegs.length && !tripBand?.flightEligible) {
    errors.push(`Flight is not available for Band ${tripBandName}.`);
  }

  const otherAmount = money(Number(draft.otherAmount) || 0);
  if (otherAmount > 0 && !draft.otherNote) warnings.push("Explain the “other” amount so Finance can verify it.");

  // ── Totals ────────────────────────────────────────────────────────────────
  // Rent-a-car and Flight are already folded into taAmount via the legs
  // above — kept as their own figures here only so the breakdown can still
  // show them as separate lines, not added in twice.
  const totalClaim = money(taAmount + perDiemAmount + lunchAllowance + accommodationAmount + otherAmount);

  // ── Advance ───────────────────────────────────────────────────────────────
  const advanceMinDays = cfgNum(policy, "ADVANCE_MIN_TRIP_DAYS", 3);
  // Same notice period as Company Arrangement — applying the morning of
  // travel gives nobody time to actually pay an advance out.
  const noticeDays = cfgNum(policy, "COMPANY_ARRANGE_NOTICE_DAYS", 2);
  const noticeGiven = draft.fromDate ? businessDaysUntil(draft.fromDate) : 0;
  const advanceNoticeOK = noticeGiven >= noticeDays;
  const companyArrangementOK = advanceNoticeOK;
  // Three days qualifies — the threshold is the shortest trip that earns one,
  // not the one it has to beat.
  const advanceAvailable = draft.scope === "outside" && tripDays >= advanceMinDays && advanceNoticeOK;
  let advanceRequested = draft.advanceWanted && draft.advanceType === "full"
    ? totalClaim
    : money(Number(draft.advanceRequested) || 0);
  if (advanceRequested > 0 && !advanceAvailable) {
    errors.push(
      !advanceNoticeOK
        ? `An advance needs at least ${noticeDays} business days' notice before travel — this trip starts too soon. Contact Administration if it cannot wait.`
        : `An advance is only available for outside-city trips of ${advanceMinDays} days or more.`,
    );
    advanceRequested = 0;
  }
  // Declining is a real answer, and worth confirming what it means.
  if (advanceAvailable && !draft.advanceWanted) {
    advanceRequested = 0;
    notes.push(
      `This ${tripDays}-day trip qualifies for a travel advance and you have chosen not to take one — the whole claim is reimbursed after the trip instead.`,
    );
  }
  const deptHeadLimit = cfgNum(policy, "ADVANCE_AUTO_LIMIT", 10000);
  const requiresDeptHeadApproval = advanceRequested > deptHeadLimit;
  if (advanceRequested > 0) {
    notes.push(
      requiresDeptHeadApproval
        ? `Advance ${advanceRequested} is above ${deptHeadLimit} — Line Manager, HR and Department Head approval required.`
        : `Advance ${advanceRequested} — Line Manager and HR approval required.`,
    );
    notes.push(`Settlement is due within ${cfgNum(policy, "ADVANCE_SETTLEMENT_DAYS", 3)} working days of the trip ending.`);
  }

  const finalPayable = money(totalClaim - advanceRequested);

  // The claim type is a result, not a question: whatever the policy actually
  // paid out is what this claim is. Nobody is asked to pick it any more.
  const paidTA = taAmount > 0;
  const paidPerDiem = perDiemAmount > 0 || lunchAllowance > 0;
  const claimType: ClaimType = paidTA && paidPerDiem ? "both" : paidPerDiem ? "perdiem" : "ta";
  if (draft.scope === "inside" && (paidTA || paidPerDiem)) {
    notes.push(
      `Claim resolved automatically as ${
        { ta: "TA only", perdiem: "Per-Diem only", both: "TA + Per-Diem" }[claimType]
      } — from the hours and transport entered, not from a choice.`,
    );
  }

  // ── Cross-field validation ────────────────────────────────────────────────
  if (!draft.fromDate) errors.push("Travel date is required.");
  // Every claim is a reimbursement for travel that has happened: today or earlier, never a future date.
  const lastDay = draft.scope === "outside" ? draft.toDate || draft.fromDate : draft.fromDate;
  if ((draft.fromDate && draft.fromDate > todayISO()) || (lastDay && lastDay > todayISO())) {
    errors.push("A claim can be filed for today or a past date only — a future date is not allowed.");
  }
  // Getting between home and your own fixed workplace is a commute, not a claim: neither the trip
  // from home to it nor the trip from it back home is paid. Home to any other office is fine.
  {
    // A blank workplace on the 10MS record is treated as HQ, the same default the trip's starting
    // point uses everywhere else in this form.
    const norm = canonicalPlace;
    const wp = norm(user.workplace || "HQ");
    const isHome = (v: string) => norm(v) === "home";
    const kind = policy.destinationTypes.find((d) => d.value === draft.destinationType);
    const toOwnWorkplace = draft.scope === "inside" && kind?.needs === "office" && norm(draft.purpose) === wp;
    const commute = (draft.startFrom === "home" && toOwnWorkplace)
      || draft.legs.some((l) => (isHome(l.travelFrom) && norm(l.travelTo) === wp) || (norm(l.travelFrom) === wp && isHome(l.travelTo)));
    if (commute) {
      errors.push(`Travel between your home and your own workplace (${user.workplace || "HQ"}) can't be claimed. Home to a different office, or any other trip, can.`);
    } else if (draft.startFrom !== "home" && toOwnWorkplace) {
      // Starting from your own office, that same office can't be where you went.
      errors.push(`You are travelling from your own workplace (${user.workplace || "HQ"}), so it can't also be the office you went to. Pick a different office.`);
    }
  }
  if (draft.scope === "inside" && draft.startFrom === "other" && !String(draft.startPlace || "").trim()) {
    errors.push("Please write the name of the place you are travelling from.");
  }
  if (draft.startFrom === "home" && !user.homeAddress) {
    errors.push("Your home address is not in the system. Please update it in the system, then come back to claim a trip from home.");
  }

  // A claim has to be filed while the trip is still fresh — counted from the
  // day travel ended, so a five-day trip gets its window after the return.
  const windowDays = cfgNum(policy, "CLAIM_WINDOW_DAYS", 7);
  const endedOn = draft.scope === "outside" ? draft.toDate || draft.fromDate : draft.fromDate;
  const daysSince = endedOn ? daysBetween(endedOn, todayISO()) : 0;
  // The filing window is an inside-city rule; an outside-city claim is only blocked for future dates.
  const correction = !!opts.correctionFrom && !!endedOn && endedOn >= opts.correctionFrom;
  if (draft.scope === "inside" && windowDays > 0 && daysSince > windowDays && correction) {
    notes.push(`Sent back for correction, so the ${windowDays}-day filing window does not apply.`);
  } else if (draft.scope === "inside" && windowDays > 0 && daysSince > windowDays) {
    const unlockedFrom = user.claimUnlockFrom || "";
    const unlockedExact = user.claimUnlockExact || "";
    // Two ways in: an administrator can open the window back to a specific
    // past date, good for everything filed from there on (the Configuration
    // form's own tool) — or a single "Contact HR" request can be approved,
    // which only ever covers the one trip that was actually asked about, not
    // whatever else gets filed after it.
    if (unlockedFrom && endedOn && endedOn >= unlockedFrom) {
      notes.push(
        `Filed ${daysSince} days after travel, past the ${windowDays}-day window — allowed because Administration unlocked claims from ${unlockedFrom} onward for you.`,
      );
    } else if (unlockedExact && endedOn && unlockedExact.split(",").map((d) => d.trim()).includes(endedOn)) {
      notes.push(
        `Filed ${daysSince} days after travel, past the ${windowDays}-day window — allowed because Administration unlocked this specific trip (${endedOn}) for you.`,
      );
    } else {
      errors.push(
        `You cannot claim for this travel: it ended ${daysSince} days ago and claims must be filed within ${windowDays} days. Contact Administration to unlock it.`,
      );
    }
  }
  if (!draft.purpose) errors.push("Purpose is required.");
  if (draft.scope === "inside") {
    // Inside-city trips pick the destination from a list; what that choice
    // asks for next decides what still has to be filled in.
    const chosen = policy.destinationTypes.find(
      (d) => d.value === draft.destinationType && (!d.cities.length || d.cities.includes(draft.city)),
    );
    if (!chosen) errors.push("Select a destination.");
    else if (chosen.needs === "name" && !draft.destination) {
      errors.push(`${chosen.label} name is required.`);
    }
    // A visit to one of our offices names the office (in purpose) and says why they went.
    if (chosen?.needs === "office" && !String(draft.visitPurpose || "").trim()) errors.push("Purpose of visit is required.");
    if (cityZone(policy, draft.city) === "Outside") errors.push(`${draft.city} is not an inside-city location.`);
    if (!draft.startTime || !draft.endTime) errors.push("Start and end time are required to calculate Per-Diem.");
    // Hours at one of our own offices are checked against the attendance
    // record, so the punches are what make the claim provable. Keyed off the
    // destination rather than a separate "worked at" question, which asked the
    // same thing twice.
    if (chosen?.needs === "office") {
      warnings.push(
        `Visiting the ${chosen.label} — you must punch the card both in and out. Without both punches this claim will be rejected.`,
      );
    }
  } else {
    if (!draft.toDate) errors.push("Return date is required for outside-city travel.");
    if (tripDays <= 0) errors.push("The return date cannot be before the travel date.");
    // Outside-city travel is described by a route, not by a district: Dhaka to
    // Chattogram is outside-city even though Chattogram is an inside-city
    // location in its own right, so the city's zone cannot decide this.
    const taken = policy.routes.find((r) => r.value === draft.route);
    if (!taken) errors.push("Select a route.");
    else if (!draft.city) errors.push(`Which city did you travel to from ${taken.from}?`);
    else if (taken.to && draft.city !== taken.to) errors.push(`${taken.label} must end in ${taken.to}.`);
    // Dhaka has several offices, so whichever end of the route is Dhaka needs
    // to say which one — Chattogram, so far, does not.
    // Starting from home needs no office at that end.
    const startsAtHome = draft.startFrom === "home" && taken?.from === "Dhaka";
    if (taken && (taken.from === "Dhaka" || taken.to === "Dhaka") && !draft.dhakaOffice && !(startsAtHome && taken.to !== "Dhaka")) {
      errors.push("Select the Dhaka office for this trip.");
    }
    if (draft.arrangement === "company") {
      if (!companyArrangementOK) {
        errors.push(
          `Company-arranged travel requires at least ${noticeDays} business days' notice. Please choose Self Arrangement or contact Administration.`,
        );
      } else {
        notes.push(`Company arrangement requested with ${noticeGiven} business days' notice — Administration will be notified automatically.`);
      }
    }
  }

  // ── Transport mode, per trip ────────────────────────────────────────────
  // Every leg is picked independently now — no separate whole-claim mode to
  // ask for, just make sure each trip actually got one. Company Arrangement
  // books transport directly, so there is nothing to pick here at all.
  if (!companyArranged) {
    if (!draft.legs.length) errors.push("Add at least one trip.");
    else if (draft.legs.some((l) => !l.mode)) errors.push("Select a travel mode for every trip.");
    if (draft.legs.some((l) => l.mode === "PersonalVehicle" && !(Number(l.amount) > 0))) {
      errors.push("Enter the distance for every personal-vehicle trip.");
    }
    if (draft.scope === "outside" && draft.legs.some((l) => l.mode === "PersonalVehicle")) {
      errors.push("A personal vehicle can only be claimed for inside-city travel.");
    }
    if (draft.tripDirection === "more_ways" && draft.legs.length <= impliedLegs(policy, draft, user.workplace || "").length) {
      errors.push("More Ways needs at least one more trip — use “Add another trip”.");
    }
  }

  if (draft.travelType === "team") {
    if (draft.teamMembers.length < 1) errors.push("Add at least one team member, or switch back to Individual travel.");
    else {
      notes.push(`Team travel with ${teamSize} travellers.`);
      // Inside city, a pooled fare (CNG, rickshaw, car) is paid entirely to
      // whoever is filing the claim — it's their trip to reclaim. Outside
      // city, that same kind of pooled fare (rent-a-car, a shared vehicle)
      // is split evenly across the whole group when it's paid out instead,
      // so this needs to be said up front rather than discovered on payday.
      const pooledTransport = draft.legs.some(
        (l) => l.mode && l.mode !== "CompanyVehicle" && !PER_TRAVELLER_MODES.has(l.mode) && Number(l.amount) > 0,
      );
      if (draft.scope === "outside" && pooledTransport) {
        notes.push(
          `Transportation is a pooled cost for the group and will be split equally across all ${teamSize} travellers when paid out.`,
        );
      }
    }
  }

  // ── Where the money goes ──────────────────────────────────────────────────
  // Bank payout is off until an administrator turns it on, so a draft asking
  // for one is refused rather than quietly paid to a number instead.
  const bankAllowed = bankPayoutAllowed(policy);
  const payoutMethod = draft.payoutMethod === "bank" && bankAllowed ? "bank" : "bkash";
  if (draft.payoutMethod === "bank" && !bankAllowed) {
    errors.push("Bank payment is not switched on. Claims are paid by bKash.");
  }
  if (finalPayable > 0) {
    if (payoutMethod === "bank") {
      const bankFields: [string, string][] = [
        ["Bank name", draft.bankName],
        ["Account name", draft.bankAccountName],
        ["Account number", draft.bankAccountNumber],
        ["Routing number", draft.bankRoutingNumber],
        ["Branch", draft.bankBranch],
      ];
      for (const [label, value] of bankFields) {
        if (!String(value || "").trim()) errors.push(`${label} is required for a bank payment.`);
      }
    } else {
      const bkashOK = (label: string, v: string) => {
        const bkash = String(v || "").replace(/[\s-]/g, "");
        if (!bkash) errors.push(`Enter the bKash number ${label} should be paid to.`);
        else if (!/^01[3-9]\d{8}$/.test(bkash)) {
          errors.push(`${label}'s bKash number does not look right — it should be 11 digits starting with 01.`);
        }
      };
      // Team travel is paid out separately, one number per traveller — the
      // claimant's own share plus everyone else's.
      if (!draft.bkashNumber) {
        errors.push("Your bKash number is not on your employee profile. Please update the bKash number in your Employee Profile — you can't claim until it is there.");
      } else bkashOK("you", draft.bkashNumber);
      if (draft.travelType === "team") {
        draft.teamMembers.forEach((m) => {
          const who = m.name || "your teammate";
          // The number itself is only filled in on the server, from their profile, at submit.
          if (m.bkashNumber) bkashOK(who, m.bkashNumber);
          else if (m.bkashOnProfile !== true) {
            errors.push(`${who}'s bKash number is not on their employee profile. Ask them to update the bKash number in their Employee Profile — this team claim can't be submitted until it is there.`);
          }
        });

        // Each traveller is paid to their own wallet — the same number twice
        // would send one person's teammate's share into their own, so this has
        // to be caught before it becomes a real transfer, not sorted out after.
        const entries = [
          { label: "You", number: String(draft.bkashNumber || "").replace(/[\s-]/g, "") },
          ...draft.teamMembers.map((m) => ({
            label: m.name || "Your teammate",
            number: String(m.bkashNumber || "").replace(/[\s-]/g, ""),
          })),
        ].filter((e) => e.number);
        const seen = new Map<string, string>();
        for (const e of entries) {
          const clash = seen.get(e.number);
          if (clash) {
            errors.push(`${clash} and ${e.label} can't share the same bKash number — each traveller's number must be unique.`);
          } else {
            seen.set(e.number, e.label);
          }
        }
      }
    }
  }

  // ── Document links ────────────────────────────────────────────────────────
  const links = draft.documentLinks.filter(Boolean);
  const malformed = links.filter((l) => !/^https?:\/\/\S+$/i.test(l));
  if (malformed.length) {
    errors.push(`These are not valid links: ${malformed.slice(0, 3).join(", ")}. Paste the full URL starting with https://`);
  }
  if (links.length && !draft.documentTypes.length) {
    errors.push("Select which document type(s) your links cover.");
  }
  // A rickshaw fare or a personal-vehicle claim has nothing to attach — there
  // is no receipt for either. Only ask for one when something actually issues
  // one. Mode is picked per trip, so one leg needing a receipt is enough — a
  // mixed rickshaw-then-ride-share trip still needs that one ticket.
  const anyLegNeedsReceipt = draft.legs.some((l) => policy.modes.find((m) => m.mode === l.mode)?.requiresReceipt);
  const needsReceipt = anyLegNeedsReceipt || accommodationAmount > 0 || otherAmount > 0;
  if (cfgStr(policy, "REQUIRE_DOCUMENT_LINK", "Yes").toLowerCase() === "yes" && needsReceipt && !links.length) {
    errors.push("Attach at least one document (bill, ticket or receipt) supporting this claim.");
  }
  if (links.some((l) => /drive\.google\.com|docs\.google\.com/i.test(l))) {
    notes.push(`${links.length} document link(s) attached — approvers open them directly, so keep the Drive sharing open to them.`);
  }

  if (draft.exceptionClaimed) {
    if (!draft.exceptionReason.trim()) {
      errors.push("Explain why this exception was necessary.");
    } else {
      warnings.push(
        `Policy exception claimed — an approver must accept it before this is paid. Reason: ${draft.exceptionReason.trim()}`,
      );
    }
  }

  // Every mode actually used must still be legal for this employee — checked
  // per leg now, since each one is picked independently.
  const usedModes = new Set(draft.legs.map((l) => l.mode).filter(Boolean));
  if (usedModes.size) {
    const opts = eligibleModes(policy, {
      band: tripBandName,
      gender: user.gender,
      scope: draft.scope,
      travelType: draft.travelType,
      teamSize,
      teamGenders: draft.teamMembers.map((m) => m.gender),
      exceptionClaimed: draft.exceptionClaimed,
      carSpecialApproval: draft.carSpecialApproval,
    });
    // Ride sharing (Pathao / Uber): a team, or a band named in Config, may take a bike, CNG or car;
    // anyone else alone takes a bike.
    if (draft.legs.some((l) => l.mode === "RideSharing")) {
      const allowed = rideShareVehicles(policy, tripBandName, draft.travelType, user.gender);
      for (const l of draft.legs.filter((x) => x.mode === "RideSharing")) {
        if (!l.rideType) errors.push("Choose the vehicle for every ride-sharing trip.");
        else if (!allowed.includes(l.rideType)) {
          errors.push(allowed.length > 1
            ? `Ride sharing here can be a Pathao / Uber ${allowed.join(" or ").replace(/ or (?=.* or )/g, ", ")}.`
            : `Ride sharing on your own is a Pathao / Uber bike only for Band ${tripBandName}. CNG and car are for team travel.`);
        }
      }
    }
    for (const m of usedModes) {
      const chosen = opts.find((o) => o.mode === m);
      if (!chosen) errors.push(m === "Bike"
        ? "Bike is no longer a separate option: choose Ride Sharing (Pathao / Uber) and pick Bike, or Personal Vehicle for your own bike."
        : `${m} is not available for Band ${tripBandName}.`);
      else if (!chosen.enabled) errors.push(chosen.reason);
    }
  }

  return {
    workingHours: hours,
    tripDays,
    // The Per-Diem days, split by weekday/weekend — outside city that is trip length − 1.
    weekdayDays: perDiemSpan.weekday,
    weekendDays: perDiemSpan.weekend,
    claimType,
    taAmount: money(taAmount),
    perDiemEligible,
    perDiemDays,
    perDiemAmount: money(perDiemAmount),
    lunchEligible,
    lunchAllowance: money(lunchAllowance),
    accommodationAmount,
    accommodationLimit,
    rentACarAmount,
    flightAmount,
    otherAmount,
    totalClaim,
    advanceRequested,
    finalPayable,
    advanceAvailable,
    noticeOK: advanceNoticeOK,
    noticeGiven,
    noticeDaysRequired: noticeDays,
    needsReceipt,
    requiresDeptHeadApproval,
    notes,
    errors,
    warnings,
  };
}

export interface TeamPayout {
  employeeId: string;
  name: string;
  bkashNumber: string;
  amount: number;
}

/**
 * How a team claim's payout splits across bKash wallets, since one member
 * files the whole claim but everyone still gets paid to their own number.
 *
 * Per-Diem and any per-traveller fare (Bus/Train/Flight — already priced ×
 * headcount) divide evenly per person. Accommodation and any other shared
 * cost always go entirely to the requester, since that is who actually
 * booked and paid them. A pooled transportation leg (a rickshaw, CNG, a
 * pooled car) does the same inside city — it is that traveller's own trip to
 * reclaim. Outside city, that same pooled fare (rent-a-car, a shared
 * vehicle) is genuinely shared travel, so it is split evenly across the
 * whole group instead. An advance already disbursed comes off the
 * requester's own share, and a Finance override (approvedAmount) scales
 * every share by the same proportion rather than being decided by guesswork.
 */
export function teamPayoutSplit(record: RequestRecord, policy: Policy): TeamPayout[] {
  const teamSize = record.travelType === "team" ? record.teamMembers.length + 1 : 1;
  if (teamSize <= 1) {
    return [{ employeeId: record.employeeId, name: record.employeeName, bkashNumber: record.bkashNumber, amount: record.finalPayable }];
  }

  // A per-traveller leg's stored amount is the per-head fare — the same
  // figure computeRequest multiplies by teamSize to build taAmount — so it
  // has to be multiplied back out here to match what's actually in taAmount.
  const perTravellerTa = money(
    record.legs.reduce((s, l) => (PER_TRAVELLER_MODES.has(l.mode) ? s + (Number(l.amount) || 0) * teamSize : s), 0),
  );
  const sharedTa = money(record.taAmount - perTravellerTa);
  const perHeadTa = money(perTravellerTa / teamSize);

  // Outside city, the pooled fare is split evenly; inside city it stays with
  // whoever filed the claim.
  const splitSharedTa = record.scope === "outside";
  const perHeadSharedTa = splitSharedTa ? money(sharedTa / teamSize) : 0;
  const requesterSharedTa = splitSharedTa ? perHeadSharedTa : sharedTa;

  // Inside-city Per-Diem — and the under-the-threshold lunch allowance — are
  // answered per traveller (did THEY get an office meal?), so each person's
  // own cut is worked out directly rather than pooled and divided evenly.
  // Outside-city Per-Diem doesn't vary by traveller, so it stays pooled.
  const perDiemRate = cfgNum(policy, "PER_DIEM_AMOUNT", 250);
  const mealDeduction = cfgNum(policy, "OFFICE_MEAL_DEDUCTION", 75);
  const insidePerDiemEligible = record.scope === "inside" && record.perDiemDays > 0;
  const ownPerDiemAndLunch = (mealTaken: boolean, bandName: string) => record.scope !== "inside"
    ? money(outsidePerDiemFor(policy, bandName, record.fromDate, perDiemEndDate(record)) + record.lunchAllowance / teamSize)
    : insidePerDiemEligible
      ? Math.max(0, money(perDiemRate - (mealTaken ? mealDeduction : 0)))
      : 0;

  const requesterOnlyShared = money(record.accommodationAmount + record.otherAmount);
  const requesterMealTaken = record.dualWorkstation ? true : record.officeMealTaken;
  const requesterOwn = money(perHeadTa + requesterSharedTa + ownPerDiemAndLunch(requesterMealTaken, record.band));
  const memberOwn = (m: (typeof record.teamMembers)[number]) => money(perHeadTa + perHeadSharedTa + ownPerDiemAndLunch(m.officeMealTaken, m.band));

  const claimTotal = money(requesterOwn + record.teamMembers.reduce((s, m) => s + memberOwn(m), 0) + requesterOnlyShared);
  const payableTotal = record.approvedAmount > 0 ? record.approvedAmount : record.totalClaim;
  const scale = claimTotal > 0 ? payableTotal / claimTotal : 1;

  const requesterAmount = money((requesterOwn + requesterOnlyShared) * scale - record.advanceRequested);

  return [
    { employeeId: record.employeeId, name: record.employeeName, bkashNumber: record.bkashNumber, amount: requesterAmount },
    ...record.teamMembers.map((m) => ({
      employeeId: m.employeeId, name: m.name, bkashNumber: m.bkashNumber, amount: money(memberOwn(m) * scale),
    })),
  ];
}

/**
 * The trips a claim implies, worked out from what has already been entered.
 *
 * Nobody should have to retype a journey the form already knows about: the
 * dates come from the trip, and the ends from the city, route and destination.
 * Only the fare is genuinely new information, so that is all this leaves to
 * fill in. Extra hops can still be added by hand on top of these.
 */
export function impliedLegs(policy: Policy, draft: RequestDraft, workplace = ""): Leg[] {
  // Mode is picked per trip now, on the leg itself — the trip (and its first
  // leg) exists before that choice is made, so nothing here waits for it.
  const leg = (travelDate: string, travelFrom: string, travelTo: string, mode = ""): Leg =>
    ({ travelDate, mode, travelFrom, travelTo, amount: 0, note: "" });

  if (draft.scope === "inside") {
    const kind = policy.destinationTypes.find((d) => d.value === draft.destinationType);
    // A 10MS Office trip starts from HQ, not from whichever city is on the
    // draft — the destination is the specific office picked, not a place name.
    if (kind?.needs === "office") {
      const office = draft.purpose || kind.label;
      // The trip starts from home when they say so, otherwise from wherever they work now.
      const start = draft.startFrom === "home" ? "Home"
        : draft.startFrom === "other" ? String(draft.startPlace || "").trim()
        : workplace || "HQ";
      const outward = leg(draft.fromDate, start, office);
      if (draft.tripDirection === "two_way") return [outward, leg(draft.fromDate, office, start)];
      return [outward];
    }
    const there = draft.destination || kind?.label || "";
    const start = draft.startFrom === "home" ? "Home"
      : draft.startFrom === "other" ? String(draft.startPlace || "").trim()
      : workplace || draft.city;
    const outward = leg(draft.fromDate, start, there);
    // Two-way is the same day back to where they started — a second fare, priced
    // separately, not the outward one doubled.
    if (draft.tripDirection === "two_way") return [outward, leg(draft.fromDate, there, start)];
    return [outward];
  }

  // Outside city: same shape as inside — one way is the outbound ticket
  // alone, two way adds the return, more ways starts the same and leaves the
  // rest to be chained on by hand.
  const route = policy.routes.find((r) => r.value === draft.route);
  // From home when they say so, otherwise the route's own starting point (a 10MS office).
  const from = (draft.startFrom === "home" ? "Home" : route?.from) || "";
  const to = draft.city || route?.to || "";
  const outward = leg(draft.fromDate, from, to);
  if (draft.tripDirection === "two_way") {
    // A same-day return still counts; a dated one uses its own date.
    return [outward, leg(draft.toDate || draft.fromDate, to, from)];
  }
  return [outward];
}

/** Fresh draft with every field defined, so React inputs stay controlled. */
export function emptyDraft(scope: Scope = "inside"): RequestDraft & { carSpecialApproval: boolean } {
  const today = todayISO();
  return {
    scope,
    startFrom: "office",
    city: scope === "inside" ? "Dhaka" : "",
    claimType: "both",
    travelType: "individual",
    teamMembers: [],
    fromDate: today,
    // Outside-city travel has no sensible default return date. Defaulting it to
    // today invented a return leg dated before the outbound one, or dated the
    // same day when the trip started today.
    toDate: scope === "outside" ? "" : today,
    purpose: "",
    visitPurpose: "",
    destinationType: "",
    tripDirection: "one_way",
    route: "",
    dhakaOffice: "",
    exceptionClaimed: false,
    exceptionReason: "",
    advanceWanted: false,
    payoutMethod: "bkash",
    bankName: "",
    bankAccountName: "",
    bankAccountNumber: "",
    bankRoutingNumber: "",
    bankBranch: "",
    destination: "",
    startTime: "",
    endTime: "",
    workedAt: "",
    arrangement: "self",
    transportMode: "",
    vehicleType: "",
    travelFrom: "",
    travelTo: "",
    totalKM: 0,
    legs: [],
    officeMealTaken: false,
    dualWorkstation: false,
    dualWorkstationType: "",
    accommodationType: "",
    hotelName: "",
    checkIn: "",
    checkOut: "",
    accommodationAmount: 0,
    rentACarAmount: 0,
    rentACarHeadcount: 0,
    flightAmount: 0,
    otherAmount: 0,
    otherNote: "",
    advanceType: "",
    advanceRequested: 0,
    bkashNumber: "",
    documentTypes: [],
    documentLinks: [],
    employeeNote: "",
    carSpecialApproval: false,
  };
}
