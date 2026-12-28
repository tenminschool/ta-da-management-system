/**
 * TA & Per-Diem Management System — the API, as a plain Express app.
 *
 * Deliberately knows nothing about how it is served: `server.ts` wraps it with
 * Vite for local development, and `api/index.ts` exports it as a Vercel
 * serverless function. Keeping Vite out of this file keeps it out of the
 * serverless bundle.
 */

import "dotenv/config";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import ExcelJS from "exceljs";
import { buildPaymentFile } from "./paymentFile.js";

import {
  apiCalls, appendRow, clearRow, dbPool, getHeaders, initDatabase, readTab, readTabs, replaceTabRows, resetApiCalls, tableName, updateRow,
  withLock, type Row,
} from "./db.js";
import { hasRole, signToken, verifyToken, type Session } from "./auth.js";
import { addressOf, bandOfRecord, bkashOf, fetchOwnGroups, listDirectoryPeople, nameOf, profileWorkplaceGroup, workplaceGroupIn, type DirectoryPerson, fetchPermissions, GROUP_FOR_ROLE, PERMISSION_FOR_ROLE, profileBkash, profileHomeAddress, resolveSupervisor, searchAdmins, TenMSVerifyError, verifyAccessToken } from "./tenms.js";
import { documentFileName, MAX_UPLOAD_BYTES, planUpload, UploadError } from "./uploads.js";
import { planClaimMail, planUnlockMail, planVehicleMail } from "./mail.js";
import {
  deptHeadIdFor, getClaimUnlock, addExactUnlock, fromInsideCityBlockEntry, fromRequest, fromUnlockRequest, fromVehicle, insideCityBlockedEmails,
  invalidateInsideCityBlock, invalidatePolicy, loadPolicy, managesOthers, setClaimUnlock, nextRequestId, nextUnlockRequestId,
  nowISO, parseLinks, STAGE_COLUMN, toApprovalRow, toInsideCityBlockEntry, toRequest, toUnlockRequest, toVehicle,
  upsertApproval,
} from "./store.js";
import {
  addBusinessDays, cfgNum, cfgStr, computeRequest, settleBeforeNewClaim, eligibleModes, money, personalVehicleRateFor, teamPayoutSplit, todayISO,
} from "../shared/policy.js";
import { matchSettlement, normalizeBkash, parseCsv, parseSettlementGrid, parseSettlementSheet } from "./reconcile.js";
import { STATUS_GROUPS, type StatusGroup, type Role } from "../shared/types.js";
import type {
  InsideCityBlockEntry, MailBatch, RequestDraft, RequestRecord, SessionUser, Status, TeamMember, UnlockRequest, VehicleRegistration,
} from "../shared/types.js";

const app = express();
app.use(express.json({ limit: "2mb" }));

// ── Auth plumbing ───────────────────────────────────────────────────────────

interface AuthedRequest extends Request {
  session: Session;
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const session = verifyToken(header?.startsWith("Bearer ") ? header.slice(7) : undefined);
  if (!session) {
    // The code lets the browser tell this apart from a 401 about the 10MS token on a directory call.
    res.status(401).json({ error: "Please sign in again.", code: "APP_SESSION" });
    return;
  }
  (req as AuthedRequest).session = session;
  next();
}

/** Wraps an async handler so a rejected promise becomes a 500 instead of a hang. */
function handler(fn: (req: AuthedRequest, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    fn(req as AuthedRequest, res).catch((err: Error) => {
      console.error(`[${req.method} ${req.path}]`, err);
      if (!res.headersSent) res.status(500).json({ error: err.message || "Something went wrong." });
    });
  };
}

// ── Auth ────────────────────────────────────────────────────────────────────

/**
 * Signs a person in from a verified 10 Minute School session.
 *
 * The browser sends the access token it just obtained; we ask the provider who
 * that token belongs to, then build the session from that account's own record.
 * Everything about the person comes from the provider's `/v1/admin/me` record;
 * nothing else is consulted.
 */
/** `current_workplace` is normally a plain string; tolerate an object carrying a name. */
function workplaceOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    for (const k of ["name", "title", "label", "office_name", "office", "branch", "location", "value"]) if (typeof o[k] === "string") return (o[k] as string).trim();
    const first = Object.values(o).find((v) => typeof v === "string" && v.trim());
    if (typeof first === "string") return first.trim();
  }
  return "";
}

/**
 * A person's roles: any desk role they hold through a 10MS group (ta_da_admin / ta_da_hr /
 * ta_da_finance) or through a 10MS permission (tada.role.admin / .hr / .finance). Either one is enough.
 */
function rolesFor(groups: unknown, permissions: string[] | null): Role[] {
  const heldGroups = new Set(
    (Array.isArray(groups) ? groups : []).filter((g): g is string => typeof g === "string").map((g) => g.trim().toLowerCase()),
  );
  const heldPermissions = new Set(permissions ?? []);
  const roles = new Set<Role>();
  for (const [role, name] of GROUP_FOR_ROLE) if (heldGroups.has(name)) roles.add(role);
  for (const [role, name] of PERMISSION_FOR_ROLE) if (heldPermissions.has(name)) roles.add(role);
  return ["user", ...roles];
}

/**
 * Band and gender for someone whose session has either one blank (a sign-in record without the HR
 * fields, e.g. after an account migration), from their own 10MS directory entry. Values already
 * there are never replaced, and nothing is looked up when both are present.
 *
 * An entry counts only on an exact employee ID or an exact sign-in email. The email matters: a
 * record without the HR fields can lack the employee ID too, and `employeeId` is then the login id,
 * which the directory does not know.
 */
async function fillBandAndGender(
  accessToken: string,
  who: { employeeId: string; email: string; name: string; band: string; gender: string },
): Promise<{ band: string; gender: string }> {
  let { band, gender } = who;
  const email = who.email.trim().toLowerCase();
  for (const q of [who.employeeId, email, who.name]) {
    if (band && gender) break;
    if (!q) continue;
    try {
      for (const p of await searchAdmins(accessToken, q, 50)) {
        if (p.employeeId !== who.employeeId && !(email && p.email.trim().toLowerCase() === email)) continue;
        band ||= p.band;
        gender ||= p.gender;
      }
    } catch (err) {
      console.warn(`[band] directory lookup for ${who.employeeId} failed:`, (err as Error).message);
    }
  }
  if (!band || !gender) console.warn(`[band] ${who.employeeId}: band "${band}", gender "${gender}" still blank after the directory lookup.`);
  return { band, gender };
}

app.post("/api/auth/tenms", handler(async (req, res) => {
  const accessToken = String(req.body?.accessToken || "");

  let profile;
  try {
    profile = await verifyAccessToken(accessToken);
  } catch (err) {
    const e = err as TenMSVerifyError;
    res.status(e.status || 401).json({ error: e.message });
    return;
  }

  const email = String(profile.email || "").trim().toLowerCase();
  if (!email) {
    res.status(403).json({ error: "Your 10 Minute School account has no email address, so we cannot identify you." });
    return;
  }

  // Everything about the person comes from the `/v1/admin/me` record.
  const hr = profile.record;
  // bKash number from the record's `bkash_number`: "+8801805980148" -> "01805980148".
  // Blank when missing or not a valid number; the claim form then asks the person to type it.
  const bkashNumber = bkashOf(hr.bkash_number);
  // `employee_status` is "Active" for someone currently employed; a blank one is not held against them.
  if (hr.employee_status && hr.employee_status.trim().toLowerCase() !== "active") {
    res.status(403).json({ error: "This account is marked inactive. Contact PeopleOps." });
    return;
  }
  const employeeId = hr.employee_id || profile.sub;
  // The HR record names the line manager (`supervisor`) but gives no ID or email, so they are
  // looked up in the directory. That, the granted roles and the "manages anyone" check do not
  // depend on one another, so they run together rather than one after the other.
  const [boss, manages, permissions] = await Promise.all([
    // The record carries the manager's ID and email directly; only an older record that has
    // just the name needs the directory lookup.
    hr.supervisor_email
      ? Promise.resolve({ employeeId: hr.supervisor_employee_id || "", email: hr.supervisor_email.trim().toLowerCase() })
      : hr.supervisor ? resolveSupervisor(accessToken, hr.supervisor) : Promise.resolve(null),
    managesOthers(employeeId),
    fetchPermissions(accessToken),
  ]);
  // The groups come with the profile record read above; the permissions are one more call.
  const roles = rolesFor(hr.groups, permissions);
  const lineManagerId = boss?.employeeId || "";
  const lineManagerEmail = boss?.email || "";
  const user: SessionUser = {
    employeeId,
    name: profile.name || email,
    email,
    gender: hr.gender || "",
    // From the current HR position; when that matches no known title, the record's own Band field.
    band: bandOfRecord(hr),
    department: hr.department || hr.current_department || "",
    designation: hr.current_hr_position || hr.designation || hr.job_role || "",
    workplace: workplaceOf(hr.current_workplace),
    businessUnit: workplaceGroupIn(hr),
    homeAddress: addressOf(hr.present_address),
    picture: /^https?:\/\//i.test(hr.profile_img || profile.picture || "") ? (hr.profile_img || profile.picture || "") : "",
    lineManagerId,
    lineManagerEmail,
    roles,
    paymentMethod: bkashNumber ? "bKash" : "",
    accountNumber: bkashNumber,
  };
  // Band comes from the current HR position as above; only blanks are looked up.
  Object.assign(user, await fillBandAndGender(accessToken, user));
  res.json({
    token: signToken(user),
    user: { ...user, managesOthers: manages },
  });
}));

app.get("/api/me", requireAuth, handler(async (req, res) => {
  // Recomputed rather than read from the token, so a saved bKash number, a
  // claim-window unlock, a hierarchy change etc. all take effect on the next
  // page load rather than requiring the person to sign out and back in.
  // The browser sends its 10MS token with the page-load check, so the person's roles follow
  // their current 10MS permissions from the next page load, not only from the next sign-in.
  // The permission lookup, the session refresh and the "manages anyone" check do not depend on
  // one another, so they run together rather than one after the other.
  const tenmsToken = String(req.headers["x-tenms-token"] || "");
  const [own, permissions, current, manages] = await Promise.all([
    tenmsToken ? fetchOwnGroups(tenmsToken) : Promise.resolve(null),
    tenmsToken ? fetchPermissions(tenmsToken) : Promise.resolve(null),
    currentSession(req.session),
    managesOthers(req.session.employeeId),
  ]);
  let token: string | undefined;
  let roles = current.roles;
  // Refreshed only when both lists were read, so a failed call never takes a role away, and only
  // when the 10MS token is this person's own: roles never come from someone else's token.
  const sameAccount = !!own && own.email === String(req.session.email || "").trim().toLowerCase();
  if (own && !sameAccount) console.warn(`[me] 10MS token belongs to ${own.email || "unknown"}, not ${req.session.email}; roles left as they were.`);
  // The home address follows the 10MS record too, so someone who has just added it there does not
  // have to sign out and in again. Only read from the person's own token, like the roles.
  let homeAddress = current.homeAddress || "";
  // The bKash number too: claims are paid only to the number on the profile.
  let accountNumber = current.accountNumber || "";
  // And the workplace group, which decides which Finance people hear about the claim.
  let businessUnit = current.businessUnit || "";
  if (own && sameAccount) { homeAddress = own.homeAddress; accountNumber = own.bkashNumber; businessUnit = own.businessUnit || businessUnit; }
  const paymentMethod = accountNumber ? "bKash" : "";
  // A session that was signed with a blank band or gender is filled in here, so it does not stay
  // blank until the person signs out. Anyone who has both costs no extra call.
  let { band, gender } = current;
  if (own && sameAccount) {
    // The HR record decides (position first, then its Band field), so a fixed or newly added band
    // shows from the next page load; anything still blank comes from the directory.
    ({ band, gender } = await fillBandAndGender(tenmsToken, { ...current, band: own.band || current.band, gender: own.gender || current.gender }));
    // Roles change only when the permission list was read too; the profile fields always refresh.
    if (permissions) roles = rolesFor(own.groups, permissions);
    const { expiresAt: _e, ...base } = req.session;
    token = signToken({ ...base, band, gender, roles, homeAddress, accountNumber, paymentMethod, businessUnit });
  }
  const { expiresAt, ...fresh } = current;
  res.json({ token, user: { ...fresh, band, gender, roles, homeAddress, accountNumber, paymentMethod, businessUnit, managesOthers: manages } });
}));

// ── Reference data ──────────────────────────────────────────────────────────

app.get("/api/policy", requireAuth, handler(async (_req, res) => {
  res.json(await loadPolicy());
}));

/**
 * Finance: the next bKash disbursement day, kept as NEXT_PAYMENT_DATE in the Config tab. Everyone's
 * dashboard shows it, so people with a claim in "payment processing" know when the money comes.
 * A blank date clears it.
 */
app.put("/api/payment-date", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "finance", "admin")) { res.status(403).json({ error: "Finance access required." }); return; }
  const date = String(req.body?.date || "").trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: "Give the date as YYYY-MM-DD." }); return; }
  const KEY = "NEXT_PAYMENT_DATE";
  const record = {
    key: KEY,
    value: date,
    description: `Next payment (disbursement) date, shown on everyone's dashboard. Set by Finance on the Payments page; last set by ${req.session.name}.`,
    effective_from: todayISO(),
  };
  await withLock(async () => {
    const existing = (await readTab("Config")).find((r) => r.key === KEY);
    if (existing) await updateRow("Config", existing._row, record);
    else await appendRow("Config", record);
  });
  invalidatePolicy();
  res.json({ date });
}));

/**
 * The Policy Book: a PDF an admin uploads in Config, kept in the PolicyBookFile table and readable
 * only by signed-in people. The server hands the bytes to the signed-in user's browser, which draws
 * the pages itself; there is no viewer, toolbar or download button in between.
 */
let policyBookCache: { url: string; at: number; bytes: Buffer } | null = null;
const POLICY_BOOK_MAX_BYTES = 20 * 1024 * 1024;

/** The uploaded file's details, without its contents — cheap enough to check on every request. */
async function uploadedPolicyBook(): Promise<{ fileName: string; uploadedBy: string; uploadedAt: string; size: number } | null> {
  await initDatabase(); // makes sure the table exists; runs once per instance
  const { rows } = await dbPool().query(
    `SELECT file_name, uploaded_by, uploaded_at, size FROM "${tableName("PolicyBookFile")}" ORDER BY "_row" DESC LIMIT 1`,
  );
  const r = rows[0];
  return r ? { fileName: r.file_name, uploadedBy: r.uploaded_by, uploadedAt: r.uploaded_at, size: Number(r.size) || 0 } : null;
}

