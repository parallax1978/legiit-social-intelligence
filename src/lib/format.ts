/**
 * Display formatting shared by every surface. Pure and deterministic: every function that
 * depends on "now" takes it as an argument, so server and browser render the same text.
 */

/** 1234 → "1,234"; 12_400 → "12.4K"; 3_200_000 → "3.2M". Unknown → "—". */
export function compact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs < 10_000) return Math.round(n).toLocaleString("en-US");
  if (abs < 1_000_000) return `${trim(n / 1_000, abs < 100_000 ? 1 : 0)}K`;
  if (abs < 1_000_000_000) return `${trim(n / 1_000_000, abs < 100_000_000 ? 1 : 0)}M`;
  return `${trim(n / 1_000_000_000, 1)}B`;
}

function trim(value: number, digits: number): string {
  const s = value.toFixed(digits);
  return digits > 0 ? s.replace(/\.0$/, "") : s;
}

/** 0.0432 → "4.3%". Unknown → "—". */
export function percent(fraction: number | null | undefined, digits = 1): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return "—";
  const v = fraction * 100;
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(digits)}%`;
}

/** 31.4 → "31×"; 3.24 → "3.2×". Unknown → "—". */
export function multiple(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  return `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1).replace(/\.0$/, "")}×`;
}

/** "$0.0421" for small amounts, "$12.40" otherwise. */
export function usd(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return "—";
  if (amount === 0) return "$0.00";
  if (Math.abs(amount) < 0.01) return `$${amount.toFixed(4)}`;
  if (Math.abs(amount) < 1) return `$${amount.toFixed(3)}`;
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "Dec 9, 2026" (UTC, so server and browser agree). */
export function dateUTC(value: string | Date | null | undefined): string {
  const d = toDate(value);
  if (!d) return "—";
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** "Dec 9, 2026, 14:05 UTC" */
export function dateTimeUTC(value: string | Date | null | undefined): string {
  const d = toDate(value);
  if (!d) return "—";
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${dateUTC(d)}, ${hh}:${mm} UTC`;
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago", then the date. */
export function timeAgo(value: string | Date | null | undefined, now: Date): string {
  const d = toDate(value);
  if (!d) return "—";
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const days = Math.round(h / 24);
  if (days < 14) return `${days} day${days === 1 ? "" : "s"} ago`;
  return dateUTC(d);
}

/** Age of a post in plain words: "6 hours old", "3 days old". */
export function ageWords(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return "—";
  if (hours < 1) return "under an hour old";
  if (hours < 36) return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"} old`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} old`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** First letters for an avatar: "Ana Ruiz" → "AR", "@seo_ana" → "S". */
export function initials(name: string | null | undefined, fallback = "?"): string {
  // Letters and digits only, so "Ana (demo)" gives "AD" rather than "A(".
  const parts = (name ?? "")
    .replace(/^@/, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  const letters = parts.length >= 2 ? Array.from(parts[0])[0] + Array.from(parts[1])[0] : Array.from(parts[0])[0];
  return letters.toUpperCase();
}
