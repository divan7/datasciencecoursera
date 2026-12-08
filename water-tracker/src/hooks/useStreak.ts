import { useState, useEffect, useRef } from 'react';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import {
  addDays,
  applyCompletion,
  applyLoss,
  applySaver,
  formatDate,
  resolveGap,
  saversRemaining,
  streakStatus,
  type PendingDay,
  type StreakData,
} from '../utils/streakRules';

export interface StreakNotice {
  saved: string[];
  lost: boolean;
}

function streakKey(userId: string | null) {
  return `aquavital-streak-${userId ?? 'local'}`;
}

function noticeKey(userId: string | null) {
  return `aquavital-streak-notice-${userId ?? 'local'}`;
}

const LEGACY_KEY = 'aquavital-streak';

function todayDate() {
  return formatDate(new Date());
}

function emptyStreak(): StreakData {
  return { currentStreak: 0, longestStreak: 0, lastCompletedDate: null };
}

function persistStreak(userId: string | null, updated: StreakData) {
  localStorage.setItem(streakKey(userId), JSON.stringify(updated));
  if (!userId || !isSupabaseConfigured || !supabase) return;
  supabase
    .from('water_profiles')
    .update({ streak_data: updated })
    .eq('id', userId)
    .then(({ error }) => {
      if (error) {
        setTimeout(() => {
          supabase!
            .from('water_profiles')
            .update({ streak_data: updated })
            .eq('id', userId)
            .then(() => {});
        }, 3000);
      }
    });
}

function intakeStorageKey(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return `aquavital-intake-${y}-${m}-${d}`;
}

function goalStorageKey(date: string) {
  return `aquavital-goal-${date}`;
}

// Total por día entre from y to: el mayor entre lo guardado en el dispositivo y Supabase,
// para no perjudicar al usuario si alguno de los dos quedó incompleto.
async function fetchRangeTotals(
  userId: string | null,
  from: string,
  to: string,
): Promise<Record<string, number>> {
  const totals: Record<string, number> = {};
  for (let day = from; day <= to; day = addDays(day, 1)) {
    try {
      const stored = localStorage.getItem(intakeStorageKey(day));
      if (stored) {
        totals[day] = (JSON.parse(stored) as { amount_ml: number }[]).reduce((s, l) => s + l.amount_ml, 0);
      }
    } catch { /* ignore */ }
  }

  if (!userId || !isSupabaseConfigured || !supabase) return totals;

  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const { data, error } = await supabase
    .from('water_intake')
    .select('amount_ml, logged_at')
    .eq('user_id', userId)
    .gte('logged_at', new Date(fy, fm - 1, fd, 0, 0, 0, 0).toISOString())
    .lte('logged_at', new Date(ty, tm - 1, td, 23, 59, 59, 999).toISOString());
  if (error || !data) return totals;

  const remote: Record<string, number> = {};
  for (const row of data as { amount_ml: number; logged_at: string }[]) {
    const day = formatDate(new Date(row.logged_at));
    remote[day] = (remote[day] ?? 0) + row.amount_ml;
  }
  for (const [day, ml] of Object.entries(remote)) {
    totals[day] = Math.max(totals[day] ?? 0, ml);
  }
  return totals;
}

function loadGoals(from: string, to: string): Record<string, number> {
  const goals: Record<string, number> = {};
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const stored = Number(localStorage.getItem(goalStorageKey(day)));
    if (stored > 0) goals[day] = stored;
  }
  return goals;
}

