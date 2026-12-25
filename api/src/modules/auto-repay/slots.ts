import { addDays, businessDate, parseDateString, toDateString } from '../../lib/dates';
import { fromKobo, toKobo } from '../../lib/money';
import type { Instalment } from '../loans/loan.types';

const DUE_DATE_TIMES = ['08:00', '14:00', '20:00'];
const LATER_TIMES = ['08:00'];

const unpaid = (schedule: Instalment[]) => schedule.filter((instalment) => instalment.status !== 'paid');

/** The first slot after `after`: three on a due date, then 08:00 every day until everything due is paid. */
export function nextSlot(schedule: Instalment[], after: Date): Date | null {
  const dueDates = unpaid(schedule).map((instalment) => instalment.dueDate);
  if (dueDates.length === 0) {
    return null;
  }
  const firstDue = dueDates.reduce((earliest, date) => (date < earliest ? date : earliest));
  let day = businessDate(after);
  if (day < firstDue) {
    day = firstDue;
  }
  for (;;) {
    const times = dueDates.includes(day) ? DUE_DATE_TIMES : LATER_TIMES;
    const slot = times.map((time) => new Date(`${day}T${time}:00+01:00`)).find((candidate) => candidate > after);
    if (slot) {
      return slot;
    }
    day = toDateString(addDays(parseDateString(day), 1));
  }
}

/** After an outage only the latest missed slot runs. `planned` is the first one that has come. */
export function latestSlot(schedule: Instalment[], planned: Date, now: Date): Date {
  let slot = planned;
  for (;;) {
    const following = nextSlot(schedule, slot);
    if (!following || following > now) {
      return slot;
    }
    slot = following;
  }
}

/** Everything still owed on instalments due on or before `day`, with the late fees charged so far. */
export function dueBy(schedule: Instalment[], day: string): number {
  return fromKobo(
    unpaid(schedule)
      .filter((instalment) => instalment.dueDate <= day)
      .reduce((total, instalment) => total + toKobo(instalment.amount) - toKobo(instalment.amountPaid), 0),
  );
}
