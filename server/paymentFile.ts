/**
 * Builds the bKash bulk-payment file (.xls) from bKash's own template.
 *
 * The template (server/assets/payment-template.xls) is bKash's sample file with its 10,000 blank
 * formula rows taken out: it keeps every heading, the instructions, and the fee rates on the Fee
 * sheet. The .xls writer cannot write formulas, so each sheet is filled here with the figures the
 * template's formulas would have produced:
 *
 *   Client              SL No, Wallet No, Principal Amount (what Finance would type in)
 *   Fee / Final         principal, client cash-out fee, bKash cash-out fee, service fee,
 *                       disbursable amount = principal + client fee + bKash fee
 *   Final (summary)     bKash contribution, amount to deposit, totals, service fees, balance
 *   Final Disbursement  "MSISDN", wallet, amount: the rows bKash uploads
 *   bKash               source wallet, destination wallet, total amount per row
 *
 * Fee rates are read from the template, so a new rate is a new template, not a code change.
 */
import * as XLSX from "xlsx";
import templateBytes from "./assets/payment-template.xls";

export interface Payout { wallet: string; principal: number }

/** Excel's ROUND(x, 2), half away from zero. */
const round2 = (x: number) => Math.sign(x) * Math.round((Math.abs(x) + Number.EPSILON) * 100) / 100;
/** Excel's ROUNDUP(x, 0) for an amount. */
const roundUp0 = (x: number) => Math.sign(x) * Math.ceil(Math.abs(round2(x)));

export function buildPaymentFile(payouts: Payout[]): Buffer {
  const wb = XLSX.read(new Uint8Array(templateBytes), { type: "array", cellStyles: true });
  const sheet = (name: string) => {
    const s = wb.Sheets[name];
    if (!s) throw new Error(`The payment template is missing its ${name} sheet.`);
    return s;
  };
  const client = sheet("Client");
  const fee = sheet("Fee");
  const final = sheet("Final");
  const disb = sheet("Final Disbursement");
  const bkash = sheet("bKash");

  const num = (s: XLSX.WorkSheet, a: string) => Number(s[a]?.v) || 0;
  const clientFeeRate = num(fee, "K2");
  const serviceFeeRate = num(fee, "K3");
  const bkashFeeRate = num(fee, "K4");
  const sourceWallet = fee.N2?.v ?? "";
  const destinationWallet = fee.N3?.v ?? "";

  const set = (s: XLSX.WorkSheet, a: string, v: string | number) => {
    s[a] = typeof v === "number" ? { t: "n", v, z: Number.isInteger(v) ? "0" : "#,##0.00" } : { t: "s", v };
  };

  let sumC = 0, sumD = 0, sumE = 0, sumF = 0;
  payouts.forEach((p, i) => {
    const sl = i + 1;
    const c = round2(p.principal);
    const d = round2(c * clientFeeRate);
    const e = round2(c * bkashFeeRate);
    const f = round2(c * serviceFeeRate);
    const g = round2(c + d + e);
    sumC += c; sumD += d; sumE += e; sumF += f;

    const r = 4 + i; // Client, Fee and Final rows start under the row-3 headings
    set(client, `A${r}`, sl); set(client, `B${r}`, p.wallet); set(client, `C${r}`, c);
    for (const s of [fee, final]) {
      set(s, `A${r}`, sl); set(s, `B${r}`, p.wallet); set(s, `C${r}`, c);
      set(s, `D${r}`, d); set(s, `E${r}`, e); set(s, `F${r}`, f); set(s, `G${r}`, g);
    }
    const dr = 2 + i; // Final Disbursement: under the row-1 headings
    set(disb, `A${dr}`, "MSISDN"); set(disb, `B${dr}`, p.wallet); set(disb, `E${dr}`, c);
    const br = 3 + i; // bKash: under the headings and the service-fee row
    set(bkash, `A${br}`, sl); set(bkash, `B${br}`, sourceWallet); set(bkash, `C${br}`, p.wallet); set(bkash, `D${br}`, g);
  });

  // Final's summary block and its rate cells (formulas in the template).
  const serviceFees = round2(sumF);
  const deposit = roundUp0(sumC + sumD + serviceFees);
  const cashOutFees = round2(sumD + sumE);
  const disbursed = round2(sumC + cashOutFees);
  for (const [a, v] of [["I1", clientFeeRate], ["I2", serviceFeeRate], ["I3", bkashFeeRate]] as const) final[a] = { t: "n", v, z: "0.00%" };
  set(final, "L4", round2(sumE));
  set(final, "L5", deposit);
  set(final, "K6", round2(sumC));
  set(final, "K7", cashOutFees);
  set(final, "L8", disbursed);
  set(final, "L9", serviceFees);
  set(final, "L10", round2(deposit - disbursed - serviceFees));
  set(bkash, "B2", sourceWallet); set(bkash, "C2", destinationWallet); set(bkash, "D2", serviceFees);

  // Grow each sheet's range to cover the rows written.
  for (const [s, last] of [[client, 3], [fee, 3], [final, 3], [disb, 1], [bkash, 2]] as const) {
    const range = XLSX.utils.decode_range(s["!ref"] || "A1");
    range.e.r = Math.max(range.e.r, last + payouts.length - 1);
    s["!ref"] = XLSX.utils.encode_range(range);
  }

  return Buffer.from(XLSX.write(wb, { type: "array", bookType: "xls" }) as ArrayBuffer);
}