export function useStreak(totalMl: number, goalMl: number, userId: string | null) {
  const [data, setData] = useState<StreakData>(emptyStreak);
  const [streakLoaded, setStreakLoaded] = useState(false);
  const [pending, setPending] = useState<PendingDay | null>(null);
  const [notice, setNotice] = useState<StreakNotice | null>(null);

  const loadedForRef = useRef<string | null | undefined>(undefined);
  const checkedForRef = useRef<string | null>(null);
  const dataRef = useRef(data);
  const prevTotalMlRef = useRef(totalMl);

  useEffect(() => { dataRef.current = data; }, [data]);

  useEffect(() => {
    if (loadedForRef.current === userId) return;
    loadedForRef.current = userId;
    setStreakLoaded(false);
    setPending(null);
    checkedForRef.current = null;

    // Reset crossing tracker on every user change so stale values don't
    // block legitimate goal completions in the new session.
    prevTotalMlRef.current = 0;

    try {
      const storedNotice = localStorage.getItem(noticeKey(userId));
      setNotice(storedNotice ? (JSON.parse(storedNotice) as StreakNotice) : null);
    } catch {
      setNotice(null);
    }

    const key = streakKey(userId);

    // Show cached data immediately for instant visual feedback
    const cached = localStorage.getItem(key) ?? localStorage.getItem(LEGACY_KEY);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as StreakData;
        setData(parsed);
        // If today is already marked, prevent spurious re-increment on async intake load
        if (parsed.lastCompletedDate === todayDate()) prevTotalMlRef.current = Infinity;
      } catch { /* ignore */ }
    }

    // Without Supabase, localStorage is the only source
    if (!userId || !isSupabaseConfigured || !supabase) {
      setStreakLoaded(true);
      return;
    }

    // Supabase is always authoritative — fetch even when localStorage had data.
    supabase
      .from('water_profiles')
      .select('streak_data')
      .eq('id', userId)
      .single()
      .then(({ data: profile }) => {
        const remote = (profile as { streak_data?: StreakData } | null)?.streak_data;
        if (remote) {
          setData(remote);
          localStorage.setItem(key, JSON.stringify(remote));
          if (remote.lastCompletedDate === todayDate()) {
            prevTotalMlRef.current = Infinity;
          }
        }
        setStreakLoaded(true);
      });
  }, [userId]);

  const today = todayDate();

  // La meta de cada día se guarda para evaluar después ese día con la meta que tenía.
  useEffect(() => {
    if (goalMl > 0) localStorage.setItem(goalStorageKey(today), String(goalMl));
  }, [goalMl, today]);

  // Si hay días sin registrar en la racha, se recalculan con las tomas reales:
  // los que llegaron a la meta se acreditan, los demás usan salvavidas automáticamente
  // y solo ayer (faltante menor al 20%) queda pendiente de confirmación.
  useEffect(() => {
    if (!streakLoaded || goalMl <= 0) return;
    const current = dataRef.current;
    const status = streakStatus(current.lastCompletedDate, today);
    if (status !== 'at-risk' && status !== 'broken') return;

    const checkKey = `${userId}|${today}`;
    if (checkedForRef.current === checkKey) return;
    checkedForRef.current = checkKey;

    const from = addDays(current.lastCompletedDate!, 1);
    const to = addDays(today, -1);
    fetchRangeTotals(userId, from, to).then((totals) => {
      const latest = dataRef.current;
      if (latest.lastCompletedDate !== current.lastCompletedDate) return;

      const result = resolveGap(latest, totals, loadGoals(from, to), goalMl, today);
      const changed = JSON.stringify(result.data) !== JSON.stringify(latest);
      if (changed) {
        setData(result.data);
        persistStreak(userId, result.data);
      }
      setPending(result.pending);

      const saved = result.events.filter((e) => e.outcome === 'saver').map((e) => e.date);
      const lost = result.events.some((e) => e.outcome === 'lost');
      if (saved.length > 0 || lost) {
        const next = { saved, lost };
        setNotice(next);
        localStorage.setItem(noticeKey(userId), JSON.stringify(next));
      }
    });
  }, [streakLoaded, goalMl, today, userId, data.lastCompletedDate]);

  useEffect(() => {
    // Don't update prevTotalMlRef until streak is loaded.
    // If intake arrives before streak (race), leaving prev=0 ensures
    // the crossing is correctly detected when streakLoaded fires.
    if (!streakLoaded) return;

    const d = dataRef.current;
    // Hoy no cuenta hasta resolver los días anteriores; al resolverlos cambia
    // lastCompletedDate y este efecto vuelve a correr con el cruce de meta sin consumir.
    const status = streakStatus(d.lastCompletedDate, today);
    if (status === 'at-risk' || status === 'broken') return;

    const prev = prevTotalMlRef.current;
    prevTotalMlRef.current = totalMl;

    if (goalMl <= 0 || totalMl < goalMl) return;
    if (d.lastCompletedDate === today) return;
    if (prev >= goalMl) return;

    const updated = applyCompletion(d, today);
    setData(updated);
    persistStreak(userId, updated);
  }, [totalMl, goalMl, today, userId, streakLoaded, data.lastCompletedDate]);

  function resolve(updated: StreakData) {
    setData(updated);
    persistStreak(userId, updated);
    setPending(null);
  }

  function confirmForgot() {
    if (!pending) return;
    resolve(applyCompletion(dataRef.current, pending.date));
  }

  function spendSaver() {
    if (!pending) return;
    resolve(applySaver(dataRef.current, pending.date));
  }

  function acceptLoss() {
    if (!pending) return;
    resolve(applyLoss(dataRef.current));
  }

  function dismissNotice() {
    setNotice(null);
    localStorage.removeItem(noticeKey(userId));
  }

  const status = streakStatus(data.lastCompletedDate, today);
  const atRisk = status === 'at-risk';

  const currentStreak = data.currentStreak;
  const todayCompleted = data.lastCompletedDate === today;

  const MILESTONES = [3, 21, 66];
  const nextMilestone = MILESTONES.find((m) => m > currentStreak) ?? 66;
  const prevMilestone = MILESTONES.filter((m) => m <= currentStreak).at(-1) ?? 0;
  const milestoneProgress =
    nextMilestone === prevMilestone
      ? 100
      : ((currentStreak - prevMilestone) / (nextMilestone - prevMilestone)) * 100;

  function levelLabel(days: number): { label: string; emoji: string } {
    if (days >= 66) return { label: '¡Hábito formado!', emoji: '🏆' };
    if (days >= 21) return { label: 'Hábito en formación', emoji: '🌳' };
    if (days >= 7)  return { label: 'Construyendo el hábito', emoji: '🌿' };
    if (days >= 3)  return { label: 'Mecanismo activado', emoji: '🌱' };
    return { label: 'Iniciando el hábito', emoji: '💧' };
  }

  return {
    currentStreak,
    longestStreak: data.longestStreak,
    todayCompleted,
    atRisk,
    pending,
    notice,
    dismissNotice,
    saversRemaining: saversRemaining(data, today),
    confirmForgot,
    spendSaver,
    acceptLoss,
    nextMilestone,
    milestoneProgress,
    level: levelLabel(currentStreak),
  };
}