app.get("/api/policy-book", requireAuth, handler(async (_req, res) => {
  const uploaded = await uploadedPolicyBook();
  if (uploaded) {
    // Cached per upload: a new upload changes the key, so nobody keeps seeing the old book.
    const key = `upload:${uploaded.uploadedAt}`;
    if (!policyBookCache || policyBookCache.url !== key) {
      const { rows } = await dbPool().query(`SELECT data FROM "${tableName("PolicyBookFile")}" ORDER BY "_row" DESC LIMIT 1`);
      policyBookCache = { url: key, at: Date.now(), bytes: Buffer.from(String(rows[0]?.data || ""), "base64") };
    }
  } else {
    res.status(404).json({ error: "The Policy Book has not been added yet." });
    return;
  }
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.send(policyBookCache.bytes);
}));

/** Admin: the uploaded Policy Book's details (no contents), for the Config card. */
app.get("/api/admin/policy-book", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin")) { res.status(403).json({ error: "Admin access required." }); return; }
  res.json({ file: await uploadedPolicyBook() });
}));

/**
 * Admin: uploads the Policy Book. The body is the PDF itself (Content-Type: application/pdf, not
 * JSON, so the 2 MB JSON limit does not apply), with the file name in ?name=. Replaces any earlier upload.
 */
app.post("/api/admin/policy-book", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin")) { res.status(403).json({ error: "Admin access required." }); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > POLICY_BOOK_MAX_BYTES) {
      res.status(413).json({ error: `The PDF is larger than ${POLICY_BOOK_MAX_BYTES / 1024 / 1024} MB.` });
      return;
    }
    chunks.push(buf);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.subarray(0, 5).toString() !== "%PDF-") {
    res.status(400).json({ error: "That file is not a PDF." });
    return;
  }
  const fileName = String(req.query.name || "Policy Book.pdf").slice(0, 200);
  const file = { fileName, uploadedBy: req.session.name, uploadedAt: nowISO(), size: bytes.length };
  await replaceTabRows("PolicyBookFile", [{
    file_name: file.fileName, uploaded_by: file.uploadedBy, uploaded_at: file.uploadedAt,
    size: String(file.size), data: bytes.toString("base64"),
  }]);
  policyBookCache = { url: `upload:${file.uploadedAt}`, at: Date.now(), bytes };
  res.json({ file });
}));

/** Admin: removes the uploaded Policy Book. */
app.delete("/api/admin/policy-book", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin")) { res.status(403).json({ error: "Admin access required." }); return; }
  await replaceTabRows("PolicyBookFile", []);
  policyBookCache = null;
  res.json({ ok: true });
}));

/**
 * Employee lookup for the team-member picker: searches the 10MS directory with
 * the caller's own 10MS token, which the browser sends alongside the app token.
 */
app.get("/api/employees", requireAuth, handler(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const token = String(req.headers["x-tenms-token"] || "");
  if (!token) {
    res.status(401).json({ error: "Your 10 Minute School session is needed to search employees. Please sign in again." });
    return;
  }
  try {
    // The 10MS core-team directory search, 50 at a time, so teammates are found by name, email or ID.
    const people = await searchAdmins(token, q, 50, { coreTeamOnly: true });
    // A personal payout number is never sent to the browser just for typing someone's name.
    res.json({
      employees: people
        .filter((p) => p.employeeId !== req.session.employeeId)
        .map(({ bkashNumber: _b, userId: _u, ...p }) => p),
    });
  } catch (err) {
    const e = err as TenMSVerifyError;
    res.status(e.status || 502).json({ error: e.message });
  }
}));

/**
 * Whether each teammate's employee profile has a bKash number — yes or no only, never the number.
 * The claim form uses it to say up front who still has to update their profile.
 */
app.post("/api/employees/bkash-status", requireAuth, handler(async (req, res) => {
  const token = String(req.headers["x-tenms-token"] || "");
  if (!token) {
    res.status(401).json({ error: "Your 10 Minute School session is needed to read your teammates' profiles. Please sign in again." });
    return;
  }
  const members = (Array.isArray(req.body?.members) ? req.body.members : []).slice(0, 30) as { employeeId?: string; name?: string }[];
  const status: Record<string, boolean> = {};
  await Promise.all(members.map(async (m) => {
    const id = String(m?.employeeId || "");
    if (!id) return;
    try {
      status[id] = !!(await profileBkash(token, id, String(m?.name || ""))).bkashNumber;
    } catch {
      status[id] = false;
    }
  }));
  res.json({ status });
}));

/**
 * Everyone's `travel_requirement` from the 10MS directory, for the Approvals Dashboard's filter.
 * Read with the caller's own 10MS token and kept for a few minutes, since the directory is read a
 * page at a time. Only the roles that can open that dashboard may ask.
 */
let travelCache: { at: number; people: DirectoryPerson[] } | null = null;

/** The whole 10MS directory, read with the signed-in person's token and kept for 10 minutes. */
async function directoryPeople(token: string): Promise<DirectoryPerson[]> {
  if (!travelCache || Date.now() - travelCache.at > 10 * 60_000) {
    travelCache = { at: Date.now(), people: await listDirectoryPeople(token) };
  }
  return travelCache.people;
}

/**
 * Claims saved before the workplace group was recorded get it from the claimant's 10MS record, the
 * first time anyone with a 10MS session opens them. It is written back once (only into a blank
 * cell), so every later list, filter and Finance mail already has it.
 */
/** Workplace groups already read from someone's full profile, by 10MS user id; blanks retry after 10 minutes. */
const workplaceGroupLooked = new Map<string, { unit: string; at: number }>();
const lookedUp = (userId: string) => {
  const hit = workplaceGroupLooked.get(userId);
  return hit && (hit.unit || Date.now() - hit.at < 10 * 60_000) ? hit : undefined;
};

/**
 * Finds the claimant of each record in the 10MS directory, by employee ID, then email, then a
 * directory search by employee ID and by name (the full listing can stop short or leave people
 * out). Returns the person's listing entry, or undefined when they cannot be found at all.
 */
async function claimantInDirectory(r: RequestRecord, people: DirectoryPerson[], token: string): Promise<DirectoryPerson | undefined> {
  const email = (r.email || "").toLowerCase();
  const listed = people.find((p) => p.employeeId && p.employeeId === r.employeeId) ?? people.find((p) => p.email && p.email === email);
  if (listed) return listed;
  for (const q of [r.employeeId, r.employeeName].filter(Boolean)) {
    try {
      const hit = (await searchAdmins(token, q, 25)).find((p) => p.employeeId === r.employeeId || (email && p.email.toLowerCase() === email));
      if (hit) {
        const person: DirectoryPerson = { employeeId: hit.employeeId, email: hit.email.toLowerCase(), name: hit.name, department: hit.department, travelRequirement: "", businessUnit: hit.businessUnit, userId: hit.userId };
        people.push(person);
        return person;
      }
    } catch { /* try the next way */ }
  }
  return undefined;
}

/**
 * Claims saved before the workplace group was recorded get it from the claimant's 10MS record
 * (`current_workplace_group`), the first time anyone with a 10MS session opens them. It is written
 * back once, only into a blank cell, so every later list, filter and Finance mail already has it.
 * Someone's own claims take it from their own sign-in, which already read their record.
 */
async function fillBusinessUnits(records: RequestRecord[], token: string, session?: Session, limit = 20): Promise<Map<string, string>> {
  /** Why a person's claims are still blank, by employee ID. */
  const why = new Map<string, string>();
  const blank = records.filter((r) => !r.businessUnit);
  if (!blank.length) return why;
  const found: { r: RequestRecord; unit: string }[] = [];
  const own = session?.businessUnit || "";
  const rest: RequestRecord[] = [];
  for (const r of blank) {
    if (own && session && r.employeeId === session.employeeId) found.push({ r, unit: own });
    else rest.push(r);
  }
  try {
    if (rest.length && token) {
      const people = await directoryPeople(token);
      // One lookup per person, not per claim.
      const byPerson = new Map<string, RequestRecord[]>();
      for (const r of rest) byPerson.set(r.employeeId || r.email, [...(byPerson.get(r.employeeId || r.email) || []), r]);
      const persons = [...byPerson.values()].slice(0, limit);
      for (let i = 0; i < persons.length; i += 6) {
        await Promise.all(persons.slice(i, i + 6).map(async (claims) => {
          const p = await claimantInDirectory(claims[0], people, token);
          let unit = p?.businessUnit || "";
          if (!unit && p?.userId) {
            const hit = lookedUp(p.userId);
            if (hit) unit = hit.unit;
            else {
              unit = await profileWorkplaceGroup(token, p.userId);
              workplaceGroupLooked.set(p.userId, { unit, at: Date.now() });
            }
            if (unit) p.businessUnit = unit;
          }
          if (unit) for (const r of claims) found.push({ r, unit });
          else {
            const reason = p ? (p.userId ? "their 10MS profile has no current_workplace_group" : "no 10MS user id to read their profile") : "not found in the 10MS directory";
            why.set(claims[0].employeeId || claims[0].email, reason);
            console.warn(`[workplace group] ${claims[0].employeeId || claims[0].email}: ${reason}.`);
          }
        }));
      }
    }
    for (const { r, unit } of found) r.businessUnit = unit;
    await Promise.all(found.map(({ r, unit }) => dbPool().query(
      `UPDATE "${tableName("Requests")}" SET workplace_group = $1 WHERE request_id = $2 AND workplace_group = ''`,
      [unit, r.requestId],
    )));
  } catch (err) {
    console.warn("[workplace group] could not fill older claims:", (err as Error).message);
  }
  return why;
}

app.get("/api/reports/travel-requirements", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr", "finance")) {
    res.status(403).json({ error: "Only Administration, HR and Finance can use this filter." });
    return;
  }
  const token = String(req.headers["x-tenms-token"] || "");
  if (!token) {
    res.status(401).json({ error: "Your 10 Minute School session is needed to read the directory. Please sign in again." });
    return;
  }
  try {
    res.json({ people: await directoryPeople(token) });
  } catch (err) {
    const e = err as TenMSVerifyError;
    res.status(e.status || 502).json({ error: e.message });
  }
}));

/** Upload limits. Uploads themselves are always on; a failure is reported when it happens. */
app.get("/api/uploads/config", requireAuth, handler(async (_req, res) => {
  res.json({ enabled: true, maxBytes: MAX_UPLOAD_BYTES });
}));

/**
 * Decides where one upload goes and under what name. The browser then sends
 * the file straight to the 10MS file service with the person's own token, so a
 * 50 MB file is never limited by this server's request size.
 */
app.post("/api/uploads/session", requireAuth, handler(async (req, res) => {
  const original = String(req.body?.name || "file");
  const size = Number(req.body?.size) || 0;
  const index = Number(req.body?.index) || 0;

  const name = documentFileName(req.session.employeeId, req.session.name, original, index);
  try {
    res.json(planUpload(req.session.employeeId, name, size));
  } catch (err) {
    const e = err as UploadError;
    res.status(e.status || 400).json({ error: e.message });
  }
}));

// ── Visibility and stage ownership ──────────────────────────────────────────

/**
 * What a user may see. Employees see their own requests plus anything they are
 * a team member on; approvers additionally see everything at their desk, and
 * Admin/Finance/HR see the whole pipeline for reporting.
 */
function canView(session: Session, req: RequestRecord, filedBy = ""): boolean {
  if (req.employeeId === session.employeeId) return true;
  // A draft has not been sent to anyone yet: only the person writing it sees it.
  if (req.status === "draft") return false;
  // Whoever filed a team claim sees each teammate's share of it: they correct one sent back.
  if (req.linkedTo && filedBy && filedBy === session.employeeId) return true;
  if (req.teamMembers.some((m) => m.employeeId === session.employeeId)) return true;
  if (hasRole(session, "admin", "finance", "hr")) return true;
  // Line-manager access is decided by the request's ManagerID — which came from
  // the requester's LineManagerID — not by any stored role.
  if (req.managerId === session.employeeId) return true;
  return false;
}

export function canActOn(session: Session, req: RequestRecord): boolean {
  // Nobody decides or pays their own claim, whatever roles they hold: someone else always has to.
  if (req.employeeId === session.employeeId) return false;
  switch (req.status) {
    // A line manager acts only on their own reports; Administration can unblock.
    case "manager_review":
      return req.managerId === session.employeeId || hasRole(session, "admin");
    // After the line manager, HR and Administration are both on this step: either can decide it.
    case "admin_review":
      return hasRole(session, "admin", "hr");
    case "finance_review":
    case "payment_processing":
    // The employee says the money never arrived — Finance has to answer that.
    case "payment_disputed":
      return hasRole(session, "finance");
    default:
      return false;
  }
}

/**
 * Request lists are split into two worlds so an approver never sees their own
 * claims mixed in with the ones they are deciding on:
 *   `mine*`  — claims the signed-in person raised
 *   `desk*`  — other people's claims their role is responsible for
 */
