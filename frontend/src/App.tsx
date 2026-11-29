import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Connection, HassEntities } from 'home-assistant-js-websocket';
import { call, connect } from './ha';
import { PHASES, PORTER, type FermStage, type Kind, type Reading, type Step } from './plan';
import {
  activeTimer,
  alerts,
  clock,
  compareToPlan,
  currentIndex,
  dueAt,
  emptyBrew,
  fermentSchedule,
  mmss,
  readingNumber,
  when,
  type BrewData,
} from './engine';

const plan = PORTER;
const SCHEDULE = fermentSchedule(plan);
/** ?test opens straight into test mode without signing in to Home Assistant. */
const TEST_ONLY = new URLSearchParams(window.location.search).has('test');

const KIND_NAME: Record<Kind, string> = { add: 'Addition', task: 'Task', read: 'Reading', wait: 'Waiting' };

/** Fermentation as BrewFlow's brewflow.state reports it (or test mode fakes it). */
interface FermState {
  active: boolean;
  /** Index into plan.ferment. */
  stage: number;
  paused: boolean;
  enteredAt?: string;
}

interface Config {
  climate_entity?: string;
  notify_target?: string;
  brewzilla_temp_entity?: string;
  brewzilla_target_entity?: string;
  brewfather_configured?: boolean;
}

interface LogLine {
  at: string;
  text: string;
}

type ServiceCall = (domain: string, service: string, data?: object, returnResponse?: boolean) => Promise<unknown>;

