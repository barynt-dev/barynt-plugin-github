import {
  type EditorReferenceSide,
  parseEditorReferenceRange,
} from "@barynt/plugin-sdk";
import {
  button,
  type EditorReferencePicker,
  notice,
  pickMenu,
  row,
  select,
  stack,
  textField,
} from "@barynt/plugin-sdk/ui";
import type { PullRequestFile } from "./github";
import { t } from "./i18n";

export type ReferenceSide = EditorReferenceSide;
export type LineRange = { from: number; to: number };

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

export function reviewReferenceControl(options: {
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
  onInsert(value: string): void;
  onBusy(busy: boolean): void;
  onDismiss?(): void;
  openNative?: (picker: EditorReferencePicker) => boolean;
}) {
  let file: PullRequestFile | undefined;
  let pending = false;
  let disabled = false;
  const message = stack();
  message.setAttribute("aria-live", "polite");
  const revisionSlot = stack();
  const lines = textField({
    label: t("reviewReferenceLines"),
    placeholder: "12–18",
    onInput: sync,
    onEnter: () => void insert(),
  });
  const makeRevision = (value: ReferenceSide, both: boolean) =>
    select({
      label: t("reviewReferenceVersion"),
      options: both
        ? [
            { value: "new", label: t("reviewAfter") },
            { value: "old", label: t("reviewBefore") },
          ]
        : [
            {
              value,
              label: t(value === "old" ? "reviewBefore" : "reviewAfter"),
            },
          ],
      value,
    });
  let revision = makeRevision("new", false);
  const picker = pickMenu({
    label: t("reviewReferenceFile"),
    icon: "folder",
    options: [],
    placeholder: t("reviewReferenceSearch"),
    onPick(path) {
      setFile(options.files().find((entry) => entry.filename === path));
    },
  });
  const loadMore = button({
    label: t("reviewMoreFiles"),
    size: "sm",
    variant: "ghost",
    onClick: async () => {
      loadMore.disabled = true;
      try {
        await options.loadMore();
      } finally {
        refreshFiles();
      }
    },
  });
  const add = button({
    label: t("reviewReferenceInsert"),
    size: "sm",
    variant: "primary",
    onClick: () => void insert(),
  });
  const cancel = button({
    label: t("reviewReferenceClose"),
    size: "sm",
    variant: "ghost",
    onClick: () => {
      close();
      if (options.onDismiss) options.onDismiss();
      else trigger.focus();
    },
  });
  const path = stack();
  path.classList.add("gh-review-reference-path");
  const fields = row(revisionSlot, lines.el);
  fields.classList.add("gh-review-reference-fields");
  const footer = row(cancel, add);
  footer.classList.add("gh-review-reference-footer");
  const panel = stack(row(picker.el, loadMore), path, fields, message, footer);
  panel.classList.add("gh-review-reference-panel");
  panel.hidden = true;
  const trigger = button({
    label: t("reviewReference"),
    size: "sm",
    icon: "link",
    variant: "ghost",
    onClick: () => (panel.hidden ? open() : close()),
  });
  trigger.setAttribute("aria-expanded", "false");

  function nativePicker(): EditorReferencePicker {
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
        const source = options.files().find(({ filename }) => filename === id);
        if (!source) throw new Error(t("reviewReferenceFailed"));
        return options.resolve(source, side, lines);
      },
      loadMore: options.loadMore,
      onBusy: options.onBusy,
    };
  }

  function open(search = false) {
    if (disabled || pending) return;
    if (options.openNative?.(nativePicker())) return;
    if (panel.hidden) {
      refreshFiles();
      setFile(options.current() ?? options.files()[0]);
      if (options.initialLocation && file) {
        revision.value = options.initialLocation.side;
        lines.value = String(options.initialLocation.line);
        sync();
      }
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
    }
    if (search) picker.open();
  }

  function refreshFiles() {
    picker.setOptions(
      options
        .files()
        .map(({ filename }) => ({ value: filename, label: filename })),
    );
    loadMore.hidden = !options.hasMore();
    loadMore.disabled = false;
  }

  function setFile(next: PullRequestFile | undefined) {
    file = next;
    path.textContent = file?.filename ?? "";
    const side = file?.status === "removed" ? "old" : "new";
    revision = makeRevision(
      side,
      !!file && file.status !== "added" && file.status !== "removed",
    );
    revisionSlot.replaceChildren(revision.el);
    lines.value = "";
    message.replaceChildren();
    sync();
  }

  function sync() {
    const range = parseEditorReferenceRange(lines.value);
    add.disabled = disabled || pending || !file || range === null;
    trigger.disabled = disabled || pending;
    picker.disabled = disabled || pending;
    lines.disabled = disabled || pending;
    revision.disabled =
      disabled ||
      pending ||
      file?.status === "added" ||
      file?.status === "removed";
    const input = lines.el.querySelector("input");
    if (range === null) input?.setAttribute("aria-invalid", "true");
    else input?.removeAttribute("aria-invalid");
  }

  function close() {
    picker.close();
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  async function insert() {
    const range = parseEditorReferenceRange(lines.value);
    if (add.disabled || !file || range === null) return;
    pending = true;
    message.replaceChildren();
    sync();
    options.onBusy(true);
    try {
      const value = await options.resolve(
        file,
        revision.value === "old" ? "old" : "new",
        range,
      );
      if (panel.hidden) return;
      close();
      options.onInsert(value);
    } catch {
      message.replaceChildren(
        notice({ text: t("reviewReferenceFailed"), tone: "warning" }),
      );
    } finally {
      pending = false;
      sync();
      options.onBusy(false);
    }
  }

  return {
    trigger,
    panel,
    open,
    close,
    disable(value: boolean) {
      disabled = value;
      sync();
    },
  };
}
