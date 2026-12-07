/**
 * Organization roles (memberships.role; mirrored on profiles.role).
 * owner = registered the organization (billing, ownership); admin = organization admin; hr_admin = HR + manages
 * team leader / employee logins; editor = HR (legacy); viewer = HR read only; team_lead; employee.
 * See lib/roles.ts for what each may do.
 */
export type Role = 'owner' | 'admin' | 'hr_admin' | 'editor' | 'viewer' | 'team_lead' | 'employee';

/** HR staff use the main app; team leaders and employees use /portal. */
export const STAFF_ROLES: Role[] = ['owner', 'admin', 'hr_admin', 'editor', 'viewer'];
export const PORTAL_ROLES: Role[] = ['team_lead', 'employee'];
export const isStaff = (r: Role) => STAFF_ROLES.includes(r);

export interface Profile {
  id: string;
  username: string;
  full_name: string;
  role: Role;
  org_id: string;
  active: boolean;
  must_change_password: boolean;
  employee_id: string | null;
  /** where login details / password emails go; null = the linked employee's email */
  email?: string | null;
  created_at: string;
}

export interface Settings {
  id: number;
  org_id: string;
  /** comma separated domains that count as official email addresses for this organization */
  email_domains?: string | null;
  company_name: string;
  company_address: string;
  logo: string | null;
  footer_note: string;
  paid_leave_per_month: number;
  basic_pct: number;
  hra_pct: number;
  conveyance_pct: number;
  sender_name: string | null;
  sender_email: string;
  reply_to: string | null;
  short_leave_per_month: number;
  hr_email: string | null;
  /** Office location for mobile check-in; null = not set up yet. */
  office_lat: number | null;
  office_lng: number | null;
  office_radius_m: number;
  /** Check in within office_radius_m of the office location (web + app). Default on. */
  checkin_gps?: boolean;
  /** Check in when connected to the office network (public IP in office_networks). No networks saved = anywhere. */
  checkin_wifi?: boolean;
  office_networks?: OfficeNetwork[];
  /** Check in by 'HH:MM[:SS]': up to it = Present, after it = late. null = no timing rule. */
  office_start_time?: string | null;
  /** Late check-ins up to this time stay Present for the first `late_allowed_per_month` times a month. */
  late_grace_until?: string | null;
  late_allowed_per_month?: number | null;
  /** Morning check-in closes at this time (after the grace time a check-in is a Half day). */
  checkin_close_time?: string | null;
  /** Second half of the day starts: check-in reopens for `checkin_extra_min` (Half day); nobody checked in by then = Absent. */
  second_half_start?: string | null;
  /** Employees on a morning short leave are back by this time (check in by it + `checkin_extra_min`). */
  morning_short_back?: string | null;
  checkin_extra_min?: number | null;
  /** Half-day leaves a month paid in full; the rest cost half a day's pay. */
  half_day_per_month?: number | null;
  /** Regular end of the working day (a shift's check-out deadline moves with its end time). */
  office_end_time?: string | null;
  /** Check-out is allowed until this; checked in but not out by then = Half day. */
  checkout_by?: string | null;
  /** Checked out before this = Half day (null = no early check-out rule). */
  early_checkout_before?: string | null;
  /** IANA time zone for attendance regularisation deadlines (default Asia/Kolkata). */
  timezone?: string | null;
}

/** A work shift. Its employees follow its own timing rules (`rules`); end_time is its office end time. */
export interface Shift {
  id: string;
  org_id: string;
  name: string;
  start_time: string; // 'HH:MM:SS'
  end_time: string;
  /** The shift's check-in / check-out rules (same fields as the company office timing); null = the company office timing. */
  rules: ShiftRules | null;
}

export type ShiftRules = Partial<Pick<Settings, 'office_start_time' | 'late_grace_until' | 'late_allowed_per_month' | 'checkin_close_time'
  | 'second_half_start' | 'morning_short_back' | 'checkin_extra_min' | 'checkout_by' | 'early_checkout_before'>>;

/** An office Wi-Fi: its name (for people) and the public IP address (or /range) the office internet leaves from. */
export interface OfficeNetwork { name: string; ip: string }

/** One day's check-in / check-out (mobile app or web portal). */
export interface Punch {
  /** how the place was verified: office location, office Wi-Fi, or anywhere (Wi-Fi on, no network saved) */
  in_method?: 'gps' | 'wifi' | 'anywhere' | null;
  out_method?: 'gps' | 'wifi' | 'anywhere' | null;
  in_source?: 'app' | 'web' | 'hr' | null;
  out_source?: 'app' | 'web' | 'hr' | null;
  /** the office Wi-Fi name, when checked in on it */
  in_network?: string | null;
  /** the public IP the check-in came from */
  in_ip?: string | null;
  id: string;
  employee_id: string;
  day: string; // YYYY-MM-DD (IST)
  in_at: string;
  in_distance_m: number | null;
  in_accuracy_m: number | null;
  out_at: string | null;
  out_distance_m: number | null;
  out_accuracy_m: number | null;
  /** What the check-in time counted as (null = before the late rule existed). */
  in_status?: 'on_time' | 'late' | 'half_day' | null;
  /** Not checked out by the check-out deadline: the day became a Half day. */
  out_missed?: boolean;
  /** HR corrected this day (direct correction or approved regularisation): the automatic jobs leave it alone. */
  corrected_at?: string | null;
}