app.get("/api/requests", requireAuth, handler(async (req, res) => {
  const tabs = await readTabs(["Requests", "Approvals"]);
  const all = tabs.Requests.map(toRequest);
  const me = req.session.employeeId;
  const myEmail = req.session.email.toLowerCase();
  const filerOf = new Map(all.filter((r) => !r.linkedTo).map((r) => [r.requestId, r.employeeId]));
  const visible = all.filter((r) => canView(req.session, r, filerOf.get(r.linkedTo) || ""));
  await fillBusinessUnits(visible, String(req.headers["x-tenms-token"] || ""), req.session);
  const scope = String(req.query.scope || "all");

  // A team-child record's employeeId is the teammate it's paying, but it is
  // never "theirs" to see — canView already keeps it out of `visible` for
  // them, and this keeps it out of summary counts for the requester too.
  const isMine = (r: RequestRecord) => r.employeeId === me;
  const settled = (r: RequestRecord) => ["payment_processing", "paid", "payment_disputed", "completed"].includes(r.status);
  // Once a team claim has split into linked children, its main record is
  // carrying other people's money too — someone filing their own team trip
  // (a small Finance desk, say) still needs their own share in the very same
  // payout batch as their teammates', so it can't stay hidden the way a
  // solo claim of theirs correctly does.
  const hasChildren = new Set(all.map((r) => r.linkedTo).filter(Boolean));

  // Requests this user has personally decided on, read off the Approvals row.
  const actedOn = new Set(
    tabs.Approvals
      .filter((a) => ["manager_by", "admin_by", "finance_by", "payment_by", "advance_hr_by", "advance_dept_head_by"]
        .some((c) => String(a[c] || "").toLowerCase().includes(myEmail)))
      .map((a) => a.request_id),
  );

  const filtered = visible.filter((r) => {
    switch (scope) {
      // The oversight register: literally everything this person may see,
      // their own claims included, so Admin/Finance/HR get a complete list.
      case "everything": return true;
      case "mine": return isMine(r);
      case "mine_advance": return isMine(r) && r.advanceRequested > 0;
      case "mine_payments": return isMine(r) && settled(r);
      case "pending": return canActOn(req.session, r);
      case "processed": return !isMine(r) && actedOn.has(r.requestId);
      case "desk": return !isMine(r);
      case "desk_advance": return !isMine(r) && r.advanceRequested > 0;
      // Finance's own screen: what is waiting on their approval as well as
      // what is waiting to be paid.
      case "desk_payments":
        return (!isMine(r) || hasChildren.has(r.requestId)) && (settled(r) || ["finance_review", "payment_disputed"].includes(r.status));
      default: return true;
    }
  });

  const deskRows = visible.filter((r) => !isMine(r));
  const pending = deskRows.filter((r) => canActOn(req.session, r));

  // Whose desk each claim is sitting on, plus the last thing that happened to
  // it — so a register row explains itself without opening the claim.
  const approvalByRequest = new Map(tabs.Approvals.map((a) => [a.request_id, a]));
  const WAITING: Record<string, string> = {
    manager_review: "Line Manager",
    admin_review: "Administration",
    finance_review: "Finance",
    payment_processing: "Finance — payment",
    payment_disputed: "Finance — payment not received",
    paid: "Employee — confirm receipt",
    returned: "Employee — correction needed",
    draft: "Employee — not submitted",
  };
  // A team trip's main claim is the one its filer submitted; each share links to it.
  const byId = new Map(all.map((r) => [r.requestId, r]));
  const groupSize = new Map<string, number>();
  for (const r of all) if (r.linkedTo) groupSize.set(r.linkedTo, (groupSize.get(r.linkedTo) || 1) + 1);
  const decorate = (r: RequestRecord) => {
    const a = approvalByRequest.get(r.requestId);
    // Set on every claim that belongs to a team trip: the main claim's own ID.
    const groupId = r.linkedTo || (hasChildren.has(r.requestId) ? r.requestId : "");
    const owner = groupId ? byId.get(groupId) : undefined;
    return {
      ...r,
      isMine: isMine(r),
      groupId,
      /** Who filed the team trip (the main claim's employee), and how many claims it has. */
      groupOwnerName: owner?.employeeName || "",
      groupOwnerId: owner?.employeeId || "",
      groupSize: groupId ? groupSize.get(groupId) || 1 : 0,
      waitingOn: WAITING[r.status] || "",
      lastAction: a?.last_action || "",
      lastActionAt: a?.last_action_at || "",
    };
  };

  res.json({
    requests: filtered
      // Newest first: submitted time when it exists, creation time otherwise.
      .sort((a, b) => (b.submittedAt || b.createdAt || "").localeCompare(a.submittedAt || a.createdAt || ""))
      .map(decorate),
    // Personal cards always describe only the signed-in employee's own claims.
    summary: summarise(all.filter(isMine)),
    inbox: pending.length,
    desk: {
      pending: pending.length,
      pendingValue: pending.reduce((s, r) => s + r.finalPayable, 0),
      processed: deskRows.filter((r) => actedOn.has(r.requestId)).length,
      inFlight: deskRows.filter((r) => ["manager_review", "admin_review", "finance_review"].includes(r.status)).length,
      awaitingPayment: deskRows.filter((r) => r.status === "payment_processing").length,
      advancesOpen: deskRows.filter((r) => r.advanceRequested > 0 && !r.settledAt).length,
      totalValue: deskRows.reduce((s, r) => s + r.totalClaim, 0),
      count: deskRows.length,
    },
  });
}));

function summarise(rows: RequestRecord[]) {
  // Counted from the shared group definitions, so a card's number always
  // matches the list clicking it opens.
  const count = (g: StatusGroup) =>
    rows.filter((r) => (STATUS_GROUPS[g].statuses as readonly Status[]).includes(r.status)).length;
  return {
    pending: count("pending"),
    approved: count("approved"),
    rejected: count("rejected"),
    returned: count("returned"),
    paymentPending: count("paymentPending"),
    paid: count("paid"),
    totalClaims: rows.reduce((s, r) => s + r.totalClaim, 0),
    totalPaid: rows
      .filter((r) => ["paid", "completed"].includes(r.status))
      .reduce((s, r) => s + r.finalPayable, 0),
    count: rows.length,
  };
}

app.get("/api/requests/:id", requireAuth, handler(async (req, res) => {
  const tabs = await readTabs(["Requests", "Approvals"]);
  const row = tabs.Requests.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  const filedBy = record.linkedTo ? tabs.Requests.find((r) => r.request_id === record.linkedTo)?.employee_id || "" : "";
  if (!canView(req.session, record, filedBy)) {
    res.status(403).json({ error: "You do not have access to this request." });
    return;
  }
  await fillBusinessUnits([record], String(req.headers["x-tenms-token"] || ""), req.session);
  // A claim filed before the home address was saved with it: so the approvers still see where "Home"
  // is, it is read from the filer's own profile (the submitter's, on a teammate's share). Only shown.
  if (!record.homeAddress && record.legs.some((l) => l.travelFrom === "Home" || l.travelTo === "Home")) {
    const parentRow = record.linkedTo ? tabs.Requests.find((r) => r.request_id === record.linkedTo) : undefined;
    const filerId = parentRow?.employee_id || record.employeeId;
    const filerName = parentRow?.employee_name || record.employeeName;
    const token = String(req.headers["x-tenms-token"] || "");
    if (filerId === req.session.employeeId) record.homeAddress = req.session.homeAddress || "";
    else if (token) {
      try {
        record.homeAddress = await profileHomeAddress(token, filerId, filerName);
      } catch (err) {
        console.warn(`[home] could not read the home address of ${filerId}:`, (err as Error).message);
      }
    }
  }
  const approvalRow = tabs.Approvals.find((a) => a.request_id === record.requestId);

  // A team claim's linked children carry the rest of the trip's cost — the
  // main record alone only shows the requester's own share. Surfaced here so
  // the detail page can show what the whole trip actually adds up to.
  const linkedRequests = tabs.Requests
    .filter((r) => r.linked_to === record.requestId)
    .map(toRequest)
    .map((r) => ({
      requestId: r.requestId,
      employeeName: r.employeeName,
      bkashNumber: r.bkashNumber,
      totalClaim: r.totalClaim,
      finalPayable: r.finalPayable,
      status: r.status,
    }));

  // Everyone on the same team trip, so whoever opens any one of the claims — a teammate, a
  // supervisor, HR or Finance — can see who travelled together and where each claim stands.
  const groupId = record.linkedTo || (linkedRequests.length ? record.requestId : "");
  const groupRows = groupId
    ? [row.request_id === groupId ? row : tabs.Requests.find((r) => r.request_id === groupId), ...tabs.Requests.filter((r) => r.linked_to === groupId)]
    : [];
  const group = groupId
    ? {
        groupId,
        members: groupRows
          .filter((r): r is NonNullable<typeof r> => !!r)
          .map(toRequest)
          .map((r) => ({
            requestId: r.requestId,
            employeeName: r.employeeName,
            employeeId: r.employeeId,
            isSubmitter: !r.linkedTo,
            current: r.requestId === record.requestId,
            status: r.status,
          })),
      }
    : null;

  // The whole trip's money for anyone looking at one of its claims, so a teammate sees the same
  // breakdown the submitter does. A teammate (not the submitter) is not shown other people's
  // payout numbers; the submitter entered them all, and the desks need them.
  const teamRecords = groupRows.filter((r): r is NonNullable<typeof r> => !!r).map(toRequest);
  const teamParent = record.linkedTo ? teamRecords.find((t) => !t.linkedTo) : undefined;
  const viewerIsTeammate = teamRecords.some((t) => t.employeeId === req.session.employeeId)
    && !teamRecords.some((t) => !t.linkedTo && t.employeeId === req.session.employeeId);
  const team = groupId
    ? {
        // The submitter's claim carries the trip-wide figures (transport, per-person Per-Diem); for a
        // teammate's own claim it is sent along without anyone's bank or bKash details.
        parent: teamParent
          ? {
              ...teamParent,
              bkashNumber: "", bankName: "", bankAccountName: "", bankAccountNumber: "", bankRoutingNumber: "", bankBranch: "",
              employeeNote: "", documentLinks: [],
              teamMembers: teamParent.teamMembers.map((m) => ({ ...m, bkashNumber: "" })),
            }
          : null,
        claims: teamRecords.map((t) => ({
          requestId: t.requestId,
          employeeId: t.employeeId,
          employeeName: t.employeeName,
          isSubmitter: !t.linkedTo,
          bkashNumber: viewerIsTeammate && t.employeeId !== req.session.employeeId ? "" : t.bkashNumber,
          totalClaim: t.totalClaim,
          finalPayable: t.finalPayable,
          status: t.status,
        })),
      }
    : null;

  res.json({
    request: record,
    group,
    team,
    approval: approvalRow ? toApprovalRow(approvalRow) : null,
    canAct: canActOn(req.session, record),
    canEdit: record.employeeId === req.session.employeeId && !record.linkedTo && ["draft", "returned"].includes(record.status),
    // A teammate's share sent back for correction is corrected by whoever filed the team claim.
    canCorrectShare: !!record.linkedTo && record.status === "returned" && filedBy === req.session.employeeId,
    advanceStep: await advanceStepFor(req.session, record),
    linkedRequests,
  });
}));

// ── Payment export (the bKash bulk-disbursement file) ───────────────────────

/**
 * bKash's own bulk-disbursement workbook, as an .xls: one row per payout on every sheet, with
 * the fees and totals already worked out (see server/paymentFile.ts). The template is read once
 * and reused — the file on disk never changes.
 *
 * This server runs both as plain ESM (`tsx` in dev, and Vercel's function
 * builder) and as an esbuild CJS bundle (the self-hosted build) — and
 * `import.meta.url` comes back empty in that CJS output, so `__dirname` (a
 * real CJS global there) is tried first. The bundle also lands next to
 * Vite's own `dist/assets`, so the self-hosted copy sits in a differently
 * named folder to avoid mixing a server-only file into the public static
 * output — see the "build" script in package.json.
 */
declare const __dirname: string | undefined;
const PAYMENT_TEMPLATE_PATH = typeof __dirname !== "undefined"
  ? path.join(__dirname, "server-assets", "payment-template.xls")
  : path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "payment-template.xls");
let paymentTemplateBuffer: Buffer | null = null;
async function paymentTemplate(): Promise<Buffer> {
  if (!paymentTemplateBuffer) paymentTemplateBuffer = await readFile(PAYMENT_TEMPLATE_PATH);
  return paymentTemplateBuffer;
}

app.post("/api/requests/payment-export", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "finance")) {
    res.status(403).json({ error: "Only Finance or Admin can export a payment file." });
    return;
  }
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length) {
    res.status(400).json({ error: "Select at least one claim to export." });
    return;
  }

  const policy = await loadPolicy();
  const rows = await readTab("Requests");
  const byId = new Map(rows.map((r) => [r.request_id, toRequest(r)]));
  const hasChildren = new Set(rows.map((r) => r.linked_to).filter(Boolean));

  // A bank payout has no wallet to disburse to — those, along with anything
  // the caller cannot see, are left out and reported back rather than
  // silently dropped. A team claim already split into linked children at
  // submission (see teamPayoutSplit / childFromMain) pays through its own
  // reduced finalPayable like any other request — the split already
  // happened, each child is its own row. Only a team claim from before that
  // — no linked children — still needs the split worked out here.
  const skipped: string[] = [];
  const skippedTravellers: string[] = [];
  const payouts: { wallet: string; principal: number }[] = [];
  for (const id of ids) {
    const record = byId.get(id);
    if (!record || !canView(req.session, record) || record.payoutMethod === "bank") {
      skipped.push(id);
      continue;
    }
    const isUnsplitTeam = record.travelType === "team" && record.teamMembers.length > 0 && !hasChildren.has(id);
    const rowsToPay = isUnsplitTeam
      ? teamPayoutSplit(record, policy)
      : [{
          employeeId: record.employeeId,
          name: record.employeeName,
          bkashNumber: record.bkashNumber,
          // finalPayable already follows the approved figure and takes off any advance paid out,
          // the same figure "Mark paid" offers and the statement reconciliation expects.
          amount: record.finalPayable,
        }];
    let any = false;
    for (const p of rowsToPay) {
      if (!(p.amount > 0)) continue;
      if (!p.bkashNumber) {
        skippedTravellers.push(`${id}: ${p.name}`);
        continue;
      }
      payouts.push({ wallet: p.bkashNumber, principal: p.amount });
      any = true;
    }
    if (!any) skipped.push(id);
  }
  if (!payouts.length) {
    res.status(400).json({ error: "None of the selected claims pay out to a bKash number." });
    return;
  }

  const buffer = buildPaymentFile(await paymentTemplate(), payouts);
  res.setHeader("Content-Type", "application/vnd.ms-excel");
  res.setHeader("Content-Disposition", `attachment; filename="bkash-payment-${nowISO().slice(0, 10)}.xls"`);
  if (skipped.length) res.setHeader("X-Skipped-Ids", encodeURIComponent(skipped.join(",")));
  if (skippedTravellers.length) res.setHeader("X-Skipped-Travellers", encodeURIComponent(skippedTravellers.join(",")));
  res.send(buffer);
}));

// ── One claim per person per date ───────────────────────────────────────────

interface DuplicateClaim { requestId: string; employeeId: string; employeeName: string; date: string; fromDate: string; toDate: string; you: boolean }

/**
 * Claims that already cover any of this trip's dates for the person filing it, or for anyone they
 * are adding to the trip. A draft or a rejected claim does not count: nothing was claimed. A claim
 * that is under review, returned, paid or completed does, so one trip's dates cannot be claimed
 * twice, by the same person or by a teammate who is on the trip.
 */
export async function duplicateDateClaims(draft: RequestDraft, selfId: string, excludeId = ""): Promise<DuplicateClaim[]> {
  const from = draft.fromDate;
  if (!from) return [];
  const to = draft.scope === "outside" ? (draft.toDate || from) : from;
  const people = new Map<string, string>([[selfId, ""]]);
  for (const m of draft.travelType === "team" ? draft.teamMembers : []) if (m.employeeId) people.set(m.employeeId, m.name);

  const all = (await readTab("Requests")).map(toRequest);
  const hasChildren = new Set(all.map((r) => r.linkedTo).filter(Boolean));
  const found: DuplicateClaim[] = [];
  const seen = new Set<string>();
  for (const r of all) {
    // The claim itself, and its own teammates' shares, never clash with it.
    if ((excludeId && (r.requestId === excludeId || r.linkedTo === excludeId)) || ["draft", "rejected"].includes(r.status)) continue;
    const rFrom = r.fromDate;
    const rTo = r.scope === "outside" ? (r.toDate || rFrom) : rFrom;
    if (!rFrom || rFrom > to || from > rTo) continue;
    // The person it belongs to; an older team claim with no per-person records also lists its travellers.
    const owners: [string, string][] = [[r.employeeId, r.employeeName]];
    if (!r.linkedTo && !hasChildren.has(r.requestId)) for (const m of r.teamMembers) if (m.employeeId) owners.push([m.employeeId, m.name]);
    for (const [id, name] of owners) {
      if (!people.has(id) || seen.has(`${id}|${r.requestId}`)) continue;
      seen.add(`${id}|${r.requestId}`);
      found.push({ requestId: r.requestId, employeeId: id, employeeName: name || people.get(id) || "", date: rFrom > from ? rFrom : from, fromDate: rFrom, toDate: rTo, you: id === selfId });
    }
  }
  return found;
}

