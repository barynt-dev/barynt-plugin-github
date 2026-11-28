import { BaryntError, type Plugin } from "@barynt/plugin-sdk";
import {
  badge,
  button,
  codeDiff,
  codeFileLines,
  type DiffLine,
  diffStat,
  heading,
  icon,
  link,
  notice,
  parseUnifiedDiff,
  row,
  segmentedControl,
  select,
  skeleton,
  splitPane,
  stack,
  text,
  textArea,
  textField,
} from "@barynt/plugin-sdk/ui";
import type { PullRequest } from "./entries";
import {
  type PullRequestFile,
  pullReviewBase,
  pullReviewPage,
  pullReviewSource,
  type ReviewComment,
  type ReviewEvent,
  reviewRevision,
  submitPullReview,
} from "./github";
import { t } from "./i18n";

type Api = Plugin["api"];
type Draft = {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
};

const fileStatus = {
  added: { label: "reviewAdded", icon: "plus", tone: "success" },
  modified: { label: "reviewModified", icon: "pencil", tone: "info" },
  removed: { label: "reviewRemoved", icon: "minus", tone: "danger" },
  renamed: { label: "reviewRenamed", icon: "arrow-right", tone: "neutral" },
} as const;

export function pullRequestFiles(
  api: Api,
  pr: PullRequest,
  onSubmitted: () => void,
): HTMLElement {
  const box = stack();
  box.classList.add("gh-review");
  const external = () =>
    link({
      text: t("reviewFilesOnGitHub"),
      href: `https://github.com/${pr.repo}/pull/${pr.number}/files`,
    });
  const load = async () => {
    box.replaceChildren(skeleton({ lines: 4 }));
    try {
      const revision = await reviewRevision(api, pr.repo, pr.number);
      const first = await pullReviewPage<PullRequestFile>(
        api,
        pr.repo,
        pr.number,
        "files",
        1,
      );
      box.replaceChildren(
        renderFiles(api, pr, revision, first, external, onSubmitted),
      );
    } catch {
      box.replaceChildren(
        notice({
          text: t("reviewFilesFailed"),
          tone: "warning",
          action: button({
            label: t("reviewRetry"),
            variant: "ghost",
            onClick: () => void load(),
          }),
        }),
        external(),
      );
    }
  };
  void load();
  return box;
}

