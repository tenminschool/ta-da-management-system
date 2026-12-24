/**
 * Database schema for the TA & Per-Diem system. Each "tab" below is a table named
 * `ta_da_<tab in snake_case>`, one row per record — a request never spreads across rows.
 * Trips, team members, document links, payment and advance details all live in
 * their own columns on the request's single row; every approval desk gets a
 * column group on the request's single Approvals row. All the small dropdown
 * lists share one `Lists` tab instead of a tab each.
 *
 * `headers` are the columns; `seed` rows fill a table the first time it is empty.
 */

export interface TabSpec {
  title: string;
  headers: string[];
  /** Rows written once, only when the tab has no data. */
  seed?: (string | number)[][];
  color: { red: number; green: number; blue: number };
  /** Column widths in px, applied left to right. */
  widths?: number[];
}

const BLUE = { red: 0.16, green: 0.42, blue: 0.82 };
const GREEN = { red: 0.13, green: 0.55, blue: 0.36 };
const AMBER = { red: 0.85, green: 0.6, blue: 0.13 };
const SLATE = { red: 0.35, green: 0.4, blue: 0.47 };

/** Seniority order, most senior first. */
export const BAND_ORDER = ["A", "B", "C1", "C2", "D", "E"];

export const TABS: TabSpec[] = [
  // ── One row per request ───────────────────────────────────────────────────
  {
    title: "Requests",
    color: GREEN,
    widths: [150, 150, 150, 150, 110, 160, 210, 70, 140, 160, 100, 130, 110, 110, 80, 260],
    headers: [
      "request_id", "created_at", "updated_at", "status",
      "employee_id", "name", "username", "band", "department", "current_hr_position",
      "scope", "city", "claim_type", "travel_type", "team_size", "team_members",
      "from_date", "to_date", "trip_days", "purpose", "destination",
      "start_time", "end_time", "working_hours", "worked_at",
      "arrangement", "transport_mode", "vehicle_type", "car_special_approval",
      "travel_from", "travel_to", "total_km", "fuel_rate", "trips",
      "ta_amount", "per_diem_days", "per_diem_amount", "lunch_allowance",
      "office_meal_taken", "dual_workstation", "dual_workstation_type",
      "accommodation_type", "hotel_name", "check_in", "check_out", "accommodation_amount",
      "rent_a_car_amount", "rent_a_car_headcount", "flight_amount", "other_amount", "other_note",
      "total_claim",
      "advance_type", "advance_requested", "advance_approved", "advance_status",
      "settlement_due_date", "settled_amount", "settled_at",
      "final_payable", "supervisor", "supervisor_email", "submitted_at", "completed_at",
      "document_types", "document_links",
      "payment_mode", "transaction_id", "payment_date", "paid_amount", "paid_by",
      "policy_notes", "employee_note",
      // New columns go at the END. Rows are positional, so inserting one in the
      // middle shifts every value after it into the wrong column.
      "bkash_number",
      "destination_type",
      "route",
      "exception_claimed", "exception_reason", "advance_wanted",
      "payout_method", "bank_name", "bank_account_name", "bank_account_number",
      "bank_routing_number", "bank_branch",
      "payment_ack", "payment_ack_at", "payment_ack_note",
      "approved_amount", "approved_amount_by", "approved_amount_at", "approved_amount_note",
      "trip_direction",
      "company_transport_amount", "company_accommodation_amount", "company_amounts_by", "company_amounts_at",
      "dhaka_office",
      "linked_to",
      // business_unit was filled from current_business_unit and is no longer used; the unit now
      // comes from current_workplace_group and lives here.
      "business_unit",
      "workplace_group",
      "share_corrections",
      "visit_purpose",
      "home_address",
    ],
  },

  // ── One row per request, one column group per desk ────────────────────────
  {
    title: "Approvals",
    color: AMBER,
    widths: [150, 170, 170, 160, 240, 110, 170, 160, 260, 110, 170, 160, 260, 110, 170, 160, 260, 110, 170, 160, 260],
    headers: [
      "request_id", "employee_name", "current_stage", "submitted_at", "submitted_remarks",
      "manager_status", "manager_by", "manager_at", "manager_remarks",
      "admin_status", "admin_by", "admin_at", "admin_remarks",
      "finance_status", "finance_by", "finance_at", "finance_remarks",
      "payment_status", "payment_by", "payment_at", "payment_remarks",
      "advance_hr_status", "advance_hr_by", "advance_hr_at",
      "advance_dept_head_status", "advance_dept_head_by", "advance_dept_head_at",
      "last_action", "last_action_at",
    ],
  },

  // ── One row per employee's vehicle, HR/Admin approval before it can be
  //    claimed against ────────────────────────────────────────────────────
  {
    title: "Vehicles",
    color: BLUE,
    widths: [110, 170, 90, 180, 90, 130, 260, 100, 160, 170, 160, 260],
    headers: [
      "employee_id", "employee_name", "vehicle_type", "model", "fuel_type",
      "mileage_km_per_litre", "image_link", "status", "submitted_at",
      "reviewed_by", "reviewed_at", "review_note", "employee_email",
    ],
  },

  // ── One row per "Contact HR" claim-window exception request ────────────────
  {
    title: "UnlockRequests",
    color: AMBER,
    widths: [140, 110, 170, 150, 260, 130, 160, 100, 170, 160, 260, 130],
    headers: [
      "request_id", "employee_id", "employee_name", "department", "reason",
      "requested_from", "submitted_at", "status", "decided_by", "decided_at",
      "decision_remarks", "unlock_from", "email",
    ],
  },

  // ── One row per email an administrator has restricted from inside-city
  //    claims — they can still see everything and still claim outside city,
  //    just not raise a new inside-city request ──────────────────────────────
  {
    title: "InsideCityBlock",
    color: AMBER,
    widths: [240, 260, 170, 170],
    headers: ["email", "note", "added_by", "added_at"],
  },


  // ── Roles an administrator has granted (admin / hr / finance), by email.
  //    Merged with the identity provider's roles on every request ───────────
  // ── Late-claim windows an administrator has opened, one row per employee ──
  {
    title: "ClaimUnlocks",
    color: AMBER,
    widths: [150, 170, 170],
    headers: [
      "employee_id",
      // The earliest travel date they may now file a late claim for; open-ended.
      "claim_unlock_from",
      // Unlocks exactly this one travel date, set by approving a "Contact HR" request.
      "claim_unlock_exact",
      // When each unlock lapses and the window goes back to normal (blank = no expiry, older rows).
      "claim_unlock_from_until", "claim_unlock_exact_until",
    ],
  },

  // ── Admin-configurable policy ─────────────────────────────────────────────
  {
    title: "Config",
    color: SLATE,
    widths: [260, 120, 470, 130],
    headers: ["key", "value", "description", "effective_from"],
    seed: [
      ["PER_DIEM_AMOUNT", 250, "Per-Diem amount (BDT) when working hours >= threshold", "2026-01-01"],
      ["PER_DIEM_MIN_HOURS", 5, "Minimum working hours to qualify for Per-Diem", "2026-01-01"],
      ["OFFICE_MEAL_DEDUCTION", 75, "Deducted from Per-Diem (BDT) when an office meal was taken", "2026-01-01"],
      ["FUEL_RATE_BIKE", 3, "Reimbursement per KM for a personal bike (BDT/km)", "2026-01-01"],
      ["FUEL_RATE_CAR", 10, "Reimbursement per KM for a personal car (BDT/km)", "2026-01-01"],
      ["RIDE_SHARING_ANY_VEHICLE_BANDS", "A,B", "Bands (comma-separated) whose ride sharing may be a CNG or car even when travelling alone. Everyone else alone takes a bike; a team can take any.", "2026-01-01"],
      ["PERSONAL_VEHICLE_RATE_PER_KM", 20, "Personal vehicle: BDT paid per km (5 km at 20 = 100). Set on the Config page.", "2026-01-01"],
      ["TEAM_CAR_MIN_MEMBERS", 3, "Minimum team size before Car becomes selectable for team travel", "2026-01-01"],
      ["RENT_A_CAR_LIMIT", 6000, "Maximum rent-a-car cost (BDT) one way", "2026-01-01"],
      ["RENT_A_CAR_MIN_HEADCOUNT", 3, "Minimum employees required to book a rent-a-car", "2026-01-01"],
      ["ADVANCE_MIN_TRIP_DAYS", 3, "Advance is offered only when trip days exceed this", "2026-01-01"],
      ["ADVANCE_AUTO_LIMIT", 10000, "Advance above this amount also needs Department Head approval", "2026-01-01"],
      ["ADVANCE_SETTLEMENT_DAYS", 3, "Working days after trip end to settle an advance", "2026-01-01"],
      ["COMPANY_ARRANGE_NOTICE_DAYS", 2, "Business days of notice required for company-arranged travel", "2026-01-01"],
      ["REQUIRE_DOCUMENT_LINK", "Yes", "Require at least one document link when money is claimed", "2026-01-01"],
      ["CURRENCY", "BDT", "Display currency", "2026-01-01"],
      ["UNLOCK_DURATION_DAYS", 2, "How many days an unlock stays open after HR or Administration grants it; then the claim window goes back to normal", "2026-01-01"],
      ["CLAIM_WINDOW_DAYS", 7, "Days after travel within which a claim must be submitted. An administrator can unlock a late one.", "2026-01-01"],
      ["ALLOW_BANK_PAYOUT", "No", "Yes to let people be paid into a bank account as well as bKash. No pays everyone by bKash.", "2026-01-01"],
      ["HR_MAIL_TO", "", "Email addresses (comma-separated) that get the mail when a claim reaches HR. Blank = everyone in the 10MS HR/admin groups. Mail only: roles still come from 10MS.", "2026-01-01"],
      ["FINANCE_MAIL_TO", "", "Email addresses (comma-separated) that get the mail when a claim reaches Finance. Blank = everyone in the 10MS finance group. Mail only: roles still come from 10MS.", "2026-01-01"],
      ["SETTLE_BEFORE_NEW_CLAIM", "Yes", "Yes: a new claim can't be submitted while the person, or a teammate on it, has a claim that is not yet paid and confirmed received. No: claims can be submitted any time.", "2026-01-01"],
      ["REQUEST_ID_PREFIX", "TA", "Prefix used when generating request numbers", "2026-01-01"],
    ],
  },
  {
    title: "BandPolicy",
    color: SLATE,
    widths: [70, 240, 250, 140, 140, 160, 120, 120, 130],
    headers: [
      "band", "modes_male", "modes_female",
      "outside_ta_weekday", "outside_ta_weekend", "accommodation_limit",
      "flight_eligible", "car_pool_eligible", "effective_from",
    ],
    seed: [
      ["A", "Rickshaw,CNG,Car", "Rickshaw,CNG,Car", 1000, 1200, 5000, "Yes", "Yes", "2026-01-01"],
      ["B", "Rickshaw,CNG,Car", "Rickshaw,CNG,Car", 1000, 1200, 5000, "Yes", "Yes", "2026-01-01"],
      ["C1", "Rickshaw,CNG,Car", "Rickshaw,CNG,Car", 900, 1080, 4000, "No", "Yes", "2026-01-01"],
      ["C2", "Rickshaw,CNG,Car", "Rickshaw,CNG,Car", 900, 1080, 4000, "No", "Yes", "2026-01-01"],
      ["D", "Rickshaw,CNG,Car", "Rickshaw,CNG,Car", 900, 1080, 4000, "No", "No", "2026-01-01"],
      ["E", "Rickshaw,Bike,CNG", "Rickshaw,Bike,CNG,Car", 900, 1080, 4000, "No", "No", "2026-01-01"],
    ],
  },

  /**
   * Every dropdown list in the product, in one tab. `Extra1` / `Extra2` carry
   * the few attributes a list needs (a city's zone, a transport mode's scope,
   * an approval stage's step and role).
   */
  {
    title: "Lists",
    color: SLATE,
    widths: [180, 190, 240, 130, 130, 90],
    headers: ["list_name", "value", "label", "extra_1", "extra_2", "active"],
    seed: [
      ["City", "Dhaka", "Dhaka", "Inside", "", "Yes"],
      ["City", "Chattogram", "Chattogram", "Inside", "", "Yes"],
      ["City", "Sylhet", "Sylhet", "Outside", "", "Yes"],
      ["City", "Khulna", "Khulna", "Outside", "", "Yes"],
      ["City", "Rajshahi", "Rajshahi", "Outside", "", "Yes"],
      ["City", "Barishal", "Barishal", "Outside", "", "Yes"],
      ["City", "Rangpur", "Rangpur", "Outside", "", "Yes"],
      ["City", "Mymensingh", "Mymensingh", "Outside", "", "Yes"],
      ["City", "Cox's Bazar", "Cox's Bazar", "Outside", "", "Yes"],
      ["City", "Other District", "Other District", "Outside", "", "Yes"],

      // The last column is the on/off switch: turn one back on here and it
      // reappears in the form, no code change needed.
      ["TransportMode", "Rickshaw", "Rickshaw", "Inside", "No", "Yes"],
      ["TransportMode", "Bike", "Bike", "Inside", "Yes", "Yes"],
      ["TransportMode", "CNG", "CNG", "Inside", "No", "No"],
      ["TransportMode", "Car", "Car", "Inside", "No", "No"],
      ["TransportMode", "CompanyVehicle", "Company Vehicle", "Both", "No", "No"],
      ["TransportMode", "PersonalVehicle", "Personal Vehicle (Own Bike)", "Inside", "No", "Yes"],
      // Inside city only — outside-city travel does not offer app-based
      // ride-sharing as an option.
      ["TransportMode", "RideSharing", "Ride Sharing (Uber / Pathao)", "Inside", "Yes", "Yes"],
      ["TransportMode", "Bus", "Bus", "Outside", "Yes", "Yes"],
      ["TransportMode", "Train", "Train", "Outside", "Yes", "Yes"],
      ["TransportMode", "Launch", "Launch", "Outside", "Yes", "No"],
      ["TransportMode", "Flight", "Flight", "Outside", "Yes", "Yes"],
      ["TransportMode", "RentACar", "Rent a Car", "Outside", "Yes", "Yes"],

      // Where an inside-city trip went. `Extra1` says what the form asks for
      // next: "Name" opens a free-text box for the place, "Office" opens the
      // OtherOffice list below, "Purpose" asks for nothing beyond the purpose
      // everyone writes anyway. `Extra2` limits an option to the cities named
      // there — blank offers it everywhere, which is what all but one want.
      ["DestinationType", "Partner Office", "Partner Office", "Name", "", "Yes"],
      ["DestinationType", "Stakeholder", "Stakeholder", "Name", "", "Yes"],
      ["DestinationType", "University", "University", "Name", "", "Yes"],
      ["DestinationType", "Vendor", "Vendor", "Name", "", "Yes"],
      // Label only — the stored value stays "Other Office" so claims already
      // filed under it keep validating.
      ["DestinationType", "Other Office", "10MS Office", "Office", "Dhaka", "Yes"],
      ["DestinationType", "Others", "Others", "Purpose", "", "Yes"],

      // Outside-city trips pick a route rather than a bare district. `Extra1`
      // is where it starts, `Extra2` where it ends — blank meaning the traveller
      // types the city, which is what the "Other city" routes are for.
      ["Route", "Dhaka to Chattogram", "Dhaka to Chattogram", "Dhaka", "Chattogram", "Yes"],
      ["Route", "Chattogram to Dhaka", "Chattogram to Dhaka", "Chattogram", "Dhaka", "Yes"],
      ["Route", "Dhaka to Other city", "Dhaka to Other city", "Dhaka", "", "Yes"],
      ["Route", "Chattogram to Other city", "Chattogram to Other city", "Chattogram", "", "Yes"],

      ["OtherOffice", "10MS HQ", "10MS HQ", "", "", "Yes"],
      ["OtherOffice", "Mirpur LC", "Mirpur LC", "", "", "Yes"],
      ["OtherOffice", "Uttara LC", "Uttara LC", "", "", "Yes"],
      ["OtherOffice", "Panthapath LC", "Panthapath LC", "", "", "Yes"],
      ["OtherOffice", "Moghbazar LC", "Moghbazar LC", "", "", "Yes"],
      ["OtherOffice", "Mirpur Telesales Office", "Mirpur Telesales Office", "", "", "Yes"],

      // What a registered vehicle is reimbursed against. `Extra1` is the price
      // per litre in BDT — Administration's own knob, edited right here same
      // as everything else, no separate settings screen.
      ["FuelType", "Petrol", "Petrol", "130", "", "Yes"],
      ["FuelType", "Octane", "Octane", "140", "", "Yes"],

      ["WorkedAt", "Office", "Office", "", "", "Yes"],
      ["WorkedAt", "Partner Office", "Partner Office", "", "", "Yes"],
      ["WorkedAt", "University", "University", "", "", "Yes"],
      ["WorkedAt", "Vendor", "Vendor", "", "", "Yes"],
      ["WorkedAt", "Stakeholder", "Stakeholder", "", "", "Yes"],
      ["WorkedAt", "Others", "Others", "", "", "Yes"],

      ["DualWorkstation", "HQ Scheduled Day", "HQ Scheduled Day", "", "", "Yes"],
      ["DualWorkstation", "SBM", "SBM", "", "", "Yes"],
      ["DualWorkstation", "Tele Sales", "Tele Sales", "", "", "Yes"],
      ["DualWorkstation", "Shooting", "Shooting", "", "", "Yes"],
      ["DualWorkstation", "Other", "Other", "", "", "Yes"],

      ["PaymentMethod", "Bank", "Bank", "", "", "Yes"],
      ["PaymentMethod", "bKash", "bKash", "", "", "Yes"],
      ["PaymentMethod", "Nagad", "Nagad", "", "", "Yes"],

      ["DocumentType", "Ticket", "Ticket", "", "", "Yes"],
      ["DocumentType", "Bill", "Bill", "", "", "Yes"],
      ["DocumentType", "Receipt", "Receipt", "", "", "Yes"],
      ["DocumentType", "Invoice", "Invoice", "", "", "Yes"],
      ["DocumentType", "Hotel Bill", "Hotel Bill", "", "", "Yes"],
      ["DocumentType", "Ride Sharing Receipt", "Ride Sharing Receipt", "", "", "Yes"],
      ["DocumentType", "Trip Screenshot", "Trip Screenshot", "", "", "Yes"],
      ["DocumentType", "Fuel Calculation", "Fuel Calculation", "", "", "Yes"],
      ["DocumentType", "Approval Mail", "Approval Mail", "", "", "Yes"],
      ["DocumentType", "Supporting Document", "Supporting Document", "", "", "Yes"],

      ["ApprovalStage", "manager_review", "Line Manager", 1, "manager", "Yes"],
      ["ApprovalStage", "admin_review", "Administration", 2, "admin", "Yes"],
      ["ApprovalStage", "finance_review", "Finance", 3, "finance", "Yes"],
      ["ApprovalStage", "payment_processing", "Payment", 4, "finance", "Yes"],
    ],
  },
  // ── The Policy Book PDF an admin uploaded in Config: one row, the file as base64 ──
  {
    title: "PolicyBookFile",
    color: SLATE,
    widths: [220, 220, 170, 90, 200],
    headers: ["file_name", "uploaded_by", "uploaded_at", "size", "data"],
  },
];

export const TAB = Object.fromEntries(TABS.map((t) => [t.title, t])) as Record<string, TabSpec>;
