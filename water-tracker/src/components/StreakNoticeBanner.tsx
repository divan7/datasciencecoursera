import { X } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { MAX_SAVERS_PER_MONTH } from '../utils/streakRules';
import type { StreakNotice } from '../hooks/useStreak';

interface Props {
  notice: StreakNotice;
  currentStreak: number;
  saversRemaining: number;
  onDismiss: () => void;
}

export function StreakNoticeBanner({ notice, currentStreak, saversRemaining, onDismiss }: Props) {
  const days = notice.saved
    .map((d) => format(parseISO(d), "d 'de' MMM", { locale: es }))
    .join(', ');

  return (
    <div
      className={`rounded-2xl p-4 border flex items-start gap-3 ${
        notice.lost ? 'bg-rose-500/10 border-rose-400/30' : 'bg-sky-500/10 border-sky-400/30'
      }`}
    >
      <p className="flex-1 text-sm leading-snug text-white/80">
        {notice.lost
          ? 'No alcanzaron los salvavidas para cubrir los días sin meta, así que tu racha se reinició. ¡Empieza una nueva hoy!'
          : `🛟 Usamos ${notice.saved.length} ${notice.saved.length === 1 ? 'salvavida' : 'salvavidas'} para cubrir ${days}. Tu racha de ${currentStreak} días sigue intacta. Te quedan ${saversRemaining} de ${MAX_SAVERS_PER_MONTH} este mes.`}
      </p>
      <button onClick={onDismiss} className="text-white/40 hover:text-white/70 p-1" aria-label="Cerrar aviso">
        <X size={16} />
      </button>
    </div>
  );
}
