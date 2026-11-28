/**
 * Brew-day logic, kept pure so it can be tested: what's now, what's next,
 * when steps fall due, which timer is running and which phone alerts to send.
 */
import type { FermStage, Plan, Step } from './plan';

export interface DoneMark {
  /** ISO time the step was marked done. */
  at: string;
  value?: string;
}

/** The brew-day state saved in Home Assistant (brewflow.brewday). */
export interface BrewData {
  planId: string;
  batchId?: string;
  batchName?: string;
  done: Record<string, DoneMark>;
  /** Extra minutes added to a step's due time by "+2 min". */
  snooze: Record<string, number>;
  /** Readings taken during fermentation, by stage index. */
  fermReadings: Record<string, string>;
  /** Readings Brewfather has accepted, by step id (or ferm<stage>). */
  sent?: Record<string, boolean>;
}

export interface Alert {
  id: string;
  at: string;
  title: string;
  message: string;
}

export function emptyBrew(plan: Plan): BrewData {
  return { planId: plan.id, done: {}, snooze: {}, fermReadings: {} };
}

/** Index of the first step not yet done (steps.length when all are done). */
export function currentIndex(plan: Plan, brew: BrewData): number {
  const i = plan.steps.findIndex((s) => !brew.done[s.id]);
  return i === -1 ? plan.steps.length : i;
}

/** When a step falls due, or null if it has no due time or its anchor isn't done yet. */
export function dueAt(step: Step, brew: BrewData): Date | null {
  if (!step.due) return null;
  const anchor = brew.done[step.due.after];
  if (!anchor) return null;
  const minutes = step.due.minutes + (brew.snooze[step.id] ?? 0);
  return new Date(new Date(anchor.at).getTime() + minutes * 60_000);
}

export interface TimerState {
  label: string;
  /** Seconds left; negative once it has run over. */
  remaining: number;
  total: number;
}

/**
 * The timer to show: the most recently started one that hasn't been closed
 * by its `until` step, and not more than 20 minutes over.
 */
export function activeTimer(plan: Plan, brew: BrewData, now: Date): TimerState | null {
  let best: { t: TimerState; start: number } | null = null;
  for (const timer of plan.timers) {
    const from = brew.done[timer.from];
    if (!from || brew.done[timer.until]) continue;
    const start = new Date(from.at).getTime();
    const remaining = Math.round((start + timer.minutes * 60_000 - now.getTime()) / 1000);
    if (remaining < -20 * 60) continue;
    if (!best || start > best.start) {
      best = { t: { label: timer.label, remaining, total: timer.minutes * 60 }, start };
    }
  }
  return best?.t ?? null;
}

/** Phone alerts for steps that fall due in the future. */
export function alerts(plan: Plan, brew: BrewData, now: Date): Alert[] {
  const out: Alert[] = [];
  for (const step of plan.steps) {
    if (brew.done[step.id]) continue;
    const at = dueAt(step, brew);
    if (!at || at <= now) continue;
    out.push({
      id: step.id,
      at: at.toISOString(),
      title: plan.name,
      message: step.alert ?? `${step.hero}${step.title ? ' ' + step.title : ''}`,
    });
  }
  return out;
}

/** The plan's fermentation stages as a BrewFlow schedule (brewflow.save_schedule). */
export function fermentSchedule(plan: Plan) {
  return {
    id: `${plan.id}-ferment`,
    name: plan.name,
    yeast: 'W-34/70',
    batch_size_litres: 10,
    original_gravity: 1.052,
    target_gravity: 1.011,
    steps: plan.ferment.map((f: FermStage) => ({
      label: f.name,
      temperature: f.temp,
      duration_hours: f.auto ? f.hours : null,
      manual_advance_only: !f.auto,
      notify_message: `${f.name}: ${f.display}. ${f.now}`,
    })),
  };
}

/** A reading's value as a number for Brewfather, or null if it isn't one. */
export function readingNumber(text: string): number | null {
  const n = Number(text.trim().replace(',', '.'));
  return Number.isFinite(n) && text.trim() !== '' ? n : null;
}

/** "+0.004 from plan" or "On target", against the plan's precision. */
export function compareToPlan(value: string, plan?: string): { text: string; ok: boolean } | null {
  if (!plan) return null;
  const v = readingNumber(value);
  const p = readingNumber(plan);
  if (v === null || p === null) return null;
  const decimals = plan.includes('.') ? plan.split('.')[1].length : 0;
  const tolerance = decimals >= 3 ? 0.002 : decimals === 2 ? 0.05 : 0.5;
  const diff = v - p;
  if (Math.abs(diff) <= tolerance + 1e-9) return { text: 'On target', ok: true };
  return { text: `${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(decimals)} from plan`, ok: false };
}

export function clock(d: Date): string {
  return d.toLocaleTimeString('en-IE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin' });
}

export function mmss(totalSeconds: number): string {
  const neg = totalSeconds < 0;
  const t = Math.abs(totalSeconds);
  const m = Math.floor(t / 60);
  const s = t % 60;
  return `${neg ? '+' : ''}${m}:${String(s).padStart(2, '0')}`;
}

/** "Mon 14:30" within a week, "14 Dec 14:30" further out. */
export function when(d: Date, now: Date): string {
  const far = d.getTime() - now.getTime() > 6 * 86_400_000;
  return d.toLocaleString('en-IE', {
    ...(far ? { day: 'numeric', month: 'short' } : { weekday: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Dublin',
  });
}