function duplicateMessage(d: DuplicateClaim[]): string {
  const span = (x: DuplicateClaim) => (x.toDate && x.toDate !== x.fromDate ? `${x.fromDate} to ${x.toDate}` : x.fromDate);
  return d.map((x) => (x.you
    ? `You are on a trip or have already claimed for these dates: ${x.requestId} covers ${span(x)}.`
    : `${x.employeeName || x.employeeId} is on a trip or has already claimed for these dates: ${x.requestId} covers ${span(x)}.`)).join(" ");
}

app.post("/api/requests/date-check", requireAuth, handler(async (req, res) => {
  const draft = normaliseDraft(req.body?.draft);
  res.json({ duplicates: await duplicateDateClaims(draft, req.session.employeeId, String(req.body?.excludeId || "")) });
}));

// ── Live policy preview (no writes) ─────────────────────────────────────────

app.post("/api/requests/preview", requireAuth, handler(async (req, res) => {
  // Independent lookups, so they run together: this is called as the person fills in the form.
  const [policy, session] = await Promise.all([loadPolicy(), currentSession(req.session)]);
  const draft = normaliseDraft(req.body?.draft);
  res.json({
    computation: computeRequest(policy, draft, session, { correctionFrom: String(req.body?.correctionFrom || "") || undefined }),
    modes: eligibleModes(policy, {
      band: req.session.band,
      gender: req.session.gender,
      scope: draft.scope,
      travelType: draft.travelType,
      teamSize: draft.travelType === "team" ? draft.teamMembers.length + 1 : 1,
      teamGenders: draft.teamMembers.map((m) => m.gender),
      carSpecialApproval: draft.carSpecialApproval,
    }),
  });
}));

/** Fills in every field so a partial payload from the client can't throw. */
/** Where the app is reachable, for links in notification mails. */
function appLink(req: Request): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const host = req.get("x-forwarded-host") || req.get("host");
  const proto = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0];
  return host ? `${proto}://${host}` : "";
}

/**
 * Fills in each team member's email and their own supervisor's email from the
 * 10MS directory, so the claim notifications reach them. Looked up with the
 * submitter's own 10MS token; anyone who cannot be resolved simply gets no mail.
 */
async function withTeamContacts(draft: RequestDraft, token: string): Promise<RequestDraft> {
  if (draft.travelType !== "team" || !draft.teamMembers.length) return draft;
  // Each teammate is paid only to the bKash number on their own employee profile. Without a
  // 10MS session to read it with, nobody's number can be confirmed, so none is used.
  if (!token) return { ...draft, teamMembers: draft.teamMembers.map((m) => ({ ...m, bkashNumber: "", bkashOnProfile: false })) };
  const teamMembers = await Promise.all(draft.teamMembers.map(async (m) => {
    try {
      const looked = await profileBkash(token, m.employeeId, m.name);
      const found = looked.person;
      const email = (found?.email || m.email || "").toLowerCase();
      // The record carries the supervisor's ID and email; only a record with just the name
      // needs the directory lookup.
      let supervisorEmail = found?.supervisorEmail || "";
      let supervisorId = found?.supervisorEmployeeId || "";
      if (!supervisorEmail && found?.supervisor) {
        const boss = await resolveSupervisor(token, found.supervisor);
        supervisorEmail = boss?.email || "";
        supervisorId = boss?.employeeId || supervisorId;
      }
      return {
        ...m, email,
        bkashNumber: looked.bkashNumber,
        bkashOnProfile: !!looked.bkashNumber,
        supervisorEmail: supervisorEmail || m.supervisorEmail || "",
        supervisorId: supervisorId || m.supervisorId || "",
        businessUnit: found?.businessUnit || "",
      };
    } catch (err) {
      console.warn(`[mail] could not look up team member ${m.employeeId}:`, (err as Error).message);
      return { ...m, bkashNumber: "", bkashOnProfile: false };
    }
  }));
  return { ...draft, teamMembers };
}

/** The day a claim's travel ended: the travel date inside city, the return date outside. */
function endedOn(r: { scope: string; fromDate: string; toDate: string }): string {
  return r.scope === "outside" ? r.toDate || r.fromDate : r.fromDate;
}

function normaliseDraft(raw: unknown): RequestDraft {
  const d = (raw ?? {}) as Partial<RequestDraft>;
  const n = (v: unknown) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
  };
  return {
    requestId: d.requestId || "",
    scope: d.scope === "outside" ? "outside" : "inside",
    startFrom: d.startFrom === "home" ? "home" : d.startFrom === "other" && d.scope !== "outside" ? "other" : "office",
    startPlace: d.startFrom === "other" ? String(d.startPlace || "").trim().slice(0, 200) : "",
    city: d.city || "",
    claimType: (["ta", "perdiem", "both"].includes(String(d.claimType)) ? d.claimType : "both") as RequestDraft["claimType"],
    travelType: d.travelType === "team" ? "team" : "individual",
    // A teammate's bKash number is never taken from the browser: it is read from their employee
    // profile when the claim is submitted (withTeamContacts).
    teamMembers: Array.isArray(d.teamMembers)
      ? d.teamMembers.map((m) => ({ ...m, bkashNumber: "", bkashOnProfile: m?.bkashOnProfile === true }))
      : [],
    fromDate: d.fromDate || "",
    // Left empty rather than falling back to the departure date: an
    // outside-city claim with no return date has to be refused, and silently
    // making it a same-day trip both hid that and paid one day of per-diem.
    toDate: String(d.toDate || ""),
    purpose: d.purpose || "",
    visitPurpose: String(d.visitPurpose || "").trim().slice(0, 500),
    destinationType: d.destinationType || "",
    tripDirection: d.tripDirection === "two_way" ? "two_way" : "one_way",
    route: d.route || "",
    dhakaOffice: d.dhakaOffice || "",
    exceptionClaimed: !!d.exceptionClaimed,
    exceptionReason: String(d.exceptionReason || "").trim(),
    advanceWanted: false,
    payoutMethod: d.payoutMethod === "bank" ? "bank" : "bkash",
    bankName: String(d.bankName || "").trim(),
    bankAccountName: String(d.bankAccountName || "").trim(),
    bankAccountNumber: String(d.bankAccountNumber || "").trim(),
    bankRoutingNumber: String(d.bankRoutingNumber || "").trim(),
    bankBranch: String(d.bankBranch || "").trim(),
    destination: d.destination || "",
    startTime: d.startTime || "",
    endTime: d.endTime || "",
    workedAt: d.workedAt || "",
    // Reimbursement only: company arrangement was withdrawn.
    arrangement: "self",
    transportMode: d.transportMode || "",
    vehicleType: d.vehicleType || "",
    carSpecialApproval: !!d.carSpecialApproval,
    travelFrom: d.travelFrom || "",
    travelTo: d.travelTo || "",
    totalKM: n(d.totalKM),
    legs: (Array.isArray(d.legs) ? d.legs : []).map((l) => ({
      travelDate: l.travelDate || "",
      mode: l.mode || "",
      travelFrom: l.travelFrom || "",
      travelTo: l.travelTo || "",
      amount: n(l.amount),
      note: l.note || "",
      rideType: ["Bike", "CNG", "Car"].includes(String(l.rideType)) ? String(l.rideType) : "",
    })),
    officeMealTaken: !!d.officeMealTaken,
    dualWorkstation: !!d.dualWorkstation,
    dualWorkstationType: d.dualWorkstationType || "",
    accommodationType: d.accommodationType === "hotel" || d.accommodationType === "personal" ? d.accommodationType : "",
    hotelName: d.hotelName || "",
    checkIn: d.checkIn || "",
    checkOut: d.checkOut || "",
    accommodationAmount: n(d.accommodationAmount),
    rentACarAmount: n(d.rentACarAmount),
    rentACarHeadcount: n(d.rentACarHeadcount),
    flightAmount: n(d.flightAmount),
    otherAmount: n(d.otherAmount),
    otherNote: d.otherNote || "",
    advanceType: "",
    advanceRequested: 0,
    bkashNumber: String(d.bkashNumber || "").trim(),
    documentTypes: Array.isArray(d.documentTypes) ? d.documentTypes.filter(Boolean) : [],
    documentLinks: parseLinks(d.documentLinks),
    employeeNote: d.employeeNote || "",
  };
}

/** Builds the full request record from a draft plus the computed amounts. */
function buildRecord(
  draft: RequestDraft,
  computation: ReturnType<typeof computeRequest>,
  session: Session,
  policy: Awaited<ReturnType<typeof loadPolicy>>,
  base: Partial<RequestRecord> & { requestId: string; createdAt: string },
): RequestRecord {
  return {
    requestId: base.requestId,
    createdAt: base.createdAt,
    updatedAt: nowISO(),
    status: base.status ?? "draft",
    employeeId: base.employeeId ?? session.employeeId,
    employeeName: base.employeeName ?? session.name,
    email: base.email ?? session.email,
    band: base.band ?? session.band,
    department: base.department ?? session.department,
    designation: base.designation ?? session.designation,
    scope: draft.scope,
    city: draft.city,
    claimType: computation.claimType,
    travelType: draft.travelType,
    teamSize: draft.travelType === "team" ? draft.teamMembers.length + 1 : 1,
    teamMembers: draft.travelType === "team" ? draft.teamMembers : [],
    fromDate: draft.fromDate,
    toDate: draft.toDate || draft.fromDate,
    tripDays: computation.tripDays,
    purpose: draft.purpose,
    destinationType: draft.destinationType,
    tripDirection: draft.tripDirection,
    route: draft.route,
    dhakaOffice: draft.dhakaOffice,
    exceptionClaimed: draft.exceptionClaimed,
    exceptionReason: draft.exceptionReason,
    advanceWanted: draft.advanceWanted,
    payoutMethod: draft.payoutMethod,
    bankName: draft.bankName,
    bankAccountName: draft.bankAccountName,
    bankAccountNumber: draft.bankAccountNumber,
    bankRoutingNumber: draft.bankRoutingNumber,
    bankBranch: draft.bankBranch,
    destination: draft.destination,
    startTime: draft.startTime,
    endTime: draft.endTime,
    workingHours: computation.workingHours,
    workedAt: draft.workedAt,
    arrangement: draft.arrangement,
    // Mode is picked per trip now — this is just the first trip's, standing
    // in wherever a single "the mode" is still wanted (the register, a CSV).
    transportMode: draft.legs[0]?.mode || draft.transportMode,
    // For a personal-vehicle leg this is the approved registration's type,
    // not whatever the client sent — the client only ever displays it now.
    vehicleType: draft.legs.some((l) => l.mode === "PersonalVehicle")
      ? (session.registeredVehicle?.vehicleType || draft.vehicleType)
      : draft.vehicleType,
    carSpecialApproval: draft.carSpecialApproval,
    travelFrom: draft.travelFrom,
    travelTo: draft.travelTo,
    totalKM: draft.totalKM,
    fuelRate: draft.legs.some((l) => l.mode === "PersonalVehicle") ? (personalVehicleRateFor(policy, session) ?? 0) : 0,
    legs: draft.legs,
    taAmount: computation.taAmount,
    perDiemDays: computation.perDiemDays,
    perDiemAmount: computation.perDiemAmount,
    lunchAllowance: computation.lunchAllowance,
    officeMealTaken: draft.dualWorkstation ? true : draft.officeMealTaken,
    dualWorkstation: draft.dualWorkstation,
    dualWorkstationType: draft.dualWorkstationType,
    accommodationType: draft.accommodationType,
    hotelName: draft.hotelName,
    checkIn: draft.checkIn,
    checkOut: draft.checkOut,
    accommodationAmount: computation.accommodationAmount,
    rentACarAmount: computation.rentACarAmount,
    rentACarHeadcount: draft.rentACarHeadcount,
    flightAmount: computation.flightAmount,
    otherAmount: computation.otherAmount,
    otherNote: draft.otherNote,
    totalClaim: computation.totalClaim,
    advanceType: draft.advanceType,
    advanceRequested: computation.advanceRequested,
    bkashNumber: draft.bkashNumber,
    advanceApproved: base.advanceApproved ?? 0,
    advanceStatus: computation.advanceRequested > 0 ? (base.advanceStatus || "pending") : "",
    settlementDueDate: computation.advanceRequested > 0
      ? addBusinessDays(draft.toDate || draft.fromDate, cfgNum(policy, "ADVANCE_SETTLEMENT_DAYS", 3))
      : "",
    settledAmount: base.settledAmount ?? 0,
    settledAt: base.settledAt ?? "",
    finalPayable: computation.finalPayable,
    managerId: base.managerId ?? "",
    managerEmail: base.managerEmail ?? "",
    submittedAt: base.submittedAt ?? "",
    completedAt: base.completedAt ?? "",
    documentTypes: draft.documentTypes,
    documentLinks: draft.documentLinks,
    policyNotes: computation.notes.join(" | "),
    employeeNote: draft.employeeNote,
    paymentMode: base.paymentMode ?? "",
    transactionId: base.transactionId ?? "",
    paymentDate: base.paymentDate ?? "",
    paidAmount: base.paidAmount ?? 0,
    paidBy: base.paidBy ?? "",
    paymentAck: base.paymentAck ?? "",
    paymentAckAt: base.paymentAckAt ?? "",
    paymentAckNote: base.paymentAckNote ?? "",
    approvedAmount: base.approvedAmount ?? 0,
    approvedAmountBy: base.approvedAmountBy ?? "",
    approvedAmountAt: base.approvedAmountAt ?? "",
    approvedAmountNote: base.approvedAmountNote ?? "",
    companyTransportAmount: base.companyTransportAmount ?? 0,
    companyAccommodationAmount: base.companyAccommodationAmount ?? 0,
    companyAmountsBy: base.companyAmountsBy ?? "",
    companyAmountsAt: base.companyAmountsAt ?? "",
    linkedTo: base.linkedTo ?? "",
    businessUnit: base.businessUnit ?? session.businessUnit ?? "",
    shareCorrections: base.shareCorrections ?? [],
    visitPurpose: draft.visitPurpose || "",
    // Where "Home" is, for the reviewers: the filer's own profile address, read fresh when the filer
    // is the one saving; anyone else saving (a correction by someone else) keeps what was saved.
    homeAddress: draft.legs.some((l) => l.travelFrom === "Home" || l.travelTo === "Home")
      ? ((base.employeeId ?? session.employeeId) === session.employeeId ? session.homeAddress || base.homeAddress || "" : base.homeAddress || "")
      : "",
  };
}


