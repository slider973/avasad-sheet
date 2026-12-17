import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AuthContext } from './auth.js';
import {
  PERIOD_FULL_DAY,
  PERIOD_HALF_DAY,
  SLOT_KEYS,
  TimesheetEntry,
  actionLabel,
  addDays,
  currentState,
  dailyMinutes,
  dayOfWeekFromDayDate,
  formatDayDate,
  formatHHmm,
  formatMinutes,
  hasAnyTime,
  isEmpty,
  isWeekendDayDate,
  nextSlot,
  nextSlotKind,
  parseTime,
  resolveDate,
  timeToMinutes,
  unpairedWarnings,
  validateSlotOrder,
} from './pointage_logic.js';
import {
  AbsenceDbType,
  EntryPatch,
  deleteAbsencesForDay,
  deleteEntry,
  getEntry,
  getOrCreateEntry,
  getOrCreateTodayEntry,
  listAbsences,
  listActiveValidations,
  listEntries,
  replaceAbsenceForDay,
  updateEntry,
  updateSlot,
} from './timesheet_repo.js';

const TZ = process.env.TIMEZONE || 'Europe/Zurich';

// Plage maximale pour les outils qui parcourent plusieurs jours.
const MAX_RANGE_DAYS = 92;

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

function text(t: string): ToolResult {
  return { content: [{ type: 'text' as const, text: t }] };
}

function fail(t: string): ToolResult {
  return { isError: true, content: [{ type: 'text' as const, text: t }] };
}

const DATE_HELP =
  'Format YYYY-MM-DD (ou JJ.MM.AAAA, "today", "yesterday", "hier", "avant-hier").';
const TIME_HELP = 'Format HH:mm sur 24 h (ex. "08:30"). "8h30" est accepté.';

const FR_DAYS: Record<string, string> = {
  Monday: 'lundi',
  Tuesday: 'mardi',
  Wednesday: 'mercredi',
  Thursday: 'jeudi',
  Friday: 'vendredi',
  Saturday: 'samedi',
  Sunday: 'dimanche',
};

function frDay(dayDate: string): string {
  return FR_DAYS[dayOfWeekFromDayDate(dayDate)] ?? '';
}

const ABSENCE_TYPES = {
  conges: { db: 'vacation' as AbsenceDbType, label: 'Congés' },
  maladie: { db: 'sick' as AbsenceDbType, label: 'Maladie' },
  ferie: { db: 'holiday' as AbsenceDbType, label: 'Jour férié' },
  autre: { db: 'other' as AbsenceDbType, label: 'Autre' },
};
type AbsenceKind = keyof typeof ABSENCE_TYPES;

// Même règle que SignalerAbsencePeriodeUsecase côté Flutter : congés et
// « autre » stockent le libellé seul, les autres motifs « Libellé: raison ».
function absenceReasonFor(kind: AbsenceKind, reason: string): string {
  const label = ABSENCE_TYPES[kind].label;
  if (kind === 'conges' || kind === 'autre' || reason === '') return label;
  return `${label}: ${reason}`;
}

function slotsLine(e: Partial<TimesheetEntry>): string {
  const v = (s: string | null | undefined) => (isEmpty(s) ? '—' : (s as string));
  return `${v(e.start_morning)}→${v(e.end_morning)} | ${v(e.start_afternoon)}→${v(e.end_afternoon)}`;
}

function describeDay(e: TimesheetEntry): string {
  const lines = [
    `Date : ${e.day_date} (${frDay(e.day_date)})`,
    `  Matin      : ${e.start_morning || '—'} → ${e.end_morning || '—'}`,
    `  Après-midi : ${e.start_afternoon || '—'} → ${e.end_afternoon || '—'}`,
    `Total : ${formatMinutes(dailyMinutes(e))}`,
  ];
  if (!isEmpty(e.absence_reason)) {
    lines.push(`Absence : ${e.absence_reason}${isEmpty(e.period) ? '' : ` (${e.period})`}`);
  }
  if (!isEmpty(e.comment)) lines.push(`Commentaire : ${e.comment}`);
  const warns = unpairedWarnings(e);
  if (warns.length) lines.push(`⚠ ${warns.join(' ; ')}`);
  return lines.join('\n');
}

