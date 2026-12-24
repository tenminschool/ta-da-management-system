/** Typed fetch wrapper. Holds the session token and unwraps API errors. */

import { auth } from "./lib/auth.js";
import type {
  ApprovalRow, Computation, InsideCityBlockEntry, MailBatch, Policy, RequestDraft, RequestRecord, SessionUser, UnlockRequest,
  VehicleRegistration,
} from "../shared/types.js";
import type { ModeOption } from "../shared/policy.js";

const TOKEN_KEY = "ta-perdiem-token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || "";
}
export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * What to do when the server says the session is gone.
 *
 * This used to be `window.location.reload()`, which loops: reloading does not
 * clear the *provider* session, so the app boots, exchanges that session for an
 * app token again, gets the same 401, and reloads again. Embedded in another
 * site the reload is invisible as a reload — it just looks like the page
 * flickering between the spinner and the sign-in screen. Re-rendering into a
 * signed-out state ends the cycle and leaves the reason on screen.
 */
let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      ...(init.headers || {}),
    },
  });
  if (res.status === 401) {
    const text = await res.text().catch(() => "");
    let message = "Your session has expired. Please sign in again.";
    let code = "";
    try {
      const parsed = JSON.parse(text);
      message = parsed.error || message;
      code = parsed.code || "";
    } catch {
      /* a non-JSON 401 (a proxy, say) keeps the default wording */
    }
    // Only this app's own session being rejected ends it. A 401 about the 10MS token (a directory
    // search after HQ's token lapsed) is that one call failing, not the person being signed out.
    if (code === "APP_SESSION") {
      clearToken();
      onUnauthorized?.();
      // The handler either renews the session quietly or shows the sign-in screen, so the
      // failed call's own error should not tell the person to sign in.
      message = "Your session was renewed. Please try again.";
    }
    throw Object.assign(new Error(message), { status: 401, code });
  }
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (${res.status})`), { body });
  return body as T;
}

const post = <T,>(path: string, data: unknown) =>
  call<T>(path, { method: "POST", body: JSON.stringify(data) });

export interface Summary {
  pending: number;
  approved: number;
  rejected: number;
  returned: number;
  paymentPending: number;
  paid: number;
  totalClaims: number;
  totalPaid: number;
  count: number;
}

/** Counters for the approver workspace — never mixed with personal claims. */
export interface DeskSummary {
  pending: number;
  pendingValue: number;
  processed: number;
  inFlight: number;
  awaitingPayment: number;
  advancesOpen: number;
  totalValue: number;
  count: number;
}

/** The advance step this user may take, decided by the server. */
export interface AdvanceStep {
  action: string;
  label: string;
}

/** A row in a list: the claim plus where it currently sits. */
export interface RequestListItem extends RequestRecord {
  isMine: boolean;
  /** Set when this claim belongs to a team trip: the team's main claim ID. */
  groupId: string;
  /** Who filed the team trip — the employee on the main claim. */
  groupOwnerName: string;
  groupOwnerId: string;
  /** How many claims the team trip has (the filer's plus one per member); 0 when not a group claim. */
  groupSize: number;
  /** Which desk it is waiting on right now, e.g. "Administration". */
  waitingOn: string;
  lastAction: string;
  lastActionAt: string;
}

export interface LinkedRequest {
  requestId: string;
  employeeName: string;
  bkashNumber: string;
  totalClaim: number;
  finalPayable: number;
  status: string;
}

export interface GroupMember {
  requestId: string;
  employeeName: string;
  employeeId: string;
  isSubmitter: boolean;
  /** This is the claim being viewed. */
  current: boolean;
  status: string;
}

export interface TeamClaim {
  requestId: string;
  employeeId: string;
  employeeName: string;
  isSubmitter: boolean;
  bkashNumber: string;
  totalClaim: number;
  finalPayable: number;
  status: string;
}

export interface RequestDetail {
  request: RequestRecord;
  /**
   * The whole team trip's money, when this claim is part of one. `parent` is the submitter's claim
   * (without payout details), sent only when the claim being viewed is a teammate's own.
   */
  team: { parent: RequestRecord | null; claims: TeamClaim[] } | null;
  /** Everyone on the same team trip, when this claim is part of one. */
  group: { groupId: string; members: GroupMember[] } | null;
  approval: ApprovalRow | null;
  canAct: boolean;
  canEdit: boolean;
  /** A teammate's share sent back for correction, and the viewer filed the team claim. */
  canCorrectShare?: boolean;
  advanceStep: AdvanceStep | null;
  linkedRequests: LinkedRequest[];
}

export interface ReconcileMatch {
  requestId: string;
  employeeName: string;
  bkashNumber: string;
  expectedAmount: number;
  fileAmount: number;
  amountDiff: number;
  confidence: "exact" | "close" | "mismatch";
  receiptNo: string;
  completionDate: string;
  requestStatus: string;
}

export interface ReconcileUnmatchedClaim {
  requestId: string;
  employeeName: string;
  bkashNumber: string;
  expectedAmount: number;
  status: string;
}

export interface ReconcileUnmatchedFileRow {
  receiptNo: string;
  completionDate: string;
  amount: number;
  bkashNumber: string;
  rawOppositeParty: string;
  status: string;
}

export interface ReconcileResult {
  matches: ReconcileMatch[];
  unmatchedClaims: ReconcileUnmatchedClaim[];
  unmatchedFileRows: ReconcileUnmatchedFileRow[];
}

export interface EmployeeLite {
  employeeId: string;
  name: string;
  email: string;
  department: string;
  designation: string;
  band: string;
  gender: string;
}

/**
 * The public URL of an uploaded file, wherever the file service puts it in its
 * response: a value under a url-like key if there is one, otherwise the first
 * http(s) string found.
 */
function findFileUrl(value: unknown): string {
  // The file service answers with both an `object_url` (the raw storage address) and a `cdn_url`
  // (the public CDN address). The CDN one is the link to keep, wherever it sits in the response,
  // and even if it comes without the https:// in front.
  const cdn = (v: unknown): string => {
    if (Array.isArray(v)) {
      for (const x of v) { const f = cdn(x); if (f) return f; }
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (/^cdn_?url$/i.test(k) && typeof x === "string") {
          const t = x.trim();
          if (/^https?:\/\//i.test(t)) return t;
          if (t.startsWith("//")) return `https:${t}`;
          if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(t)) return `https://${t}`;
        }
      }
      for (const x of Object.values(v)) { const f = cdn(x); if (f) return f; }
    }
    return "";
  };
  const fromCdn = cdn(value);
  if (fromCdn) return fromCdn;
  const isUrl = (v: unknown): v is string => typeof v === "string" && /^https?:\/\//i.test(v);
  const preferred = /^(url|location|link|cdn_?url|public_?url|file_?url|path)$/i;
  const walk = (v: unknown, onlyPreferred: boolean): string => {
    if (isUrl(v) && !onlyPreferred) return v;
    if (Array.isArray(v)) {
      for (const x of v) { const f = walk(x, onlyPreferred); if (f) return f; }
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (isUrl(x) && (!onlyPreferred || preferred.test(k))) return x;
      }
      for (const x of Object.values(v)) { const f = walk(x, onlyPreferred); if (f) return f; }
    }
    return "";
  };
  return walk(value, true) || walk(value, false);
}