/**
 * Guarantees the request number is unique even across Vercel instances.
 *
 * The in-process lock only orders submissions inside one process; serverless
 * runs many, so two people submitting at the same instant can both read the
 * same highest number. After the row is written we look again: if someone else
 * landed on the same number, whoever holds the later sheet row steps aside and
 * takes a fresh one. Costs one read per submission and nothing else.
 */
/** A temporary id for a draft. It is replaced by the real claim number when the draft is submitted. */
function draftRequestId(): string {
  return `DRAFT-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function ensureUniqueRequestId(
  record: RequestRecord,
  rowNumber: number,
  prefix: string,
): Promise<RequestRecord> {
  if (!rowNumber) return record;
  const rows = await readTab("Requests");
  const clashes = rows
    .filter((r) => r.request_id === record.requestId)
    .map((r) => Number(r._row))
    .sort((a, b) => a - b);
  if (clashes.length <= 1 || clashes[0] === rowNumber) return record;

  const highest = rows.reduce((max, r) => {
    if (!String(r.request_id || "").startsWith(`${prefix}-`)) return max;
    const n = Number(String(r.request_id).split("-").pop()) || 0;
    return n > max ? n : max;
  }, 0);
  // Each loser offsets by its position, so two of them cannot pick the same one.
  const rank = clashes.indexOf(rowNumber);
  const [y, m, d] = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }).split("-");
  const fixed: RequestRecord = {
    ...record,
    requestId: `${prefix}-PER-DIEM-${d}-${m}-${y}-${String(highest + rank).padStart(2, "0")}`,
  };
  await updateRow("Requests", rowNumber, fromRequest(fixed));
  console.warn(`[requests] ${record.requestId} was taken concurrently — reissued as ${fixed.requestId}`);
  return fixed;
}

// ── Create / update a request ───────────────────────────────────────────────

/**
 * Claims still waiting for this person to confirm they were paid.
 *
 * An unanswered claim is how a wrong account number stays invisible, so a new
 * one waits until the last is closed off. Drafts are exempt — only submitting
 * is blocked.
 */
/**
 * The session as the sheet has it right now.
 *
 * A late-claim unlock is granted after the token was signed, so trusting the
 * token would keep the window shut until the person signed in again.
 */
/** This employee's vehicle, if HR or Admin has approved one — never a pending or rejected one. */
async function approvedVehicleFor(employeeId: string): Promise<SessionUser["registeredVehicle"]> {
  const rows = await readTab("Vehicles");
  const row = rows.map(toVehicle).find((v) => v.employeeId === employeeId && v.status === "approved");
  return row
    ? { vehicleType: row.vehicleType, model: row.model, fuelType: row.fuelType, mileageKmPerLitre: row.mileageKmPerLitre }
    : undefined;
}

async function currentSession(session: Session): Promise<Session> {
  const [blocked, unlock, registeredVehicle] = await Promise.all([
    insideCityBlockedEmails(),
    getClaimUnlock(session.employeeId),
    approvedVehicleFor(session.employeeId),
  ]);
  return {
    ...session,
    claimUnlockFrom: unlock.from,
    claimUnlockExact: unlock.exact,
    insideCityBlocked: blocked.has((session.email || "").toLowerCase()),
    registeredVehicle,
  };
}

interface OpenClaim { requestId: string; employeeId: string; name: string; you: boolean }

/**
 * Claims that are not finished yet for the person filing, or for anyone they are adding to a
 * team trip. A claim counts from the moment it is submitted until the person confirms the money
 * reached them ("completed"): under review, returned, approved, payment processing, paid but not
 * confirmed, and "never arrived" all count. A draft or a rejected claim does not. The claim being
 * resubmitted, and its own per-traveller records, never block themselves.
 */
async function openClaims(draft: RequestDraft, selfId: string, excludeId = ""): Promise<OpenClaim[]> {
  const people = new Map<string, string>([[selfId, ""]]);
  for (const m of draft.travelType === "team" ? draft.teamMembers : []) if (m.employeeId) people.set(m.employeeId, m.name);

  const all = (await readTab("Requests")).map(toRequest);
  const hasChildren = new Set(all.map((r) => r.linkedTo).filter(Boolean));
  const found: OpenClaim[] = [];
  const seen = new Set<string>();
  for (const r of all) {
    if (["draft", "rejected", "completed"].includes(r.status)) continue;
    if (excludeId && (r.requestId === excludeId || r.linkedTo === excludeId)) continue;
    // Whose claim it is; an older team claim with no per-person records also covers its travellers.
    const owners: [string, string][] = [[r.employeeId, r.employeeName]];
    if (!r.linkedTo && !hasChildren.has(r.requestId)) for (const m of r.teamMembers) if (m.employeeId) owners.push([m.employeeId, m.name]);
    for (const [id, name] of owners) {
      if (!people.has(id) || seen.has(`${id}|${r.requestId}`)) continue;
      seen.add(`${id}|${r.requestId}`);
      found.push({ requestId: r.requestId, employeeId: id, name: name || people.get(id) || id, you: id === selfId });
    }
  }
  return found;
}

function openClaimsMessage(open: OpenClaim[]): string {
  const byPerson = new Map<string, OpenClaim[]>();
  for (const o of open) byPerson.set(o.employeeId, [...(byPerson.get(o.employeeId) || []), o]);
  return [...byPerson.values()].map((list) => {
    const ids = list.map((o) => o.requestId).join(", ");
    return list[0].you
      ? `Your claim ${ids} is not finished yet. You can apply again once it is paid and you have confirmed receiving the money.`
      : `${list[0].name}'s claim ${ids} is not finished yet. They can be added to a new claim once it is paid and they have confirmed receiving the money.`;
  }).join(" ");
}

/**
 * A team claim's payout, split off into one independent record per
 * teammate — see teamPayoutSplit. Everything about the trip is copied over
 * for context; what's genuinely theirs (identity, bKash number, their own
 * share) replaces the requester's. It is the teammate's own claim: it goes
 * to THEIR line manager and then through HR and Finance on its own, so one
 * supervisor's decision never settles another traveller's claim.
 */
function childFromMain(main: RequestRecord, member: TeamMember, amount: number, requestId: string, now: string): RequestRecord {
  return {
    ...main,
    requestId,
    employeeId: member.employeeId,
    employeeName: member.name,
    email: member.email || "",
    managerId: member.supervisorId || "",
    managerEmail: member.supervisorEmail || "",
    status: "manager_review",
    band: member.band,
    department: member.department,
    designation: member.designation,
    bkashNumber: member.bkashNumber,
    // Their own company: a teammate from the other workplace group is paid by that unit's Finance.
    businessUnit: member.businessUnit || main.businessUnit,
    travelType: "individual",
    teamMembers: [],
    teamSize: 1,
    totalClaim: money(amount),
    finalPayable: money(amount),
    // The advance was disbursed to the requester alone, so it has nothing to
    // do with a teammate's own share.
    advanceRequested: 0,
    advanceApproved: 0,
    advanceStatus: "",
    settlementDueDate: "",
    settledAmount: 0,
    settledAt: "",
    createdAt: now,
    updatedAt: now,
    submittedAt: now,
    completedAt: "",
    linkedTo: main.requestId,
    // The record of corrected shares lives on the team claim only.
    shareCorrections: [],
    paymentMode: "", transactionId: "", paymentDate: "", paidAmount: 0, paidBy: "",
    paymentAck: "", paymentAckAt: "", paymentAckNote: "",
    approvedAmount: 0, approvedAmountBy: "", approvedAmountAt: "", approvedAmountNote: "",
  };
}

/**
 * A submitted team claim splits into one payable line per traveller: the main record keeps only the
 * requester's own share, and a linked claim is created for each teammate with theirs. The split is
 * worked out once, against the full-team totals, before the main record's own amounts are reduced.
 */
function splitTeamClaim(built: RequestRecord, policy: Awaited<ReturnType<typeof loadPolicy>>) {
  if (built.travelType !== "team" || !built.teamMembers.length) return null;
  const shares = teamPayoutSplit(built, policy);
  const requesterShare = shares[0]?.amount ?? built.finalPayable;
  const main: RequestRecord = {
    ...built,
    finalPayable: money(requesterShare),
    totalClaim: money(requesterShare + built.advanceRequested),
  };
  return { main, shares };
}

/**
 * Writes each teammate's linked claim. Each ID is allocated after the row before it is written:
 * nextRequestId reads the table fresh every time, so working them all out first would hand out the
 * same number twice. Runs inside the request-number lock.
 */
async function writeTeamShares(
  main: RequestRecord,
  shares: ReturnType<typeof teamPayoutSplit>,
  prefix: string,
  now: string,
): Promise<RequestRecord[]> {
  const children: RequestRecord[] = [];
  for (let i = 0; i < main.teamMembers.length; i++) {
    const childId = await nextRequestId(prefix);
    const child = childFromMain(main, main.teamMembers[i], shares[i + 1]?.amount ?? 0, childId, now);
    await appendRow("Requests", fromRequest(child));
    children.push(child);
  }
  return children;
}

/** Each teammate's claim waits at their own supervisor, and that supervisor is told. */
async function startTeamShares(
  children: RequestRecord[],
  mainId: string,
  submitterName: string,
  mail: MailBatch,
  link: string,
  token: string,
): Promise<MailBatch> {
  for (const child of children) {
    await upsertApproval(
      child.requestId,
      child.employeeName,
      [{ group: "Manager", status: "Pending", by: "", remarks: "" }],
      { currentStage: "manager_review", lastAction: `Submitted by ${submitterName} as part of ${mainId}` },
    );
    const childMail = await planClaimMail(child, { kind: "submitted", resubmit: false }, link, token);
    mail = { ...mail, jobs: [...mail.jobs, ...childMail.jobs] };
  }
  return mail;
}

app.post("/api/requests", requireAuth, handler(async (req, res) => {
  const policy = await loadPolicy();
  const submit = req.body?.submit !== false;
  const draft = submit
    ? await withTeamContacts(normaliseDraft(req.body?.draft), String(req.headers["x-tenms-token"] || ""))
    : normaliseDraft(req.body?.draft);
  // Paid only to the bKash number on the employee profile, never one typed into the form.
  draft.bkashNumber = req.session.accountNumber || "";
  // Read once and reused below: buildRecord's fuel_rate has to be priced
  // against the same registered vehicle the amount itself was computed from.
  const session = await currentSession(req.session);
  const computation = computeRequest(policy, draft, session);

  if (submit && settleBeforeNewClaim(policy)) {
    const open = await openClaims(draft, req.session.employeeId);
    if (open.length) {
      res.status(400).json({ error: openClaimsMessage(open), blockedBy: [...new Set(open.map((o) => o.requestId))] });
      return;
    }
  }

  if (submit && computation.errors.length) {
    res.status(400).json({ error: computation.errors[0], computation });
    return;
  }
  if (submit) {
    const duplicates = await duplicateDateClaims(draft, req.session.employeeId);
    if (duplicates.length) {
      res.status(409).json({ error: duplicateMessage(duplicates), duplicates });
      return;
    }
  }

  const now = nowISO();

  // Allocating the request number and writing the row must be atomic: two
  // people submitting at the same instant would otherwise read the same
  // highest number and both be issued it.
  const prefix = cfgStr(policy, "REQUEST_ID_PREFIX", "TA");
  const children: RequestRecord[] = [];
  const written = await withLock(async () => {
    // The claim number is only given when the claim is submitted; a draft gets a temporary id.
    const requestId = submit ? await nextRequestId(prefix) : draftRequestId();
    let built = buildRecord(draft, computation, session, policy, {
      requestId,
      createdAt: now,
      status: submit ? "manager_review" : "draft",
      managerId: req.session.lineManagerId || "",
      managerEmail: req.session.lineManagerEmail || "",
      submittedAt: submit ? now : "",
    });

    const split = submit ? splitTeamClaim(built, policy) : null;
    if (split) built = split.main;

    const rowNumber = await appendRow("Requests", fromRequest(built));
    if (split) children.push(...await writeTeamShares(built, split.shares, prefix, now));

    return { built, rowNumber };
  });
  const record = submit ? await ensureUniqueRequestId(written.built, written.rowNumber, prefix) : written.built;

  let mail = submit ? await onSubmitted(record, req.session, policy, false, appLink(req), String(req.headers["x-tenms-token"] || "")) : undefined;

  if (mail) mail = await startTeamShares(children, record.requestId, req.session.name, mail, appLink(req), String(req.headers["x-tenms-token"] || ""));

  res.json({ request: record, computation, mail });
}));

app.put("/api/requests/:id", requireAuth, handler(async (req, res) => {
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const existing = toRequest(row);
  if (existing.employeeId !== req.session.employeeId) {
    res.status(403).json({ error: "You can only edit your own request." });
    return;
  }
  if (existing.linkedTo) {
    res.status(400).json({ error: `This claim is your share of team claim ${existing.linkedTo}. Ask whoever filed the team claim to change it.` });
    return;
  }
  if (!["draft", "returned"].includes(existing.status)) {
    res.status(400).json({ error: `A request under ${existing.status.replace(/_/g, " ")} can no longer be edited.` });
    return;
  }

  const policy = await loadPolicy();
  const submit = req.body?.submit !== false;
  const normalised = normaliseDraft({ ...req.body?.draft, requestId: existing.requestId });
  const draft = submit ? await withTeamContacts(normalised, String(req.headers["x-tenms-token"] || "")) : normalised;
  // Paid only to the bKash number on the employee profile, never one typed into the form.
  draft.bkashNumber = req.session.accountNumber || "";
  if (submit && settleBeforeNewClaim(policy)) {
    const open = await openClaims(draft, req.session.employeeId, existing.requestId);
    if (open.length) {
      res.status(400).json({ error: openClaimsMessage(open), blockedBy: [...new Set(open.map((o) => o.requestId))] });
      return;
    }
  }
  // Read once and reused below, same as on create: buildRecord's fuel_rate has
  // to be priced against the same registered vehicle the amount used.
  const session = await currentSession(req.session);
  // A claim sent back for correction is not held to the filing window again. A returned claim that was
  // saved as a draft before this fix (status "draft" but already submitted once) still counts as one.
  const correcting = existing.status === "returned" || (existing.status === "draft" && !!existing.submittedAt);
  const computation = computeRequest(policy, draft, session, correcting ? { correctionFrom: endedOn(existing) } : {});
  if (submit && computation.errors.length) {
    res.status(400).json({ error: computation.errors[0], computation });
    return;
  }
  if (submit) {
    const duplicates = await duplicateDateClaims(draft, req.session.employeeId, existing.requestId);
    if (duplicates.length) {
      res.status(409).json({ error: duplicateMessage(duplicates), duplicates });
      return;
    }
  }

  // A draft is given its claim number now, when it is submitted, dated today. A returned claim
  // keeps the number it already has.
  const firstSubmit = submit && existing.status === "draft" && !existing.submittedAt;
  const prefix = cfgStr(policy, "REQUEST_ID_PREFIX", "TA");
  // A team claim saved as a draft splits per traveller now, the same as one submitted straight away.
  // (A returned claim was split when it was first submitted.)
  const now = nowISO();
  const children: RequestRecord[] = [];
  const updated = await withLock(async () => {
    let built = buildRecord(draft, computation, session, policy, {
      ...existing,
      requestId: firstSubmit ? await nextRequestId(prefix) : existing.requestId,
      // Saving a returned claim without sending it keeps it "returned", so it stays a correction.
      status: submit ? "manager_review" : existing.status === "returned" ? "returned" : "draft",
      submittedAt: submit ? now : existing.submittedAt,
    });
    const split = firstSubmit && !rows.some((r) => r.linked_to === built.requestId) ? splitTeamClaim(built, policy) : null;
    if (split) built = split.main;
    await updateRow("Requests", row._row, fromRequest(built));
    if (split) children.push(...await writeTeamShares(built, split.shares, prefix, now));
    return built;
  });
  let mail = submit ? await onSubmitted(updated, req.session, policy, correcting, appLink(req), String(req.headers["x-tenms-token"] || "")) : undefined;
  if (mail && children.length) mail = await startTeamShares(children, updated.requestId, req.session.name, mail, appLink(req), String(req.headers["x-tenms-token"] || ""));

  res.json({ request: updated, computation, mail });
}));

