'use client';

import { useEffect, useState } from 'react';
import { useApp } from '../AppContext';
import { Modal } from '../Modal';
import { ask } from '../Dialog';
import { Icon } from '../Icon';
import { Empty, ErrorBox, Skeleton, Spinner } from '../ui';
import { useLoad } from '@/lib/use-load';
import { callApi, errText } from '@/lib/api-client';
import { fmtDate } from '@/lib/dates';
import { fmtTime } from '@/lib/late';
import { DAY_CODE_LABEL, type DayCode } from '@/lib/day-calc';
import {
  checkRequest, fmtDay, REG_STATUS_LABEL, REG_STATUS_TONE, REG_TYPE_LABEL, REG_TYPES, type RegStatus, type RegType,
} from '@/lib/regularisation';

interface Req {
  id: string; day: string; type: RegType; status: RegStatus; reason: string; cycle_start: string; cycle_end: string;
  orig_in: string; orig_out: string; orig_code: string | null; req_in: string; req_out: string;
  final_in: string; final_out: string; final_code: string | null; modified: boolean;
  hr_remarks: string | null; decided_by_name: string | null; decided_at: string | null; created_at: string; editable: boolean;
}
interface DayInfo { date: string; in: string; out: string; code: string | null; out_missed: boolean; allowed: boolean; reason: string | null; pending_id: string | null; cycle: { start: string; end: string } | null }
interface Res {
  today: string; timezone: string; now_min: number; configured: boolean;
  cycle: { start: string; end: string; days_left: number; deadline: string } | null;
  requests: Req[]; total: number; page: number; page_size: number; day: DayInfo | null;
}

const tm = (v: string | null | undefined) => (v ? fmtTime(v) : '—');
const code = (c: string | null | undefined) => (c ? DAY_CODE_LABEL[c as DayCode] ?? c : 'Not marked');