function renderFiles(
  api: Api,
  pr: PullRequest,
  revision: Awaited<ReturnType<typeof reviewRevision>>,
  first: { items: PullRequestFile[]; more: boolean },
  external: () => HTMLElement,
  onSubmitted: () => void,
): HTMLElement {
  const { repo, number } = pr;
  const files = [...first.items];
  const comments = new Map<string, ReviewComment[]>();
  const drafts = new Map<string, Draft>();
  const eventChoices = [
    { value: "COMMENT", label: t("reviewComment") },
    ...(!revision.draft
      ? [
          { value: "APPROVE", label: t("reviewApprove") },
          { value: "REQUEST_CHANGES", label: t("reviewRequestChanges") },
        ]
      : []),
  ];
  let selected =
    files.find((file) => file.status === "modified" && file.patch) ??
    files.find((file) => file.patch) ??
    files[0];
  let split = false;
  let full = false;
  let sourceSide: "old" | "new" = "new";
  let viewer: ReturnType<typeof codeDiff> | undefined;
  let baseSource: Promise<string> | undefined;
  const sourceCache = new Map<string, Promise<string>>();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let sourceJump: -1 | 1 | undefined;
  let displayedSource:
    | { file: PullRequestFile; side: "old" | "new"; text: string }
    | undefined;
  let page = 1;
  let more = first.more;
  let sending = false;
  let editing = false;
  let loadingMore = false;
  let outdated = false;
  const mayReview = revision.state === "open";
  const status = stack();
  status.setAttribute("aria-live", "polite");
  const commentStatus = stack();
  commentStatus.setAttribute("aria-live", "polite");
  const list = stack();
  list.classList.add("gh-review-list");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", t("reviewFiles"));
  const detail = stack();
  detail.classList.add("gh-review-detail");
  const filter = textField({
    label: t("reviewSearch"),
    hideLabel: true,
    placeholder: t("reviewSearch"),
    type: "search",
    onInput: () => {
      drawList();
      searchActions.hidden = !filter.value.trim();
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = undefined;
        if (!list.isConnected) return;
        if (!editing) drawFile();
        void loadPages(true);
      }, 160);
    },
    onEnter: () => moveMatch(1),
  });
  filter.el.classList.add("gh-review-filter");
  filter.el.append(icon("search", { size: 15 }));
  const searchActions = row(
    button({
      label: t("reviewPreviousMatch"),
      icon: "chevron-up",
      iconOnly: true,
      variant: "ghost",
      size: "sm",
      onClick: () => moveMatch(-1),
    }),
    button({
      label: t("reviewNextMatch"),
      icon: "chevron-down",
      iconOnly: true,
      variant: "ghost",
      size: "sm",
      onClick: () => moveMatch(1),
    }),
  );
  searchActions.classList.add("gh-review-search-actions");
  searchActions.hidden = true;
  const searchBar = row(filter.el, searchActions);
  searchBar.classList.add("gh-review-search-bar");

  function moveMatch(direction: -1 | 1) {
    const query = filter.value.trim().toLowerCase();
    if (!query) return;
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
      if (!editing) drawFile();
      void loadPages(true);
    }
    if (full) {
      if (viewer) viewer.jumpMatch(direction);
      else sourceJump = direction;
      return;
    }
    if (!viewer?.querySelector(".bui-code-diff-match") && !editing) {
      const files = visibleFiles();
      const matching = files.filter((file) =>
        file.patch?.toLowerCase().includes(query),
      );
      const candidates = matching.length ? matching : files;
      const next = direction > 0 ? candidates[0] : candidates.at(-1);
      if (next) chooseFile(next);
    }
    viewer?.jumpMatch(direction);
  }

  const statusFilter = select({
    label: t("reviewFileFilter"),
    hideLabel: true,
    value: "",
    options: [
      { value: "", label: t("reviewAllStatuses") },
      ...Object.entries(fileStatus).map(([value, state]) => ({
        value,
        label: t(state.label),
      })),
    ],
    onChange: () => {
      drawList();
      if (statusFilter.value) void loadPages(true);
    },
  });
  const sort = select({
    label: t("reviewSortFiles"),
    hideLabel: true,
    value: "path",
    options: [
      { value: "path", label: t("reviewSortPath") },
      { value: "changes", label: t("reviewSortChanges") },
      { value: "status", label: t("reviewSortStatus") },
    ],
    onChange: () => {
      drawList();
      if (sort.value !== "path") void loadPages(true);
    },
  });
  const outcome = select({
    label: t("reviewOutcome"),
    options: eventChoices,
    value: "COMMENT",
    onChange: () => updateSubmit(),
  });
  const summary = textArea({
    label: t("reviewSummary"),
    rows: 3,
    onInput: () => updateSubmit(),
  });
  const send = button({
    label: t("reviewSend"),
    variant: "primary",
    onClick: () => void submit(),
  });
  const draftCount = text({ text: "", tone: "subtle", size: "sm" });
  draftCount.setAttribute("aria-live", "polite");
  const review = stack(outcome.el, summary.el);
  review.classList.add("gh-review-submit");
  review.id = "gh-review-form";
  review.hidden = true;
  const reviewToggle = button({
    label: t("reviewFinish"),
    icon: "message-square",
    size: "sm",
    onClick: () => toggleReview(review.hidden === true),
  });
  reviewToggle.setAttribute("aria-expanded", "false");
  reviewToggle.setAttribute("aria-controls", review.id);
  const closeReview = button({
    label: t("reviewCancel"),
    variant: "ghost",
    onClick: () => toggleReview(false),
  });
  const submitActions = row(closeReview, send);
  submitActions.classList.add("gh-review-submit-actions");
  review.append(submitActions);

  function toggleReview(open: boolean) {
    review.hidden = !open;
    reviewToggle.setAttribute("aria-expanded", String(open));
    if (open) outcome.focus();
    else reviewToggle.focus();
  }

  function updateSubmit() {
    send.disabled =
      sending ||
      editing ||
      outdated ||
      (outcome.value !== "APPROVE" && !summary.value.trim());
    summary.disabled = sending;
    outcome.disabled = sending;
    draftCount.textContent = drafts.size
      ? t("reviewDrafts", { count: drafts.size })
      : "";
    draftCount.hidden = drafts.size === 0;
  }

  async function submit() {
    if (send.disabled) return;
    sending = true;
    updateSubmit();
    status.replaceChildren();
    try {
      const latest = await reviewRevision(api, repo, number);
      if (
        latest.head.sha !== revision.head.sha ||
        latest.base.sha !== revision.base.sha ||
        latest.state !== revision.state ||
        latest.draft !== revision.draft
      ) {
        outdated = true;
        status.replaceChildren(
          notice({ text: t("reviewOutdated"), tone: "warning" }),
        );
        return;
      }
      const result = await submitPullReview(api, repo, number, {
        commit_id: revision.head.sha,
        event: outcome.value as ReviewEvent,
        ...(summary.value.trim() && { body: summary.value.trim() }),
        ...(drafts.size > 0 && { comments: [...drafts.values()] }),
      });
      if (result.status !== 200 && result.status !== 201) {
        const key = [401, 403, 404].includes(result.status)
          ? "reviewPermission"
          : "reviewRejected";
        status.replaceChildren(
          notice({ text: t(key, { status: result.status }), tone: "warning" }),
        );
        return;
      }
      drafts.clear();
      summary.value = "";
      toggleReview(false);
      drawFile();
      status.replaceChildren(
        notice({ text: t("reviewSent"), tone: "success" }),
      );
      onSubmitted();
      void loadComments();
    } catch (error) {
      status.replaceChildren(
        notice({
          text: t(
            error instanceof BaryntError && error.code === "credential_missing"
              ? "reviewPermission"
              : "reviewSendFailed",
          ),
          tone: "warning",
        }),
      );
    } finally {
      sending = false;
      updateSubmit();
    }
  }

  function visibleFiles() {
    const query = filter.value.trim().toLowerCase();
    const status = statusFilter.value;
    return files
      .filter(
        (file) =>
          (!status || file.status === status) &&
          (!query ||
            [
              file.filename,
              file.previous_filename,
              file.patch,
              full &&
              displayedSource?.file === file &&
              displayedSource.side === sourceSide
                ? displayedSource.text
                : undefined,
            ].some((value) => value?.toLowerCase().includes(query))),
      )
      .sort((a, b) => {
        if (sort.value === "changes")
          return (
            b.additions + b.deletions - (a.additions + a.deletions) ||
            a.filename.localeCompare(b.filename)
          );
        if (sort.value === "status")
          return (
            a.status.localeCompare(b.status) ||
            a.filename.localeCompare(b.filename)
          );
        return a.filename.localeCompare(b.filename);
      });
  }

  function chooseFile(file: PullRequestFile) {
    if (selected !== file) {
      selected = file;
      full = false;
      sourceJump = undefined;
      sourceSide = file.status === "removed" ? "old" : "new";
      drawFile();
    }
    for (const sibling of list.querySelectorAll<HTMLButtonElement>(
      ".gh-review-file",
    ))
      sibling.setAttribute(
        "aria-pressed",
        String(sibling.title === file.filename),
      );
  }

  function drawList() {
    const matches = visibleFiles();
    const rows = matches.map((file) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "gh-review-file";
      item.title = file.filename;
      item.setAttribute("aria-pressed", String(file === selected));
      const { name, folder } = filePath(file.filename);
      const state = fileStatus[file.status as keyof typeof fileStatus];
      const mark = icon(state?.icon ?? "file", { size: 14 });
      mark.classList.add("gh-review-file-icon");
      const label = document.createElement("span");
      label.className = "gh-review-path";
      label.append(text({ text: name, inline: true, weight: "medium" }));
      if (folder)
        label.append(
          text({
            text: folder,
            inline: true,
            tone: "subtle",
            size: "xs",
          }),
        );
      if (state) {
        item.dataset.status = file.status;
        item.setAttribute("aria-label", `${file.filename} · ${t(state.label)}`);
      }
      item.append(mark, label);
      if (file.additions || file.deletions)
        item.append(
          diffStat({ added: file.additions, removed: file.deletions }),
        );
      item.onclick = () => chooseFile(file);
      return item;
    });
    const loadMore = button({
      label: t(loadingMore ? "reviewLoadingFiles" : "reviewMoreFiles"),
      variant: "secondary",
      size: "sm",
      onClick: () => void loadPages(false),
    });
    loadMore.disabled = loadingMore || outdated;
    list.replaceChildren(
      ...rows,
      ...(!rows.length && !loadingMore
        ? [
            text({
              text: t(
                filter.value || statusFilter.value
                  ? "reviewNoFileMatches"
                  : "reviewNoFiles",
              ),
              tone: "subtle",
              size: "sm",
            }),
          ]
        : []),
      ...(more ? [loadMore] : []),
    );
  }

  async function loadPages(all: boolean) {
    if (
      loadingMore ||
      outdated ||
      !more ||
      (all &&
        !filter.value.trim() &&
        !statusFilter.value &&
        sort.value === "path")
    )
      return;
    loadingMore = true;
    const restoreFocus = !all && list.contains(document.activeElement);
    const originalCount = files.length;
    drawList();
    try {
      do {
        const next = await pullReviewPage<PullRequestFile>(
          api,
          repo,
          number,
          "files",
          page + 1,
        );
        const latest = await reviewRevision(api, repo, number);
        if (
          latest.head.sha !== revision.head.sha ||
          latest.base.sha !== revision.base.sha
        ) {
          outdated = true;
          updateSubmit();
          status.replaceChildren(
            notice({ text: t("reviewOutdated"), tone: "warning" }),
          );
          return;
        }
        page++;
        files.push(...next.items);
        more = next.more;
      } while (
        all &&
        more &&
        (filter.value.trim() || statusFilter.value || sort.value !== "path")
      );
    } catch {
      status.replaceChildren(
        notice({ text: t("reviewFilesFailed"), tone: "warning" }),
      );
    } finally {
      loadingMore = false;
      drawList();
      if (restoreFocus)
        list
          .querySelectorAll<HTMLButtonElement>("button.gh-review-file")
          [originalCount]?.focus();
    }
  }

  function keyFor(
    path: string,
    line: number | null | undefined,
    side: "LEFT" | "RIGHT",
  ) {
    return JSON.stringify([path, line, side]);
  }

  function fileSource(file: PullRequestFile, side: "old" | "new") {
    const key = `${side}:${file.filename}`;
    let request = sourceCache.get(key);
    if (!request) {
      request = (async () => {
        if (side === "new")
          return pullReviewSource(
            api,
            revision.head.repo?.full_name ?? repo,
            file.filename,
            revision.head.sha,
          );
        baseSource ??= pullReviewBase(api, repo, revision).catch((error) => {
          baseSource = undefined;
          throw error;
        });
        return pullReviewSource(
          api,
          repo,
          file.previous_filename ?? file.filename,
          await baseSource,
        );
      })().catch((error) => {
        sourceCache.delete(key);
        throw error;
      });
      sourceCache.set(key, request);
    }
    return request;
  }

  function drawFile() {
    if (!selected) return;
    const file = selected;
    editing = false;
    updateSubmit();
    const mode = segmentedControl({
      label: t("reviewDiffLayout"),
      hideLabel: true,
      options: [
        { value: "unified", label: t("reviewUnified") },
        { value: "split", label: t("reviewSplit") },
      ],
      value: split ? "split" : "unified",
      onChange: (value) => {
        split = value === "split";
        drawFile();
        detail.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
      },
    });
    const hunks = file.patch ? parseUnifiedDiff(file.patch) : [];
    const { name, folder } = filePath(file.filename);
    const state = fileStatus[file.status as keyof typeof fileStatus];
    const title = row(
      heading({ text: name, level: 4 }),
      state && badge({ text: t(state.label), tone: state.tone }),
    );
    title.title = file.filename;
    const identity = stack(
      title,
      file.previous_filename
        ? text({
            text: t("reviewPreviousPath", { path: file.previous_filename }),
            tone: "subtle",
            size: "xs",
          })
        : folder && text({ text: folder, tone: "subtle", size: "xs" }),
    );
    identity.classList.add("gh-review-identity");
    const fullToggle = button({
      label: t(full ? "reviewShowDiff" : "reviewFullFile"),
      icon: "file",
      size: "sm",
      onClick: () => {
        full = !full;
        if (filter.value.trim()) drawList();
        sourceJump = undefined;
        sourceSide = file.status === "removed" ? "old" : "new";
        drawFile();
        detail
          .querySelector<HTMLButtonElement>(".gh-review-full-toggle")
          ?.focus();
      },
    });
    fullToggle.classList.add("gh-review-full-toggle");
    const versions = segmentedControl({
      label: t("reviewFileVersion"),
      hideLabel: true,
      options: [
        ...(file.status !== "added"
          ? [{ value: "old", label: t("reviewBefore") }]
          : []),
        ...(file.status !== "removed"
          ? [{ value: "new", label: t("reviewAfter") }]
          : []),
      ],
      value: sourceSide,
      onChange: (value) => {
        sourceSide = value === "old" ? "old" : "new";
        drawFile();
        detail.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
      },
    });
    const tools = row(
      (file.additions > 0 || file.deletions > 0) &&
        diffStat({ added: file.additions, removed: file.deletions }),
      !full && hunks.length > 0 && mode.el,
      full && versions.el,
      fullToggle,
    );
    tools.classList.add("gh-review-file-tools");
    const header = row(identity, tools);
    header.classList.add("gh-review-file-heading");
    viewer = undefined;
    if (full) {
      const source = stack(skeleton({ lines: 5 }));
      detail.replaceChildren(header, source);
      const side = sourceSide;
      void fileSource(file, side).then(
        (contents) => {
          if (!detail.contains(source)) return;
          const changedSource =
            displayedSource?.file !== file || displayedSource.side !== side;
          displayedSource = { file, side, text: contents };
          if (changedSource && filter.value.trim()) drawList();
          viewer = codeDiff({
            label: file.filename,
            hunks: codeFileLines(contents, side),
            revision: side,
            query: filter.value,
          });
          source.replaceChildren(
            contents
              ? viewer
              : text({ text: t("reviewSourceEmpty"), tone: "subtle" }),
          );
          if (sourceJump) {
            viewer.jumpMatch(sourceJump);
            sourceJump = undefined;
          }
        },
        (error: unknown) => {
          if (!detail.contains(source)) return;
          const message =
            error instanceof Error &&
            [t("reviewSourceLarge"), t("reviewSourceBinary")].includes(
              error.message,
            )
              ? error.message
              : t("reviewSourceFailed");
          source.replaceChildren(
            notice({ text: message, tone: "info", action: external() }),
          );
        },
      );
      return;
    }
    const editor = stack();
    const diff = hunks.length
      ? codeDiff({
          label: file.filename,
          hunks,
          split,
          sides: { old: t("reviewBefore"), new: t("reviewAfter") },
          query: filter.value,
          lineAction: mayReview
            ? (line, side) => {
                const address = anchor(line, side);
                if (address.line === undefined) return;
                const number = address.line;
                const label = t("reviewAddLine", { line: number });
                const action = button({
                  label,
                  icon: "plus",
                  iconOnly: true,
                  size: "sm",
                  variant: "ghost",
                  onClick: () => {
                    if (sending || outdated) return;
                    const key = keyFor(file.filename, number, address.side);
                    const previous = drafts.get(key);
                    editing = true;
                    updateSubmit();
                    const field = textArea({
                      label,
                      value: previous?.body ?? "",
                      rows: 3,
                    });
                    editor.replaceChildren(
                      field.el,
                      row(
                        button({
                          label: t("reviewSaveDraft"),
                          size: "sm",
                          onClick: () => {
                            if (sending || outdated || !field.value.trim())
                              return;
                            drafts.set(key, {
                              path: file.filename,
                              line: number,
                              side: address.side,
                              body: field.value.trim(),
                            });
                            updateSubmit();
                            const scroll = diff?.scrollTop ?? 0;
                            drawFile();
                            const next =
                              detail.querySelector<HTMLElement>(
                                ".bui-code-diff",
                              );
                            if (next) {
                              next.scrollTop = scroll;
                              next.focus();
                            }
                          },
                        }),
                        button({
                          label: t("reviewCancel"),
                          size: "sm",
                          variant: "ghost",
                          onClick: () => {
                            editor.replaceChildren();
                            editing = false;
                            updateSubmit();
                            action.focus();
                          },
                        }),
                      ),
                    );
                    field.focus();
                  },
                });
                action.classList.add("gh-review-line-action");
                return action;
              }
            : undefined,
          annotation: (line, side) => {
            const address = anchor(line, side);
            if (address.line === undefined) return;
            const key = keyFor(file.filename, address.line, address.side);
            const existing = comments.get(key) ?? [];
            const draft = drafts.get(key);
            if (!existing.length && !draft) return;
            const notes = stack(
              ...existing.map((comment) =>
                stack(
                  link({
                    text: comment.user?.login ?? t("reviewComment"),
                    href: comment.html_url,
                  }),
                  commentText(comment.body),
                ),
              ),
            );
            notes.classList.add("gh-review-notes");
            if (draft)
              notes.append(
                stack(
                  text({ text: t("reviewDraft"), weight: "semibold" }),
                  commentText(draft.body),
                  button({
                    label: t("reviewRemoveDraft"),
                    size: "sm",
                    variant: "ghost",
                    onClick: () => {
                      if (sending) return;
                      drafts.delete(key);
                      updateSubmit();
                      const scroll = diff?.scrollTop ?? 0;
                      drawFile();
                      const next =
                        detail.querySelector<HTMLElement>(".bui-code-diff");
                      if (next) {
                        next.scrollTop = scroll;
                        next.focus();
                      }
                    },
                  }),
                ),
              );
            return notes;
          },
        })
      : notice({
          text: t(
            file.status === "renamed" && !file.additions && !file.deletions
              ? "reviewOnlyRenamed"
              : "reviewNoPatch",
          ),
          tone: "info",
          action: external(),
        });
    if (hunks.length) {
      viewer = diff as ReturnType<typeof codeDiff>;
      const move = (
        direction: -1 | 1,
        label: string,
        iconName: "chevron-up" | "chevron-down",
      ) =>
        button({
          label,
          icon: iconName,
          iconOnly: true,
          variant: "ghost",
          size: "sm",
          onClick: () => viewer?.jumpChange(direction),
        });
      const navigation = row(
        move(-1, t("reviewPreviousChange"), "chevron-up"),
        move(1, t("reviewNextChange"), "chevron-down"),
      );
      navigation.classList.add("gh-review-change-nav");
      tools.insertBefore(navigation, fullToggle);
    }
    const changes = hunks
      .flatMap((hunk) => hunk.lines)
      .reduce(
        (n, line) =>
          n + Number(line.kind === "added" || line.kind === "removed"),
        0,
      );
    detail.replaceChildren(
      header,
      editor,
      ...(hunks.length && changes < file.additions + file.deletions
        ? [
            notice({
              text: t("reviewPartialPatch"),
              tone: "warning",
              action: external(),
            }),
          ]
        : []),
      diff,
    );
  }

  async function loadComments() {
    const received = new Map<string, ReviewComment[]>();
    let next = true;
    try {
      for (let page = 1; next && page <= 10; page++) {
        const response = await pullReviewPage<ReviewComment>(
          api,
          repo,
          number,
          "comments",
          page,
        );
        for (const comment of response.items) {
          const key = keyFor(comment.path, comment.line, comment.side);
          const group = received.get(key) ?? [];
          group.push(comment);
          received.set(key, group);
        }
        next = response.more;
      }
      for (const [key, group] of received) comments.set(key, group);
      if (!editing && !detail.contains(document.activeElement)) drawFile();
      commentStatus.replaceChildren(
        ...(next
          ? [
              notice({
                text: t("reviewCommentsPartial"),
                tone: "info",
                action: external(),
              }),
            ]
          : []),
      );
    } catch {
      commentStatus.replaceChildren(
        notice({
          text: t("reviewCommentsFailed"),
          tone: "warning",
          action: external(),
        }),
      );
    }
  }

  drawList();
  drawFile();
  updateSubmit();
  if (files.length) void loadComments();
  const ghLink = external();
  ghLink.classList.add("gh-review-external");
  const ghLabel = document.createElement("span");
  ghLabel.textContent = t("reviewFilesOnGitHub");
  ghLink.setAttribute("aria-label", ghLabel.textContent);
  ghLink.title = ghLabel.textContent;
  ghLink.replaceChildren(icon("external-link", { size: 14 }), ghLabel);
  const actions = row(ghLink, ...(mayReview ? [draftCount, reviewToggle] : []));
  actions.classList.add("gh-review-actions");
  const header = row(
    text({
      text: t("reviewFileCount", { count: revision.changed_files }),
      weight: "semibold",
    }),
    actions,
  );
  header.classList.add("gh-review-header");
  const fileOptions = row(statusFilter.el, sort.el);
  fileOptions.classList.add("gh-review-file-options");
  const sidebar = stack(fileOptions, list);
  sidebar.classList.add("gh-review-sidebar");
  const columns = splitPane({ sidebar, content: detail });
  return stack(
    header,
    searchBar,
    status,
    commentStatus,
    ...(mayReview ? [review] : []),
    columns,
    ...(revision.changed_files > 3000
      ? [
          notice({
            text: t("reviewFilesLimited"),
            tone: "info",
            action: external(),
          }),
        ]
      : []),
  );
}

function filePath(path: string) {
  const boundary = path.lastIndexOf("/") + 1;
  return { name: path.slice(boundary), folder: path.slice(0, boundary) };
}

function anchor(line: DiffLine, side: "old" | "new") {
  return side === "old"
    ? { line: line.oldLine, side: "LEFT" as const }
    : { line: line.newLine, side: "RIGHT" as const };
}

function commentText(body: string) {
  const message = text({ text: body, size: "sm" });
  message.classList.add("gh-review-message");
  return message;
}
