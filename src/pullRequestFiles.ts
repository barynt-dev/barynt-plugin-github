import { BaryntError, type Plugin } from "@barynt/plugin-sdk";
import {
  accordion,
  alignFileDiff,
  avatar,
  badge,
  button,
  checkbox,
  codeDiff,
  type DiffHunk,
  type DiffLine,
  dialog,
  diffStat,
  heading,
  icon,
  link,
  markdown,
  menuButton,
  navigationGroup,
  notice,
  parseUnifiedDiff,
  pathChange,
  popover,
  progressBar,
  radioGroup,
  richTextMarkdownEditor,
  row,
  skeleton,
  splitPane,
  stack,
  text,
  textField,
} from "@barynt/plugin-sdk/ui";
import type { PullRequest } from "./entries";
import {
  changePullReviewStage,
  type PullRequestFile,
  pullReviewBase,
  pullReviewPage,
  pullReviewSource,
  pullReviewStageAccess,
  pullReviewTemplates,
  type ReviewComment,
  type ReviewEvent,
  reviewRevision,
  submitPullReview,
} from "./github";
import { t } from "./i18n";
import {
  commonDirectory,
  comparePaths,
  fileExtension,
  reviewFileTree,
} from "./reviewFileTree";
import {
  fileReference,
  type LineRange,
  type ReferenceSide,
  reviewReferencePicker,
} from "./reviewReferences";
import { ago, formatDateTime } from "./time";

type Api = Plugin["api"];
type Draft = {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
};