/**
 * Whoever filed a team claim corrects one teammate's share that was sent back, and resubmits just
 * that share. The corrected team details are split the same way as at submission, and only this
 * teammate's part is taken: the main claim's amounts and every other teammate's share stay as
 * they are. The share goes back to the teammate's own supervisor.
 */
app.put("/api/requests/:id/correct-share", requireAuth, handler(async (req, res) => {
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const share = toRequest(row);
  const mainRow = share.linkedTo ? rows.find((r) => r.request_id === share.linkedTo) : undefined;
  if (!share.linkedTo || !mainRow) {
    res.status(400).json({ error: "This is not a teammate's share of a team claim." });
    return;
  }
  const main = toRequest(mainRow);
  if (main.employeeId !== req.session.employeeId) {
    res.status(403).json({ error: `Only ${main.employeeName}, who filed team claim ${main.requestId}, can correct this share.` });
    return;
  }
  if (share.status !== "returned") {
    res.status(400).json({ error: "This share has not been sent back for correction." });
    return;
  }

  const policy = await loadPolicy();
  const token = String(req.headers["x-tenms-token"] || "");
  const draft = await withTeamContacts(normaliseDraft({ ...req.body?.draft, requestId: main.requestId }), token);
  draft.bkashNumber = req.session.accountNumber || "";
  const index = draft.travelType === "team" ? draft.teamMembers.findIndex((m) => m.employeeId === share.employeeId) : -1;
  if (index < 0) {
    res.status(400).json({ error: `${share.employeeName} has to stay on the team to correct their share. To drop them, reject this share instead.` });
    return;
  }
  const session = await currentSession(req.session);
  // Correcting a returned share: the filing window does not apply again.
  const computation = computeRequest(policy, draft, session, { correctionFrom: endedOn(main) });
  if (computation.errors.length) {
    res.status(400).json({ error: computation.errors[0], computation });
    return;
  }

  const now = nowISO();
  const built = buildRecord(draft, computation, session, policy, { ...main });
  const split = splitTeamClaim(built, policy);
  const member = built.teamMembers[index];
  const amount = split?.shares[index + 1]?.amount ?? 0;
  const corrected: RequestRecord = {
    ...childFromMain(split ? split.main : built, member, amount, share.requestId, now),
    createdAt: share.createdAt,
  };
  await updateRow("Requests", row._row, fromRequest(corrected));
  // The remark the share was sent back with, from its approval trail.
  const approvals = await readTab("Approvals");
  const trail = approvals.find((a) => a.request_id === share.requestId);
  const reason = trail
    ? ["finance", "admin", "manager", "payment"]
      .map((k) => (/returned|documents/i.test(String(trail[`${k}_status`] || "")) ? String(trail[`${k}_remarks`] || "") : ""))
      .find(Boolean) || ""
    : "";
  // The team claim keeps this teammate's corrected details, so a later correction starts from them,
  // and a record of the correction: only this share changed, everyone else's stayed as it was.
  const mainUpdated: RequestRecord = {
    ...main,
    teamMembers: main.teamMembers.map((m) => (m.employeeId === member.employeeId ? { ...m, ...member } : m)),
    shareCorrections: [
      ...main.shareCorrections,
      { at: now, by: req.session.name, name: share.employeeName, requestId: share.requestId, from: share.finalPayable, to: corrected.finalPayable, reason },
    ],
    updatedAt: now,
  };
  await updateRow("Requests", mainRow._row, fromRequest(mainUpdated));

  await upsertApproval(
    corrected.requestId,
    corrected.employeeName,
    [{ group: "Manager", status: "Pending", by: "", remarks: "" }],
    { currentStage: "manager_review", lastAction: `Corrected and resubmitted by ${req.session.name} (team claim ${main.requestId})` },
  );
  const mail = await planClaimMail(corrected, { kind: "submitted", resubmit: true }, appLink(req), token);
  res.json({ request: corrected, computation, mail });
}));

async function onSubmitted(
  record: RequestRecord,
  session: Session,
  policy: Awaited<ReturnType<typeof loadPolicy>>,
  resubmit = false,
  link = "",
  token = "",
): Promise<MailBatch> {
  await upsertApproval(
    record.requestId,
    record.employeeName,
    [{ group: "Manager", status: "Pending", by: "", remarks: "" }],
    {
      currentStage: "manager_review",
      lastAction: resubmit ? `Resubmitted by ${session.name}` : `Submitted by ${session.name}`,
    },
  );
  return planClaimMail(record, { kind: "submitted", resubmit }, link, token);

}

// ── Approve / reject / return ───────────────────────────────────────────────

const NEXT_STATUS: Record<string, Status> = {
  manager_review: "admin_review",
  admin_review: "finance_review",
  finance_review: "payment_processing",
};

app.post("/api/requests/:id/action", requireAuth, handler(async (req, res) => {
  const action = String(req.body?.action || "");
  const remarks = String(req.body?.remarks || "");
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  if (!canActOn(req.session, record)) {
    res.status(403).json({ error: "This request is not at your desk right now." });
    return;
  }
  if (!["approve", "reject", "return", "request_docs"].includes(action)) {
    res.status(400).json({ error: "Unknown action." });
    return;
  }
  // A teammate's share can be sent back on its own: the rest of the team claim carries on, and
  // whoever filed the team claim corrects this share and resubmits it (see /correct-share).
  const filerRow = record.linkedTo ? rows.find((r) => r.request_id === record.linkedTo) : undefined;
  if (record.linkedTo && !filerRow && (action === "return" || action === "request_docs")) {
    res.status(400).json({ error: `The team claim ${record.linkedTo} this share belongs to could not be found, so nobody could correct it. Approve or reject it instead.` });
    return;
  }
  // Payment is a Finance stage too, so a second Finance user could otherwise
  // "approve" an already-approved claim and overwrite the payment column with
  // a meaningless entry. Releasing money happens through /payment only.
  if (record.status === "payment_processing" && action === "approve") {
    res.status(400).json({
      error: "This claim is already approved and waiting for payment. Use “Mark paid” to release it.",
    });
    return;
  }
  if (action !== "approve" && !remarks.trim()) {
    res.status(400).json({ error: "Please add a remark explaining the decision." });
    return;
  }

  const policy = await loadPolicy();
  const currency = cfgStr(policy, "CURRENCY", "BDT");
  const stage = record.status;
  const stageLabel = policy.approvalFlow.find((f) => f.stage === stage)?.label || stage;
  // A disputed payment is still the Payment step, so a decision on it lands in the Payment column
  // of the approval trail rather than being dropped.
  const group = STAGE_COLUMN[stage === "payment_disputed" ? "payment_processing" : stage];

  let next: Status = record.status;
  let stageStatus = "";
  let title = "";
  let message = "";

  // An approver may pay something other than what was claimed. It never edits
  // the employee's application — the claim stands as filed and the approved
  // figure sits beside it, so everyone downstream can see both.
  let approved = {
    approvedAmount: record.approvedAmount,
    approvedAmountBy: record.approvedAmountBy,
    approvedAmountAt: record.approvedAmountAt,
    approvedAmountNote: record.approvedAmountNote,
  };
  if (action === "approve" && req.body?.approvedAmount !== undefined && req.body?.approvedAmount !== null) {
    const amount = Number(req.body.approvedAmount);
    if (!Number.isFinite(amount) || amount < 0) {
      res.status(400).json({ error: "Enter a valid approved amount." });
      return;
    }
    // 0 reads as "no approved figure" everywhere downstream, which would pay the full claim.
    if (amount === 0) {
      res.status(400).json({ error: "To pay nothing on this claim, reject it instead of approving 0." });
      return;
    }
    const current = record.approvedAmount || record.totalClaim;
    if (amount !== current) {
      if (!remarks.trim()) {
        res.status(400).json({ error: "Add a note explaining why the amount was changed." });
        return;
      }
      approved = {
        approvedAmount: amount,
        approvedAmountBy: `${req.session.name} <${req.session.email}>`,
        approvedAmountAt: nowISO(),
        approvedAmountNote: remarks.trim(),
      };
    }
  }

  if (action === "approve") {
    next = NEXT_STATUS[stage] || record.status;
    stageStatus = "Approved";
    title = `${record.requestId} approved by ${stageLabel}`;
    message = `${req.session.name} approved your claim at the ${stageLabel} stage.${remarks ? ` Remark: ${remarks}` : ""}`;
  } else if (action === "reject") {
    next = "rejected";
    stageStatus = "Rejected";
    title = `${record.requestId} rejected`;
    message = `${req.session.name} rejected your claim at the ${stageLabel} stage. Reason: ${remarks}`;
  } else {
    // "return" and "request_docs" both hand the request back to the employee.
    next = "returned";
    stageStatus = action === "request_docs" ? "Documents Requested" : "Returned";
    title = action === "request_docs"
      ? `${record.requestId} — more documents needed`
      : `${record.requestId} returned for correction`;
    message = `${req.session.name} returned your claim at the ${stageLabel} stage. ${remarks}`;
  }

  const updated: RequestRecord = {
    ...record,
    ...approved,
    status: next,
    updatedAt: nowISO(),
    // What Finance actually pays follows the approved figure once one is set.
    finalPayable: money(
      (approved.approvedAmount || record.totalClaim) - record.advanceRequested,
    ),
    advanceStatus: record.advanceRequested > 0 && action === "approve" && stage === "manager_review"
      ? "manager_approved"
      : record.advanceStatus,
  };
  // A teammate's share whose email was not found when the team claim was submitted: look it up
  // now, so the teammate hears about their own share too (and keep it for next time).
  if (record.linkedTo && !String(updated.email || "").trim()) {
    const token = String(req.headers["x-tenms-token"] || "");
    if (token) {
      try {
        const found = (await searchAdmins(token, record.employeeId, 25)).find((p) => p.employeeId === record.employeeId)
          ?? (record.employeeName ? (await searchAdmins(token, record.employeeName, 25)).find((p) => p.employeeId === record.employeeId) : undefined);
        if (found?.email) updated.email = found.email.toLowerCase();
      } catch (err) {
        console.warn(`[mail] could not look up ${record.employeeId}'s email:`, (err as Error).message);
      }
    }
  }
  await updateRow("Requests", row._row, fromRequest(updated));

  // This desk's decision and the next desk's "Pending" go into the same row in
  // one write.
  const patches = [{
    group,
    status: stageStatus,
    by: `${req.session.name} <${req.session.email}>`,
    remarks,
  }];
  if (action === "approve" && next !== record.status && STAGE_COLUMN[next]) {
    patches.push({ group: STAGE_COLUMN[next], status: "Pending", by: "", remarks: "" });
  }
  await upsertApproval(record.requestId, record.employeeName, patches, {
    currentStage: next,
    lastAction: `${stageStatus} by ${req.session.name}`,
  });

  const mail = await planClaimMail(updated, {
    kind: action === "approve" ? "approved" : action === "reject" ? "rejected" : "returned",
    stage,
    by: req.session.name,
    remarks,
  }, appLink(req), String(req.headers["x-tenms-token"] || ""),
  filerRow ? { email: filerRow.username || "", name: filerRow.name || "" } : undefined);

  res.json({ request: updated, mail });
}));

// Company Arrangement trips are paid by the company directly, so the
// employee never enters a transport or hotel figure. HR/Admin logs what it
// actually cost here, purely for reporting — it never touches totalClaim or
// what is payable to anyone. One entry per traveller (the requester, plus
// each team member) — costs can differ within the same trip, e.g. one
// person staying an extra night.
app.post("/api/requests/:id/company-amounts", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Only HR or Admin can record company-arranged amounts." });
    return;
  }
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  if (record.arrangement !== "company") {
    res.status(400).json({ error: "This is only for Company Arrangement trips." });
    return;
  }
  const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
  if (!entries.length) {
    res.status(400).json({ error: "Nothing to save." });
    return;
  }
  const parsed = new Map<string, { transport: number; accommodation: number }>();
  for (const e of entries) {
    const employeeId = String(e?.employeeId || "");
    const transport = Number(e?.companyTransportAmount);
    const accommodation = Number(e?.companyAccommodationAmount);
    if (!employeeId || !Number.isFinite(transport) || transport < 0 || !Number.isFinite(accommodation) || accommodation < 0) {
      res.status(400).json({ error: "Enter valid amounts for every traveller." });
      return;
    }
    parsed.set(employeeId, { transport, accommodation });
  }

  const own = parsed.get(record.employeeId);
  const updated: RequestRecord = {
    ...record,
    companyTransportAmount: own?.transport ?? record.companyTransportAmount,
    companyAccommodationAmount: own?.accommodation ?? record.companyAccommodationAmount,
    companyAmountsBy: `${req.session.name} <${req.session.email}>`,
    companyAmountsAt: nowISO(),
    teamMembers: record.teamMembers.map((m) => {
      const entry = parsed.get(m.employeeId);
      return entry
        ? { ...m, companyTransportAmount: entry.transport, companyAccommodationAmount: entry.accommodation }
        : m;
    }),
  };
  await updateRow("Requests", row._row, fromRequest(updated));
  res.json({ request: updated });
}));

// ── Finance: payment ────────────────────────────────────────────────────────

