// Réplique fidèle de la logique de pointage Flutter.
// Source : lib/features/pointage/domain/entities/timesheet_entry.dart

export type SlotKey =
  | 'start_morning'
  | 'end_morning'
  | 'start_afternoon'
  | 'end_afternoon';

export type PunchState =
  | 'Non commencé'
  | 'Entrée'
  | 'Pause'
  | 'Reprise'
  | 'Sortie';

export interface TimesheetEntry {
  id?: string;
  user_id: string;
  day_date: string;
  day_of_week: string | null;
  start_morning: string | null;
  end_morning: string | null;
  start_afternoon: string | null;
  end_afternoon: string | null;
  absence_reason?: string | null;
  period?: string | null;
  comment?: string | null;
  is_weekend_day?: boolean | null;
}

export const SLOT_KEYS: SlotKey[] = [
  'start_morning',
  'end_morning',
  'start_afternoon',
  'end_afternoon',
];

// Libellés stockés tels quels dans timesheet_entries.period (cf. AbsencePeriod côté Flutter).
export const PERIOD_FULL_DAY = 'Journée complète';
export const PERIOD_HALF_DAY = 'Demi journée';

export const isEmpty = (v: string | null | undefined): boolean =>
  v === null || v === undefined || v === '';

export function currentState(e: Partial<TimesheetEntry>): PunchState {
  if (isEmpty(e.start_morning)) return 'Non commencé';
  if (isEmpty(e.end_morning)) return 'Entrée';
  if (isEmpty(e.start_afternoon)) return 'Pause';
  if (isEmpty(e.end_afternoon)) return 'Reprise';
  return 'Sortie';
}

// Le prochain slot à remplir, dans l'ordre strict matin → après-midi.
// null = la journée est complète (4 slots remplis).
export function nextSlot(e: Partial<TimesheetEntry>): SlotKey | null {
  if (isEmpty(e.start_morning)) return 'start_morning';
  if (isEmpty(e.end_morning)) return 'end_morning';
  if (isEmpty(e.start_afternoon)) return 'start_afternoon';
  if (isEmpty(e.end_afternoon)) return 'end_afternoon';
  return null;
}

// Indique si le prochain slot est un "punch in" (entrée/reprise) ou "punch out" (pause/sortie).
export function nextSlotKind(slot: SlotKey): 'in' | 'out' {
  return slot === 'start_morning' || slot === 'start_afternoon' ? 'in' : 'out';
}

// Formate une Date dans un fuseau donné en "HH:mm" (24h, sans secondes).
// Identique à DateFormat('HH:mm').format(now) côté Flutter.
export function formatHHmm(date: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('fr-CH', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  });
  // fr-CH peut produire "09:30" ou "09 h 30" selon ICU ; on normalise.
  const parts = fmt.formatToParts(date);
  const h = parts.find(p => p.type === 'hour')?.value ?? '00';
  const m = parts.find(p => p.type === 'minute')?.value ?? '00';
  return `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
}

// "YYYY-MM-DD" dans un fuseau donné, pour la colonne day_date (DATE PostgreSQL).
export function formatDayDate(date: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  });
  return fmt.format(date); // en-CA donne YYYY-MM-DD
}

// Nom anglais complet du jour, identique à DateFormat.EEEE() (Locale par défaut).
export function formatDayOfWeek(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    timeZone,
  }).format(date);
}

// Calcule la durée travaillée en minutes à partir des 4 slots "HH:mm".
// Réplique calculateDailyTotal() de timesheet_entry.dart.
export function dailyMinutes(e: Partial<TimesheetEntry>): number {
  const diff = (a?: string | null, b?: string | null): number => {
    if (isEmpty(a) || isEmpty(b)) return 0;
    const [ah, am] = (a as string).split(':').map(Number);
    const [bh, bm] = (b as string).split(':').map(Number);
    return Math.max(0, bh * 60 + bm - (ah * 60 + am));
  };
  return (
    diff(e.start_morning, e.end_morning) +
    diff(e.start_afternoon, e.end_afternoon)
  );
}

export function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h}h${m.toString().padStart(2, '0')}`;
}

// Étiquette humaine de l'action que représente le prochain pointage.
export function actionLabel(slot: SlotKey): string {
  switch (slot) {
    case 'start_morning':
      return 'arrivée matin';
    case 'end_morning':
      return 'pause midi';
    case 'start_afternoon':
      return 'reprise après-midi';
    case 'end_afternoon':
      return 'fin de journée';
  }
}

// ---------------------------------------------------------------------------
// Aides pour la rectification de jours arbitraires (pas seulement aujourd'hui).
// ---------------------------------------------------------------------------

