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
  checkRequest, fmtDay, inferType, REG_STATUS_LABEL, REG_STATUS_TONE, REG_TYPE_LABEL, type RegStatus, type RegType,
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

/** New request / edit a pending one. The employee fixes the time(s); the type is worked out from what changed. */
function RequestForm({ edit, cycle, today, nowMin, onClose, onSaved }: {
  edit: Req | null; cycle: NonNullable<Res['cycle']>; today: string; nowMin: number; onClose: () => void; onSaved: () => void;
}) {
  const { notify } = useApp();
  const [day, setDay] = useState(edit?.day ?? today);
  const [info, setInfo] = useState<DayInfo | null>(null);
  const [infoErr, setInfoErr] = useState('');
  const [inT, setInT] = useState('');
  const [outT, setOutT] = useState('');
  const [reason, setReason] = useState(edit?.reason ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const ac = new AbortController();
    setInfo(null); setInfoErr('');
    callApi<Res>(`/api/regularisation?only=day&day=${day}`, { signal: ac.signal })
      .then(r => {
        setInfo(r.day);
        // start from what is recorded (or what this request already asks for)
        setInT(edit?.req_in || r.day?.in || '');
        setOutT(edit?.req_out || r.day?.out || '');
      })
      .catch(e => { if ((e as Error).name !== 'AbortError') setInfoErr(errText(e)); });
    return () => ac.abort();
  }, [day, edit]);

  const blockedByPending = !!info?.pending_id && info.pending_id !== edit?.id;
  const reqIn = info && inT !== info.in ? inT : '';
  const reqOut = info && outT !== info.out ? outT : '';
  const nothingChanged = !reqIn && !reqOut;
  const type = info ? inferType({ in: info.in, out: info.out }, reqIn, reqOut) : null;
  const check = info && type ? checkRequest({ type, day, in: reqIn, out: reqOut, reason }, { in: info.in, out: info.out }, today, nowMin) : null;
  const problem = !check ? '' : nothingChanged && reason.trim().length < 10 ? 'Change a time above, or explain in the reason what is wrong.' : check.ok ? '' : check.error;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTried(true);
    if (!check || !type) return;
    if (problem || !check.ok) { setErr(problem || (!check.ok ? check.error : '')); return; }
    setBusy(true); setErr('');
    const body = { type, in: check.reqIn ?? '', out: check.reqOut ?? '', reason: check.reason };
    try {
      if (edit) await callApi(`/api/regularisation/${edit.id}`, { method: 'PATCH', body: { action: 'edit', ...body } });
      else await callApi('/api/regularisation', { body: { day, ...body } });
      notify(edit ? 'Request updated.' : 'Sent to HR. You will be notified when they decide.');
      onSaved();
      onClose();
    } catch (e2) { setErr(errText(e2)); setBusy(false); }
  }

  return (
    <Modal title={edit ? `Edit request · ${fmtDate(edit.day)}` : 'Fix my attendance'} onClose={() => !busy && onClose()}>
      <form onSubmit={submit}>
        <label className="dlg-field" style={{ marginTop: 0 }}>1. Which day?
          <input type="date" value={day} min={cycle.start} max={today} onChange={e => setDay(e.target.value)} required disabled={!!edit} />
        </label>
        {infoErr && <div style={{ marginTop: 10 }}><ErrorBox message={infoErr} /></div>}
        {!info && !infoErr && <div style={{ marginTop: 10 }}><Skeleton rows={2} /></div>}
        {info && !info.allowed && <div className="note bad" role="alert" style={{ marginTop: 12 }}>{info.reason}</div>}
        {info && info.allowed && blockedByPending && <div className="note warn" style={{ marginTop: 12 }}>You already asked HR to fix this day. Edit that request from the list instead.</div>}
        {info && info.allowed && !blockedByPending && (
          <>
            <div className="muted small" style={{ marginTop: 12 }}>
              Recorded that day: in <b>{tm(info.in)}</b> · out <b>{info.out_missed && !info.out ? 'missed' : tm(info.out)}</b> · {code(info.code)}
            </div>
            <div className="dlg-field">2. What should it be?</div>
            <div className="mgrid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 6 }}>
              <label>Check in<input type="time" value={inT} onChange={e => setInT(e.target.value)} /></label>
              <label>Check out<input type="time" value={outT} onChange={e => setOutT(e.target.value)} /></label>
            </div>
            <label className="dlg-field">3. Why?
              <textarea rows={3} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. The biometric device was not working when I arrived" />
            </label>
            {tried && problem && <p className="small" style={{ color: 'var(--warn)', marginBottom: 0 }}>{problem}</p>}
          </>
        )}
        {err && <p className="err small" role="alert">{err}</p>}
        <div className="mfoot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" disabled={busy || !info?.allowed || blockedByPending}>
            {busy ? <><Spinner size={14} /> {edit ? 'Saving…' : 'Sending…'}</> : edit ? 'Save changes' : 'Send to HR'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** What was asked, in plain words. */
function asked(r: Req): string[] {
  const done = r.status === 'approved';
  const newIn = done ? r.final_in : r.req_in, newOut = done ? r.final_out : r.req_out;
  const lines: string[] = [];
  if (newIn && newIn !== r.orig_in) lines.push(`Check-in ${r.orig_in ? tm(r.orig_in) : 'missing'} → ${tm(newIn)}`);
  if (newOut && newOut !== r.orig_out) lines.push(`Check-out ${r.orig_out ? tm(r.orig_out) : 'missing'} → ${tm(newOut)}`);
  return lines.length ? lines : [REG_TYPE_LABEL[r.type]];
}

/** The employee's attendance regularisation: how long they have, a button to ask, and their requests. */
export function RegularisationCenter() {
  const { notify } = useApp();
  const [page, setPage] = useState(1);
  const [form, setForm] = useState<{ edit: Req | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { data, loading, error, reload } = useLoad(() => callApi<Res>(`/api/regularisation?page=${page}`), [page]);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  async function withdraw(r: Req) {
    if (!(await ask.confirm({ title: 'Cancel this request?', message: `HR will not act on your request for ${fmtDate(r.day)}.`, confirmText: 'Cancel request', cancelText: 'Keep it', danger: true }))) return;
    setBusy(r.id);
    try {
      await callApi(`/api/regularisation/${r.id}`, { method: 'PATCH', body: { action: 'withdraw' } });
      notify('Request cancelled');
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
        <div className="card"><Empty icon="calendar" title="Not available yet">HR has not turned this on yet. Ask HR directly to fix your attendance.</Empty></div>
      ) : c && (
        <div className={`cycle-banner ${c.days_left <= 2 ? 'urgent' : ''}`}>
          <div className="days"><b>{c.days_left}</b><small>{c.days_left === 1 ? 'day left' : 'days left'}</small></div>
          <div style={{ flex: 1, minWidth: 200 }}>
            <h4>Missed a check-in or check-out?</h4>
            <div className="small muted">Ask HR to fix any day from {fmtDay(c.start)} until <b>{c.deadline}</b>{c.days_left === 0 ? ' (today is the last day)' : ''}.</div>
          </div>
          <button className="btn primary" onClick={() => setForm({ edit: null })}><Icon name="plus" size={15} /> Fix my attendance</button>
        </div>
      )}

      <div className="card">
        <div className="card-h"><h3>My requests</h3></div>
        {!data.requests.length ? (
          <Empty icon="history" title="No requests yet">{data.configured ? 'Requests you send to HR show up here with their answer.' : null}</Empty>
        ) : (
          <>
            <div className="tbl-wrap" style={{ opacity: loading ? 0.6 : 1, transition: 'opacity .15s' }}>
              <table>
                <thead><tr><th>Day</th><th>Asked for</th><th>Answer</th><th /></tr></thead>
                <tbody>
                  {data.requests.map(r => (
                    <tr key={r.id}>
                      <td style={{ whiteSpace: 'nowrap' }}><b>{fmtDate(r.day)}</b></td>
                      <td>{asked(r).map(l => <div key={l}>{l}</div>)}{r.modified && <span className="pill blue">HR changed the times</span>}</td>
                      <td style={{ whiteSpace: 'normal', minWidth: 160 }}>
                        <span className={`pill ${REG_STATUS_TONE[r.status]}`}>{r.status === 'pending' ? 'Waiting for HR' : r.status === 'withdrawn' ? 'Cancelled' : REG_STATUS_LABEL[r.status]}</span>
                        {r.hr_remarks && <div className="small" style={{ marginTop: 4 }}>{r.hr_remarks}</div>}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {r.editable && (
                          <div className="row tight" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                            <button className="btn sm" onClick={() => setForm({ edit: r })} disabled={busy === r.id}>Edit</button>
                            <button className="btn sm danger" onClick={() => withdraw(r)} disabled={busy === r.id}>{busy === r.id ? <Spinner size={12} /> : 'Cancel'}</button>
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
