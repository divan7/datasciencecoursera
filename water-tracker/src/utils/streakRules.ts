export const MAX_SAVERS_PER_MONTH = 3;
export const GRACE_SHORTFALL = 0.2;

export interface StreakData {
  currentStreak: number;
  longestStreak: number;
  lastCompletedDate: string | null;
  saversUsed?: { month: string; count: number };
}

export type StreakStatus = 'none' | 'active' | 'at-risk' | 'broken';

export interface PendingDay {
  date: string;
  totalMl: number;
  goalMl: number;
}

export interface DayEvent {
  date: string;
  outcome: 'credited' | 'saver' | 'lost';
}

export const MAX_GAP_DAYS = 35;

function parse(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function formatDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDays(date: string, n: number) {
  const d = parse(date);
  d.setDate(d.getDate() + n);
  return formatDate(d);
}

export function daysBetween(from: string, to: string) {
  return Math.round((parse(to).getTime() - parse(from).getTime()) / 86_400_000);
}

// 'at-risk': el último día completado fue anteayer, es decir, ayer quedó sin
// resolver y el usuario todavía puede confirmarlo o usar un salvavidas hoy.
export function streakStatus(lastCompletedDate: string | null, today: string): StreakStatus {
  if (!lastCompletedDate) return 'none';
  const gap = daysBetween(lastCompletedDate, today);
  if (gap <= 1) return 'active';
  if (gap === 2) return 'at-risk';
  return 'broken';
}

export function saversRemaining(data: StreakData, refDate: string) {
  const month = refDate.slice(0, 7);
  const used = data.saversUsed?.month === month ? data.saversUsed.count : 0;
  return Math.max(0, MAX_SAVERS_PER_MONTH - used);
}

export function isWithinGrace(totalMl: number, goalMl: number) {
  return goalMl > 0 && (goalMl - totalMl) / goalMl < GRACE_SHORTFALL;
}

export function applyCompletion(d: StreakData, date: string): StreakData {
  const consecutive = d.lastCompletedDate !== null && daysBetween(d.lastCompletedDate, date) === 1;
  const currentStreak = consecutive ? d.currentStreak + 1 : 1;
  return {
    ...d,
    currentStreak,
    longestStreak: Math.max(currentStreak, d.longestStreak),
    lastCompletedDate: date,
  };
}

// El salvavidas cubre el día perdido sin sumarlo a la racha y cuenta contra el mes de ese día.
export function applySaver(d: StreakData, missedDate: string): StreakData {
  if (saversRemaining(d, missedDate) <= 0) return d;
  const month = missedDate.slice(0, 7);
  const used = d.saversUsed?.month === month ? d.saversUsed.count : 0;
  return { ...d, lastCompletedDate: missedDate, saversUsed: { month, count: used + 1 } };
}

export function applyLoss(d: StreakData): StreakData {
  return { ...d, currentStreak: 0, lastCompletedDate: null };
}

interface GapResult {
  data: StreakData;
  events: DayEvent[];
  pending: PendingDay | null;
}

function walkGap(
  start: StreakData,
  days: string[],
  totals: Record<string, number>,
  goals: Record<string, number>,
  goalMl: number,
  today: string,
  useSavers: boolean,
): GapResult {
  const yesterday = addDays(today, -1);
  const events: DayEvent[] = [];
  let d = start;
  let pending: PendingDay | null = null;

  for (const day of days) {
    const goal = goals[day] ?? goalMl;
    const total = totals[day] ?? 0;

    if (goal > 0 && total >= goal) {
      d = applyCompletion(d, day);
      events.push({ date: day, outcome: 'credited' });
      continue;
    }
    // Racha ya perdida: los días sin meta posteriores no cambian nada.
    if (d.lastCompletedDate === null) continue;

    if (day === yesterday && isWithinGrace(total, goal)) {
      pending = { date: day, totalMl: total, goalMl: goal };
      break;
    }
    if (useSavers && saversRemaining(d, day) > 0) {
      d = applySaver(d, day);
      events.push({ date: day, outcome: 'saver' });
    } else {
      d = applyLoss(d);
      events.push({ date: day, outcome: 'lost' });
    }
  }
  return { data: d, events, pending };
}

// Recorre los días sin registrar en la racha, de más antiguo a ayer: cada día con meta
// se acredita, cada día sin meta usa un salvavidas si hay, y si no alcanzan la racha se
// reinicia (sin gastar salvavidas inútilmente). Solo ayer, con faltante menor al 20%,
// queda pendiente para que el usuario confirme.
export function resolveGap(
  data: StreakData,
  totals: Record<string, number>,
  goals: Record<string, number>,
  goalMl: number,
  today: string,
): GapResult {
  if (!data.lastCompletedDate) return { data, events: [], pending: null };

  const days: string[] = [];
  for (let day = addDays(data.lastCompletedDate, 1); day < today; day = addDays(day, 1)) {
    days.push(day);
    if (days.length > MAX_GAP_DAYS) {
      return { data: applyLoss(data), events: [{ date: days[0], outcome: 'lost' }], pending: null };
    }
  }
  if (days.length === 0) return { data, events: [], pending: null };

  const withSavers = walkGap(data, days, totals, goals, goalMl, today, true);
  if (withSavers.events.some((e) => e.outcome === 'lost')) {
    return walkGap(data, days, totals, goals, goalMl, today, false);
  }
  return withSavers;
}
