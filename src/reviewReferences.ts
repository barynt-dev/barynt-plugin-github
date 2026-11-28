import type {
  EditorReferenceRange,
  EditorReferenceSide,
} from "@barynt/plugin-sdk";
import type { EditorReferencePicker } from "@barynt/plugin-sdk/ui";
import type { PullRequestFile } from "./github";
import { t } from "./i18n";

export type ReferenceSide = EditorReferenceSide;
export type LineRange = EditorReferenceRange;

export function fileReference(
  repo: string,
  commit: string,
  path: string,
  lines?: LineRange,
) {
  const encodePath = (value: string) =>
    value.split("/").map(encodeURIComponent).join("/");
  const url = new URL(
    `https://github.com/${encodePath(repo)}/blob/${encodeURIComponent(commit)}/${encodePath(path)}`,
  );
  let title = path;
  if (lines) {
    if (/\.(?:md|markdown)$/i.test(path)) url.searchParams.set("plain", "1");
    url.hash =
      lines.from === lines.to
        ? `L${lines.from}`
        : `L${lines.from}-L${lines.to}`;
    title +=
      lines.from === lines.to ? `:${lines.from}` : `:${lines.from}–${lines.to}`;
  }
  const href = url.href.replaceAll("(", "%28").replaceAll(")", "%29");
  return `[${title.replace(/[\\[\]`*_]/g, "\\$&")}](${href})`;
}

export function reviewReferencePicker(options: {
  files(): readonly PullRequestFile[];
  current(): PullRequestFile | undefined;
  initialLocation?: { side: ReferenceSide; line: number };
  hasMore(): boolean;
  loadMore(): Promise<void>;
  resolve(
    file: PullRequestFile,
    side: ReferenceSide,
    lines?: LineRange,
  ): Promise<string>;
  onBusy(busy: boolean): void;
}): EditorReferencePicker {
  return {
    options: () => ({
      choices: options.files().map(({ filename, status }) => ({
        id: filename,
        label: filename,
        sides:
          status === "added"
            ? ["new"]
            : status === "removed"
              ? ["old"]
              : ["new", "old"],
      })),
      selected: options.current()?.filename,
      side: options.initialLocation?.side,
      line: options.initialLocation?.line,
      more: options.hasMore(),
    }),
    resolve: ({ id, side, lines }) => {
      const file = options.files().find(({ filename }) => filename === id);
      if (!file) throw new Error(t("reviewReferenceFailed"));
      return options.resolve(file, side, lines);
    },
    loadMore: options.loadMore,
    onBusy: options.onBusy,
  };
}