const signingIn = new Map<string, Promise<{ token: string; user: SessionUser }>>();

export const api = {
  uploadConfig: () => call<{ enabled: boolean; maxBytes: number }>("/uploads/config"),

  /**
   * Uploads one file straight from the browser to the 10MS file service, so it
   * never passes through the server and is not limited by a serverless request
   * body. The server only decides the name and key. Every failure says what
   * went wrong, using the service's own words where it gave any.
   */
  upload: async (
    file: File,
    index: number,
    onProgress?: (fraction: number) => void,
  ): Promise<{ id: string; name: string; link: string; sizeBytes: number }> => {
    // Each step names itself in its error, so a bare "Failed to fetch" always says where it happened.
    const plan = await post<{
      endpoint: string; bucket: string; acl: string; key: string; name: string;
    }>("/uploads/session", { name: file.name, mimeType: file.type || "application/octet-stream", size: file.size, index })
      .catch((err: Error) => {
        throw new Error(`Step 1 of 3 — could not start the upload on this app's server: ${err.message}`);
      });

    const token = await auth.getAccessToken().catch((err: Error) => {
      throw new Error(`Step 2 of 3 — could not get your 10 Minute School access token: ${err.message}. Sign out and sign in again.`);
    });
    if (!token) throw new Error("Step 2 of 3 — you have no 10 Minute School access token. Sign out and sign in again.");

    const form = new FormData();
    form.append("bucket", plan.bucket);
    form.append("acl", plan.acl);
    form.append("key", plan.key);
    form.append("file", file, plan.name);

    const reply = await new Promise<unknown>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", plan.endpoint, true);
      // The file service wants the same Authorization value as its user key.
      const bearer = `Bearer ${token}`;
      xhr.setRequestHeader("Authorization", bearer);
      xhr.setRequestHeader("accept", "application/json");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        let body: unknown = null;
        try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300 && body) {
          resolve(body);
          return;
        }
        const said = (body as { message?: unknown } | null)?.message;
        const detail = typeof said === "string" && said ? said : xhr.responseText.slice(0, 120);
        reject(new Error(`Step 3 of 3 — the file service refused the upload (${xhr.status}${detail ? `: ${detail}` : ""}).`));
      };
      xhr.onerror = () => reject(new Error(
        `Step 3 of 3 — could not reach the file service at ${new URL(plan.endpoint).host}. Check your connection, or whether it allows this site.`,
      ));
      xhr.send(form);
    });

    const link = findFileUrl(reply);
    if (!link) {
      console.error("[upload] no file URL in the response:", reply);
      throw new Error("Step 3 of 3 — the file was uploaded, but the service's reply had no file address, so it cannot be attached.");
    }
    return { id: plan.key, name: plan.name, link, sizeBytes: file.size };
  },

  /** Exchanges a verified 10 Minute School access token for an app session. */
  tenmsLogin: (accessToken: string) => {
    // The sign-in screen and the app's start-up check can both notice a fresh session at the same
    // moment; asking the server twice for the same token only doubles the work, so they share one.
    let pending = signingIn.get(accessToken);
    if (!pending) {
      pending = post<{ token: string; user: SessionUser }>("/auth/tenms", { accessToken });
      signingIn.set(accessToken, pending);
      const forget = () => setTimeout(() => signingIn.delete(accessToken), 10_000);
      pending.then(forget, () => signingIn.delete(accessToken));
    }
    return pending;
  },
  // The 10MS token rides along so the server can read the person's current permissions;
  // when it does, it answers with a fresh app token carrying those roles.
  me: async () =>
    call<{ user: SessionUser; token?: string }>("/me", {
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  policy: () => call<Policy>("/policy"),
  insideCityBlock: () => call<{ entries: InsideCityBlockEntry[] }>("/admin/inside-city-block"),
  addInsideCityBlock: (email: string, note: string) =>
    post<{ entry: InsideCityBlockEntry }>("/admin/inside-city-block", { email, note }),
  updateInsideCityBlock: (currentEmail: string, email: string, note: string) =>
    call<{ entry: InsideCityBlockEntry }>(`/admin/inside-city-block/${encodeURIComponent(currentEmail)}`, {
      method: "PUT",
      body: JSON.stringify({ email, note }),
    }),
  removeInsideCityBlock: (email: string) =>
    call<{ ok: boolean }>(`/admin/inside-city-block/${encodeURIComponent(email)}`, { method: "DELETE" }),
  /** Every person's travel requirement from the 10MS directory (Approvals Dashboard filter). */
  travelRequirements: async () =>
    call<{ people: { employeeId: string; email: string; name: string; department: string; travelRequirement: string }[] }>(
      "/reports/travel-requirements",
      { headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" } },
    ),
  /** Whether each teammate's employee profile has a bKash number (yes/no only, never the number). */
  bkashStatus: async (members: { employeeId: string; name: string }[]) =>
    call<{ status: Record<string, boolean> }>("/employees/bkash-status", {
      method: "POST",
      body: JSON.stringify({ members }),
      headers: { "Content-Type": "application/json", "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  employees: async (q: string) =>
    call<{ employees: EmployeeLite[] }>(`/employees?q=${encodeURIComponent(q)}`, {
      // The directory is searched with the person's own 10MS token.
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),

  // The 10MS token lets the server fill in the business unit on claims saved before it was recorded.
  requests: async (scope: string) =>
    call<{ requests: RequestListItem[]; summary: Summary; inbox: number; desk: DeskSummary }>(
      `/requests?scope=${scope}`,
      { headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" } },
    ),
  request: async (id: string) => call<RequestDetail>(`/requests/${encodeURIComponent(id)}`, {
    headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
  }),
  /** Existing claims that already cover this trip's dates for the person (or their teammates). */
  dateCheck: (draft: RequestDraft, excludeId = "") =>
    post<{ duplicates: { requestId: string; employeeId: string; employeeName: string; date: string; fromDate: string; toDate: string; you: boolean }[] }>(
      "/requests/date-check", { draft, excludeId },
    ),
  preview: (draft: RequestDraft) =>
    post<{ computation: Computation; modes: ModeOption[] }>("/requests/preview", { draft }),
  // The 10MS token rides along so the server can look up each teammate's
  // supervisor in the directory for the claim notifications.
  create: async (draft: RequestDraft, submit: boolean) =>
    call<{ request: RequestRecord; computation: Computation; mail?: MailBatch }>("/requests", {
      method: "POST",
      body: JSON.stringify({ draft, submit }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  /** Whoever filed a team claim resubmits one teammate's share that was sent back. */
  correctShare: async (id: string, draft: RequestDraft) =>
    call<{ request: RequestRecord; computation: Computation; mail?: MailBatch }>(`/requests/${encodeURIComponent(id)}/correct-share`, {
      method: "PUT",
      body: JSON.stringify({ draft }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  update: async (id: string, draft: RequestDraft, submit: boolean) =>
    call<{ request: RequestRecord; computation: Computation; mail?: MailBatch }>(`/requests/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ draft, submit }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  // The 10MS token rides along on the calls that send email, so the server can look up who sits
  // at each desk (HR, admin, Finance) in the 10MS directory.
  act: async (id: string, action: string, remarks: string, approvedAmount?: number) =>
    call<{ request: RequestRecord; mail?: MailBatch }>(`/requests/${encodeURIComponent(id)}/action`, {
      method: "POST",
      body: JSON.stringify({ action, remarks, approvedAmount }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  saveCompanyAmounts: (
    id: string,
    entries: { employeeId: string; companyTransportAmount: number; companyAccommodationAmount: number }[],
  ) =>
    post<{ request: RequestRecord }>(`/requests/${encodeURIComponent(id)}/company-amounts`, { entries }),
  pay: (id: string, payload: Record<string, unknown>) =>
    post<{ request: RequestRecord; mail?: MailBatch }>(`/requests/${encodeURIComponent(id)}/payment`, payload),
  reconcilePreview: (contentBase64: string) =>
    post<ReconcileResult>("/requests/payment-reconcile/preview", { contentBase64 }),
  reconcileConfirm: (filename: string, matches: ReconcileMatch[]) =>
    post<{ results: { requestId: string; ok: boolean; error?: string }[]; mail?: MailBatch }>(
      "/requests/payment-reconcile/confirm",
      { filename, matches },
    ),
  acknowledge: (id: string, received: boolean, note = "") =>
    post<{ request: RequestRecord }>(`/requests/${encodeURIComponent(id)}/acknowledge`, { received, note }),

  claimUnlock: (employeeId: string, from: string) =>
    post<{ ok: boolean; employeeId: string; from: string }>("/admin/claim-unlock", { employeeId, from }),

  requestUnlock: async (reason: string, requestedFrom: string) =>
    call<{ request: UnlockRequest; mail?: MailBatch }>("/unlock-requests", {
      method: "POST",
      body: JSON.stringify({ reason, requestedFrom }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),
  unlockRequests: (scope: "mine" | "pending" | "all" = "mine") =>
    call<{ requests: UnlockRequest[] }>(`/unlock-requests?scope=${scope}`),
  decideUnlock: async (id: string, action: "approve" | "reject", remarks: string, unlockFrom?: string) =>
    call<{ request: UnlockRequest; mail?: MailBatch }>(`/unlock-requests/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      body: JSON.stringify({ action, remarks, unlockFrom }),
      headers: { "X-TenMS-Token": (await auth.getAccessToken().catch(() => "")) || "" },
    }),

  myVehicle: () => call<{ vehicle: VehicleRegistration | null }>("/vehicles/mine"),
  registerVehicle: (payload: { vehicleType: string; model: string; fuelType: string; mileageKmPerLitre: number; imageLink?: string }) =>
    post<{ vehicle: VehicleRegistration; mail?: MailBatch }>("/vehicles", payload),
  vehicles: (scope: "pending" | "all" = "pending") =>
    call<{ vehicles: VehicleRegistration[] }>(`/vehicles?scope=${scope}`),
  decideVehicle: (employeeId: string, action: "approve" | "reject", remarks: string) =>
    post<{ vehicle: VehicleRegistration; mail?: MailBatch }>(`/vehicles/${encodeURIComponent(employeeId)}/decide`, { action, remarks }),
  deleteVehicle: (employeeId: string) =>
    call<{ ok: true }>(`/vehicles/${encodeURIComponent(employeeId)}`, { method: "DELETE" }),

  advances: (scope: "mine" | "desk") =>
    call<{ requests: (RequestRecord & { myStep: AdvanceStep | null })[] }>(`/advances?scope=${scope}`),
  advanceAction: (id: string, payload: Record<string, unknown>) =>
    post<{ request: RequestRecord }>(`/requests/${encodeURIComponent(id)}/advance`, payload),

  adminTabs: () =>
    call<{ tabs: string[]; headers: Record<string, string[]>; data: Record<string, Record<string, string>[]> }>(
      "/admin/tabs",
    ),
  setPaymentDate: (date: string) =>
    call<{ date: string }>("/payment-date", { method: "PUT", body: JSON.stringify({ date }) }),
  saveTab: (tab: string, rows: Record<string, string>[]) =>
    post<{ ok: boolean }>(`/admin/tabs/${encodeURIComponent(tab)}`, { rows }),

  /**
   * The bKash bulk-disbursement workbook — binary, not JSON, so this bypasses
   * `call` and reads the response as a Blob instead.
   */
  paymentExport: async (ids: string[]): Promise<{ blob: Blob; filename: string; skipped: string[]; skippedTravellers: string[] }> => {
    const res = await fetch("/api/requests/payment-export", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      },
      body: JSON.stringify({ ids }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed (${res.status})`);
    }
    const filename = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || "bkash-payment.xls";
    const skippedHeader = res.headers.get("X-Skipped-Ids");
    const skipped = skippedHeader ? decodeURIComponent(skippedHeader).split(",") : [];
    const skippedTravellersHeader = res.headers.get("X-Skipped-Travellers");
    const skippedTravellers = skippedTravellersHeader ? decodeURIComponent(skippedTravellersHeader).split(",") : [];
    return { blob: await res.blob(), filename, skipped, skippedTravellers };
  },
};