function referenceSlashCommand(open: () => void) {
  return {
    id: "file-reference",
    label: t("reviewReferenceSlash"),
    keywords: ["datei", "zeile", "code", "file", "line", "permalink"],
    run: open,
  };
}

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
      const key = await reviewProgressKey(pr.repo, pr.number);
      const [first, saved] = await Promise.all([
        pullReviewPage<PullRequestFile>(api, pr.repo, pr.number, "files", 1),
        api.storage.personal
          .get<{ revision: string; files: string[] }>(key)
          .catch(() => null),
      ]);
      box.replaceChildren(
        renderFiles(api, pr, revision, first, external, onSubmitted, {
          key,
          paths:
            saved?.revision === revisionKey(revision) &&
            Array.isArray(saved.files)
              ? saved.files.filter((file) => typeof file === "string")
              : [],
        }),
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
  progress: { key: string; paths: string[] },
): HTMLElement {
  const { repo, number } = pr;
  const baseUrl = `https://github.com/${repo}/pull/${number}`;
  const files = [...first.items];
  const comments = new Map<string, ReviewComment[]>();
  const drafts = new Map<string, Draft>();
  const viewed = new Set(progress.paths);
  const openGroups = new Map<string, boolean>();
  let saveProgress = Promise.resolve();
  let onlyUnseen = false;
  const eventChoices: { value: ReviewEvent; label: string; hint: string }[] = [
    {
      value: "COMMENT",
      label: t("reviewComment"),
      hint: t("reviewCommentHint"),
    },
    {
      value: "APPROVE",
      label: t("reviewApprove"),
      hint: t("reviewApproveHint"),
    },
    {
      value: "REQUEST_CHANGES",
      label: t("reviewRequestChanges"),
      hint: t("reviewRequestChangesHint"),
    },
  ];
  let selected =
    files.find((file) => file.status === "modified" && file.patch) ??
    files.find((file) => file.patch) ??
    files[0];
  let split = true;
  let statusFilter = "";
  let sort = "path";
  let viewer: ReturnType<typeof codeDiff> | undefined;
  let baseSource: Promise<string> | undefined;
  const sourceCache = new Map<string, Promise<string>>();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let sourceJump: -1 | 1 | undefined;
  let displayedSource:
    | { file: PullRequestFile; before: string; after: string }
    | undefined;
  let page = 1;
  let more = first.more;
  let sending = false;
  let lineEditor: ReturnType<typeof popover> | undefined;
  const lineActions = new Map<string, HTMLButtonElement>();
  let draftToEdit: Draft | undefined;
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
  const progressBox = stack();
  progressBox.classList.add("gh-review-progress");
  const viewCount = text({ text: "", tone: "subtle", size: "xs" });
  viewCount.classList.add("gh-review-progress-count");
  const mobileCaption = document.createElement("span");
  const mobileFiles = button({
    label: "",
    icon: "chevron-right",
    size: "sm",
    variant: "ghost",
    onClick: () =>
      setFileBrowser(mobileFiles.getAttribute("aria-expanded") !== "true"),
  });
  mobileFiles.classList.add("gh-review-mobile-files");
  mobileFiles.append(mobileCaption);
  mobileFiles.setAttribute("aria-controls", "gh-review-file-browser");
  const progressTrack = document.createElement("div");
  progressBox.append(viewCount, mobileFiles, progressTrack);
  const filePosition = text({ text: "", tone: "subtle", size: "xs" });
  filePosition.setAttribute("aria-live", "polite");
  const previousFile = button({
    label: t("reviewPreviousFile"),
    icon: "chevron-left",
    iconOnly: true,
    size: "sm",
    variant: "ghost",
    onClick: () => navigateFile(-1),
  });
  const nextFile = button({
    label: t("reviewNextFile"),
    icon: "chevron-right",
    iconOnly: true,
    size: "sm",
    variant: "ghost",
    onClick: () => navigateFile(1),
  });
  const fileNavigation = row(previousFile, filePosition, nextFile);
  fileNavigation.classList.add("gh-review-file-nav");
  const viewedControl = checkbox({
    label: t("reviewViewed"),
    onChange: () => toggleViewed(),
  });
  viewedControl.el.classList.add("gh-review-viewed-control");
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
  const filter = textField({
    label: t("reviewSearch"),
    hideLabel: true,
    placeholder: t("reviewSearchPlaceholder"),
    type: "search",
    leadingIcon: "search",
    trailing: searchActions,
    onInput: () => {
      drawList();
      searchActions.hidden = !filter.value.trim();
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = undefined;
        if (!list.isConnected) return;
        if (!lineEditor) drawFile();
        void loadPages(true);
      }, 160);
    },
    onEnter: () => moveMatch(1),
  });
  filter.el.classList.add("gh-review-filter");

  const layoutMenu = menuButton({
    label: t("reviewDiffLayout"),
    text: t("reviewSplit"),
    items: () => [
      {
        label: t("reviewDiffCompact"),
        icon: "rows-2",
        selected: !split,
        onClick: () => selectDiffLayout(false),
      },
      {
        label: t("reviewSplit"),
        icon: "columns-2",
        selected: split,
        onClick: () => selectDiffLayout(true),
      },
    ],
  });
  layoutMenu.classList.add("gh-review-layout-menu");

  function selectDiffLayout(next: boolean) {
    if (lineEditor || split === next) return;
    split = next;
    sourceJump = undefined;
    layoutMenu.setText(t(split ? "reviewSplit" : "reviewDiffCompact"));
    if (filter.value.trim()) drawList();
    drawFile({ firstChange: split });
    layoutMenu.focus();
  }

  function moveMatch(direction: -1 | 1) {
    const query = filter.value.trim().toLowerCase();
    if (!query) return;
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
      if (!lineEditor) drawFile();
      void loadPages(true);
    }
    if (split && !viewer && selected) {
      sourceJump = direction;
      return;
    }
    if (!viewer?.querySelector(".bui-code-diff-match") && !lineEditor) {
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

  const statusChoices = [
    { value: "", label: t("reviewAllStatuses") },
    { value: "unseen", label: t("reviewOnlyUnseen") },
    ...Object.entries(fileStatus).map(([value, state]) => ({
      value,
      label: t(state.label),
    })),
  ];
  const sortChoices = [
    { value: "path", label: t("reviewSortPath") },
    { value: "files", label: t("reviewSortFilesOnly") },
    { value: "changes", label: t("reviewSortChanges") },
    { value: "status", label: t("reviewSortStatus") },
    { value: "type", label: t("reviewSortType") },
  ];
  const statusMenu = menuButton({
    label: t("reviewFileFilter"),
    text: statusChoices[0].label,
    items: () =>
      statusChoices.map(({ value, label }) => ({
        label,
        ...((onlyUnseen ? value === "unseen" : statusFilter === value) && {
          icon: "check" as const,
        }),
        onClick: () => {
          onlyUnseen = value === "unseen";
          statusFilter = onlyUnseen ? "" : value;
          statusMenu.setText(onlyUnseen ? t("reviewUnseenShort") : label);
          drawList();
          if (statusFilter || onlyUnseen) void loadPages(true);
        },
      })),
  });
  const sortMenu = menuButton({
    label: t("reviewSortFiles"),
    text: sortChoices[0].label,
    items: () =>
      sortChoices.map(({ value, label }) => ({
        label,
        ...(sort === value && { icon: "check" as const }),
        onClick: () => {
          sort = value;
          sortMenu.setText(
            value === "changes" ? t("reviewSortSizeShort") : label,
          );
          drawList();
          if (sort !== "path") void loadPages(true);
        },
      })),
  });
  const outcomeSlot = stack();
  function newOutcome() {
    if (revision.draft) return undefined;
    const input = radioGroup({
      label: t("reviewOutcome"),
      options: eventChoices,
      value: "COMMENT",
      onChange: () => updateSubmit(),
    });
    input.el.classList.add("gh-review-outcome");
    return input;
  }
  let outcome = newOutcome();
  if (outcome) outcomeSlot.append(outcome.el);
  const stageSlot = stack();
  stageSlot.classList.add("gh-review-stage-action");
  let stageId: string | null | undefined;
  let checkingStage = false;
  let changingStage = false;
  let stageAction: HTMLButtonElement | undefined;

  function drawStageAction() {
    if (!stageId) return;
    stageAction = button({
      label: t(revision.draft ? "reviewMarkReady" : "reviewConvertDraft"),
      variant: "ghost",
      size: "sm",
      onClick: () => void changeStage(),
    });
    stageSlot.replaceChildren(stageAction);
    updateSubmit();
  }

  async function loadStageAccess() {
    if (stageId !== undefined || checkingStage) return;
    checkingStage = true;
    try {
      stageId = await pullReviewStageAccess(api, repo, number);
      drawStageAction();
    } catch {
      // The review can still be written without access to PR state changes.
    } finally {
      checkingStage = false;
    }
  }

  async function changeStage() {
    if (!stageId || !stageAction || stageAction.disabled) return;
    changingStage = true;
    updateSubmit();
    const draft = !revision.draft;
    reviewFeedback.replaceChildren();
    try {
      const latest = await reviewRevision(api, repo, number);
      if (
        latest.state !== "open" ||
        latest.head.sha !== revision.head.sha ||
        latest.base.sha !== revision.base.sha
      ) {
        outdated = true;
        reportReviewIssue(t("reviewOutdated"));
        return;
      }
      if (
        Boolean(latest.draft) !== draft &&
        !(await changePullReviewStage(api, stageId, draft))
      ) {
        reportReviewIssue(t("reviewStageFailed"));
        return;
      }
      revision.draft = draft;
      pr.state = draft ? "draft" : "open";
      outcome = newOutcome();
      outcomeSlot.replaceChildren(...(outcome ? [outcome.el] : []));
      drawStageAction();
      const feedback = review.el.open ? reviewFeedback : status;
      feedback.replaceChildren(
        notice({
          text: t(draft ? "reviewNowDraft" : "reviewNowReady"),
          tone: "success",
        }),
      );
    } catch {
      reportReviewIssue(t("reviewStageFailed"));
    } finally {
      changingStage = false;
      updateSubmit();
    }
  }
  const send = button({
    label: t("reviewSend"),
    variant: "primary",
    onClick: () => void submit(),
  });
  const draftCount = text({ text: "", tone: "subtle", size: "sm" });
  draftCount.setAttribute("aria-live", "polite");
  const reviewFeedback = stack();
  reviewFeedback.setAttribute("aria-live", "polite");
  let templates: Awaited<ReturnType<typeof pullReviewTemplates>> | undefined;
  let loadingTemplates = false;
  let insertingTemplate = false;
  let insertingReference = false;
  const templateFeedback = stack();
  templateFeedback.setAttribute("aria-live", "polite");
  const templateMenu = menuButton({
    label: t("reviewTemplates"),
    text: t("reviewTemplates"),
    items: () =>
      (templates ?? []).map(({ path, name }) => ({
        label:
          path === ".github/REVIEW_TEMPLATE.md"
            ? t("reviewTemplateDefault")
            : name,
        onClick: () => void insertTemplate(path),
      })),
  });
  templateMenu.classList.add("gh-review-template-menu");
  templateMenu.hidden = true;
  const references = () =>
    reviewReferencePicker({
      files: () => files,
      current: () => selected,
      hasMore: () => more,
      loadMore: () => loadPages(false),
      resolve: resolveReference,
      onBusy: (busy) => {
        insertingReference = busy;
        updateSubmit();
      },
    });
  const summary = richTextMarkdownEditor({
    label: t("reviewSummary"),
    placeholder: t("reviewSummaryPlaceholder"),
    hint: t("reviewSummaryHint"),
    baseUrl,
    rows: 4,
    actions: [templateMenu],
    onEscape: () => review.close(),
    slashCommands: [
      referenceSlashCommand(() => {
        if (!insertingTemplate && !insertingReference)
          summary.openReferences(references());
      }),
    ],
    onInput: () => updateSubmit(),
  });
  const reviewProgress = stack();
  reviewProgress.classList.add("gh-review-submit-progress");
  const reviewDrafts = stack();
  reviewDrafts.classList.add("gh-review-draft-overview");

  function showReviewContext() {
    const total = Math.max(files.length, revision.changed_files);
    reviewProgress.replaceChildren();
    if (total > 0) {
      const count = Math.min(viewed.size, total);
      const label = row(
        text({ text: t("reviewFilesViewed"), size: "xs", tone: "subtle" }),
        text({
          text: `${count} / ${total}`,
          size: "xs",
          weight: "semibold",
          mono: true,
        }),
      );
      label.classList.add("gh-review-submit-progress-label");
      const meter = progressBar({
        value: count,
        max: total,
        tone: count === total ? "success" : "primary",
      });
      meter
        .querySelector('[role="progressbar"]')
        ?.setAttribute(
          "aria-label",
          t("reviewViewedProgress", { viewed: count, total }),
        );
      reviewProgress.append(label, meter);
    }
    const entries = [...drafts.values()];
    reviewDrafts.replaceChildren(
      ...(entries.length
        ? [
            accordion({
              items: [
                {
                  title: t("reviewDrafts", { count: entries.length }),
                  content: stack(
                    ...entries.map((draft) => {
                      const edit = button({
                        label: `${draft.path} · ${lineLocation(draft.side, draft.line)}`,
                        icon: "pencil",
                        size: "sm",
                        variant: "ghost",
                        onClick: () => {
                          draftToEdit = draft;
                          review.close();
                        },
                      });
                      edit.classList.add("gh-review-draft-jump");
                      return edit;
                    }),
                  ),
                },
              ],
            }),
          ]
        : []),
    );
  }

  async function loadTemplates() {
    if (loadingTemplates || templates) return;
    loadingTemplates = true;
    try {
      templates = await pullReviewTemplates(api, repo, revision.base.sha);
      templateMenu.hidden = templates.length === 0;
    } catch {
      // An unavailable list must not prevent writing a review.
    } finally {
      loadingTemplates = false;
    }
  }

  async function insertTemplate(path: string) {
    if (sending || insertingTemplate) return;
    insertingTemplate = true;
    updateSubmit();
    templateFeedback.replaceChildren();
    try {
      const template = (
        await pullReviewSource(api, repo, path, revision.base.sha)
      ).trim();
      const current = summary.value.trimEnd();
      if (template && !current.includes(template))
        summary.value = current ? `${current}\n\n${template}` : template;
      if (review.el.open) summary.focus();
    } catch {
      templateFeedback.replaceChildren(
        notice({ text: t("reviewTemplateFailed"), tone: "warning" }),
      );
    } finally {
      insertingTemplate = false;
      updateSubmit();
    }
  }
  const review = dialog({
    title: t("reviewFinish"),
    size: "wide",
    content: [
      stack(
        reviewProgress,
        reviewDrafts,
        stageSlot,
        outcomeSlot,
        summary.el,
        templateFeedback,
        reviewFeedback,
      ),
    ],
    actions: [
      button({
        label: t("reviewCancel"),
        variant: "ghost",
        onClick: () => review.close(),
      }),
      send,
    ],
    onClose: () => {
      reviewToggle.focus();
      const draft = draftToEdit;
      if (!draft) return;
      const file = files.find(({ filename }) => filename === draft.path);
      if (!file) {
        draftToEdit = undefined;
        return;
      }
      if (file !== selected) chooseFile(file, true);
      else if (viewer) openPendingDraft();
    },
  });
  const reviewToggle = button({
    label: t("reviewFinish"),
    icon: "message-square",
    size: "sm",
    onClick: () => {
      if (review.el.open) return;
      showReviewContext();
      review.open();
      summary.show();
      void loadTemplates();
      void loadStageAccess();
      if (!summary.disabled) summary.focus();
    },
  });
  reviewToggle.setAttribute("aria-haspopup", "dialog");
  review.el.classList.add("gh-review-dialog");

  function reportReviewIssue(message: string) {
    const slot = review.el.open ? reviewFeedback : status;
    slot.replaceChildren(notice({ text: message, tone: "warning" }));
  }

  function updateSubmit() {
    const busy = sending || changingStage;
    send.disabled =
      busy ||
      insertingTemplate ||
      insertingReference ||
      Boolean(lineEditor) ||
      outdated ||
      (outcome?.value !== "APPROVE" && !summary.value.trim());
    summary.disabled = busy;
    if (outcome) outcome.disabled = busy;
    if (stageAction)
      stageAction.disabled =
        busy ||
        outdated ||
        insertingTemplate ||
        insertingReference ||
        Boolean(lineEditor);
    templateMenu.disabled = busy || insertingTemplate;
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
    reviewFeedback.replaceChildren();
    try {
      const latest = await reviewRevision(api, repo, number);
      if (
        latest.head.sha !== revision.head.sha ||
        latest.base.sha !== revision.base.sha ||
        latest.state !== revision.state ||
        latest.draft !== revision.draft
      ) {
        outdated = true;
        reportReviewIssue(t("reviewOutdated"));
        return;
      }
      const result = await submitPullReview(api, repo, number, {
        commit_id: revision.head.sha,
        event: (outcome?.value ?? "COMMENT") as ReviewEvent,
        ...(summary.value.trim() && { body: summary.value.trim() }),
        ...(drafts.size > 0 && { comments: [...drafts.values()] }),
      });
      if (result.status !== 200 && result.status !== 201) {
        const key = [401, 403, 404].includes(result.status)
          ? "reviewPermission"
          : "reviewRejected";
        reportReviewIssue(t(key, { status: result.status }));
        return;
      }
      drafts.clear();
      summary.value = "";
      templateFeedback.replaceChildren();
      if (outcome) outcome.value = "COMMENT";
      if (review.el.open) review.close();
      drawFile();
      status.replaceChildren(
        notice({ text: t("reviewSent"), tone: "success" }),
      );
      onSubmitted();
      void loadComments();
    } catch (error) {
      reportReviewIssue(
        t(
          error instanceof BaryntError && error.code === "credential_missing"
            ? "reviewPermission"
            : "reviewSendFailed",
        ),
      );
    } finally {
      sending = false;
      updateSubmit();
    }
  }

  function visibleFiles() {
    const query = filter.value.trim().toLowerCase();
    const status = statusFilter;
    return files
      .filter(
        (file) =>
          (!onlyUnseen || !viewed.has(file.filename)) &&
          (!status || file.status === status) &&
          (!query ||
            [
              file.filename,
              file.previous_filename,
              file.patch,
              split && displayedSource?.file === file
                ? displayedSource.before
                : undefined,
              split && displayedSource?.file === file
                ? displayedSource.after
                : undefined,
            ].some((value) => value?.toLowerCase().includes(query))),
      )
      .sort((a, b) => {
        if (sort === "changes")
          return (
            b.additions + b.deletions - (a.additions + a.deletions) ||
            a.filename.localeCompare(b.filename)
          );
        if (sort === "status")
          return (
            a.status.localeCompare(b.status) ||
            a.filename.localeCompare(b.filename)
          );
        if (sort === "type")
          return (
            fileExtension(a.filename).localeCompare(
              fileExtension(b.filename),
            ) || a.filename.localeCompare(b.filename)
          );
        if (sort === "files")
          return (
            filePath(a.filename).name.localeCompare(
              filePath(b.filename).name,
            ) || a.filename.localeCompare(b.filename)
          );
        return comparePaths(a.filename, b.filename);
      });
  }

  function chooseFile(file: PullRequestFile, reveal = false) {
    if (lineEditor && selected !== file) return;
    if (selected !== file) {
      selected = file;
      sourceJump = undefined;
      drawFile({ firstChange: split });
    }
    if (reveal) {
      for (const group of list.querySelectorAll<HTMLDetailsElement>(
        "details[data-group]",
      )) {
        const key = group.dataset.group;
        if (key !== undefined && belongsToGroup(file, key)) group.open = true;
      }
    }
    for (const sibling of list.querySelectorAll<HTMLButtonElement>(
      ".gh-review-file",
    )) {
      const current = sibling.title === file.filename;
      sibling.setAttribute("aria-pressed", String(current));
      if (reveal && current) {
        const entry = sibling.getBoundingClientRect();
        const pane = list.getBoundingClientRect();
        if (entry.top < pane.top) list.scrollTop += entry.top - pane.top;
        if (entry.bottom > pane.bottom)
          list.scrollTop += entry.bottom - pane.bottom;
      }
    }
    updateFileControls(visibleFiles());
  }

  function belongsToGroup(file: PullRequestFile, key: string) {
    if (sort === "status") return file.status === key;
    if (sort === "type") return fileExtension(file.filename) === key;
    return file.filename.startsWith(key);
  }

  function navigateFile(direction: -1 | 1) {
    const matches = visibleFiles();
    const current = matches.indexOf(selected);
    const next =
      matches[
        current < 0 && direction < 0 ? matches.length - 1 : current + direction
      ];
    if (next) chooseFile(next, true);
  }

  function updateFileControls(matches: PullRequestFile[]) {
    const position = matches.indexOf(selected);
    const filtered = Boolean(filter.value.trim() || statusFilter || onlyUnseen);
    filePosition.textContent = matches.length
      ? t("reviewFilePosition", {
          current: position < 0 ? "–" : String(position + 1),
          count: filtered ? matches.length : revision.changed_files,
        })
      : "–";
    fileNavigation.hidden =
      !matches.length || (matches.length === 1 && position === 0);
    previousFile.disabled = !matches.length || position === 0;
    nextFile.disabled = !matches.length || position === matches.length - 1;
    const total = revision.changed_files;
    const count = Math.min(viewed.size, total);
    const caption = t("reviewViewedCount", { count, total });
    viewCount.textContent = caption;
    mobileCaption.textContent = caption;
    mobileFiles.setAttribute("aria-label", `${t("reviewFiles")}, ${caption}`);
    const meter = progressBar({
      value: count,
      max: total,
      tone: count === total ? "success" : "primary",
    });
    meter
      .querySelector('[role="progressbar"]')
      ?.setAttribute("aria-label", caption);
    progressTrack.replaceChildren(meter);
    viewedControl.value = Boolean(selected && viewed.has(selected.filename));
    viewedControl.disabled = !selected || outdated;
  }

  function toggleViewed() {
    if (!selected) return;
    const path = selected.filename;
    if (viewed.has(path)) viewed.delete(path);
    else viewed.add(path);
    drawList();
    viewedControl.focus();
    const record = { revision: revisionKey(revision), files: [...viewed] };
    saveProgress = saveProgress
      .then(() => api.storage.personal.set(progress.key, record))
      .then(
        () => {},
        () => {
          status.replaceChildren(
            notice({ text: t("reviewProgressSaveFailed"), tone: "warning" }),
          );
        },
      );
  }

  function drawList() {
    const matches = visibleFiles();
    const names = new Set<string>();
    const duplicateNames = new Set<string>();
    if (sort === "files") {
      for (const { filename } of matches) {
        const { name } = filePath(filename);
        if (names.has(name)) duplicateNames.add(name);
        names.add(name);
      }
    }
    const renderFile = (file: PullRequestFile) => {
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
      if (
        folder &&
        sort !== "path" &&
        (sort !== "files" || duplicateNames.has(name))
      )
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
      if (viewed.has(file.filename)) {
        const done = icon("check", { size: 14 });
        done.classList.add("gh-review-file-viewed");
        item.append(done);
        item.setAttribute(
          "aria-label",
          `${item.getAttribute("aria-label") ?? file.filename} · ${t("reviewViewed")}`,
        );
      }
      item.onclick = () => {
        if (lineEditor && selected !== file) return;
        chooseFile(file);
        if (document.defaultView?.matchMedia("(max-width: 44rem)").matches) {
          setFileBrowser(false);
          mobileFiles.focus();
        }
      };
      return item;
    };
    const searching = Boolean(filter.value.trim());
    const group = (
      key: string,
      title: string,
      groupFiles: PullRequestFile[],
    ) => {
      const groupKey = `${sort}:${key}`;
      const node = navigationGroup({
        label: title,
        count: groupFiles.length,
        open:
          searching ||
          (openGroups.get(groupKey) ?? groupFiles.includes(selected)),
        content: stack(...groupFiles.map(renderFile)),
        onToggle: (value) => {
          if (!searching) openGroups.set(groupKey, value);
        },
      });
      node.dataset.group = key;
      return node;
    };
    const grouped = new Map<string, PullRequestFile[]>();
    if (sort === "status" || sort === "type") {
      for (const file of matches) {
        const key =
          sort === "status" ? file.status : fileExtension(file.filename);
        const list = grouped.get(key) ?? [];
        list.push(file);
        grouped.set(key, list);
      }
    }
    const prefix = sort === "path" ? commonDirectory(files) : "";
    const rows =
      sort === "path"
        ? reviewFileTree(
            matches,
            prefix,
            renderFile,
            (path) =>
              searching ||
              (openGroups.get(`path:${path}`) ??
                Boolean(selected?.filename.startsWith(path))),
            (path, value) => {
              if (!searching) openGroups.set(`path:${path}`, value);
            },
          )
        : grouped.size
          ? Array.from(grouped, ([key, list]) => {
              const state = fileStatus[key as keyof typeof fileStatus];
              return group(
                key,
                sort === "status"
                  ? state
                    ? t(state.label)
                    : key
                  : key || t("reviewNoExtension"),
                list,
              );
            })
          : matches.map(renderFile);
    folderRoot.textContent = prefix;
    folderRoot.hidden = !prefix;
    folderRoot.title = prefix;
    updateFileControls(matches);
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
                filter.value || statusFilter || onlyUnseen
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

  async function loadPages(all: boolean, preload = false) {
    if (
      loadingMore ||
      outdated ||
      !more ||
      (all &&
        !preload &&
        !filter.value.trim() &&
        !statusFilter &&
        !onlyUnseen &&
        sort === "path")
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
        (preload ||
          filter.value.trim() ||
          statusFilter ||
          onlyUnseen ||
          sort !== "path")
      );
    } catch {
      status.replaceChildren(
        notice({ text: t("reviewFilesFailed"), tone: "warning" }),
      );
    } finally {
      loadingMore = false;
      drawList();
      if (restoreFocus) {
        const firstNew = files[originalCount];
        if (firstNew && visibleFiles().includes(firstNew)) {
          chooseFile(firstNew, true);
          [...list.querySelectorAll<HTMLButtonElement>("button.gh-review-file")]
            .find((file) => file.title === firstNew.filename)
            ?.focus();
        }
      }
    }
  }

  function keyFor(
    path: string,
    line: number | null | undefined,
    side: "LEFT" | "RIGHT",
  ) {
    return JSON.stringify([path, line, side]);
  }

  function oldRevision() {
    baseSource ??= pullReviewBase(api, repo, revision).catch((error) => {
      baseSource = undefined;
      throw error;
    });
    return baseSource;
  }

  async function resolveReference(
    file: PullRequestFile,
    side: ReferenceSide,
    lines?: LineRange,
  ) {
    return side === "old"
      ? fileReference(
          repo,
          await oldRevision(),
          file.previous_filename ?? file.filename,
          lines,
        )
      : fileReference(
          revision.head.repo?.full_name ?? repo,
          revision.head.sha,
          file.filename,
          lines,
        );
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
        return pullReviewSource(
          api,
          repo,
          file.previous_filename ?? file.filename,
          await oldRevision(),
        );
      })().catch((error) => {
        sourceCache.delete(key);
        throw error;
      });
      sourceCache.set(key, request);
    }
    return request;
  }

  function drawFile(
    position: { scroll?: number; focus?: boolean; firstChange?: boolean } = {},
  ) {
    if (!selected) return;
    const file = selected;
    lineEditor?.close();
    lineActions.clear();
    updateSubmit();
    const patch = file.patch ? parseUnifiedDiff(file.patch) : [];
    const previousPath = file.previous_filename;
    const pathOnly =
      file.status === "renamed" && !file.additions && !file.deletions;
    const { name, folder } = filePath(file.filename);
    const state = fileStatus[file.status as keyof typeof fileStatus];
    const moved =
      file.status === "renamed" &&
      previousPath &&
      filePath(previousPath).name === name;
    const title = row(
      heading({ text: name, level: 4 }),
      state &&
        badge({
          text: t(moved ? "reviewMoved" : state.label),
          tone: state.tone,
        }),
      (file.additions > 0 || file.deletions > 0) &&
        diffStat({ added: file.additions, removed: file.deletions }),
    );
    title.title = file.filename;
    const identity = stack(
      title,
      !previousPath &&
        folder &&
        text({ text: folder, tone: "subtle", size: "xs" }),
    );
    identity.classList.add("gh-review-identity");
    const tools = row(layoutMenu);
    tools.classList.add("gh-review-diff-tools");
    const fileActions = row(fileNavigation, viewedControl.el, tools);
    fileActions.classList.add("gh-review-file-tools");
    const header = row(identity, fileActions);
    header.classList.add("gh-review-file-heading");
    const body = stack();
    detail.replaceChildren(header, body);
    viewer = undefined;
    if (!split) {
      renderDiff(patch);
      return;
    }

    body.append(skeleton({ lines: 5 }));
    void Promise.all([
      file.status === "added" ? "" : fileSource(file, "old"),
      file.status === "removed" ? "" : fileSource(file, "new"),
    ]).then(
      ([before, after]) => {
        if (!detail.contains(body)) return;
        const previous = displayedSource?.file;
        displayedSource = { file, before, after };
        if (previous !== file && filter.value.trim()) drawList();
        const aligned = alignFileDiff(patch, before, after);
        if (aligned) renderDiff(aligned, undefined, true);
        else renderDiff(patch, t("reviewSourceMismatch"));
      },
      (error: unknown) => {
        if (!detail.contains(body)) return;
        const message =
          error instanceof Error &&
          [t("reviewSourceLarge"), t("reviewSourceBinary")].includes(
            error.message,
          )
            ? error.message
            : t("reviewSourceFailed");
        renderDiff(patch, message);
      },
    );

    function renderDiff(
      hunks: DiffHunk[],
      sourceNotice?: string,
      complete = false,
    ) {
      const commentable = new Set<string>();
      if (complete) {
        for (const { lines } of patch) {
          for (const line of lines) {
            if (line.oldLine !== undefined)
              commentable.add(`LEFT:${line.oldLine}`);
            if (line.newLine !== undefined)
              commentable.add(`RIGHT:${line.newLine}`);
          }
        }
      }
      const diff = hunks.length
        ? codeDiff({
            label: file.filename,
            hunks,
            split,
            sides: {
              old: t("reviewBefore"),
              new: t("reviewAfter"),
              ...(previousPath && {
                oldDetail: previousPath,
                newDetail: file.filename,
              }),
            },
            query: filter.value,
            lineAction: mayReview
              ? (line, side) => {
                  const address = anchor(line, side);
                  if (
                    address.line === undefined ||
                    (complete &&
                      !commentable.has(`${address.side}:${address.line}`))
                  )
                    return;
                  const number = address.line;
                  const label = t("reviewAddLine", { line: number });
                  const key = keyFor(file.filename, number, address.side);
                  const hasComment = drafts.has(key) || comments.has(key);
                  const action = button({
                    label,
                    icon: hasComment ? "message-square" : "plus",
                    iconOnly: true,
                    size: "sm",
                    variant: "ghost",
                    onClick: () => {
                      if (sending || outdated) return;
                      const previous = drafts.get(key);
                      const alreadyOpen =
                        action.getAttribute("aria-expanded") === "true";
                      lineEditor?.close();
                      if (alreadyOpen) return;
                      const save = button({
                        label: t(
                          previous ? "reviewUpdateDraft" : "reviewAddToReview",
                        ),
                        size: "sm",
                        variant: "primary",
                        onClick: () => {
                          if (
                            sending ||
                            outdated ||
                            !draftContent(field.value).trim()
                          )
                            return;
                          drafts.set(key, {
                            path: file.filename,
                            line: number,
                            side: address.side,
                            body: field.value.trim(),
                          });
                          drawFile({ scroll: diff.scrollTop, focus: true });
                        },
                      });
                      const tagMenu = menuButton({
                        label: t("reviewTag"),
                        text: t("reviewTagNone"),
                        items: () =>
                          commentTags.map(({ prefix, label }) => ({
                            label: t(label),
                            selected: prefix === draftTag(field.value),
                            onClick: () => {
                              const body = draftContent(field.value);
                              field.value = prefix
                                ? `**${prefix}:** ${body}`
                                : body;
                              updateDraftControls();
                              field.focusEnd();
                            },
                          })),
                      });
                      function updateDraftControls() {
                        const tag = commentTags.find(
                          ({ prefix }) => prefix === draftTag(field.value),
                        );
                        tagMenu.setText(t(tag?.label ?? "reviewTagNone"));
                        save.disabled =
                          insertingLineReference ||
                          !draftContent(field.value).trim();
                      }
                      let insertingLineReference = false;
                      const lineReferences = () =>
                        reviewReferencePicker({
                          files: () => files,
                          current: () => file,
                          initialLocation: { side, line: number },
                          hasMore: () => more,
                          loadMore: () => loadPages(false),
                          resolve: resolveReference,
                          onBusy: (busy) => {
                            insertingLineReference = busy;
                            updateDraftControls();
                          },
                        });
                      const linkFeedback = stack();
                      linkFeedback.classList.add(
                        "gh-review-reference-feedback",
                      );
                      linkFeedback.setAttribute("aria-live", "polite");
                      let linkingLine = false;
                      const lineTools = menuButton({
                        label: t("reviewLineActions"),
                        items: () => [
                          ...(address.side === "RIGHT"
                            ? [
                                {
                                  label: t("reviewSuggestCode"),
                                  icon: "pencil" as const,
                                  onClick: () => {
                                    const edit = codeSuggestion(
                                      field.value,
                                      line.text,
                                    );
                                    field.value = edit.body;
                                    updateDraftControls();
                                    field.focusCode("suggestion", [
                                      edit.from,
                                      edit.to,
                                    ]);
                                  },
                                },
                              ]
                            : []),
                          {
                            label: t("reviewReferenceCurrentLine"),
                            icon: "link",
                            onClick: () => void insertLineLink(),
                          },
                        ],
                      });
                      async function insertLineLink() {
                        if (linkingLine) return;
                        linkingLine = true;
                        linkFeedback.replaceChildren();
                        try {
                          const value = await resolveReference(file, side, {
                            from: number,
                            to: number,
                          });
                          if (field.el.isConnected) field.insert(value);
                        } catch {
                          linkFeedback.replaceChildren(
                            notice({
                              text: t("reviewReferenceFailed"),
                              tone: "warning",
                            }),
                          );
                        } finally {
                          linkingLine = false;
                        }
                      }
                      const field = richTextMarkdownEditor({
                        label,
                        hideLabel: true,
                        placeholder: t("reviewLinePlaceholder"),
                        baseUrl,
                        value: previous?.body ?? "",
                        rows: 4,
                        formatting: "compact",
                        onInput: updateDraftControls,
                        onEscape: () => lineEditor?.close(true),
                        slashCommands: [
                          referenceSlashCommand(() => {
                            if (!insertingLineReference)
                              field.openReferences(lineReferences());
                          }),
                        ],
                      });
                      updateDraftControls();
                      const location = stack(
                        text({
                          text: lineLocation(address.side, number),
                          weight: "semibold",
                          size: "sm",
                        }),
                        text({
                          text: filePath(file.filename).name,
                          mono: true,
                          tone: "subtle",
                          size: "xs",
                        }),
                      );
                      location.classList.add("gh-review-line-location");
                      location.title = file.filename;
                      const controls = row(tagMenu, lineTools);
                      controls.classList.add("gh-review-line-controls");
                      const header = row(location, controls);
                      header.classList.add("gh-review-line-editor-header");
                      const actions = row(
                        button({
                          label: t("reviewCancel"),
                          size: "sm",
                          variant: "ghost",
                          onClick: () => lineEditor?.close(true),
                        }),
                        save,
                      );
                      actions.classList.add("gh-review-line-editor-actions");
                      const composer = stack(
                        header,
                        field.el,
                        linkFeedback,
                        actions,
                      );
                      composer.classList.add("gh-review-line-composer");
                      lineEditor = popover({
                        anchor: action,
                        label,
                        content: [composer],
                        onClose: () => {
                          lineEditor = undefined;
                          updateSubmit();
                        },
                      });
                      updateSubmit();
                      field.focus();
                    },
                  });
                  lineActions.set(key, action);
                  action.classList.add("gh-review-line-action");
                  if (hasComment) action.dataset.hasComment = "";
                  action.setAttribute("aria-haspopup", "dialog");
                  action.setAttribute("aria-expanded", "false");
                  return action;
                }
              : undefined,
            annotationWidth: "full",
            annotation: (line, side) => {
              const address = anchor(line, side);
              if (address.line === undefined) return;
              const key = keyFor(file.filename, address.line, address.side);
              const existing = comments.get(key) ?? [];
              const draft = drafts.get(key);
              if (!existing.length && !draft) return;
              const location = lineLocation(address.side, address.line);
              const context = () =>
                text({ text: location, size: "xs", tone: "subtle" });
              const notes = stack(
                ...reviewThreads(existing).map((thread) => {
                  const group = stack(
                    ...thread.map((comment, index) => {
                      const author = comment.user?.login ?? t("reviewComment");
                      const date =
                        typeof comment.created_at === "string" &&
                        Date.parse(comment.created_at);
                      const permalink = link({
                        text: date
                          ? ago(comment.created_at ?? "")
                          : t("openOnGitHub"),
                        href: comment.html_url,
                      });
                      permalink.classList.add("gh-review-comment-link");
                      if (date) permalink.title = formatDateTime(date);
                      const { tag, content } = formatComment(
                        comment.body,
                        baseUrl,
                      );
                      const identity = row(
                        avatar({ name: author, size: "sm" }),
                        text({ text: author, weight: "semibold", size: "sm" }),
                        index === 0 && context(),
                        tag,
                        permalink,
                      );
                      identity.classList.add("gh-review-comment-heading");
                      const commentBody = stack(identity, content);
                      commentBody.classList.add("gh-review-comment");
                      return commentBody;
                    }),
                  );
                  group.classList.add("gh-review-thread");
                  return group;
                }),
              );
              notes.classList.add("gh-review-notes");
              if (split && address.side === "RIGHT") notes.dataset.after = "";
              if (draft) {
                const draftActions = row(
                  button({
                    label: t("reviewEditDraft"),
                    icon: "pencil",
                    iconOnly: true,
                    size: "sm",
                    variant: "ghost",
                    onClick: () => {
                      draftToEdit = draft;
                      openPendingDraft();
                    },
                  }),
                  button({
                    label: t("reviewRemoveDraft"),
                    icon: "trash",
                    iconOnly: true,
                    size: "sm",
                    variant: "ghost",
                    onClick: () => {
                      if (sending) return;
                      drafts.delete(key);
                      drawFile({ scroll: diff.scrollTop, focus: true });
                    },
                  }),
                );
                draftActions.classList.add("gh-review-draft-actions");
                const { tag, content } = formatComment(draft.body, baseUrl);
                const metadata = row(
                  context(),
                  badge({ text: t("reviewDraft"), tone: "neutral" }),
                  tag,
                );
                metadata.classList.add("gh-review-draft-meta");
                const draftHeader = row(metadata, draftActions);
                draftHeader.classList.add("gh-review-comment-heading");
                const draftCard = stack(draftHeader, content);
                draftCard.classList.add(
                  "gh-review-comment",
                  "gh-review-comment-draft",
                );
                notes.append(draftCard);
              }
              return notes;
            },
          })
        : notice({
            text: t(pathOnly ? "reviewOnlyRenamed" : "reviewNoPatch"),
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
        if (viewer.querySelectorAll("[data-change]").length > 1)
          tools.prepend(navigation);
      }
      const changes = hunks
        .flatMap((hunk) => hunk.lines)
        .reduce(
          (n, line) =>
            n + Number(line.kind === "added" || line.kind === "removed"),
          0,
        );
      const unchanged = () =>
        text({
          text: t("reviewContentUnchanged"),
          tone: "subtle",
          size: "sm",
        });
      const pathSummary =
        previousPath &&
        (!split || !hunks.length) &&
        stack(
          pathChange({
            before: previousPath,
            after: file.filename,
            beforeLabel: t("reviewBefore"),
            afterLabel: t("reviewAfter"),
          }),
          pathOnly && unchanged(),
        );
      if (pathSummary) pathSummary.classList.add("gh-review-rename-paths");
      body.replaceChildren(
        ...(pathSummary ? [pathSummary] : []),
        ...(pathOnly && !pathSummary && (hunks.length || sourceNotice)
          ? [unchanged()]
          : []),
        ...(sourceNotice
          ? [notice({ text: sourceNotice, tone: "info", action: external() })]
          : !complete &&
              hunks.length &&
              changes < file.additions + file.deletions
            ? [
                notice({
                  text: t("reviewPartialPatch"),
                  tone: "warning",
                  action: external(),
                }),
              ]
            : []),
        ...((!sourceNotice || hunks.length) &&
        !(pathOnly && pathSummary && !hunks.length)
          ? [diff]
          : []),
      );
      if (viewer) {
        viewer.scrollTop = position.scroll ?? 0;
        if (position.firstChange) viewer.jumpChange(1);
        if (sourceJump) {
          viewer.jumpMatch(sourceJump);
          sourceJump = undefined;
        }
        if (position.focus) viewer.focus();
        if (!review.el.open) openPendingDraft();
      }
    }
  }

  function openPendingDraft() {
    const draft = draftToEdit;
    if (!draft || selected?.filename !== draft.path) return;
    const action = lineActions.get(keyFor(draft.path, draft.line, draft.side));
    // Compact context rows expose the new-side action only.
    if (!action?.isConnected && !split) {
      selectDiffLayout(true);
      return;
    }
    draftToEdit = undefined;
    if (!action?.isConnected) return;
    action.scrollIntoView({ block: "nearest", inline: "nearest" });
    action.click();
  }

  async function loadComments() {
    const received: ReviewComment[] = [];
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
        received.push(...response.items);
        next = response.more;
      }
      const byId = new Map(received.map((comment) => [comment.id, comment]));
      comments.clear();
      for (const comment of received) {
        const parent =
          comment.in_reply_to_id === undefined
            ? undefined
            : byId.get(comment.in_reply_to_id);
        const location = parent ?? comment;
        const key = keyFor(location.path, location.line, location.side);
        const group = comments.get(key) ?? [];
        group.push(comment);
        comments.set(key, group);
      }
      if (!lineEditor && !detail.contains(document.activeElement))
        drawFile({ scroll: viewer?.scrollTop });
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

  const folderRoot = text({ text: "", tone: "subtle", size: "xs", mono: true });
  folderRoot.classList.add("gh-review-folder-root");
  drawList();
  drawFile();
  updateSubmit();
  if (files.length) void loadComments();
  if (more && revision.changed_files <= 90) void loadPages(true, true);
  const ghLink = external();
  ghLink.classList.add("gh-review-external");
  ghLink.setAttribute("aria-label", t("reviewFilesOnGitHub"));
  ghLink.title = t("reviewFilesOnGitHub");
  ghLink.replaceChildren(icon("external-link", { size: 16 }));
  const actions = row(...(mayReview ? [reviewToggle] : []), ghLink);
  actions.classList.add("gh-review-actions");
  const header = row(filter.el, actions);
  header.classList.add("gh-review-header");
  const fileOptions = row(statusMenu, sortMenu);
  fileOptions.classList.add("gh-review-file-options");
  const fileBrowser = stack(fileOptions, folderRoot, list);
  fileBrowser.classList.add("gh-review-file-browser");
  fileBrowser.id = "gh-review-file-browser";
  function setFileBrowser(open: boolean) {
    mobileFiles.setAttribute("aria-expanded", String(open));
    fileBrowser.toggleAttribute("data-collapsed", !open);
  }
  setFileBrowser(false);
  const sidebar = stack(progressBox, fileBrowser);
  sidebar.classList.add("gh-review-sidebar");
  const columns = splitPane({ sidebar, content: detail });
  return stack(
    header,
    ...(mayReview ? [draftCount] : []),
    status,
    commentStatus,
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

type Revision = Awaited<ReturnType<typeof reviewRevision>>;

function revisionKey(revision: Revision): string {
  return `${revision.base.sha}:${revision.head.sha}`;
}

async function reviewProgressKey(
  repo: string,
  number: number,
): Promise<string> {
  const path = `${repo.toLowerCase()}:${number}`;
  if (path.length <= 118) return `pr-review:${path}`;
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(path),
  );
  return `pr-review:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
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

const commentTags = [
  { prefix: "", label: "reviewTagNone", tone: "neutral" },
  { prefix: "issue", label: "reviewTagIssue", tone: "warning" },
  { prefix: "question", label: "reviewTagQuestion", tone: "info" },
  { prefix: "suggestion", label: "reviewTagSuggestion", tone: "info" },
  { prefix: "nitpick", label: "reviewTagNitpick", tone: "neutral" },
  { prefix: "praise", label: "reviewTagPraise", tone: "success" },
] as const;

const tagPattern = /^\*\*(issue|question|suggestion|nitpick|praise):\*\* ?/;
const draftTag = (body: string) => tagPattern.exec(body)?.[1] ?? "";
const draftContent = (body: string) => body.replace(tagPattern, "");

function lineLocation(side: Draft["side"], line: number) {
  return t("reviewLineLocation", {
    side: t(side === "LEFT" ? "reviewBefore" : "reviewAfter"),
    line,
  });
}

function formatComment(body: string, baseUrl: string) {
  const tag = commentTags.find(
    ({ prefix }) => prefix && prefix === draftTag(body),
  );
  const rendered = markdown({ text: draftContent(body), baseUrl });
  for (const code of rendered.querySelectorAll("code.language-suggestion")) {
    const block = code.parentElement;
    if (!block) continue;
    block.classList.add("gh-review-suggestion");
    block.before(
      text({
        text: t("reviewCodeSuggestion"),
        size: "xs",
        weight: "semibold",
        tone: "subtle",
      }),
    );
  }
  return {
    tag: tag && badge({ text: t(tag.label), tone: tag.tone }),
    content: rendered,
  };
}

function reviewThreads(comments: ReviewComment[]): ReviewComment[][] {
  const threads = new Map<number, ReviewComment[]>();
  for (const comment of comments) {
    const id = comment.in_reply_to_id ?? comment.id;
    const thread = threads.get(id) ?? [];
    if (comment.in_reply_to_id === undefined) thread.unshift(comment);
    else thread.push(comment);
    threads.set(id, thread);
  }
  return [...threads.values()];
}

function codeSuggestion(body: string, line: string) {
  const existing = /^(`{3,})suggestion\r?\n([\s\S]*?)\r?\n\1$/m.exec(body);
  if (existing) {
    const from = existing.index + existing[0].indexOf("\n") + 1;
    return { body, from, to: from + existing[2].length };
  }
  const fence = "`".repeat(
    Math.max(
      3,
      ...Array.from(line.matchAll(/`+/g), (match) => match[0].length + 1),
    ),
  );
  const current = body.trimEnd();
  const before = current ? `${current}\n\n` : "";
  const opening = `${before}${fence}suggestion\n`;
  return {
    body: `${opening}${line}\n${fence}`,
    from: opening.length,
    to: opening.length + line.length,
  };
}
