import { venueDateTime } from './venue-time.js';

/** How far ahead dates can be selected. SEB's price list (booking horizon) runs about six months. */
export const SCAN_HORIZON_MONTHS = 6;
/** Baltic Tennis only receives selected dates this close; its calendar range beyond that is unknown. */
export const BT_HORIZON_DAYS = 14;

/** Calendar dates use the courts' timezone, independent of the host timezone. */
export function scanDateBounds(now = new Date(), months = SCAN_HORIZON_MONTHS) {
  const today = venueDateTime(now).date;
  const base = new Date(`${today}T12:00:00Z`);
  const day = (offset: number) => {const date = new Date(base); date.setUTCDate(date.getUTCDate()+offset); return date.toISOString().slice(0,10);};
  const end = new Date(base);
  const originalDay = end.getUTCDate();
  end.setUTCDate(1); end.setUTCMonth(end.getUTCMonth()+months+1); end.setUTCDate(0);
  end.setUTCDate(Math.min(originalDay,end.getUTCDate()));
  return {today,tomorrow:day(1),btEnd:day(BT_HORIZON_DAYS),lastDate:end.toISOString().slice(0,10),day};
}

/** Selected dates that are still scannable: from tomorrow through the horizon, sorted and unique. */
export function scanDatePlan(options: {scan_dates: string[]}, now = new Date()) {
  const bounds = scanDateBounds(now);
  const dates = [...new Set(options.scan_dates)].filter(date => date >= bounds.tomorrow && date <= bounds.lastDate).sort();
  return {dates, btDates: dates.filter(date => date <= bounds.btEnd), lastDate: bounds.lastDate};
}
