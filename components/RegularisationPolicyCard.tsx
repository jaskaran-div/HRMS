'use client';

import { useEffect, useMemo, useState } from 'react';
import { useApp } from './AppContext';
import { ErrorBox, Skeleton, Spinner } from './ui';
import { useLoad } from '@/lib/use-load';
import { callApi, errText } from '@/lib/api-client';
import { fmtDay } from '@/lib/regularisation';
import { ask } from './Dialog';

interface PolicyState {
  timezone: string; today: string; configured: boolean; cutoff_day: number | null;
  open_cycle: { start: string; end: string; days_left: number; deadline: string } | null;
  scheduled: { cutoff_day: number; from_cycle: { start: string; end: string } } | null;
}

const ord = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** Company & Rules → Attendance Regularisation Policy: the monthly cutoff date (and the time zone it is counted in). */
export function RegularisationPolicyCard() {
  const { notify } = useApp();
  const { data, loading, error, reload } = useLoad(() => callApi<PolicyState>('/api/regularisation/policy'), []);
  const [day, setDay] = useState('');
  const [tz, setTz] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data) { setDay(data.cutoff_day ? String(data.scheduled?.cutoff_day ?? data.cutoff_day) : ''); setTz(data.timezone); } }, [data]);
  const zones = useMemo(() => {
    try { return (Intl as unknown as { supportedValuesOf: (k: string) => string[] }).supportedValuesOf('timeZone'); } catch { return ['Asia/Kolkata', 'UTC']; }
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const n = Number(day);
    if (!Number.isInteger(n) || n < 1 || n > 31) { notify('Pick a day of the month from 1 to 31.', 'err'); return; }
    if (data?.configured && data.cutoff_day !== n && !(await ask.confirm({
      title: 'Change the cutoff date?',
      message: <>The current cycle still closes on <b>{data.open_cycle ? fmtDay(data.open_cycle.end) : '—'}</b>. The {ord(n)} applies from the next cycle. Closed cycles stay closed and requests already submitted keep their cycle.</>,
      confirmText: 'Change it',
    }))) return;
    setBusy(true);
    try {
      await callApi('/api/regularisation/policy', { body: { cutoff_day: n, timezone: tz } });
      notify('Regularisation policy saved');
      reload();
    } catch (err) { notify(errText(err), 'err'); }
    setBusy(false);
  }

  return (
    <form onSubmit={save}>
      <div className="card" style={{ marginTop: 16 }}>
        <h3>Attendance Regularisation Policy</h3>
        <p className="muted small" style={{ marginTop: 0 }}>
          Employees can ask HR to correct their attendance (missing or wrong check-in / check-out) until 11:59 PM on this day each month.
          With the 25th, the cycle runs from the 26th of last month to the 25th of this month. In a month without that day (e.g. the 31st in April) the last day of the month is used.
          This date only applies to regularisation: it does not change the payroll month, leave, salary or attendance reports. HR can still correct any attendance after it.
        </p>
        {error ? <ErrorBox message={error} onRetry={reload} /> : loading && !data ? <Skeleton rows={2} /> : data && (
          <>
            <div className="mgrid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))' }}>
              <label>Monthly Regularisation Cutoff Date *
                <select value={day} onChange={e => setDay(e.target.value)} required>
                  <option value="" disabled>Choose a day</option>
                  {Array.from({ length: 31 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{ord(d)} of every month{d >= 29 ? ' (or the last day)' : ''}</option>)}
                </select>
                <span className="hint">The monthly date until which employees can submit attendance regularisation requests.</span>
              </label>
              <label>Time zone for the deadline
                <select value={tz} onChange={e => setTz(e.target.value)}>
                  {(zones.includes(tz) ? zones : [tz, ...zones]).map(z => <option key={z} value={z}>{z}</option>)}
                </select>
                <span className="hint">The cutoff is 11:59 PM in this time zone, by the server clock (a phone&apos;s clock cannot change it).</span>
              </label>
            </div>
            <div className="note" style={{ marginTop: 14 }}>
              {!data.configured ? <>Not set up yet: employees cannot raise regularisation requests until you choose a date.</> : data.open_cycle && <>
                Current cycle <b>{fmtDay(data.open_cycle.start)} – {fmtDay(data.open_cycle.end)}</b>: closes at {data.open_cycle.deadline}
                {' '}({data.open_cycle.days_left === 0 ? 'today' : `${data.open_cycle.days_left} day${data.open_cycle.days_left === 1 ? '' : 's'} left`}).
                {data.scheduled && <> From the next cycle (<b>{fmtDay(data.scheduled.from_cycle.start)} – {fmtDay(data.scheduled.from_cycle.end)}</b>) the cutoff is the {ord(data.scheduled.cutoff_day)}.</>}
              </>}
            </div>
            <button className="btn primary" style={{ marginTop: 14 }} disabled={busy || !day}>{busy ? <><Spinner size={14} /> Saving…</> : 'Save'}</button>
          </>
        )}
      </div>
    </form>
  );
}