export default function App() {
  // ── Connection ─────────────────────────────────────────────
  const [conn, setConn] = useState<Connection | null>(null);
  const [entities, setEntities] = useState<HassEntities>({});
  const [connError, setConnError] = useState<string | null>(null);

  useEffect(() => {
    if (TEST_ONLY) return;
    let cancelled = false;
    connect((e) => !cancelled && setEntities(e))
      .then((c) => !cancelled && setConn(c))
      .catch((err) => !cancelled && setConnError(String(err?.message ?? err)));
    return () => {
      cancelled = true;
    };
  }, []);

  // ── Test mode ──────────────────────────────────────────────
  const [test, setTest] = useState(TEST_ONLY);
  const [testBrew, setTestBrew] = useState<BrewData>(() => emptyBrew(plan));
  const [testOffset, setTestOffset] = useState(0);
  const offsetRef = useRef(0);
  offsetRef.current = testOffset;
  const testNow = () => new Date(Date.now() + offsetRef.current);
  const [testFerm, setTestFerm] = useState<FermState>({ active: false, stage: 0, paused: false });
  const [log, setLog] = useState<LogLine[]>([]);

  // ── Clock ──────────────────────────────────────────────────
  const [tick, setTick] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const now = new Date(tick + (test ? testOffset : 0));

  // ── Brew state (real mode: kept in HA as brewflow.brewday) ──
  const brewEntity = entities['brewflow.brewday'];
  const [realBrew, setRealBrew] = useState<BrewData>(() => emptyBrew(plan));
  const savedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!brewEntity) return;
    const at = (brewEntity.attributes.saved_at as string | null) ?? null;
    if (at === savedAt.current) return;
    savedAt.current = at;
    const data = brewEntity.attributes.data as Partial<BrewData> | undefined;
    if (data && data.planId === plan.id) {
      setRealBrew({ ...emptyBrew(plan), ...data } as BrewData);
    }
  }, [brewEntity]);

  const brew = test ? testBrew : realBrew;
  const setBrew = test ? setTestBrew : setRealBrew;

  // ── Fermentation state ─────────────────────────────────────
  const flowState = entities['brewflow.state'];
  const realFerm: FermState = useMemo(() => {
    const a = flowState?.attributes ?? {};
    const ours = a.schedule_id === SCHEDULE.id && flowState?.state === 'active';
    return {
      active: !!ours,
      stage: ours ? Math.max(0, Number(a.step ?? 1) - 1) : 0,
      paused: !!a.paused,
      enteredAt: a.step_entered_at as string | undefined,
    };
  }, [flowState]);
  const ferm = test ? testFerm : realFerm;
  const flowConfig = (flowState?.attributes?.config ?? {}) as Config;

  // ── Toasts ─────────────────────────────────────────────────
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const say = useCallback((text: string, bad = false) => {
    setToast({ text, bad });
    window.setTimeout(() => setToast(null), bad ? 8000 : 4000);
  }, []);

  // ── Service calls: real, or logged in test mode ────────────
  const fakeCall: ServiceCall = useCallback(async (domain, service, data) => {
    let text = `${domain}.${service}${data ? ' ' + JSON.stringify(data).slice(0, 160) : ''}`;
    if (service === 'brewday_save') {
      const list = ((data as { alerts?: { at: string; message: string }[] })?.alerts ?? []);
      if (!list.length) return undefined;
      text = `Phone alerts scheduled: ${list.map((a) => `${clock(new Date(a.at))} ${a.message}`).join(' · ')}`;
    }
    setLog((l) => [{ at: clock(testNow()), text }, ...l].slice(0, 40));
    if (domain === 'brewflow' && service === 'launch') setTestFerm({ active: true, stage: 0, paused: false, enteredAt: testNow().toISOString() });
    if (domain === 'brewflow' && service === 'advance')
      setTestFerm((f) => ({ ...f, stage: Math.min(plan.ferment.length - 1, f.stage + 1), enteredAt: testNow().toISOString(), paused: false }));
    if (domain === 'brewflow' && service === 'pause') setTestFerm((f) => ({ ...f, paused: true }));
    if (domain === 'brewflow' && service === 'resume') setTestFerm((f) => ({ ...f, paused: false }));
    if (domain === 'brewflow' && service === 'brewfather_batches')
      return { batches: [{ id: 'test-batch', name: 'Pre-Prohibition Porter (test)', batch_no: 0, status: 'Planning', recipe: plan.name }] };
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const realCall: ServiceCall = useCallback(
    async (domain, service, data, returnResponse = false) => {
      if (!conn) throw new Error('Not connected to Home Assistant');
      return call(conn, domain, service, data, returnResponse);
    },
    [conn],
  );
  const svc = test ? fakeCall : realCall;

  const save = useCallback(
    async (next: BrewData) => {
      setBrew(next);
      try {
        await svc('brewflow', 'brewday_save', { data: next, alerts: alerts(plan, next, test ? testNow() : new Date()) });
      } catch (err) {
        say(`Couldn’t save to Home Assistant: ${(err as Error).message}`, true);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setBrew, svc, test, say],
  );

  const sendToBrewfather = useCallback(
    async (fields: Record<string, number | string>, next: BrewData, key: string) => {
      if (!next.batchId) return next;
      try {
        await svc('brewflow', 'brewfather_update', { batch_id: next.batchId, fields }, true);
        return { ...next, sent: { ...next.sent, [key]: true } };
      } catch (err) {
        say(`Brewfather didn’t take it: ${(err as Error).message}`, true);
        return next;
      }
    },
    [svc, say],
  );

  // ── Derived ────────────────────────────────────────────────
  const idx = currentIndex(plan, brew);
  const step: Step | undefined = plan.steps[idx];
  const sealed = !!brew.done.seal;
  const brewDone = idx >= plan.steps.length;
  const timer = activeTimer(plan, brew, now);
  const stage: FermStage | undefined = ferm.active ? plan.ferment[ferm.stage] : undefined;

  // ── Actions ────────────────────────────────────────────────
  const [entry, setEntry] = useState('');
  useEffect(() => setEntry(''), [idx, ferm.stage]);

  const markDone = async (s: Step, value?: string) => {
    let next: BrewData = {
      ...brew,
      done: { ...brew.done, [s.id]: { at: now.toISOString(), ...(value ? { value } : {}) } },
    };
    setBrew(next);
    if (s.reading?.field && value) {
      const n = readingNumber(value);
      if (n !== null) next = await sendToBrewfather({ [s.reading.field]: n }, next, s.id);
    }
    if (s.action === 'seal') {
      try {
        await svc('brewflow', 'save_schedule', { schedule: SCHEDULE });
        await svc('brewflow', 'launch', { schedule_id: SCHEDULE.id });
        say('Fermentation plan started: the Inkbird is going to 12°.');
      } catch (err) {
        say(`Couldn’t start the fermentation plan: ${(err as Error).message}`, true);
      }
      next = await sendToBrewfather({ status: 'Fermenting' }, next, 'status');
    }
    if (s.action === 'pitch' && ferm.active && ferm.stage === 0) {
      await svc('brewflow', 'advance', { advance_method: 'manual' }).catch((err) => say(String(err.message), true));
    }
    await save(next);

    // Test mode: jump the clock to just before the next timed step.
    if (test) {
      const after = plan.steps[currentIndex(plan, next)];
      const due = after ? dueAt(after, next) : null;
      if (due && due > now) setTestOffset((o) => o + (due.getTime() - now.getTime()) - 5000);
    }
  };

  const undo = async () => {
    const last = Object.entries(brew.done).sort((a, b) => b[1].at.localeCompare(a[1].at))[0];
    if (!last) return;
    const done = { ...brew.done };
    delete done[last[0]];
    await save({ ...brew, done });
    say('Undone. Anything it started (the Inkbird, Brewfather) is left as it is.');
  };

  const snooze = async (s: Step) => save({ ...brew, snooze: { ...brew.snooze, [s.id]: (brew.snooze[s.id] ?? 0) + 2 } });

  const fermMove = async () => {
    await svc('brewflow', 'advance', { advance_method: 'manual' }).catch((err) => say(String(err.message), true));
  };
  const fermPause = async () => {
    await svc('brewflow', ferm.paused ? 'resume' : 'pause').catch((err) => say(String(err.message), true));
  };
  const fermReading = async (value: string) => {
    if (!stage?.reading) return;
    let next: BrewData = { ...brew, fermReadings: { ...brew.fermReadings, [String(ferm.stage)]: value } };
    const n = readingNumber(value);
    if (stage.reading.field && n !== null) next = await sendToBrewfather({ [stage.reading.field]: n }, next, `ferm${ferm.stage}`);
    await save(next);
    setEntry('');
    say('Reading saved.');
  };

  // ── Test controls ──────────────────────────────────────────
  const testNext = async () => {
    if (step) {
      const value = step.reading ? step.reading.plan ?? '1.040' : undefined;
      await markDone(step, value);
    } else if (ferm.active) {
      if (stage?.auto && stage.hours) {
        offsetRef.current += stage.hours * 3_600_000;
        setTestOffset(offsetRef.current);
      }
      await fermMove();
    }
  };
  const testReset = () => {
    setTestBrew(emptyBrew(plan));
    setTestOffset(0);
    setTestFerm({ active: false, stage: 0, paused: false });
    setLog([]);
  };

  // ── Brewfather batch ───────────────────────────────────────
  const [batches, setBatches] = useState<{ id: string; name: string; status: string; batch_no?: number }[] | null>(null);
  const loadBatches = async () => {
    try {
      const r = (await svc('brewflow', 'brewfather_batches', {}, true)) as { batches: typeof batches } | undefined;
      setBatches(r?.batches ?? []);
    } catch (err) {
      say((err as Error).message, true);
    }
  };
  const pickBatch = async (b: { id: string; name: string }) => {
    setBatches(null);
    await save({ ...brew, batchId: b.id, batchName: b.name });
  };

  // ── Settings ───────────────────────────────────────────────
  const [showSettings, setShowSettings] = useState(false);

  // ── Inkbird ────────────────────────────────────────────────
  const climate = flowConfig.climate_entity ? entities[flowConfig.climate_entity] : undefined;
  const inkTarget = test ? (stage ? stage.temp : null) : (climate?.attributes.temperature as number | undefined) ?? null;
  const inkProbe = test ? (stage ? stage.temp + 0.1 : null) : (climate?.attributes.current_temperature as number | undefined) ?? null;

  // ── BrewZilla (any HA sensor, e.g. from a RAPT integration) ─
  const bzEntity = flowConfig.brewzilla_temp_entity ? entities[flowConfig.brewzilla_temp_entity] : undefined;
  const bzTargetEntity = flowConfig.brewzilla_target_entity ? entities[flowConfig.brewzilla_target_entity] : undefined;
  const num = (v: unknown) => {
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    return Number.isFinite(n) ? n : null;
  };
  const bzTemp = test ? step?.simTemp ?? null : num(bzEntity?.state);
  const bzTarget = test
    ? step && ['strike', 'spargewater', 'doughin'].includes(step.id) ? 70.2 : null
    : num(bzTargetEntity?.state);
  const bzAgeSec = !test && bzEntity ? Math.max(0, Math.round((now.getTime() - new Date(bzEntity.last_updated).getTime()) / 1000)) : null;
  const bzShown = bzTemp !== null && !!step && step.phase !== 'prep' && step.phase !== 'pitch';
  const reachTemp = step?.reach ? (step.reach.temp === 'target' ? bzTarget : step.reach.temp) : null;
  const reached = !!step?.reach && bzTemp !== null && reachTemp !== null && bzTemp >= reachTemp - 0.3;

  // ── What the Now panel shows ───────────────────────────────
  const nowKind: Kind = step ? step.kind : stage?.reading ? 'read' : stage?.auto ? 'wait' : 'task';
  const due = step ? dueAt(step, brew) : null;
  const dueIn = due ? Math.round((due.getTime() - now.getTime()) / 1000) : null;

  let stageLabel = 'Brewing today · get ready first';
  if (idx > 5) stageLabel = 'Brew day';
  if (sealed && !brewDone) stageLabel = 'Waiting to pitch';
  if (brewDone) stageLabel = stage ? `Fermenting · ${stage.name}` : 'Brew done';

  const stageEnds = stage?.auto && stage.hours && ferm.enteredAt
    ? new Date(new Date(ferm.enteredAt).getTime() + stage.hours * 3_600_000)
    : null;

  const upNext = useMemo(() => {
    const out: { time: string; title: string; kind: string; tone: Kind | 'auto' }[] = [];
    for (let j = idx + 1; j < plan.steps.length && out.length < 3; j++) {
      const s = plan.steps[j];
      const d = dueAt(s, brew);
      out.push({ time: d ? clock(d) : s.phase === 'pitch' ? 'Mon am' : 'Then', title: s.hero + (s.title ? ' · ' + s.title : ''), kind: KIND_NAME[s.kind], tone: s.kind });
    }
    const from = ferm.active ? ferm.stage + 1 : 0;
    for (let q = from; q < plan.ferment.length && out.length < 3; q++) {
      const f = plan.ferment[q];
      out.push({ time: f.display, title: `${f.name} · ${f.when}`, kind: f.auto ? 'Auto' : 'You decide', tone: f.auto ? 'auto' : 'add' });
    }
    return out;
  }, [idx, brew, ferm.active, ferm.stage]);

  const [open, setOpen] = useState<Record<string, boolean>>({});
  const curPhase = step?.phase;

  const readingRows = [
    ...plan.steps.filter((s) => s.reading).map((s) => ({ key: s.id, r: s.reading as Reading, value: brew.done[s.id]?.value, isNow: step?.id === s.id })),
    ...plan.ferment
      .map((f, i) => ({ f, i }))
      .filter(({ f }) => f.reading)
      .map(({ f, i }) => ({ key: `ferm${i}`, r: f.reading as Reading, value: brew.fermReadings[String(i)], isNow: ferm.active && ferm.stage === i })),
  ];
  const sent = brew.sent ?? {};

  const life = [
    { name: 'Get ready', when: 'Sun morning', flex: 0.8 },
    { name: 'Brew day', when: 'Sun 29 Nov', flex: 1 },
    { name: 'Overnight', when: 'Chill to 12°', flex: 0.7 },
    { name: 'Ferment', when: '12° → 17°', flex: 2.2 },
    { name: 'Crash and lager', when: '1° · about 23 days', flex: 3 },
    { name: 'Bottle', when: 'Early January', flex: 0.7 },
  ];
  let lifeAt = idx <= 5 ? 0 : 1;
  if (ferm.active) lifeAt = ferm.stage === 0 ? 2 : ferm.stage <= 3 ? 3 : ferm.stage <= 6 ? 4 : 5;

  // ── Render ─────────────────────────────────────────────────
  if (connError && !test) {
    return (
      <div className="center">
        <h1>Can’t reach Home Assistant</h1>
        <p>{connError}</p>
        <button className="btn dark" onClick={() => setTest(true)}>Open in test mode</button>
      </div>
    );
  }

  return (
    <div className={`app ${test ? 'is-test' : ''}`}>
      {test && (
        <div className="testbar" role="region" aria-label="Test mode">
          <b>Test mode</b>
          <span>Nothing goes to Home Assistant, Brewfather, the Inkbird or your phone.</span>
          <span className="mono">{now.toLocaleString('en-IE', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin' })}</span>
          <div className="testbar__btns">
            <button className="btn dark" onClick={testNext}>Next step</button>
            <button className="btn" onClick={() => setTestOffset((o) => o + 5 * 60_000)}>+5 min</button>
            <button className="btn" onClick={() => setTestOffset((o) => o + 3_600_000)}>+1 hour</button>
            <button className="btn" onClick={testReset}>Reset</button>
            {!TEST_ONLY && <button className="btn" onClick={() => setTest(false)}>Leave test mode</button>}
          </div>
        </div>
      )}

      <main className="main">
        <header className="head">
          <div className="head__title">
            <span className="cap" style={{ color: brewDone ? 'var(--wait)' : 'var(--act)' }}>{stageLabel}</span>
            <h1>{plan.name}</h1>
            <span className="muted">
              {plan.meta}
              {brew.batchName ? <> · Brewfather: <b>{brew.batchName}</b></> : null}
            </span>
          </div>
          <div className="head__tools">
            {!conn && !test && <span className="muted">Connecting…</span>}
            {!brew.batchId && (
              <button className="btn" onClick={loadBatches}>Link Brewfather batch</button>
            )}
            {!test && <button className="btn" onClick={() => setTest(true)}>Test mode</button>}
            <button className="btn" onClick={() => setShowSettings(true)}>Settings</button>
          </div>
        </header>

        <section className="card life" aria-label="Brew timeline">
          <div className="life__bars">
            {life.map((l, i) => (
              <span key={l.name} style={{ flex: `${l.flex} 1 0`, background: i < lifeAt ? 'var(--done)' : i === lifeAt ? 'var(--ink)' : 'var(--line)' }} />
            ))}
          </div>
          <div className="life__labels">
            {life.map((l, i) => (
              <div key={l.name} className={i === lifeAt ? 'is-cur' : ''} style={{ flex: `${l.flex} 1 0` }}>
                <span style={{ fontWeight: i === lifeAt ? 700 : 500, color: i === lifeAt ? 'var(--ink)' : 'var(--ink-2)' }}>{l.name}</span>
                <span className="muted small">{l.when}</span>
              </div>
            ))}
          </div>
        </section>

        <div className="row">
          <section className={`now now--${nowKind}`} aria-label="Now">
            <div className="now__top">
              <span className="now__tag">Now · {step ? KIND_NAME[step.kind] : stage ? (stage.auto ? 'Auto' : 'You decide') : 'Done'}</span>
              {timer && (
                <span className="now__timer">
                  {timer.label} <b className="mono">{mmss(timer.remaining)}</b> {timer.remaining >= 0 ? 'left' : 'over'} · <span className="mono">{clock(now)}</span>
                </span>
              )}
            </div>
            <div className="now__hero">
              <span className="now__big">{step ? step.hero : stage ? stage.display : '✓'}</span>
              <span className="now__title">{step ? step.title : stage ? stage.name : 'All done'}</span>
            </div>
            <p className="now__sub">{step ? step.sub : stage ? stage.now : 'Bottled. Enjoy it.'}</p>
            {bzShown && (
              <div className={`bz ${reached ? 'is-reached' : ''}`}>
                <span className="bz__label">BrewZilla</span>
                <b className="mono">{bzTemp!.toFixed(1)}°</b>
                {(reachTemp ?? bzTarget) !== null && <span>target <span className="mono">{(reachTemp ?? bzTarget)!.toFixed(reachTemp === 75 || reachTemp === 98 ? 0 : 1)}°</span></span>}
                {bzAgeSec !== null && <span className={bzAgeSec > 300 ? 'bz__stale' : ''}>{bzAgeSec < 90 ? `${bzAgeSec} s ago` : `${Math.round(bzAgeSec / 60)} min ago`}</span>}
                {reached && <span className="bz__reached">✓ {step!.reach!.text}</span>}
              </div>
            )}
            {step?.reading?.field && !brew.batchId && <p className="now__note">Not linked to a Brewfather batch yet, so this stays in BrewFlow only.</p>}

            <div className="now__actions">
              <span className={`now__when ${dueIn !== null && dueIn <= 0 ? 'is-due' : ''}`}>
                {step
                  ? dueIn !== null
                    ? dueIn > 0 ? `In ${mmss(dueIn)} · ${clock(due!)}` : 'Due now'
                    : step.kind === 'read' ? 'When you have it' : step.due ? 'After the step before' : 'When you’re ready'
                  : stage
                    ? stage.auto
                      ? ferm.paused ? 'Paused: BrewFlow won’t move on' : stageEnds ? `Moves on by itself · ${when(stageEnds, now)}` : 'Moves on by itself'
                      : stage.rule
                    : ''}
              </span>

              {step?.kind === 'read' && (
                <ReadingInput reading={step.reading!} value={entry} onChange={setEntry} onSave={() => markDone(step, entry || undefined)} saveLabel={brew.batchId && step.reading?.field ? 'Save to Brewfather' : 'Save'} />
              )}
              {step?.kind === 'add' && (
                <>
                  {step.due && <button className="btn ghost" onClick={() => snooze(step)}>+2 min</button>}
                  <button className="btn act" onClick={() => markDone(step)}>Added</button>
                </>
              )}
              {step && (step.kind === 'task' || step.kind === 'wait') && (
                <button className="btn light" onClick={() => markDone(step)}>Mark done</button>
              )}

              {!step && stage?.reading && (
                <ReadingInput reading={stage.reading} value={entry} onChange={setEntry} onSave={() => fermReading(entry)} saveLabel="Save reading" />
              )}
              {!step && stage && stage.auto && <button className="btn ghost" onClick={fermPause}>{ferm.paused ? 'Resume' : 'Pause'}</button>}
              {!step && stage && ferm.stage < plan.ferment.length - 1 && (
                <button className="btn light" onClick={fermMove}>Move on now</button>
              )}
            </div>
            {Object.keys(brew.done).length > 0 && (
              <button className="now__undo" onClick={undo}>Undo last</button>
            )}
          </section>

          <section className="card next" aria-label="Up next">
            <span className="cap">Up next</span>
            {upNext.map((u) => (
              <div className="next__row" key={u.title}>
                <span className="mono next__time">{u.time}</span>
                <div>
                  <span className="next__title">{u.title}</span>
                  <span className={`small tone-${u.tone}`}>{u.kind}</span>
                </div>
              </div>
            ))}
          </section>
        </div>

        <section className="card ferm" aria-label="Fermentation plan">
          <div className="ferm__head">
            <span className="cap">Fermentation plan · Inkbird</span>
            <span className="small"><b className="tone-task">Auto</b> moves on by itself and sets the Inkbird. <b className="tone-add">You decide</b> waits for you.</span>
            <span className="ink">
              Inkbird {inkTarget !== null ? <span className="mono">{inkTarget}°</span> : 'not set'} · probe {inkProbe !== null ? <span className="mono">{inkProbe.toFixed(1)}°</span> : '—'}
            </span>
          </div>
          {plan.ferment.map((f, i) => {
            const isCur = ferm.active && ferm.stage === i;
            const past = ferm.active && ferm.stage > i;
            return (
              <div className={`ferm__row ${isCur ? 'is-cur' : ''} ${past ? 'is-past' : ''}`} key={i}>
                <span className="mono ferm__temp">{f.display}</span>
                <div><span className="strong">{f.name}</span><span className="small muted">{f.detail}</span></div>
                <div><span className={`small strong tone-${f.auto ? 'task' : 'add'}`}>{f.auto ? 'Auto' : 'You decide'}</span><span className="small">{f.rule}</span></div>
                <span className="small">{past ? <span className="tone-done">Done</span> : f.when}</span>
                <div className="ferm__act">
                  {isCur && f.auto && <button className="btn sm" onClick={fermPause}>{ferm.paused ? 'Resume' : 'Pause'}</button>}
                  {isCur && i < plan.ferment.length - 1 && <button className="btn sm dark" onClick={fermMove}>Move on now</button>}
                  {!ferm.active && i === 0 && <span className="small tone-add strong">Starts when you seal</span>}
                </div>
              </div>
            );
          })}
        </section>

        <div className="row row--top">
          <section className="card sheet" aria-label="Run sheet">
            <div className="sheet__head"><span className="cap">Run sheet</span><span className="small muted">{Object.keys(brew.done).length} of {plan.steps.length} done</span></div>
            {PHASES.map((p) => {
              const steps = plan.steps.filter((s) => s.phase === p.id);
              const dn = steps.filter((s) => brew.done[s.id]).length;
              const isCur = curPhase === p.id;
              const isOpen = open[p.id] ?? isCur;
              return (
                <div className="phase" key={p.id}>
                  <button className="phase__btn" aria-expanded={isOpen} onClick={() => setOpen((o) => ({ ...o, [p.id]: !isOpen }))}>
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style={{ transform: `rotate(${isOpen ? 90 : 0}deg)` }}><path d="m9 6 6 6-6 6" /></svg>
                    <span className="strong">{p.name}</span>
                    <span className="small muted">{p.when}</span>
                    <span className={`small phase__sum ${dn === steps.length ? 'tone-done' : isCur ? 'tone-add' : 'muted'}`}>
                      {dn === steps.length ? 'Done' : isCur ? `In progress · ${dn} of ${steps.length}` : `${steps.length} steps`}
                    </span>
                  </button>
                  {isOpen && (
                    <div className="phase__steps">
                      {steps.map((s) => {
                        const d = brew.done[s.id];
                        const du = dueAt(s, brew);
                        const right = d ? `${d.value ? d.value + ' · ' : ''}${clock(new Date(d.at))}` : du ? clock(du) : s.reading?.plan ? `plan ${s.reading.plan}` : '';
                        return (
                          <div className={`st ${step?.id === s.id ? 'is-now' : ''} ${d ? 'is-done' : ''}`} key={s.id}>
                            <span className="st__box" aria-hidden="true">{d ? '✓' : ''}</span>
                            <span className="st__title">{s.hero}{s.title ? ` · ${s.title}` : ''}</span>
                            <span className={`small tone-${d ? 'muted' : s.kind}`}>{KIND_NAME[s.kind]}</span>
                            <span className="mono small st__right">{right}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </section>

          <section className="card readings" aria-label="Readings">
            <span className="cap">Readings</span>
            <table>
              <thead><tr><th scope="col">Reading</th><th scope="col">Plan</th><th scope="col">Actual</th><th scope="col">Brewfather</th></tr></thead>
              <tbody>
                {readingRows.map((r) => (
                  <tr key={r.key}>
                    <td>{r.r.label}</td>
                    <td className="mono">{r.r.plan ?? '—'}</td>
                    <td className="mono strong tone-read">{r.value ?? (r.isNow ? '…' : '—')}</td>
                    <td className="small">{!r.r.field ? <span className="muted">Not sent</span> : sent[r.key] ? <span className="tone-done">✓ Sent</span> : r.isNow ? <span className="tone-add">Due</span> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>

        {test && log.length > 0 && (
          <section className="card log" aria-label="Test log">
            <span className="cap">What would have been sent</span>
            {log.map((l, i) => <div key={i} className="mono small"><span className="muted">{l.at}</span> {l.text}</div>)}
          </section>
        )}
      </main>

      {batches && (
        <Dialog title="Link a Brewfather batch" onClose={() => setBatches(null)}>
          {batches.length === 0 && <p>No batches in Planning, Brewing or Fermenting. Start one from the recipe in Brewfather (the Brew button), then try again.</p>}
          {batches.map((b) => (
            <button key={b.id} className="pick" onClick={() => pickBatch(b)}>
              <span className="strong">{b.name}</span><span className="small muted">{b.status}{b.batch_no ? ` · #${b.batch_no}` : ''}</span>
            </button>
          ))}
        </Dialog>
      )}

      {showSettings && (
        <Settings
          config={flowConfig}
          sensors={Object.values(entities)
            .filter((e) => e.entity_id.startsWith('sensor.') && String(e.attributes.unit_of_measurement ?? '').includes('°'))
            .map((e) => ({ id: e.entity_id, name: String(e.attributes.friendly_name ?? e.entity_id), state: e.state }))}
          onClose={() => setShowSettings(false)}
          onSave={async (data) => {
            try {
              await svc('brewflow', 'set_config', data);
              setShowSettings(false);
              say('Settings saved.');
            } catch (err) {
              say((err as Error).message, true);
            }
          }}
          onEnd={async () => {
            if (!window.confirm('End this brew day? Its phone alerts are cancelled. Fermentation keeps running.')) return;
            await svc('brewflow', 'brewday_clear');
            setBrew(emptyBrew(plan));
            setShowSettings(false);
          }}
        />
      )}

      {toast && <div className={`toast ${toast.bad ? 'is-bad' : ''}`} role="status">{toast.text}</div>}
    </div>
  );
}

function ReadingInput(props: { reading: Reading; value: string; onChange: (v: string) => void; onSave: () => void; saveLabel: string }) {
  const cmp = compareToPlan(props.value, props.reading.plan);
  return (
    <form className="reading" onSubmit={(e) => { e.preventDefault(); props.onSave(); }}>
      <label>
        <span className="sr">{props.reading.label}</span>
        <input className="mono" inputMode="decimal" autoComplete="off" value={props.value} placeholder={props.reading.plan ?? ''} onChange={(e) => props.onChange(e.target.value)} />
      </label>
      {props.reading.unit && <span>{props.reading.unit}</span>}
      <span className="reading__plan">
        {props.reading.plan ? <>Plan <b className="mono">{props.reading.plan}</b></> : 'No plan value'}
        {cmp && <span className={cmp.ok ? 'tone-ok' : 'tone-warn'}> · {cmp.text}</span>}
      </span>
      <button className="btn read" type="submit" disabled={!props.value.trim()}>{props.saveLabel}</button>
    </form>
  );
}

function Dialog(props: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="scrim" onClick={props.onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={props.title} onClick={(e) => e.stopPropagation()}>
        <div className="dialog__head"><h2>{props.title}</h2><button className="btn sm" onClick={props.onClose}>Close</button></div>
        {props.children}
      </div>
    </div>
  );
}

function Settings(props: {
  config: Config;
  sensors: { id: string; name: string; state: string }[];
  onClose: () => void;
  onSave: (data: Record<string, string>) => void;
  onEnd: () => void;
}) {
  const [climate, setClimate] = useState(props.config.climate_entity ?? '');
  const [notify, setNotify] = useState(props.config.notify_target ?? '');
  const [bzTemp, setBzTemp] = useState(props.config.brewzilla_temp_entity ?? '');
  const [bzTarget, setBzTarget] = useState(props.config.brewzilla_target_entity ?? '');
  const [bfUser, setBfUser] = useState('');
  const [bfKey, setBfKey] = useState('');
  return (
    <Dialog title="Settings" onClose={props.onClose}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          const data: Record<string, string> = {
            climate_entity: climate.trim(),
            notify_target: notify.trim(),
            brewzilla_temp_entity: bzTemp.trim(),
            brewzilla_target_entity: bzTarget.trim(),
          };
          if (bfUser.trim()) data.brewfather_user_id = bfUser.trim();
          if (bfKey.trim()) data.brewfather_api_key = bfKey.trim();
          props.onSave(data);
        }}
      >
        <label>Inkbird (climate entity)<input value={climate} onChange={(e) => setClimate(e.target.value)} placeholder="climate.itc_308_wifi" /></label>
        <label>Phone alerts (notify service)<input value={notify} onChange={(e) => setNotify(e.target.value)} placeholder="notify.mobile_app_your_phone" /></label>
        <datalist id="temp-sensors">
          {props.sensors.map((x) => <option key={x.id} value={x.id}>{`${x.name} (${x.state})`}</option>)}
        </datalist>
        <label>BrewZilla temperature (sensor)<input list="temp-sensors" value={bzTemp} onChange={(e) => setBzTemp(e.target.value)} placeholder="sensor.brewzilla_temperature" /></label>
        <label>BrewZilla target, optional (sensor)<input list="temp-sensors" value={bzTarget} onChange={(e) => setBzTarget(e.target.value)} placeholder="sensor.brewzilla_target_temperature" /></label>
        <p className="small muted">Brewfather: {props.config.brewfather_configured ? 'connected. Leave these blank to keep it.' : 'not connected yet.'} From Brewfather, Settings, API, with the batches read and write scopes.</p>
        <label>Brewfather user ID<input value={bfUser} onChange={(e) => setBfUser(e.target.value)} autoComplete="off" /></label>
        <label>Brewfather API key<input type="password" value={bfKey} onChange={(e) => setBfKey(e.target.value)} autoComplete="off" /></label>
        <div className="form__btns">
          <button type="button" className="btn ghost-dark" onClick={props.onEnd}>End brew day</button>
          <button type="submit" className="btn dark">Save</button>
        </div>
      </form>
    </Dialog>
  );
}