const pad2 = (n: number): string => n.toString().padStart(2, '0');

// Normalise une heure saisie librement vers "HH:mm".
// Accepte "8:30", "08:30", "8h30", "8h", "08.30", "0830". null si invalide.
export function parseTime(input: string): string | null {
  const raw = input.trim().toLowerCase();
  let m = /^(\d{1,2})\s*[:h.]\s*(\d{2})$/.exec(raw);
  if (!m) {
    const hOnly = /^(\d{1,2})\s*h?$/.exec(raw);
    if (hOnly) m = [raw, hOnly[1], '00'] as unknown as RegExpExecArray;
  }
  if (!m) {
    const compact = /^(\d{2})(\d{2})$/.exec(raw);
    if (compact) m = compact;
  }
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${pad2(h)}:${pad2(min)}`;
}

export function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Décale une date "YYYY-MM-DD" de n jours (arithmétique en UTC, sans dérive DST).
export function addDays(dayDate: string, n: number): string {
  const [y, m, d] = dayDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function isRealDate(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
  );
}

// Résout une date saisie librement vers "YYYY-MM-DD" dans le fuseau du serveur.
// Accepte : "today"/"aujourd'hui", "yesterday"/"hier", "avant-hier",
// "YYYY-MM-DD", "DD.MM.YYYY", "DD/MM/YYYY". null si invalide.
export function resolveDate(
  input: string | undefined,
  now: Date,
  timeZone: string,
): string | null {
  const today = formatDayDate(now, timeZone);
  if (input === undefined) return today;
  const raw = input.trim().toLowerCase();
  if (raw === '' || raw === 'today' || raw === "aujourd'hui" || raw === 'aujourdhui') {
    return today;
  }
  if (raw === 'yesterday' || raw === 'hier') return addDays(today, -1);
  if (raw === 'avant-hier' || raw === 'avant hier') return addDays(today, -2);
  if (raw === 'demain' || raw === 'tomorrow') return addDays(today, 1);

  let y: number, m: number, d: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  const eu = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(raw);
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else if (eu) {
    [y, m, d] = [Number(eu[3]), Number(eu[2]), Number(eu[1])];
  } else {
    return null;
  }
  if (!isRealDate(y, m, d)) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

// Nom anglais du jour pour une date "YYYY-MM-DD" (même format que formatDayOfWeek).
export function dayOfWeekFromDayDate(dayDate: string): string {
  const [y, m, d] = dayDate.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d, 12)));
}

export function isWeekendDayDate(dayDate: string): boolean {
  const [y, m, d] = dayDate.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  return wd === 0 || wd === 6;
}

const SLOT_LABELS: Record<SlotKey, string> = {
  start_morning: 'arrivée matin',
  end_morning: 'pause midi',
  start_afternoon: 'reprise après-midi',
  end_afternoon: 'fin de journée',
};

// Vérifie que les slots remplis sont strictement chronologiques.
// Renvoie un message d'erreur, ou null si tout est cohérent.
// Les trous sont tolérés (ex. après-midi seule lors d'une demi-journée d'absence).
export function validateSlotOrder(e: Partial<TimesheetEntry>): string | null {
  let prev: { key: SlotKey; minutes: number; value: string } | null = null;
  for (const key of SLOT_KEYS) {
    const v = e[key];
    if (isEmpty(v)) continue;
    const minutes = timeToMinutes(v as string);
    if (prev && minutes < prev.minutes) {
      return `Horaires incohérents : ${SLOT_LABELS[key]} (${v}) est avant ${SLOT_LABELS[prev.key]} (${prev.value}).`;
    }
    if (prev && minutes === prev.minutes && !(prev.key === 'end_morning' && key === 'start_afternoon')) {
      return `Horaires incohérents : ${SLOT_LABELS[key]} et ${SLOT_LABELS[prev.key]} ont la même heure (${v}).`;
    }
    prev = { key, minutes, value: v as string };
  }
  return null;
}

// Signale les demi-journées ouvertes (arrivée sans sortie ou l'inverse).
export function unpairedWarnings(e: Partial<TimesheetEntry>): string[] {
  const w: string[] = [];
  if (isEmpty(e.start_morning) !== isEmpty(e.end_morning)) {
    w.push('matin incomplet (arrivée ou pause manquante)');
  }
  if (isEmpty(e.start_afternoon) !== isEmpty(e.end_afternoon)) {
    w.push('après-midi incomplète (reprise ou fin manquante)');
  }
  return w;
}

export function hasAnyTime(e: Partial<TimesheetEntry>): boolean {
  return SLOT_KEYS.some(k => !isEmpty(e[k]));
}
