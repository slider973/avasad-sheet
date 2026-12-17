import { supabase } from './supabase.js';
import {
  TimesheetEntry,
  dayOfWeekFromDayDate,
  formatDayDate,
  isWeekendDayDate,
} from './pointage_logic.js';

// Toutes les requêtes filtrent par user_id : le serveur tourne avec la
// service-role key, RLS ne protège donc pas — c'est ce filtre qui cloisonne.

export type AbsenceDbType = 'vacation' | 'sick' | 'holiday' | 'other';

export interface AbsenceRow {
  id: string;
  timesheet_entry_id: string | null;
  start_date: string;
  end_date: string;
  type: string;
  motif: string | null;
}

export interface ValidationRow {
  period_start: string;
  period_end: string;
  status: string;
}

export type EntryPatch = Partial<
  Pick<
    TimesheetEntry,
    | 'start_morning'
    | 'end_morning'
    | 'start_afternoon'
    | 'end_afternoon'
    | 'absence_reason'
    | 'period'
    | 'comment'
  >
>;

export async function getEntry(
  userId: string,
  dayDate: string,
): Promise<TimesheetEntry | null> {
  const { data, error } = await supabase()
    .from('timesheet_entries')
    .select('*')
    .eq('user_id', userId)
    .eq('day_date', dayDate)
    .maybeSingle();
  if (error) throw error;
  return (data as TimesheetEntry | null) ?? null;
}

export async function getOrCreateEntry(
  userId: string,
  dayDate: string,
): Promise<TimesheetEntry> {
  const existing = await getEntry(userId, dayDate);
  if (existing) return existing;

  const fresh = {
    user_id: userId,
    day_date: dayDate,
    day_of_week: dayOfWeekFromDayDate(dayDate),
    start_morning: '',
    end_morning: '',
    start_afternoon: '',
    end_afternoon: '',
    is_weekend_day: isWeekendDayDate(dayDate),
  };

  const { data: inserted, error: insErr } = await supabase()
    .from('timesheet_entries')
    .insert(fresh)
    .select('*')
    .single();

  if (insErr) {
    // 23505 : un autre appareil vient de créer la ligne du même jour
    // (contrainte unique user_id + day_date). On relit simplement.
    if ((insErr as { code?: string }).code === '23505') {
      const again = await getEntry(userId, dayDate);
      if (again) return again;
    }
    throw insErr;
  }
  return inserted as TimesheetEntry;
}

export async function getOrCreateTodayEntry(
  userId: string,
  now: Date,
  timeZone: string,
): Promise<TimesheetEntry> {
  return getOrCreateEntry(userId, formatDayDate(now, timeZone));
}

export async function updateEntry(
  userId: string,
  entryId: string,
  patch: EntryPatch,
): Promise<TimesheetEntry> {
  const { data, error } = await supabase()
    .from('timesheet_entries')
    .update(patch)
    .eq('id', entryId)
    .eq('user_id', userId)
    .select('*')
    .single();
  if (error) throw error;
  return data as TimesheetEntry;
}

export async function updateSlot(
  userId: string,
  entryId: string,
  slot: string,
  value: string,
): Promise<TimesheetEntry> {
  return updateEntry(userId, entryId, { [slot]: value } as EntryPatch);
}

export async function listEntries(
  userId: string,
  from: string,
  to: string,
): Promise<TimesheetEntry[]> {
  const { data, error } = await supabase()
    .from('timesheet_entries')
    .select('*')
    .eq('user_id', userId)
    .gte('day_date', from)
    .lte('day_date', to)
    .order('day_date', { ascending: true });
  if (error) throw error;
  return (data ?? []) as TimesheetEntry[];
}

// Absences qui recouvrent [from, to].
export async function listAbsences(
  userId: string,
  from: string,
  to: string,
): Promise<AbsenceRow[]> {
  const { data, error } = await supabase()
    .from('absences')
    .select('id, timesheet_entry_id, start_date, end_date, type, motif')
    .eq('user_id', userId)
    .lte('start_date', to)
    .gte('end_date', from)
    .order('start_date', { ascending: true });
  if (error) throw error;
  return (data ?? []) as AbsenceRow[];
}

// Supprime les absences rattachées à une entrée, plus les absences d'un seul
// jour sans rattachement (lignes migrées d'Isar) — même nettoyage que
// saveTimeSheet() côté Flutter.
export async function deleteAbsencesForDay(
  userId: string,
  entryId: string,
  dayDate: string,
): Promise<void> {
  const sb = supabase();
  const linked = await sb
    .from('absences')
    .delete()
    .eq('user_id', userId)
    .eq('timesheet_entry_id', entryId);
  if (linked.error) throw linked.error;

  const orphan = await sb
    .from('absences')
    .delete()
    .eq('user_id', userId)
    .is('timesheet_entry_id', null)
    .eq('start_date', dayDate)
    .eq('end_date', dayDate);
  if (orphan.error) throw orphan.error;
}

export async function replaceAbsenceForDay(
  userId: string,
  entryId: string,
  dayDate: string,
  type: AbsenceDbType,
  motif: string,
): Promise<void> {
  await deleteAbsencesForDay(userId, entryId, dayDate);
  const { error } = await supabase().from('absences').insert({
    user_id: userId,
    timesheet_entry_id: entryId,
    start_date: dayDate,
    end_date: dayDate,
    type,
    motif,
  });
  if (error) throw error;
}

export async function deleteEntry(
  userId: string,
  entryId: string,
  dayDate: string,
): Promise<void> {
  await deleteAbsencesForDay(userId, entryId, dayDate);
  const { error } = await supabase()
    .from('timesheet_entries')
    .delete()
    .eq('id', entryId)
    .eq('user_id', userId);
  if (error) throw error;
}

// Demandes de validation (en attente ou approuvées) qui recouvrent [from, to].
// Sert uniquement à avertir : une rectification après envoi au manager ne met
// pas à jour le PDF déjà généré.
export async function listActiveValidations(
  userId: string,
  from: string,
  to: string,
): Promise<ValidationRow[]> {
  const { data, error } = await supabase()
    .from('validation_requests')
    .select('period_start, period_end, status')
    .eq('employee_id', userId)
    .in('status', ['pending', 'approved'])
    .lte('period_start', to)
    .gte('period_end', from);
  if (error) {
    // Avertissement best-effort : ne jamais bloquer une rectification pour ça.
    console.error('[mcp] lecture validation_requests impossible:', error.message);
    return [];
  }
  return (data ?? []) as ValidationRow[];
}
