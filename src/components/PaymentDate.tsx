import { useState } from "react";
import { CalendarClock, Loader2 } from "lucide-react";
import { api } from "../api.js";
import type { Policy } from "../../shared/types.js";

export const PAYMENT_DATE_KEY = "NEXT_PAYMENT_DATE";

/** Today in Dhaka as YYYY-MM-DD, so the date stops showing the day after it passes there. */
function todayDhaka(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
}

/** The saved next payment date, or "" when none is set or it has already passed. */
export function upcomingPaymentDate(policy: Policy | null | undefined): string {
  const d = String(policy?.config?.[PAYMENT_DATE_KEY] ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= todayDhaka() ? d : "";
}

/** "Thu, 18 Dec 2026". */
export function paymentDateLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  });
}

/** Finance's box on the Payments page: set or clear the next payment date. */
export function NextPaymentDateCard({ policy, onSaved }: { policy: Policy; onSaved: (date: string) => void }) {
  const saved = String(policy.config?.[PAYMENT_DATE_KEY] ?? "").trim();
  const [date, setDate] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const save = async (value: string) => {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const r = await api.setPaymentDate(value);
      setDate(r.date);
      onSaved(r.date);
      setMessage(r.date ? "Saved. Everyone's dashboard now shows this date." : "Cleared.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-slate-800">
            <CalendarClock size={15} className="text-emerald-600" /> Next payment date
          </label>
          <input type="date" className="field" value={date} min={todayDhaka()} onChange={(e) => setDate(e.target.value)} />
        </div>
        <button className="btn-primary" disabled={busy || date === saved} onClick={() => void save(date)}>
          {busy && <Loader2 size={15} className="animate-spin" />} Save
        </button>
        {saved && (
          <button className="btn-ghost" disabled={busy} onClick={() => void save("")}>Clear</button>
        )}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Shown on every employee's dashboard. Claims that are fully approved and in Payment processing are paid on this date.
      </p>
      {message && <p className="mt-1 text-xs font-medium text-emerald-700">{message}</p>}
      {error && <p className="mt-1 text-xs font-medium text-rose-600">{error}</p>}
    </div>
  );
}