export interface Employee {
  id: string;
  emp_code: string;
  name: string;
  department: string | null;
  designation: string | null;
  email: string | null;
  phone: string | null;
  emergency_name: string | null;
  emergency_phone: string | null;
  exit_type: string | null;
  exit_remarks: string | null;
  doj: string | null;
  dob: string | null;
  location: string | null;
  manager: string | null;
  bank_name: string | null;
  account_no: string | null;
  ifsc: string | null;
  pan: string | null;
  pf_no: string | null;
  monthly_salary: number;
  pf_amount: number;
  tds_amount: number;
  extra: Record<string, string>;
  team_lead_id: string | null;
  /** Work shift (null = the company office timing). */
  shift_id?: string | null;
  archived_at: string | null;
}

export interface Attendance {
  id: string;
  employee_id: string;
  month: string; // YYYY-MM-01
  salary: number;
  present_days: number;
  half_days: number;
  absent_days: number;
  leave_days: number;
  short_leave_days: number;
  /** Half days (H) that are approved half-day leave: paid in full within the monthly half-day allowance. */
  half_leave_days?: number | null;
  weekoff_days: number;
  holiday_days: number;
  arrears: number;
  other_deduction: number;
  carry_cleared: boolean;
  daily: Record<string, string> | null;
}

export interface PayLine {
  label: string;
  amount: number;
}

/** Everything needed to print a payslip (company details are added at print time). */
export interface PayslipData {
  employee: { code: string; name: string };
  month: string; // YYYY-MM-01
  payDate: string; // YYYY-MM-DD
  daysInMonth: number;
  paidDays: number;
  lopDays: number;
  earnings: PayLine[];
  deductions: PayLine[];
  gross: number;
  totalDeductions: number;
  net: number;
}

export interface PayslipRow {
  id: string;
  employee_id: string;
  month: string;
  pay_date: string;
  net_pay: number;
  data: PayslipData;
  generated_at: string;
}

export interface RelievingLetterData {
  employee: { code: string; name: string; designation: string | null; department: string | null };
  doj: string | null;
  relievedOn: string; // YYYY-MM-DD, last working day
  issueDate: string; // YYYY-MM-DD
}

export interface ExitRecord {
  employee_id: string;
  relieved_on: string;
  payslip_months: 3 | 6;
  letter: RelievingLetterData;
  payslips: PayslipData[];
  created_at: string;
}

export const EMPLOYEE_TEXT_FIELDS = [
  'department', 'designation', 'email', 'phone', 'emergency_name', 'emergency_phone', 'location', 'manager',
  'bank_name', 'account_no', 'ifsc', 'pan', 'pf_no',
] as const;

export type LeaveType = 'short' | 'half' | 'paid' | 'unpaid';
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type ShortSession = 'morning' | 'evening';

export interface LeaveRequest {
  id: string;
  employee_id: string;
  org_id: string;
  leave_type: LeaveType;
  start_date: string;
  end_date: string;
  days: number;
  reason: string | null;
  status: LeaveStatus;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  emailed_at: string | null;
  emailed_to: string | null;
  created_at: string;
  /** What the employee asked for; leave_type is what it counts as (HR may approve paid leave as absent). */
  requested_type: LeaveType | null;
  /** Paid leave asked for beyond the monthly allowance: HR decides paid or absent. */
  over_quota: boolean;
  /** Short leave only: taken in the morning (comes in late) or the evening (leaves early). */
  short_session?: ShortSession | null;
  /** Team leader's step ('not_required' = no team leader login when the request was made). */
  tl_status: StepStatus | 'not_required';
  tl_by_name: string | null;
  tl_at: string | null;
  tl_note: string | null;
  /** HR's step. */
  hr_status: StepStatus;
  hr_by_name: string | null;
  hr_at: string | null;
  hr_note: string | null;
}

export type StepStatus = 'pending' | 'approved' | 'rejected';

export interface DocumentRow {
  id: string;
  employee_id: string | null;
  title: string;
  category: string | null;
  file_name: string;
  mime_type: string | null;
  size_bytes: number | null;
  drive_file_id: string;
  visible_to_employee: boolean;
  uploaded_by_name: string | null;
  created_at: string;
}