app.post("/api/requests/:id/payment", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "finance")) {
    res.status(403).json({ error: "Only Finance can record a payment." });
    return;
  }
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  if (record.employeeId === req.session.employeeId) {
    res.status(403).json({ error: "You cannot record a payment on your own claim. Another Finance member has to do it." });
    return;
  }
  if (!["payment_processing", "payment_disputed"].includes(record.status)) {
    res.status(400).json({ error: "This request is not ready for payment." });
    return;
  }
  const answeringDispute = record.status === "payment_disputed";
  const note = String(req.body?.note || "").trim();
  if (answeringDispute && !note) {
    res.status(400).json({ error: "Add a remark explaining what happened to this payment." });
    return;
  }

  const paymentMode = String(req.body?.paymentMode || "");
  const transactionId = String(req.body?.transactionId || "").trim();
  const amount = Number(req.body?.amount);
  const paymentDate = String(req.body?.paymentDate || "").trim() || todayISO();
  if (!paymentMode) {
    res.status(400).json({ error: "Choose a payment mode." });
    return;
  }
  if (!transactionId) {
    res.status(400).json({ error: "Transaction ID is required." });
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: "Enter the amount paid." });
    return;
  }

  // Recording a payment no longer closes the claim: the employee has to say
  // the money actually arrived first, which is the only check that the account
  // details were right.
  const updated: RequestRecord = {
    ...record,
    status: "paid",
    completedAt: "",
    // Paying again after a dispute reopens the question.
    paymentAck: "",
    paymentAckAt: "",
    paymentAckNote: "",
    updatedAt: nowISO(),
    paymentMode,
    transactionId,
    paymentDate,
    paidAmount: amount,
    paidBy: `${req.session.name} <${req.session.email}>`,
  };
  await updateRow("Requests", row._row, fromRequest(updated));

  await upsertApproval(
    record.requestId,
    record.employeeName,
    [{
      group: "Payment",
      status: "Paid",
      by: `${req.session.name} <${req.session.email}>`,
      remarks: [`${paymentMode} · ${transactionId} · ${amount}`, note].filter(Boolean).join(" — "),
    }],
    {
      currentStage: updated.status,
      lastAction: answeringDispute ? `Re-paid by ${req.session.name}` : `Paid by ${req.session.name}`,
    },
  );

  const mail = await planClaimMail(
    updated,
    { kind: "paid", amount, mode: paymentMode, transactionId, date: paymentDate, repaid: answeringDispute },
    appLink(req),
    String(req.headers["x-tenms-token"] || ""),
  );
  res.json({ request: updated, mail });
}));

// ── Finance: bulk payment reconciliation ────────────────────────────────────

/**
 * Reads a bKash/eMoney settlement export and matches its payout rows against
 * every claim waiting on Finance for payment — a preview only, nothing is
 * written. Finance reviews the matches on screen and calls `/confirm` with
 * whichever ones they accept, so a bad match never silently marks a claim
 * paid.
 */
app.post("/api/requests/payment-reconcile/preview", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "finance")) {
    res.status(403).json({ error: "Only Finance can reconcile payments." });
    return;
  }
  const contentBase64 = String(req.body?.contentBase64 || "");
  if (!contentBase64) {
    res.status(400).json({ error: "No file received." });
    return;
  }
  const bytes = Buffer.from(contentBase64, "base64");
  let fileRows;
  // An .xlsx is a zip ("PK…"); anything else is read as bKash's CSV bulk report.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(bytes);
    } catch {
      res.status(400).json({ error: "That doesn't look like a valid .xlsx file." });
      return;
    }
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      res.status(400).json({ error: "The file has no sheet to read." });
      return;
    }
    fileRows = parseSettlementSheet(worksheet);
  } else {
    fileRows = parseSettlementGrid(parseCsv(bytes.toString("utf8")));
  }
  if (!fileRows.length) {
    res.status(400).json({ error: "No completed payout rows were found in this file — check it's the right export." });
    return;
  }

  const rows = await readTab("Requests");
  const candidates = rows
    .map((r) => toRequest(r))
    .filter((r) => ["payment_processing", "payment_disputed"].includes(r.status) && r.payoutMethod === "bkash")
    .map((r) => ({
      requestId: r.requestId,
      employeeName: r.employeeName,
      bkashNumber: normalizeBkash(r.bkashNumber),
      expectedAmount: r.finalPayable,
      status: r.status,
    }));

  res.json(matchSettlement(fileRows, candidates));
}));

/** Marks every accepted match paid, the same way a manual "Mark paid" would. */
app.post("/api/requests/payment-reconcile/confirm", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "finance")) {
    res.status(403).json({ error: "Only Finance can reconcile payments." });
    return;
  }
  const filename = String(req.body?.filename || "settlement file").trim();
  const picked = Array.isArray(req.body?.matches) ? req.body.matches : [];
  if (!picked.length) {
    res.status(400).json({ error: "Nothing selected to confirm." });
    return;
  }

  const results: { requestId: string; ok: boolean; error?: string }[] = [];
  const mail: MailBatch = { url: "", from: "", jobs: [] };
  for (const m of picked) {
    const requestId = String(m?.requestId || "");
    const receiptNo = String(m?.receiptNo || "").trim();
    const fileAmount = Number(m?.fileAmount);
    const completionDate = String(m?.completionDate || "").trim() || todayISO();
    if (!requestId || !receiptNo || !Number.isFinite(fileAmount) || fileAmount <= 0) {
      results.push({ requestId: requestId || "(unknown row)", ok: false, error: "Malformed row — skipped." });
      continue;
    }
    try {
      const rows = await readTab("Requests");
      const row = rows.find((r) => r.request_id === requestId);
      if (!row) {
        results.push({ requestId, ok: false, error: "Request not found." });
        continue;
      }
      const record = toRequest(row);
      if (record.employeeId === req.session.employeeId) {
        results.push({ requestId, ok: false, error: "Your own claim — another Finance member has to mark it paid." });
        continue;
      }
      if (!["payment_processing", "payment_disputed"].includes(record.status)) {
        results.push({ requestId, ok: false, error: `Already at "${record.status}" — skipped.` });
        continue;
      }
      const answeringDispute = record.status === "payment_disputed";
      const updated: RequestRecord = {
        ...record,
        status: "paid",
        completedAt: "",
        paymentAck: "",
        paymentAckAt: "",
        paymentAckNote: "",
        updatedAt: nowISO(),
        paymentMode: "bKash",
        transactionId: receiptNo,
        paymentDate: completionDate,
        paidAmount: fileAmount,
        paidBy: `${req.session.name} <${req.session.email}>`,
      };
      await updateRow("Requests", row._row, fromRequest(updated));
      await upsertApproval(
        record.requestId,
        record.employeeName,
        [{
          group: "Payment",
          status: "Paid",
          by: `${req.session.name} <${req.session.email}>`,
          remarks: `bKash · ${receiptNo} · ${fileAmount} — auto-reconciled from ${filename}.`,
        }],
        {
          currentStage: updated.status,
          lastAction: `${answeringDispute ? "Re-paid" : "Paid"} by ${req.session.name} (auto-reconcile)`,
        },
      );
      results.push({ requestId, ok: true });
      const paidMail = await planClaimMail(
        updated,
        { kind: "paid", amount: fileAmount, mode: "bKash", transactionId: receiptNo, date: completionDate, repaid: answeringDispute },
        appLink(req),
        String(req.headers["x-tenms-token"] || ""),
      );
      mail.url = paidMail.url;
      mail.from = paidMail.from;
      mail.jobs.push(...paidMail.jobs);
    } catch (err) {
      results.push({ requestId, ok: false, error: (err as Error).message });
    }
  }
  res.json({ results, mail });
}));

/**
 * The employee says whether the money actually arrived.
 *
 * This is the only check that the account details were right — a claim marked
 * paid against a mistyped bKash number looks settled from every other angle.
 * Saying no sends it back to Finance rather than closing it.
 */
app.post("/api/requests/:id/acknowledge", requireAuth, handler(async (req, res) => {
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  if (record.employeeId !== req.session.employeeId) {
    res.status(403).json({ error: "Only the person who claimed this can confirm the payment." });
    return;
  }
  if (record.status !== "paid") {
    res.status(400).json({ error: "This claim is not waiting for you to confirm a payment." });
    return;
  }

  const received = req.body?.received === true;
  const note = String(req.body?.note || "").trim();
  if (!received && !note) {
    res.status(400).json({ error: "Tell Finance what happened — they need something to look into." });
    return;
  }

  // An outstanding advance keeps the claim open even once the money is
  // confirmed: it closes when the advance is settled.
  const advanceOutstanding = record.advanceRequested > 0 && !record.settledAt;
  const updated: RequestRecord = {
    ...record,
    status: received ? (advanceOutstanding ? "paid" : "completed") : "payment_disputed",
    completedAt: received && !advanceOutstanding ? nowISO() : "",
    paymentAck: received ? "received" : "not_received",
    paymentAckAt: nowISO(),
    paymentAckNote: note,
    updatedAt: nowISO(),
  };
  await updateRow("Requests", row._row, fromRequest(updated));

  await upsertApproval(
    record.requestId,
    record.employeeName,
    [{
      group: "Payment",
      status: received ? "Confirmed by employee" : "Not received",
      by: `${req.session.name} <${req.session.email}>`,
      remarks: note,
    }],
    {
      currentStage: updated.status,
      lastAction: received
        ? `Payment confirmed by ${req.session.name}`
        : `Payment disputed by ${req.session.name}`,
    },
  );

  res.json({ request: updated });
}));

/**
 * Which advance step, if any, this person may take on this request. Keeps the
 * approval rules on the server: the Department Head is whoever sits one level
 * above the requester's line manager, so it differs per request.
 */
async function advanceStepFor(
  session: Session,
  r: RequestRecord,
): Promise<{ action: string; label: string } | null> {
  if (!r.advanceRequested || r.settledAt) return null;
  // Your own advance is never at your desk; the advance endpoint refuses it too.
  if (r.employeeId === session.employeeId) return null;
  if (r.advanceStatus === "approved") {
    return hasRole(session, "finance", "hr", "admin") ? { action: "settle", label: "Record settlement" } : null;
  }
  if (r.advanceStatus === "awaiting_dept_head") {
    const head = await deptHeadIdFor(r.employeeId);
    if (session.employeeId !== head && !hasRole(session, "admin")) return null;
    return {
      action: "dept_head_approve",
      label: head ? "Department Head approval" : "Administration approval",
    };
  }
  if (r.advanceStatus === "manager_approved") {
    return hasRole(session, "hr", "admin") ? { action: "hr_approve", label: "HR approval" } : null;
  }
  return null;
}

// ── Advances (columns on the request row) ───────────────────────────────────

app.get("/api/advances", requireAuth, handler(async (req, res) => {
  const all = (await readTab("Requests")).map(toRequest).filter((r) => r.advanceRequested > 0);
  const me = req.session.employeeId;
  // `desk` is only ever other people's advances, and only for the roles that
  // sit in the advance chain.
  const desk = String(req.query.scope || "mine") === "desk";
  if (desk && !(hasRole(req.session, "hr", "finance", "admin") || await managesOthers(me))) {
    res.status(403).json({ error: "You do not review advances." });
    return;
  }
  const rows = desk ? all.filter((r) => r.employeeId !== me) : all.filter((r) => r.employeeId === me);
  // The client should not have to know the approval rules — tell it which step,
  // if any, this person can take on each advance.
  const withStep = await Promise.all(
    rows.map(async (r) => ({ ...r, myStep: await advanceStepFor(req.session, r) })),
  );
  res.json({ requests: withStep });
}));

app.post("/api/requests/:id/advance", requireAuth, handler(async (req, res) => {
  const action = String(req.body?.action || "");
  const rows = await readTab("Requests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const record = toRequest(row);
  if (record.advanceRequested <= 0) {
    res.status(400).json({ error: "This request has no advance." });
    return;
  }
  if (record.employeeId === req.session.employeeId) {
    res.status(403).json({ error: "You cannot approve or settle the advance on your own claim." });
    return;
  }

  const policy = await loadPolicy();
  const deptHead = await deptHeadIdFor(record.employeeId);
  // Anything over the limit always takes a second approval after HR. That is
  // the department head when the employee has one; when nobody sits above the
  // line manager, Administration clears it instead — so it can never stall.
  const needsDeptHead = record.advanceRequested > cfgNum(policy, "ADVANCE_AUTO_LIMIT", 10000);
  const stamp = `${req.session.name} <${req.session.email}>`;
  const updated: RequestRecord = { ...record, updatedAt: nowISO() };
  let group: "AdvanceHR" | "AdvanceDeptHead" | undefined;
  let stageStatus = "";

  if (action === "hr_approve") {
    // Administration can do anything HR can, so it stands in here too.
    if (!hasRole(req.session, "hr", "admin")) {
      res.status(403).json({ error: "Only HR or Administration can approve at this step." });
      return;
    }
    updated.advanceApproved = Number(req.body?.amount) || record.advanceRequested;
    updated.advanceStatus = needsDeptHead ? "awaiting_dept_head" : "approved";
    group = "AdvanceHR";
    stageStatus = "Approved";
  } else if (action === "dept_head_approve") {
    if (req.session.employeeId !== deptHead && !hasRole(req.session, "admin")) {
      res.status(403).json({ error: "Only this employee's Department Head or Administration can approve at this step." });
      return;
    }
    updated.advanceApproved = Number(req.body?.amount) || record.advanceApproved || record.advanceRequested;
    updated.advanceStatus = "approved";
    group = "AdvanceDeptHead";
    stageStatus = "Approved";
  } else if (action === "reject") {
    const isHead = req.session.employeeId === deptHead;
    if (!hasRole(req.session, "hr", "finance", "admin") && !isHead) {
      res.status(403).json({ error: "You cannot reject this advance." });
      return;
    }
    updated.advanceStatus = "rejected";
    group = record.advanceStatus === "awaiting_dept_head" ? "AdvanceDeptHead" : "AdvanceHR";
    stageStatus = "Rejected";
  } else if (action === "settle") {
    const settled = Number(req.body?.settledAmount);
    if (!Number.isFinite(settled)) {
      res.status(400).json({ error: "Enter the settled amount." });
      return;
    }
    updated.settledAmount = settled;
    updated.settledAt = nowISO();
    updated.advanceStatus = "settled";
    // Settling closes out a request that was parked in "paid".
    if (record.status === "paid") {
      updated.status = "completed";
      updated.completedAt = nowISO();
    }
    stageStatus = "Settled";
  } else {
    res.status(400).json({ error: "Unknown action." });
    return;
  }

  await updateRow("Requests", row._row, fromRequest(updated));
  await upsertApproval(
    record.requestId,
    record.employeeName,
    group ? [{ group, status: stageStatus, by: stamp }] : [],
    {
      currentStage: updated.status,
      lastAction: `Advance ${stageStatus.toLowerCase()} by ${req.session.name}`,
    },
  );


  res.json({ request: updated });
}));

// ── Admin configuration ─────────────────────────────────────────────────────

const EDITABLE_TABS = ["Config", "BandPolicy", "Lists"];

app.get("/api/admin/tabs", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const data = await readTabs(EDITABLE_TABS);
  const headers = Object.fromEntries(
    await Promise.all(EDITABLE_TABS.map(async (t) => [t, await getHeaders(t)] as const)),
  );
  res.json({ tabs: EDITABLE_TABS, headers, data });
}));

