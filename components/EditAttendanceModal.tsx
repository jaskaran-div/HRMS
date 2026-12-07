'use client';

import { useEffect, useRef, useState } from 'react';
import { Modal } from './Modal';
import { useApp } from './AppContext';
import { ErrorBox, Skeleton, Spinner } from './ui';
import { supabaseBrowser } from '@/lib/supabase/client';
import { callApi, errText, ApiError } from '@/lib/api-client';
import { fmtDate } from '@/lib/dates';
import { fmtTime } from '@/lib/late';
import { DAY_CODES, DAY_CODE_LABEL, fmtDuration, type DayCode, type DayMetrics } from '@/lib/day-calc';
import { REG_TYPE_LABEL, type RegType } from '@/lib/regularisation';

export interface EmpRef { id: string; name: string; emp_code: string }

interface DayRes {
  today: string; timezone: string;
  employee: EmpRef & { department: string | null; doj: string | null };
  current: { in: string; out: string; in_status: string | null; out_missed: boolean; code: string | null; corrected_at: string | null };
  totals_only: boolean; payslip: boolean; self: boolean;
  pending: { id: string; type: string; req_in: string; req_out: string; reason: string; created_at: string }[];
}
interface Preview { code: DayCode; in_status: string | null; out_missed: boolean; metrics: DayMetrics; notes: string[] }

const IN_STATUS: Record<string, string> = { on_time: 'On time', late: 'Late (allowance)', half_day: 'Late · half day' };
const tm = (v: string) => (v ? fmtTime(v) : '—');
const codeLabel = (c: string | null | undefined) => (c ? DAY_CODE_LABEL[c as DayCode] ?? c : 'Not marked');

