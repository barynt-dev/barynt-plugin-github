import { currentLocale } from "@barynt/plugin-sdk";
import type { PullRequest } from "./entries";
import { t } from "./i18n";

/** How long ago, in a few words: "5 min ago", "3 h ago", "2 days ago". */
export const ago = (iso: string) => {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 60) return t("minutesAgo", { count: Math.max(minutes, 1) });
  if (minutes < 60 * 24)
    return t("hoursAgo", { count: Math.round(minutes / 60) });
  return t("daysAgo", { count: Math.round(minutes / 60 / 24) });
};

export const formatDateTime = (time: number) =>
  Number.isFinite(time)
    ? new Intl.DateTimeFormat(currentLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(time)
    : "";

export function pullRequestTimingText(pr: PullRequest): string {
  const start = Date.parse(pr.createdAt ?? "");
  if (!Number.isFinite(start)) return "";
  const finished = pr.state === "closed" || pr.state === "merged";
  const end = finished ? Date.parse(pr.endedAt ?? "") : Date.now();
  const opened = t("prOpenedAt", { date: formatDateTime(start) });
  if (!Number.isFinite(end) || end < start) return opened;
  const minutes = Math.floor((end - start) / 60_000);
  const unit = minutes >= 1440 ? "day" : minutes >= 60 ? "hour" : "minute";
  const amount =
    unit === "day" ? minutes / 1440 : unit === "hour" ? minutes / 60 : minutes;
  const duration =
    minutes === 0
      ? t("prUnderMinute")
      : new Intl.NumberFormat(currentLocale(), {
          style: "unit",
          unit,
          unitDisplay: "short",
        }).format(Math.floor(amount));
  const key =
    pr.state === "merged"
      ? "prTimeToMerge"
      : pr.state === "closed"
        ? "prTimeToClose"
        : "prOpenFor";
  return `${opened} · ${t(key, { duration })}`;
}