/**
 * Opens the claim window for one person who missed it, back to a specific
 * past date.
 *
 * Granted against the employee rather than a claim, because the claim they
 * need to file does not exist yet — the window is what is stopping them
 * creating it.
 */
/**
 * Opens (or closes, with an empty date) an employee's claim window back to a
 * specific date. Shared by the direct Configuration form and by approving an
 * unlock request — the same write either way.
 */
/** When an unlock granted now lapses, from the UNLOCK_DURATION_DAYS setting (2 days unless changed). */
async function unlockExpiry(): Promise<string> {
  const days = cfgNum(await loadPolicy(), "UNLOCK_DURATION_DAYS", 2);
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

async function applyClaimUnlock(employeeId: string, from: string): Promise<boolean> {
  return setClaimUnlock(employeeId, { claim_unlock_from: from, claim_unlock_from_until: from ? await unlockExpiry() : "" });
}

/**
 * Grants (or, with an empty date, revokes) a one-trip exception: unlike
 * applyClaimUnlock's open-ended "from this date on", this only ever covers
 * the exact travel date it names — approving a "Contact HR" request should
 * not leave every other late claim that person might file afterward open too.
 */
async function applyClaimUnlockExact(employeeId: string, exact: string): Promise<boolean> {
  // Added beside any other date already approved for them, so a second request does not cancel the first.
  return addExactUnlock(employeeId, exact, exact ? await unlockExpiry() : "");
}

app.post("/api/admin/claim-unlock", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const employeeId = String(req.body?.employeeId || "").trim();
  const from = String(req.body?.from || "").trim();
  // An empty date takes the unlock away again.
  if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    res.status(400).json({ error: "Give the date to unlock from, as YYYY-MM-DD." });
    return;
  }
  const ok = await applyClaimUnlock(employeeId, from);
  if (!ok) {
    res.status(404).json({ error: "No employee with that ID." });
    return;
  }
  res.json({ ok: true, employeeId, from });
}));

// ── Unlock requests: "Contact HR" from the New Request form ─────────────────

/** Raises a claim-window exception request — the "Contact HR" button. */
app.post("/api/unlock-requests", requireAuth, handler(async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  const requestedFrom = String(req.body?.requestedFrom || "").trim();
  if (!reason) {
    res.status(400).json({ error: "Explain why you need an older date." });
    return;
  }
  if (requestedFrom && !/^\d{4}-\d{2}-\d{2}$/.test(requestedFrom)) {
    res.status(400).json({ error: "That date doesn't look right." });
    return;
  }
  const record: UnlockRequest = {
    requestId: await nextUnlockRequestId(),
    employeeId: req.session.employeeId,
    employeeName: req.session.name,
    department: req.session.department,
    reason,
    requestedFrom,
    submittedAt: nowISO(),
    status: "pending",
    decidedBy: "",
    decidedAt: "",
    decisionRemarks: "",
    unlockFrom: "",
    email: req.session.email,
  };
  await appendRow("UnlockRequests", fromUnlockRequest(record));
  res.json({ request: record, mail: await planUnlockMail(record, "requested", appLink(req), String(req.headers["x-tenms-token"] || "")) });
}));

/** Your own past requests, or — for Admin/HR — the ones waiting on a decision (or every one, for the register). */
app.get("/api/unlock-requests", requireAuth, handler(async (req, res) => {
  const scope = String(req.query.scope || "mine");
  const rows = (await readTab("UnlockRequests")).map(toUnlockRequest);
  let filtered: (UnlockRequest & { _row: string })[];
  if (scope === "mine") {
    filtered = rows.filter((r) => r.employeeId === req.session.employeeId);
  } else {
    if (!hasRole(req.session, "admin", "hr")) {
      res.status(403).json({ error: "Admin access required." });
      return;
    }
    filtered = scope === "all" ? rows : rows.filter((r) => r.status === "pending");
  }
  const requests = filtered
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
    .map(({ _row, ...r }) => r);
  res.json({ requests });
}));

/** Admin/HR grants or declines a claim-window exception, with their own remark either way. */
app.post("/api/unlock-requests/:id/decide", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const action = req.body?.action === "approve" ? "approved" : req.body?.action === "reject" ? "rejected" : "";
  const remarks = String(req.body?.remarks || "").trim();
  if (!action) {
    res.status(400).json({ error: "Unknown action." });
    return;
  }
  if (!remarks) {
    res.status(400).json({ error: `Add a remark explaining why this was ${action}.` });
    return;
  }

  const rows = await readTab("UnlockRequests");
  const row = rows.find((r) => r.request_id === req.params.id);
  if (!row) {
    res.status(404).json({ error: "Request not found." });
    return;
  }
  const { _row, ...current } = toUnlockRequest(row);
  if (current.status !== "pending") {
    res.status(400).json({ error: `This request was already ${current.status}.` });
    return;
  }

  let unlockFrom = "";
  if (action === "approved") {
    unlockFrom = String(req.body?.unlockFrom || "").trim() || current.requestedFrom;
    if (!unlockFrom || !/^\d{4}-\d{2}-\d{2}$/.test(unlockFrom)) {
      res.status(400).json({ error: "Give the date to unlock from, as YYYY-MM-DD." });
      return;
    }
    const ok = await applyClaimUnlockExact(current.employeeId, unlockFrom);
    if (!ok) {
      res.status(404).json({ error: "That employee no longer exists." });
      return;
    }
  }

  const updated: UnlockRequest = {
    ...current,
    status: action as "approved" | "rejected",
    decidedBy: `${req.session.name} <${req.session.email}>`,
    decidedAt: nowISO(),
    decisionRemarks: remarks,
    unlockFrom,
  };
  await updateRow("UnlockRequests", _row, fromUnlockRequest(updated));
  res.json({
    request: updated,
    mail: await planUnlockMail(updated, action as "approved" | "rejected", appLink(req), String(req.headers["x-tenms-token"] || ""), cfgNum(await loadPolicy(), "UNLOCK_DURATION_DAYS", 2)),
  });
}));

// ── Inside-city restrictions: admin can block an email from raising a new
//    inside-city request — they still see everything and can still claim
//    outside city ────────────────────────────────────────────────────────────

const BLOCK_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.get("/api/admin/inside-city-block", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const rows = (await readTab("InsideCityBlock")).map(toInsideCityBlockEntry);
  const entries = rows.sort((a, b) => b.addedAt.localeCompare(a.addedAt)).map(({ _row, ...e }) => e);
  res.json({ entries });
}));

app.post("/api/admin/inside-city-block", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const email = String(req.body?.email || "").trim().toLowerCase();
  const note = String(req.body?.note || "").trim();
  if (!BLOCK_EMAIL_RE.test(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const rows = (await readTab("InsideCityBlock")).map(toInsideCityBlockEntry);
  if (rows.some((r) => r.email.toLowerCase() === email)) {
    res.status(400).json({ error: "That email is already restricted." });
    return;
  }
  const entry: InsideCityBlockEntry = {
    email, note, addedBy: `${req.session.name} <${req.session.email}>`, addedAt: nowISO(),
  };
  await appendRow("InsideCityBlock", fromInsideCityBlockEntry(entry));
  invalidateInsideCityBlock();
  res.json({ entry });
}));

/** Corrects an entry's email or note in place — same row, so "added by/at" stays put. */
app.put("/api/admin/inside-city-block/:email", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const email = String(req.body?.email || "").trim().toLowerCase();
  const note = String(req.body?.note || "").trim();
  if (!BLOCK_EMAIL_RE.test(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const rows = await readTab("InsideCityBlock");
  const target = String(req.params.email || "").trim().toLowerCase();
  const row = rows.find((r) => String(r.email || "").trim().toLowerCase() === target);
  if (!row) {
    res.status(404).json({ error: "No such restriction." });
    return;
  }
  const { _row, ...current } = toInsideCityBlockEntry(row as Row & { _row: string });
  if (email !== target && rows.some((r) => String(r.email || "").trim().toLowerCase() === email)) {
    res.status(400).json({ error: "That email is already restricted." });
    return;
  }
  const updated: InsideCityBlockEntry = { ...current, email, note };
  await updateRow("InsideCityBlock", _row, fromInsideCityBlockEntry(updated));
  invalidateInsideCityBlock();
  res.json({ entry: updated });
}));

app.delete("/api/admin/inside-city-block/:email", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const target = String(req.params.email || "").trim().toLowerCase();
  const rows = await readTab("InsideCityBlock");
  const row = rows.find((r) => String(r.email || "").trim().toLowerCase() === target);
  if (!row) {
    res.status(404).json({ error: "No such restriction." });
    return;
  }
  await clearRow("InsideCityBlock", row._row);
  invalidateInsideCityBlock();
  res.json({ ok: true });
}));

// ── Vehicles: register, approve, claim against ──────────────────────────────

/** The signed-in employee's own vehicle registration, whatever state it is in. */
app.get("/api/vehicles/mine", requireAuth, handler(async (req, res) => {
  const rows = await readTab("Vehicles");
  const row = rows.map(toVehicle).find((v) => v.employeeId === req.session.employeeId);
  if (!row) { res.json({ vehicle: null }); return; }
  const { _row, ...vehicle } = row;
  res.json({ vehicle });
}));

/**
 * Submits a vehicle for approval, or resubmits one already on file.
 *
 * One row per employee — a resubmission overwrites it and drops the status
 * back to pending, since a changed mileage or fuel type changes the rate a
 * claim would be priced at, and that has to be looked at again.
 */
app.post("/api/vehicles", requireAuth, handler(async (req, res) => {
  // Only a bike can be registered as a personal vehicle.
  const vehicleType = req.body?.vehicleType === "Bike" ? "Bike" : "";
  const model = String(req.body?.model || "").trim();
  const fuelType = String(req.body?.fuelType || "").trim();
  const mileageKmPerLitre = Number(req.body?.mileageKmPerLitre);
  const imageLink = String(req.body?.imageLink || "").trim();

  if (!vehicleType) { res.status(400).json({ error: "Only a bike can be registered as a personal vehicle." }); return; }
  if (!model) { res.status(400).json({ error: "Enter the vehicle's model." }); return; }
  const policy = await loadPolicy();
  if (!policy.fuelTypes.some((f) => f.value === fuelType)) {
    res.status(400).json({ error: "Select a fuel type." });
    return;
  }
  if (!(mileageKmPerLitre > 0)) {
    res.status(400).json({ error: "Enter how many km this vehicle does on one litre." });
    return;
  }

  const record: VehicleRegistration = {
    employeeId: req.session.employeeId,
    employeeName: req.session.name,
    vehicleType,
    model,
    fuelType,
    mileageKmPerLitre,
    imageLink,
    status: "pending",
    submittedAt: nowISO(),
    reviewedBy: "",
    reviewedAt: "",
    reviewNote: "",
    email: req.session.email,
  };

  const rows = await readTab("Vehicles");
  const existing = rows.find((r) => r.employee_id === req.session.employeeId);
  if (existing) await updateRow("Vehicles", existing._row, fromVehicle(record));
  else await appendRow("Vehicles", fromVehicle(record));

  res.json({ vehicle: record, mail: await planVehicleMail(record, "submitted", appLink(req), String(req.headers["x-tenms-token"] || "")) });
}));

/** The vehicles HR/Admin have to decide on — or everyone's, for a full register. */
app.get("/api/vehicles", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const scope = String(req.query.scope || "pending");
  const rows = (await readTab("Vehicles")).map(toVehicle);
  const filtered = scope === "all" ? rows : rows.filter((v) => v.status === "pending");
  const vehicles = filtered
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
    .map(({ _row, ...v }) => v);
  res.json({ vehicles });
}));

app.post("/api/vehicles/:employeeId/decide", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const action = req.body?.action === "approve" ? "approved" : req.body?.action === "reject" ? "rejected" : "";
  const remarks = String(req.body?.remarks || "").trim();
  if (!action) { res.status(400).json({ error: "Unknown action." }); return; }
  if (action === "rejected" && !remarks) {
    res.status(400).json({ error: "Add a remark explaining why this vehicle was not approved." });
    return;
  }

  const rows = await readTab("Vehicles");
  const row = rows.find((r) => r.employee_id === req.params.employeeId);
  if (!row) { res.status(404).json({ error: "No vehicle registration for that employee." }); return; }
  const { _row, ...current } = toVehicle(row);

  const updated: VehicleRegistration = {
    ...current,
    status: action,
    reviewedBy: `${req.session.name} <${req.session.email}>`,
    reviewedAt: nowISO(),
    reviewNote: remarks,
  };
  await updateRow("Vehicles", _row, fromVehicle(updated));
  res.json({ vehicle: updated, mail: await planVehicleMail(updated, action === "approved" ? "approved" : "rejected", appLink(req), String(req.headers["x-tenms-token"] || "")) });
}));

/** HR or admin: removes a registered vehicle outright, whatever its status. */
app.delete("/api/vehicles/:employeeId", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Only HR or an admin can delete a registered vehicle." });
    return;
  }
  const rows = await readTab("Vehicles");
  const row = rows.find((r) => r.employee_id === req.params.employeeId);
  if (!row) { res.status(404).json({ error: "No vehicle registration for that employee." }); return; }
  await clearRow("Vehicles", row._row);
  res.json({ ok: true });
}));

app.post("/api/admin/tabs/:tab", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  const tab = req.params.tab;
  if (!EDITABLE_TABS.includes(tab)) {
    res.status(400).json({ error: "That tab is not editable from here." });
    return;
  }
  const rows = Array.isArray(req.body?.rows) ? (req.body.rows as Row[]) : [];
  await replaceTabRows(tab, rows);
  invalidatePolicy();
  res.json({ ok: true, rows: rows.length });
}));

/**
 * Database query counts since the last reset.
 */
app.get("/api/admin/stats", requireAuth, handler(async (req, res) => {
  if (!hasRole(req.session, "admin", "hr")) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  if (req.query.reset === "1") resetApiCalls();
  const seconds = Math.max(1, (Date.now() - apiCalls.since) / 1000);
  res.json({
    ...apiCalls,
    windowSeconds: Math.round(seconds),
    readsPerMinute: +(apiCalls.reads / (seconds / 60)).toFixed(1),
    writesPerMinute: +(apiCalls.writes / (seconds / 60)).toFixed(1),
  });
}));

export default app;