function compactDay(e: TimesheetEntry): string {
  const parts = [
    `${e.day_date} ${frDay(e.day_date).slice(0, 3)}`,
    slotsLine(e),
    formatMinutes(dailyMinutes(e)),
  ];
  if (!isEmpty(e.absence_reason)) {
    parts.push(`absence: ${e.absence_reason}${isEmpty(e.period) ? '' : ` (${e.period})`}`);
  }
  if (!isEmpty(e.comment)) parts.push(`« ${e.comment} »`);
  return parts.join('  ');
}

// Avertit si la période a déjà été envoyée en validation : le PDF signé ne
// reflète pas la rectification.
async function validationWarning(
  userId: string,
  from: string,
  to: string,
): Promise<string> {
  const rows = await listActiveValidations(userId, from, to);
  if (rows.length === 0) return '';
  const desc = rows
    .map(
      r =>
        `${r.period_start} → ${r.period_end} (${r.status === 'approved' ? 'approuvée' : 'en attente'})`,
    )
    .join(', ');
  return (
    `\n⚠ Une demande de validation couvre cette période : ${desc}. ` +
    'Le relevé PDF déjà généré ne contient pas cette modification ; il faudra le régénérer depuis l\'app.'
  );
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

function listOrRange(days: string[]): string {
  return days.length <= 7 ? days.join(', ') : `${days[0]} → ${days[days.length - 1]}`;
}

async function performPunch(
  ctx: AuthContext,
  expected: 'in' | 'out' | 'any',
): Promise<ToolResult> {
  const now = new Date();
  const entry = await getOrCreateTodayEntry(ctx.userId, now, TZ);
  const slot = nextSlot(entry);

  if (slot === null) {
    return fail(
      'Journée déjà complète : les 4 slots sont remplis. Utilise `status` pour voir le détail, ou `set_day` pour rectifier.',
    );
  }

  const kind = nextSlotKind(slot);
  if (expected !== 'any' && kind !== expected) {
    const wanted = expected === 'in' ? 'arrivée' : 'sortie';
    return fail(
      `Action incohérente : tu demandes un punch ${wanted}, mais le prochain pointage attendu est « ${actionLabel(slot)} ». Utilise l'outil approprié ou \`status\`.`,
    );
  }

  const hhmm = formatHHmm(now, TZ);
  const updated = await updateSlot(ctx.userId, entry.id!, slot, hhmm);
  const minutes = dailyMinutes(updated);

  return text(
    `✓ Pointé : ${actionLabel(slot)} à ${hhmm}\n` +
      `État : ${currentState(updated)}\n` +
      `Total du jour : ${formatMinutes(minutes)}`,
  );
}

export function registerTools(server: McpServer, ctx: AuthContext) {
  // -------------------------------------------------------------------------
  // Pointage en direct (aujourd'hui, heure courante)
  // -------------------------------------------------------------------------

  server.tool(
    'punch_in',
    'Pointe une arrivée MAINTENANT (début de matinée ou reprise après pause). ' +
      'Détermine automatiquement le slot à remplir selon l\'état du jour.',
    {},
    async () => performPunch(ctx, 'in'),
  );

  server.tool(
    'punch_out',
    'Pointe une sortie MAINTENANT (pause de midi ou fin de journée). ' +
      'Détermine automatiquement le slot à remplir selon l\'état du jour.',
    {},
    async () => performPunch(ctx, 'out'),
  );

  server.tool(
    'punch',
    'Pointe MAINTENANT le prochain événement du jour, quelle que soit sa nature ' +
      '(arrivée, pause, reprise, sortie). À utiliser quand tu veux juste pointer ' +
      'sans te soucier de l\'état actuel.',
    {},
    async () => performPunch(ctx, 'any'),
  );

  server.tool(
    'punch_at',
    'Pointe le prochain événement à une heure précise (oubli de pointage). ' +
      'Remplit le prochain slot vide du jour indiqué (aujourd\'hui par défaut), ' +
      'dans l\'ordre arrivée → pause → reprise → fin. Pour corriger un slot déjà ' +
      'rempli, utilise `set_day`.',
    {
      time: z.string().describe(`Heure du pointage. ${TIME_HELP}`),
      date: z.string().optional().describe(`Jour concerné, aujourd'hui par défaut. ${DATE_HELP}`),
    },
    async ({ time, date }) => {
      const now = new Date();
      const dayDate = resolveDate(date, now, TZ);
      if (!dayDate) return fail(`Date invalide : « ${date} ». ${DATE_HELP}`);
      const hhmm = parseTime(time);
      if (!hhmm) return fail(`Heure invalide : « ${time} ». ${TIME_HELP}`);

      const today = formatDayDate(now, TZ);
      if (dayDate > today) return fail('Impossible de pointer un jour futur.');
      if (dayDate === today && timeToMinutes(hhmm) > timeToMinutes(formatHHmm(now, TZ))) {
        return fail(`Impossible de pointer dans le futur (${hhmm} n'est pas encore passé).`);
      }

      const existing = await getEntry(ctx.userId, dayDate);
      const slot = nextSlot(existing ?? {});
      if (slot === null) {
        return fail(
          `Journée du ${dayDate} déjà complète (${slotsLine(existing ?? {})}). Utilise \`set_day\` pour rectifier un horaire.`,
        );
      }
      const orderErr = validateSlotOrder({ ...(existing ?? {}), [slot]: hhmm });
      if (orderErr) return fail(orderErr);

      const entry = existing ?? (await getOrCreateEntry(ctx.userId, dayDate));
      const updated = await updateSlot(ctx.userId, entry.id!, slot, hhmm);
      return text(
        `✓ Pointé : ${actionLabel(slot)} à ${hhmm} le ${dayDate}\n` +
          describeDay(updated) +
          (await validationWarning(ctx.userId, dayDate, dayDate)),
      );
    },
  );

  // -------------------------------------------------------------------------
  // Consultation
  // -------------------------------------------------------------------------

  server.tool(
    'status',
    'Renvoie l\'état du pointage du jour : les 4 slots, l\'état courant et le total travaillé.',
    {},
    async () => {
      const entry = await getOrCreateTodayEntry(ctx.userId, new Date(), TZ);
      const minutes = dailyMinutes(entry);
      const slot = nextSlot(entry);
      const lines = [
        `Date : ${entry.day_date} (${entry.day_of_week ?? ''})`,
        `État : ${currentState(entry)}`,
        `  Matin     : ${entry.start_morning || '—'} → ${entry.end_morning || '—'}`,
        `  Après-midi: ${entry.start_afternoon || '—'} → ${entry.end_afternoon || '—'}`,
        `Total : ${formatMinutes(minutes)}`,
        slot
          ? `Prochain pointage attendu : ${actionLabel(slot)}`
          : 'Journée complète.',
      ];
      return text(lines.join('\n'));
    },
  );

  server.tool(
    'today_summary',
    'Résumé court et lisible de la journée en cours.',
    {},
    async () => {
      const entry = await getOrCreateTodayEntry(ctx.userId, new Date(), TZ);
      const minutes = dailyMinutes(entry);
      return text(
        `${entry.day_of_week} ${entry.day_date} — ${currentState(entry)} — ${formatMinutes(minutes)} travaillées`,
      );
    },
  );

  server.tool(
    'get_day',
    'Détail d\'un jour précis : les 4 horaires, le total, l\'absence et le commentaire. ' +
      'Lecture seule, ne crée rien. À appeler avant de rectifier un jour.',
    {
      date: z.string().optional().describe(`Jour à consulter, aujourd'hui par défaut. ${DATE_HELP}`),
    },
    async ({ date }) => {
      const dayDate = resolveDate(date, new Date(), TZ);
      if (!dayDate) return fail(`Date invalide : « ${date} ». ${DATE_HELP}`);
      const entry = await getEntry(ctx.userId, dayDate);
      if (!entry) {
        return text(`${dayDate} (${frDay(dayDate)}) : aucune saisie pour ce jour.`);
      }
      return text(describeDay(entry));
    },
  );

  server.tool(
    'list_days',
    'Liste les jours saisis sur une période (une ligne par jour : horaires, total, ' +
      'absence, commentaire) et signale les jours ouvrés sans saisie ou incomplets. ' +
      `Maximum ${MAX_RANGE_DAYS} jours.`,
    {
      from: z.string().describe(`Premier jour de la période. ${DATE_HELP}`),
      to: z.string().optional().describe(`Dernier jour inclus, aujourd'hui par défaut. ${DATE_HELP}`),
    },
    async ({ from, to }) => {
      const now = new Date();
      const start = resolveDate(from, now, TZ);
      if (!start) return fail(`Date de début invalide : « ${from} ». ${DATE_HELP}`);
      const end = resolveDate(to, now, TZ);
      if (!end) return fail(`Date de fin invalide : « ${to} ». ${DATE_HELP}`);
      if (end < start) return fail('La date de fin est avant la date de début.');
      if (daysBetween(start, end) >= MAX_RANGE_DAYS) {
        return fail(`Période trop longue : maximum ${MAX_RANGE_DAYS} jours.`);
      }
      return text(await renderRange(ctx.userId, start, end, now));
    },
  );

  server.tool(
    'month_summary',
    'Résumé d\'un mois civil : total travaillé, jours travaillés, absences, ' +
      'jours ouvrés sans saisie ou incomplets, puis le détail jour par jour.',
    {
      year: z.number().int().min(2000).max(2100).optional().describe('Année, année courante par défaut.'),
      month: z.number().int().min(1).max(12).optional().describe('Mois de 1 à 12, mois courant par défaut.'),
    },
    async ({ year, month }) => {
      const now = new Date();
      const today = formatDayDate(now, TZ);
      const y = year ?? Number(today.slice(0, 4));
      const m = month ?? Number(today.slice(5, 7));
      const mm = m.toString().padStart(2, '0');
      const start = `${y}-${mm}-01`;
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const end = `${y}-${mm}-${lastDay.toString().padStart(2, '0')}`;
      return text(await renderRange(ctx.userId, start, end, now));
    },
  );

  server.tool(
    'server_now',
    'Retourne la date, l\'heure et le fuseau horaire du serveur MCP. ' +
      'Utile pour résoudre « hier », « lundi dernier », etc. avant de rectifier un jour.',
    {},
    async () => {
      const now = new Date();
      const today = formatDayDate(now, TZ);
      return text(
        `Maintenant : ${today} (${frDay(today)}) ${formatHHmm(now, TZ)} (${TZ})\n` +
          `ISO UTC : ${now.toISOString()}`,
      );
    },
  );

  // -------------------------------------------------------------------------
  // Rectification
  // -------------------------------------------------------------------------

  const slotArg = (label: string) =>
    z
      .string()
      .optional()
      .describe(
        `${label}. ${TIME_HELP} Chaîne vide "" pour effacer cet horaire. Omis = inchangé.`,
      );

  server.tool(
    'set_day',
    'Rectifie ou saisit les horaires d\'un jour (passé ou aujourd\'hui). Seuls les ' +
      'champs fournis sont modifiés ; les autres restent tels quels. Crée la journée ' +
      'si elle n\'existe pas. Vérifie que les horaires sont chronologiques. ' +
      'Exemples : corriger une arrivée → {date, start_morning:"08:15"} ; saisir une ' +
      'journée oubliée → les 4 horaires ; effacer la fin de journée → {date, end_afternoon:""}.',
    {
      date: z.string().describe(`Jour à rectifier. ${DATE_HELP}`),
      start_morning: slotArg('Arrivée du matin'),
      end_morning: slotArg('Début de la pause de midi'),
      start_afternoon: slotArg('Reprise de l\'après-midi'),
      end_afternoon: slotArg('Fin de journée'),
      comment: z
        .string()
        .optional()
        .describe('Commentaire libre sur la journée (colonne « Commentaires » du relevé PDF). "" pour l\'effacer. Omis = inchangé.'),
    },
    async args => {
      const now = new Date();
      const dayDate = resolveDate(args.date, now, TZ);
      if (!dayDate) return fail(`Date invalide : « ${args.date} ». ${DATE_HELP}`);

      const patch: EntryPatch = {};
      for (const key of SLOT_KEYS) {
        const raw = args[key];
        if (raw === undefined) continue;
        if (raw.trim() === '') {
          patch[key] = '';
          continue;
        }
        const hhmm = parseTime(raw);
        if (!hhmm) return fail(`Heure invalide pour ${key} : « ${raw} ». ${TIME_HELP}`);
        patch[key] = hhmm;
      }
      if (args.comment !== undefined) patch.comment = args.comment.trim();

      if (Object.keys(patch).length === 0) {
        return fail('Rien à modifier : fournis au moins un horaire ou un commentaire.');
      }

      const today = formatDayDate(now, TZ);
      const setsTime = SLOT_KEYS.some(k => !isEmpty(patch[k]));
      if (setsTime && dayDate > today) {
        return fail('Impossible de saisir des horaires sur un jour futur.');
      }
      if (dayDate === today) {
        const nowMin = timeToMinutes(formatHHmm(now, TZ));
        const future = SLOT_KEYS.find(
          k => !isEmpty(patch[k]) && timeToMinutes(patch[k] as string) > nowMin,
        );
        if (future) {
          return fail(`Impossible de saisir une heure future pour aujourd'hui (${future} = ${patch[future]}).`);
        }
      }

      const existing = await getEntry(ctx.userId, dayDate);
      const merged = { ...(existing ?? {}), ...patch };
      const orderErr = validateSlotOrder(merged);
      if (orderErr) return fail(orderErr);

      const before = existing ? slotsLine(existing) : 'aucune saisie';
      const entry = existing ?? (await getOrCreateEntry(ctx.userId, dayDate));
      const updated = await updateEntry(ctx.userId, entry.id!, patch);

      return text(
        `✓ Journée du ${dayDate} rectifiée\n` +
          `Avant : ${before}\n` +
          describeDay(updated) +
          (await validationWarning(ctx.userId, dayDate, dayDate)),
      );
    },
  );

  server.tool(
    'set_comment',
    'Ajoute, remplace ou efface le commentaire d\'un jour (justification d\'un horaire ' +
      'inhabituel, déplacement, intervention…). Crée la journée si elle n\'existe pas.',
    {
      date: z.string().optional().describe(`Jour concerné, aujourd'hui par défaut. ${DATE_HELP}`),
      comment: z.string().describe('Texte du commentaire. "" pour l\'effacer.'),
    },
    async ({ date, comment }) => {
      const dayDate = resolveDate(date, new Date(), TZ);
      if (!dayDate) return fail(`Date invalide : « ${date} ». ${DATE_HELP}`);
      const value = comment.trim();

      const existing = await getEntry(ctx.userId, dayDate);
      if (!existing && value === '') {
        return text(`${dayDate} : aucune saisie, rien à effacer.`);
      }
      const entry = existing ?? (await getOrCreateEntry(ctx.userId, dayDate));
      const updated = await updateEntry(ctx.userId, entry.id!, { comment: value });
      return text(
        `✓ Commentaire ${value === '' ? 'effacé' : 'enregistré'} pour le ${dayDate}\n` +
          describeDay(updated) +
          (await validationWarning(ctx.userId, dayDate, dayDate)),
      );
    },
  );

  server.tool(
    'set_absence',
    'Déclare une absence sur un jour ou une période (congés, maladie, jour férié, autre). ' +
      'Les samedis et dimanches sont ignorés, comme dans l\'app. Remplace l\'absence ' +
      'existante de chaque jour concerné. Les horaires déjà saisis sont conservés : ' +
      'pour une demi-journée, saisis ensuite les heures travaillées avec `set_day`. ' +
      'Les dates futures sont autorisées (congés planifiés).',
    {
      from: z.string().describe(`Premier jour d'absence. ${DATE_HELP}`),
      to: z.string().optional().describe(`Dernier jour d'absence inclus. Par défaut = from (un seul jour). ${DATE_HELP}`),
      type: z
        .enum(['conges', 'maladie', 'ferie', 'autre'])
        .describe('Motif : conges (vacances), maladie, ferie (jour férié), autre.'),
      reason: z.string().optional().describe('Précision libre (ex. « grippe », « déménagement »).'),
      period: z
        .enum(['full_day', 'half_day'])
        .optional()
        .describe('full_day (journée complète, défaut) ou half_day (demi-journée).'),
    },
    async ({ from, to, type, reason, period }) => {
      const now = new Date();
      const start = resolveDate(from, now, TZ);
      if (!start) return fail(`Date de début invalide : « ${from} ». ${DATE_HELP}`);
      const end = to === undefined ? start : resolveDate(to, now, TZ);
      if (!end) return fail(`Date de fin invalide : « ${to} ». ${DATE_HELP}`);
      if (end < start) return fail('La date de fin est avant la date de début.');
      if (daysBetween(start, end) >= MAX_RANGE_DAYS) {
        return fail(`Période trop longue : maximum ${MAX_RANGE_DAYS} jours.`);
      }

      const kind = type as AbsenceKind;
      const motif = (reason ?? '').trim();
      const absenceReason = absenceReasonFor(kind, motif);
      const periodLabel = period === 'half_day' ? PERIOD_HALF_DAY : PERIOD_FULL_DAY;

      const done: string[] = [];
      let skipped = 0;
      const withTimes: string[] = [];
      for (let d = start; d <= end; d = addDays(d, 1)) {
        if (isWeekendDayDate(d)) {
          skipped++;
          continue;
        }
        const entry = await getOrCreateEntry(ctx.userId, d);
        await updateEntry(ctx.userId, entry.id!, {
          absence_reason: absenceReason,
          period: periodLabel,
        });
        await replaceAbsenceForDay(ctx.userId, entry.id!, d, ABSENCE_TYPES[kind].db, motif);
        done.push(d);
        if (period !== 'half_day' && hasAnyTime(entry)) withTimes.push(d);
      }

      if (done.length === 0) {
        return fail('Aucun jour ouvré dans cette période (uniquement des week-ends) : rien n\'a été enregistré.');
      }

      const lines = [
        `✓ Absence « ${absenceReason} » (${periodLabel}) enregistrée sur ${done.length} jour(s) : ${listOrRange(done)}`,
      ];
      if (skipped) lines.push(`Week-ends ignorés : ${skipped} jour(s).`);
      if (withTimes.length) {
        lines.push(
          `⚠ Des horaires étaient déjà saisis et ont été conservés le : ${withTimes.join(', ')}. ` +
            'Efface-les avec `set_day` si la journée n\'a pas été travaillée.',
        );
      }
      return text(lines.join('\n') + (await validationWarning(ctx.userId, start, end)));
    },
  );

  server.tool(
    'remove_absence',
    'Retire l\'absence d\'un jour ou d\'une période. Les horaires et commentaires sont ' +
      'conservés ; une journée qui ne contient plus rien est supprimée.',
    {
      from: z.string().describe(`Premier jour concerné. ${DATE_HELP}`),
      to: z.string().optional().describe(`Dernier jour inclus. Par défaut = from. ${DATE_HELP}`),
    },
    async ({ from, to }) => {
      const now = new Date();
      const start = resolveDate(from, now, TZ);
      if (!start) return fail(`Date de début invalide : « ${from} ». ${DATE_HELP}`);
      const end = to === undefined ? start : resolveDate(to, now, TZ);
      if (!end) return fail(`Date de fin invalide : « ${to} ». ${DATE_HELP}`);
      if (end < start) return fail('La date de fin est avant la date de début.');
      if (daysBetween(start, end) >= MAX_RANGE_DAYS) {
        return fail(`Période trop longue : maximum ${MAX_RANGE_DAYS} jours.`);
      }

      const entries = await listEntries(ctx.userId, start, end);
      const removed: string[] = [];
      for (const e of entries) {
        if (isEmpty(e.absence_reason) && isEmpty(e.period)) continue;
        if (!hasAnyTime(e) && isEmpty(e.comment)) {
          await deleteEntry(ctx.userId, e.id!, e.day_date);
        } else {
          await deleteAbsencesForDay(ctx.userId, e.id!, e.day_date);
          await updateEntry(ctx.userId, e.id!, { absence_reason: '', period: '' });
        }
        removed.push(e.day_date);
      }

      if (removed.length === 0) {
        return text(`Aucune absence trouvée entre ${start} et ${end}.`);
      }
      return text(
        `✓ Absence retirée sur ${removed.length} jour(s) : ${listOrRange(removed)}` +
          (await validationWarning(ctx.userId, start, end)),
      );
    },
  );

  server.tool(
    'delete_day',
    'Supprime entièrement la saisie d\'un jour (horaires, absence, commentaire). ' +
      'IRRÉVERSIBLE. Appelle d\'abord sans `confirm` pour voir ce qui serait supprimé, ' +
      'puis avec confirm:true une fois que l\'utilisateur a validé. Pour seulement ' +
      'corriger un horaire, préfère `set_day`.',
    {
      date: z.string().describe(`Jour à supprimer. ${DATE_HELP}`),
      confirm: z.boolean().optional().describe('true pour supprimer réellement. Sans cela, simple aperçu.'),
    },
    async ({ date, confirm }) => {
      const dayDate = resolveDate(date, new Date(), TZ);
      if (!dayDate) return fail(`Date invalide : « ${date} ». ${DATE_HELP}`);
      const entry = await getEntry(ctx.userId, dayDate);
      if (!entry) return text(`${dayDate} : aucune saisie, rien à supprimer.`);

      if (confirm !== true) {
        return text(
          'Aperçu — rien n\'a été supprimé. Voici ce qui serait effacé :\n' +
            describeDay(entry) +
            '\nRappelle `delete_day` avec confirm:true pour supprimer définitivement.',
        );
      }

      await deleteEntry(ctx.userId, entry.id!, dayDate);
      return text(
        `✓ Journée du ${dayDate} supprimée (elle contenait : ${slotsLine(entry)}` +
          `${isEmpty(entry.absence_reason) ? '' : `, absence ${entry.absence_reason}`}).` +
          (await validationWarning(ctx.userId, dayDate, dayDate)),
      );
    },
  );
}

// Rendu commun à list_days et month_summary.
async function renderRange(
  userId: string,
  start: string,
  end: string,
  now: Date,
): Promise<string> {
  const [entries, absences] = await Promise.all([
    listEntries(userId, start, end),
    listAbsences(userId, start, end),
  ]);
  const today = formatDayDate(now, TZ);
  const byDate = new Map(entries.map(e => [e.day_date, e]));

  let total = 0;
  let worked = 0;
  let absenceDays = 0;
  const incomplete: string[] = [];
  const missing: string[] = [];

  for (let d = start; d <= end; d = addDays(d, 1)) {
    const e = byDate.get(d);
    const hasAbsence = !!e && !isEmpty(e.absence_reason);
    if (e) {
      const minutes = dailyMinutes(e);
      total += minutes;
      if (minutes > 0) worked++;
      if (hasAbsence) absenceDays++;
      if (unpairedWarnings(e).length && d !== today) incomplete.push(d);
    }
    const empty = !e || (!hasAnyTime(e) && !hasAbsence);
    if (empty && !isWeekendDayDate(d) && d <= today) missing.push(d);
  }

  const lines = [
    `Période : ${start} → ${end}`,
    `Total travaillé : ${formatMinutes(total)} sur ${worked} jour(s)`,
    `Jours d'absence : ${absenceDays}`,
  ];
  if (incomplete.length) {
    lines.push(`⚠ Jours incomplets (un pointage manque) : ${incomplete.join(', ')}`);
  }
  if (missing.length) {
    lines.push(`⚠ Jours ouvrés sans saisie : ${missing.join(', ')}`);
  }
  // Absences sans journée rattachée dans la période (lignes anciennes) : on les
  // montre pour qu'elles ne passent pas inaperçues.
  const orphanAbsences = absences.filter(
    a => !a.timesheet_entry_id || !entries.some(e => e.id === a.timesheet_entry_id),
  );
  if (orphanAbsences.length) {
    lines.push(
      'Absences enregistrées sans journée associée : ' +
        orphanAbsences
          .map(a => `${a.start_date}${a.end_date !== a.start_date ? `→${a.end_date}` : ''} (${a.type})`)
          .join(', '),
    );
  }
  lines.push('');
  if (entries.length === 0) {
    lines.push('Aucune saisie sur cette période.');
  } else {
    for (const e of entries) lines.push(compactDay(e));
  }
  return lines.join('\n');
}
