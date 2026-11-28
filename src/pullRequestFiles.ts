import { BaryntError, type Plugin } from "@barynt/plugin-sdk";
import {
  button,
  codeDiff,
  type DiffLine,
  diffStat,
  heading,
  link,
  notice,
  parseUnifiedDiff,
  row,
  segmentedControl,
  select,
  skeleton,
  stack,
  text,
  textArea,
  textField,
} from "@barynt/plugin-sdk/ui";
import type { PullRequest } from "./entries";
import {
  type PullRequestFile,
  pullReviewPage,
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
  added: "reviewAdded",
  modified: "reviewModified",
  removed: "reviewRemoved",
  renamed: "reviewRenamed",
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
  let selected = files[0];
  let split = false;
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
    label: t("reviewFileFilter"),
    type: "search",
    onInput: () => drawList(),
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
  const review = document.createElement("details");
  review.className = "gh-review-submit";
  const reviewTitle = document.createElement("summary");
  reviewTitle.textContent = t("reviewFinish");
  const reviewBody = stack(outcome.el, summary.el, row(send));
  review.append(reviewTitle, reviewBody);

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
      review.open = false;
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

  function drawList() {
    const query = filter.value.trim().toLowerCase();
    const matches = files.filter((file) =>
      [file.filename, file.previous_filename].some((path) =>
        path?.toLowerCase().includes(query),
      ),
    );
    const rows = matches.map((file) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "gh-review-file";
      item.title = file.filename;
      item.setAttribute("aria-pressed", String(file === selected));
      const name = text({
        text: file.filename.split("/").at(-1) ?? file.filename,
        size: "sm",
      });
      name.classList.add("gh-review-file-name");
      const folder = file.filename.slice(0, file.filename.lastIndexOf("/") + 1);
      const path = stack(
        name,
        ...(folder ? [text({ text: folder, tone: "subtle", size: "xs" })] : []),
      );
      path.classList.add("gh-review-path");
      item.append(
        path,
        diffStat({ added: file.additions, removed: file.deletions }),
      );
      item.onclick = () => {
        selected = file;
        drawFile();
        for (const sibling of rows)
          sibling.setAttribute("aria-pressed", String(sibling === item));
      };
      return item;
    });
    const loadMore = button({
      label: t("reviewMoreFiles"),
      variant: "secondary",
      onClick: () => void fetchMore(),
    });
    loadMore.disabled = loadingMore || outdated;
    async function fetchMore() {
      if (loadingMore || outdated) return;
      loadingMore = true;
      loadMore.disabled = true;
      try {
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
      } catch {
        status.replaceChildren(
          notice({ text: t("reviewFilesFailed"), tone: "warning" }),
        );
      } finally {
        loadingMore = false;
        const restoreFocus = list.contains(document.activeElement);
        drawList();
        if (restoreFocus) list.querySelector("button")?.focus();
      }
    }
    list.replaceChildren(
      ...rows,
      ...(!rows.length
        ? [
            text({
              text: t(query ? "reviewNoFileMatches" : "reviewNoFiles"),
              tone: "subtle",
              size: "sm",
            }),
          ]
        : []),
      ...(more ? [loadMore] : []),
    );
  }

  function keyFor(
    path: string,
    line: number | null | undefined,
    side: "LEFT" | "RIGHT",
  ) {
    return JSON.stringify([path, line, side]);
  }

  function drawFile() {
    if (!selected) return;
    const file = selected;
    editing = false;
    updateSubmit();
    const mode = segmentedControl({
      label: t("reviewDiffLayout"),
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
    const header = row(
      heading({ text: file.filename, level: 4 }),
      diffStat({ added: file.additions, removed: file.deletions }),
    );
    header.classList.add("gh-review-file-heading");
    const editor = stack();
    const hunks = file.patch ? parseUnifiedDiff(file.patch) : [];
    const diff = hunks.length
      ? codeDiff({
          label: file.filename,
          hunks,
          split,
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
      : notice({ text: t("reviewNoPatch"), tone: "info", action: external() });
    const statusKey = fileStatus[file.status as keyof typeof fileStatus];
    const changes = hunks
      .flatMap((hunk) => hunk.lines)
      .reduce(
        (n, line) =>
          n + Number(line.kind === "added" || line.kind === "removed"),
        0,
      );
    detail.replaceChildren(
      header,
      text({
        text: [statusKey ? t(statusKey) : undefined, file.previous_filename]
          .filter(Boolean)
          .join(" · "),
        tone: "subtle",
        size: "sm",
      }),
      ...(hunks.length ? [mode.el, editor] : []),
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
  const header = row(
    text({
      text: t("reviewFileCount", { count: revision.changed_files }),
      weight: "semibold",
    }),
    external(),
  );
  header.classList.add("gh-review-header");
  const columns = row(stack(filter.el, list), detail);
  columns.classList.add("gh-review-columns");
  return stack(
    header,
    status,
    commentStatus,
    ...(mayReview ? [draftCount, review] : []),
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