/** New request / edit a pending one. Same rules as the server (which checks them again, with its own clock). */
function RequestForm({ edit, cycle, today, nowMin, onClose, onSaved }: {
  edit: Req | null; cycle: NonNullable<Res['cycle']>; today: string; nowMin: number; onClose: () => void; onSaved: () => void;
}) {
  const { notify } = useApp();
  const [day, setDay] = useState(edit?.day ?? today);
  const [info, setInfo] = useState<DayInfo | null>(null);
  const [infoErr, setInfoErr] = useState('');
  const [type, setType] = useState<RegType | ''>(edit?.type ?? '');
  const [inT, setInT] = useState(edit?.req_in ?? '');
  const [outT, setOutT] = useState(edit?.req_out ?? '');
  const [reason, setReason] = useState(edit?.reason ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const ac = new AbortController();
    setInfo(null); setInfoErr('');
    callApi<Res>(`/api/regularisation?only=day&day=${day}`, { signal: ac.signal })
      .then(r => {
        setInfo(r.day);
        // suggest the likely type from what is recorded
        if (!edit && r.day) setType(!r.day.in ? 'missing_day' : !r.day.out ? 'missing_out' : 'wrong_in');
      })
      .catch(e => { if ((e as Error).name !== 'AbortError') setInfoErr(errText(e)); });
    return () => ac.abort();
  }, [day, edit]);

  const t = REG_TYPES.find(x => x.value === type);
  const blockedByPending = !!info?.pending_id && info.pending_id !== edit?.id;
  const check = info && type ? checkRequest({ type, day, in: t?.in === 'no' ? '' : inT, out: t?.out === 'no' ? '' : outT, reason }, { in: info.in, out: info.out }, today, nowMin) : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!check) return;
    if (!check.ok) { setErr(check.error); return; }
    setBusy(true); setErr('');
    const body = { type, in: check.reqIn ?? '', out: check.reqOut ?? '', reason: check.reason };
    try {
      if (edit) await callApi(`/api/regularisation/${edit.id}`, { method: 'PATCH', body: { action: 'edit', ...body } });
      else await callApi('/api/regularisation', { body: { day, ...body } });
      notify(edit ? 'Request updated. HR has been notified.' : 'Request submitted. You will be notified when HR decides.');
      onSaved();
      onClose();
    } catch (e2) { setErr(errText(e2)); setBusy(false); }
  }

  return (
    <Modal title={edit ? `Edit request · ${fmtDate(edit.day)}` : 'New regularisation request'} onClose={() => !busy && onClose()}>
      <form onSubmit={submit}>
        <div className="mgrid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))' }}>
          <label>Attendance date *
            <input type="date" value={day} min={cycle.start} max={today} onChange={e => setDay(e.target.value)} required disabled={!!edit} />
            <span className="hint">Dates from {fmtDay(cycle.start)} to today.</span>
          </label>
        </div>
        {infoErr && <div style={{ marginTop: 10 }}><ErrorBox message={infoErr} /></div>}
        {!info && !infoErr && <div style={{ marginTop: 10 }}><Skeleton rows={2} /></div>}
        {info && (
          <>
            <div className="cmp">
              <div>
                <small>Recorded</small>
                <dl>
                  <dt>Check in</dt><dd>{tm(info.in)}</dd>
                  <dt>Check out</dt><dd>{info.out_missed && !info.out ? 'Missed' : tm(info.out)}</dd>
                  <dt>Status</dt><dd>{code(info.code)}</dd>
                </dl>
              </div>
              {info.allowed && !blockedByPending && t && (
                <div className="new">
                  <small>Correct to</small>
                  <div className="mgrid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <label>Check in{t.in === 'required' ? ' *' : ''}<input type="time" value={t.in === 'no' ? '' : inT} disabled={t.in === 'no'} onChange={e => setInT(e.target.value)} /></label>
                    <label>Check out{t.out === 'required' ? ' *' : ''}<input type="time" value={t.out === 'no' ? '' : outT} disabled={t.out === 'no'} onChange={e => setOutT(e.target.value)} /></label>
                  </div>
                </div>
              )}
            </div>
            {!info.allowed && <div className="note bad" role="alert">{info.reason}</div>}
            {info.allowed && blockedByPending && <div className="note warn">You already have a pending request for this date. Edit that one from your history instead.</div>}
            {info.allowed && !blockedByPending && (
              <>
                <div className="small" style={{ fontWeight: 500, color: 'var(--ink-2)', margin: '6px 0' }}>What needs correcting? *</div>
                <div className="mgrid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 8 }}>
                  {REG_TYPES.map(x => (
                    <label key={x.value} className="chk-row" style={{ border: `1px solid ${type === x.value ? 'var(--brand)' : 'var(--line-2)'}`, background: type === x.value ? 'var(--soft-2)' : '#fff', borderRadius: 10, padding: '8px 10px' }}>
                      <input type="radio" name="regtype" checked={type === x.value} onChange={() => setType(x.value)} />
                      <span><b style={{ fontWeight: 600 }}>{x.label}</b><span className="hint">{x.hint}</span></span>
                    </label>
                  ))}
                </div>
                <label className="dlg-field">Reason *
                  <textarea rows={3} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. The biometric device was not working when I arrived" />
                </label>
                {check && !check.ok && (reason.trim().length >= 5 || inT || outT) && <p className="small" style={{ color: 'var(--warn)', marginBottom: 0 }}>{check.error}</p>}
              </>
            )}
          </>
        )}
        {err && <p className="err small" role="alert">{err}</p>}
        <div className="mfoot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" disabled={busy || !info?.allowed || blockedByPending || !check?.ok}>
            {busy ? <><Spinner size={14} /> {edit ? 'Saving…' : 'Submitting…'}</> : edit ? 'Save changes' : 'Submit request'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** The employee's attendance regularisation: the open cycle and deadline, new requests, and their history. */
export function RegularisationCenter() {
  const { notify } = useApp();
  const [status, setStatus] = useState<RegStatus | ''>('');
  const [page, setPage] = useState(1);
  const [form, setForm] = useState<{ edit: Req | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { data, loading, error, reload } = useLoad(
    () => callApi<Res>(`/api/regularisation?page=${page}${status ? `&status=${status}` : ''}`),
    [page, status],
  );
  useEffect(() => setPage(1), [status]);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  async function withdraw(r: Req) {
    if (!(await ask.confirm({ title: 'Withdraw this request?', message: `Your request for ${fmtDate(r.day)} is withdrawn and HR will not act on it.`, confirmText: 'Withdraw', cancelText: 'Keep it', danger: true }))) return;
    setBusy(r.id);
    try {
      await callApi(`/api/regularisation/${r.id}`, { method: 'PATCH', body: { action: 'withdraw' } });
      notify('Request withdrawn');
      reload();
    } catch (e) { notify(errText(e), 'err'); }
    setBusy(null);
  }

  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return <Skeleton rows={6} cards={1} />;
  const c = data.cycle;

  return (
    <div className="page-in">
      {!data.configured ? (
        <div className="card"><Empty icon="calendar" title="Regularisation is not set up yet">HR has not set the monthly cutoff date. Until then, ask HR directly to correct your attendance.</Empty></div>
      ) : c && (
        <div className={`cycle-banner ${c.days_left <= 2 ? 'urgent' : ''}`}>
          <div className="days"><b>{c.days_left}</b><small>{c.days_left === 1 ? 'day left' : 'days left'}</small></div>
          <div style={{ flex: 1, minWidth: 200 }}>
            <h4>Current cycle: {fmtDay(c.start)} – {fmtDay(c.end)}</h4>
            <div className="small muted">Submit, edit or withdraw requests for these dates until <b>{c.deadline}</b>{c.days_left === 0 ? ' (today)' : ''}. After that the cycle closes and only HR can correct it.</div>
          </div>
          <button className="btn primary" onClick={() => setForm({ edit: null })}><Icon name="plus" size={15} /> New request</button>
        </div>
      )}

      <div className="card">
        <div className="card-h">
          <h3>My requests</h3><span className="sp" />
          <div className="seg" role="tablist" aria-label="Status">
            {(['', 'pending', 'approved', 'rejected', 'withdrawn'] as const).map(s => (
              <button key={s || 'all'} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>{s ? REG_STATUS_LABEL[s] : 'All'}</button>
            ))}
          </div>
        </div>
        {!data.requests.length ? (
          <Empty icon="history" title={status ? `No ${REG_STATUS_LABEL[status].toLowerCase()} requests` : 'No requests yet'}>
            {data.configured ? 'Missed a check-in or check-out? Raise a request and HR will review it.' : null}
          </Empty>
        ) : (
          <>
            <div className="tbl-wrap" style={{ opacity: loading ? 0.6 : 1, transition: 'opacity .15s' }}>
              <table>
                <thead><tr><th>Date</th><th>Type</th><th>Recorded</th><th>Requested</th><th>Status</th><th>HR remarks</th><th /></tr></thead>
                <tbody>
                  {data.requests.map(r => (
                    <tr key={r.id}>
                      <td><b>{fmtDate(r.day)}</b></td>
                      <td>{REG_TYPE_LABEL[r.type]}</td>
                      <td>{tm(r.orig_in)} – {tm(r.orig_out)}</td>
                      <td>{r.status === 'approved'
                        ? <>{tm(r.final_in)} – {tm(r.final_out)}{r.modified && <span className="pill blue" style={{ marginLeft: 6 }}>Changed by HR</span>}</>
                        : <>{r.req_in ? tm(r.req_in) : tm(r.orig_in)} – {r.req_out ? tm(r.req_out) : tm(r.orig_out)}</>}</td>
                      <td><span className={`pill ${REG_STATUS_TONE[r.status]}`}>{REG_STATUS_LABEL[r.status]}</span>
                        {r.status === 'pending' && !r.editable && <div className="muted small">Cycle closed · HR still reviews it</div>}</td>
                      <td style={{ whiteSpace: 'normal', minWidth: 160 }}>{r.hr_remarks ?? <span className="muted">—</span>}</td>
                      <td style={{ textAlign: 'right' }}>
                        {r.editable && (
                          <div className="row tight" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                            <button className="btn sm" onClick={() => setForm({ edit: r })} disabled={busy === r.id}>Edit</button>
                            <button className="btn sm danger" onClick={() => withdraw(r)} disabled={busy === r.id}>{busy === r.id ? <Spinner size={12} /> : 'Withdraw'}</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pages > 1 && (
              <div className="pager">
                <button className="btn sm" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}><Icon name="chevronLeft" size={14} /> Newer</button>
                <span>Page {page} of {pages}</span>
                <button className="btn sm" disabled={page >= pages || loading} onClick={() => setPage(p => p + 1)}>Older <Icon name="chevronRight" size={14} /></button>
              </div>
            )}
          </>
        )}
      </div>

      {form && c && <RequestForm edit={form.edit} cycle={c} today={data.today} nowMin={data.now_min} onClose={() => setForm(null)} onSaved={reload} />}
    </div>
  );
}