/** Employee search for the dialog (active and former employees: historical records can be corrected too). */
function EmployeeSearch({ onPick }: { onPick: (e: EmpRef) => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<(EmpRef & { archived_at: string | null })[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    const t = q.trim().replace(/[,()*%\\]/g, '');
    if (!t) { setHits([]); return; }
    const n = ++seq.current;
    const timer = setTimeout(async () => {
      const { data } = await supabaseBrowser().from('employees').select('id, name, emp_code, archived_at')
        .or(`emp_code.ilike.*${t}*,name.ilike.*${t}*`).order('archived_at', { nullsFirst: true }).order('name').limit(8);
      if (n === seq.current) setHits((data ?? []) as (EmpRef & { archived_at: string | null })[]);
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);
  return (
    <label className="wide" style={{ position: 'relative' }}>Employee *
      <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name or employee ID" autoComplete="off" />
      {hits.length > 0 && (
        <div className="suggest" style={{ top: '100%' }}>
          {hits.map(h => (
            <div key={h.id} onMouseDown={() => onPick(h)}><b>{h.name}</b><span className="muted">{h.emp_code}{h.archived_at ? ' · inactive' : ''}</span></div>
          ))}
        </div>
      )}
    </label>
  );
}

/**
 * HR / Admin: correct one employee-day directly (no request needed, any date, before or after the regularisation
 * deadline). Form → review (the server recalculates the day with the office-timing rules) → save. Every save needs a
 * reason and is kept in the permanent history with the original values.
 */
export function EditAttendanceModal({ employee, day, onClose, onSaved }: {
  employee?: EmpRef | null; day?: string; onClose: () => void; onSaved: () => void;
}) {
  const { notify } = useApp();
  const [emp, setEmp] = useState<EmpRef | null>(employee ?? null);
  const [date, setDate] = useState(day ?? '');
  const [data, setData] = useState<DayRes | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [inT, setInT] = useState('');
  const [outT, setOutT] = useState('');
  const [status, setStatus] = useState<DayCode | ''>('');
  const [reason, setReason] = useState('');
  const [closePending, setClosePending] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<'' | 'review' | 'save'>('');
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!emp || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { setData(null); return; }
    const ac = new AbortController();
    setLoading(true); setLoadErr(''); setPreview(null); setErr('');
    callApi<DayRes>(`/api/hr/attendance?employee_id=${emp.id}&day=${date}`, { signal: ac.signal })
      .then(d => { setData(d); setInT(d.current.in); setOutT(d.current.out); setStatus(''); setLoading(false); })
      .catch(e => { if ((e as Error).name !== 'AbortError') { setLoadErr(errText(e)); setLoading(false); } });
    return () => ac.abort();
  }, [emp, date, tick]);

  const body = () => ({ employee_id: emp!.id, day: date, in: inT, out: outT, status, reason: reason.trim(), resolve_pending: closePending });
  const unchanged = !!data && inT === data.current.in && outT === data.current.out && !status;

  async function review(e: React.FormEvent) {
    e.preventDefault();
    if (!data) return;
    if (outT && !inT) { setErr('A check-out needs a check-in time.'); return; }
    if (inT && outT && outT <= inT) { setErr('The check-out time must be after the check-in time.'); return; }
    if (reason.trim().length < 5) { setErr('Give a reason for the correction (at least 5 characters).'); return; }
    if (data.pending.length && !closePending) { setErr('Tick the box to close the pending request, or decide it first on the Regularisation page.'); return; }
    setBusy('review'); setErr('');
    try {
      const r = await callApi<{ preview: Preview }>('/api/hr/attendance', { body: { ...body(), preview: true } });
      setPreview(r.preview);
    } catch (e2) { setErr(errText(e2)); }
    setBusy('');
  }

  async function save() {
    setBusy('save'); setErr('');
    try {
      const r = await callApi<{ code: DayCode; warning: string | null; superseded: number }>('/api/hr/attendance', { body: body() });
      notify(`Attendance corrected: ${emp!.name} · ${fmtDate(date)} is now ${DAY_CODE_LABEL[r.code]}.${r.superseded ? ' The pending request was closed.' : ''}`);
      if (r.warning) notify(r.warning, 'info');
      onSaved();
      onClose();
    } catch (e) {
      setBusy('');
      if (e instanceof ApiError && e.code === 'conflict') { setErr(`${e.message} The latest values have been loaded.`); setPreview(null); setTick(x => x + 1); return; }
      setErr(errText(e));
    }
  }

  const title = emp ? `Edit attendance · ${emp.name}` : 'Edit attendance';
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      {!preview ? (
        <form onSubmit={review}>
          <div className="mgrid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))' }}>
            {!employee && (emp
              ? <label className="wide">Employee<div className="row tight"><b>{emp.name}</b><span className="muted">{emp.emp_code}</span><button type="button" className="btn sm" onClick={() => { setEmp(null); setData(null); }}>Change</button></div></label>
              : <EmployeeSearch onPick={setEmp} />)}
            <label>Date *
              <input type="date" value={date} max={data?.today} onChange={e => setDate(e.target.value)} required disabled={!!day && !!employee} />
            </label>
          </div>

          {loadErr && <div style={{ marginTop: 12 }}><ErrorBox message={loadErr} onRetry={() => setTick(x => x + 1)} /></div>}
          {loading && !data && <div style={{ marginTop: 12 }}><Skeleton rows={3} /></div>}

          {data && (
            <>
              <div className="cmp">
                <div>
                  <small>Recorded now</small>
                  <dl>
                    <dt>Check in</dt><dd>{tm(data.current.in)}{data.current.in_status ? ` · ${IN_STATUS[data.current.in_status] ?? ''}` : ''}</dd>
                    <dt>Check out</dt><dd>{data.current.out_missed && !data.current.out ? 'Missed' : tm(data.current.out)}</dd>
                    <dt>Status</dt><dd>{codeLabel(data.current.code)}</dd>
                  </dl>
                  {data.current.corrected_at && <div className="muted small" style={{ marginTop: 6 }}>Corrected before · see History</div>}
                </div>
                <div className="new">
                  <small>Correct to</small>
                  <div className="mgrid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <label>Check in<input type="time" value={inT} onChange={e => setInT(e.target.value)} /></label>
                    <label>Check out<input type="time" value={outT} onChange={e => setOutT(e.target.value)} disabled={!inT} /></label>
                    <label className="wide">Status
                      <select value={status} onChange={e => setStatus(e.target.value as DayCode | '')}>
                        <option value="">Automatic (from the times and the office timing)</option>
                        {DAY_CODES.map(c => <option key={c} value={c}>{DAY_CODE_LABEL[c]}</option>)}
                      </select>
                    </label>
                  </div>
                  <div className="row tight" style={{ marginTop: 8 }}>
                    {inT && <button type="button" className="btn sm" onClick={() => { setInT(''); setOutT(''); }}>Clear times (no check-in)</button>}
                    {outT && <button type="button" className="btn sm" onClick={() => setOutT('')}>Clear check-out</button>}
                  </div>
                </div>
              </div>

              {data.totals_only && <div className="note bad">This month was entered as totals only, so single days cannot be changed here. Correct it in Attendance.</div>}
              {data.self && <div className="note bad">This is your own attendance. Another HR user must correct it.</div>}
              {data.payslip && <div className="note warn" style={{ marginBottom: 10 }}>A payslip for this month was already generated. It will not change; regenerate it in Payroll if the pay should change.</div>}
              {data.pending.length > 0 && (
                <div className="note warn" style={{ marginBottom: 10 }}>
                  <b>The employee has a pending regularisation request for this day</b>
                  {data.pending.map(p => <div key={p.id} className="small">{REG_TYPE_LABEL[p.type as RegType] ?? p.type}: in {tm(p.req_in)}, out {tm(p.req_out)} — “{p.reason}”</div>)}
                  <label className="chk-row" style={{ marginTop: 8 }}>
                    <input type="checkbox" checked={closePending} onChange={e => setClosePending(e.target.checked)} />
                    <span>Close it as part of this correction (the employee is told why)</span>
                  </label>
                </div>
              )}

              <label className="dlg-field">Reason for the correction *
                <textarea rows={2} value={reason} maxLength={1000} onChange={e => setReason(e.target.value)} placeholder="e.g. Biometric device was down; confirmed with the team leader" />
              </label>
            </>
          )}
          {err && <p className="err small" role="alert">{err}</p>}
          <div className="mfoot">
            <button type="button" className="btn" onClick={onClose} disabled={!!busy}>Cancel</button>
            <button className="btn primary" disabled={!data || !!busy || data.totals_only || data.self || (unchanged && !reason)}>
              {busy === 'review' ? <><Spinner size={14} /> Checking…</> : 'Review correction'}
            </button>
          </div>
        </form>
      ) : (
        <div>
          <p className="muted small" style={{ marginTop: 0 }}>{emp!.name} · {emp!.emp_code} · {fmtDate(date)}. Check the result, then save.</p>
          <div className="cmp">
            <div>
              <small>Original</small>
              <dl>
                <dt>Check in</dt><dd>{tm(data!.current.in)}</dd>
                <dt>Check out</dt><dd>{tm(data!.current.out)}</dd>
                <dt>Status</dt><dd>{codeLabel(data!.current.code)}</dd>
              </dl>
            </div>
            <div className="new">
              <small>Corrected</small>
              <dl>
                <dt>Check in</dt><dd className={inT !== data!.current.in ? 'chg' : ''}>{tm(inT)}{preview.in_status ? ` · ${IN_STATUS[preview.in_status]}` : ''}</dd>
                <dt>Check out</dt><dd className={outT !== data!.current.out ? 'chg' : ''}>{preview.out_missed ? 'Missed' : tm(outT)}</dd>
                <dt>Status</dt><dd className={preview.code !== data!.current.code ? 'chg' : ''}>{DAY_CODE_LABEL[preview.code]}</dd>
                <dt>Hours worked</dt><dd>{fmtDuration(preview.metrics.workMin)}</dd>
                <dt>Late by</dt><dd>{preview.metrics.lateMin ? fmtDuration(preview.metrics.lateMin) : '—'}</dd>
                <dt>Left early by</dt><dd>{preview.metrics.earlyMin ? fmtDuration(preview.metrics.earlyMin) : '—'}</dd>
                <dt>Overtime</dt><dd>{preview.metrics.overtimeMin ? fmtDuration(preview.metrics.overtimeMin) : '—'}</dd>
              </dl>
            </div>
          </div>
          {preview.notes.length > 0 && <div className="note" style={{ marginBottom: 10 }}><ul>{preview.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></div>}
          <div className="small"><b>Reason:</b> {reason}</div>
          {closePending && <div className="small muted">The pending request will be closed.</div>}
          {err && <p className="err small" role="alert">{err}</p>}
          <div className="mfoot">
            <button className="btn" onClick={() => setPreview(null)} disabled={!!busy}>Back</button>
            <button className="btn primary" onClick={save} disabled={!!busy}>{busy === 'save' ? <><Spinner size={14} /> Saving…</> : 'Save correction'}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
