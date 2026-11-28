import type { ModalHeight, Plugin } from "@barynt/plugin-sdk";
import {
  badge,
  button,
  diffStat,
  keyValue,
  link,
  list,
  notice,
  row,
  skeleton,
  stack,
  stageBar,
  tabs,
  text,
} from "@barynt/plugin-sdk/ui";
import { backTo, type WindowHost } from "./deployments";
import {
  development,
  prProgress,
  reviewer,
  withoutIssueKey,
} from "./development";
import { sortEntries } from "./entries";
import { branchRuns } from "./github";
import { t } from "./i18n";
import { NEXT_TONE, nextText, reviews } from "./panel";
import { pullRequestFiles } from "./pullRequestFiles";
import { prLook } from "./row";
import { ago } from "./time";
import {
  latestRuns,
  renderRun,
  runLook,
  runStep,
  runTiming,
} from "./workflows";

// A pull request's own window (BARY-238): the card in the panel stays
// short — stages and what's next — and "Details" opens this, as Linear
// does: an overview, the workflows its commits ran, who reviewed it and
// its commits, each a tab.

type Api = Plugin["api"];

export type PullRequestTab =
  | "overview"
  | "files"
  | "workflows"
  | "reviews"
  | "commits";

/** What the window is told: which pull request, at which tab. */
export interface PullRequestWindow {
  repo: string;
  number: number;
  tab?: PullRequestTab;
}

const RUN_ICON = {
  success: "circle-check",
  danger: "circle-x",
  running: "loader-circle",
  warning: "triangle-alert",
  pending: "circle-dashed",
} as const;
const RUN_TONE = {
  success: "success",
  danger: "danger",
  running: "info",
  warning: "warning",
} as const;

/** A branch's page on GitHub — `ada/web-42` keeps its slashes. */
const branchUrl = (repo: string, branch: string) =>
  `https://github.com/${repo}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;

/** Branches as links, one to the next: `web-42 → main`. */
function branchLinks(repo: string, branches: (string | null)[]): HTMLElement {
  const names = branches.filter((b): b is string => Boolean(b));
  const line = row(
    ...names.flatMap((name, i) => [
      ...(i > 0 ? [text({ text: "→", tone: "subtle", size: "sm" })] : []),
      link({ text: name, href: branchUrl(repo, name) }),
    ]),
  );
  line.style.alignItems = "center";
  line.style.flexWrap = "wrap";
  line.style.gap = "0.375rem";
  return line;
}

export async function renderPullRequest(
  api: Api,
  el: HTMLElement,
  issueId: string,
  view: PullRequestWindow,
  host: WindowHost & { setHeight(height: ModalHeight | null): void },
): Promise<void> {
  const resizeForTab = (tab: string | undefined) => {
    host.setSize(tab === "files" ? "xl" : null);
    host.setHeight(tab === "files" ? "full" : null);
  };
  resizeForTab(view.tab);
  el.replaceChildren(skeleton({ lines: 5 }));
  const data = await api.issueData.list([issueId]);
  const raw = data[issueId] ?? [];
  const dev = development(raw);
  const found = dev.pullRequests.find(
    (p) => p.pr.repo === view.repo && p.pr.number === view.number,
  );
  if (!found) {
    el.replaceChildren(text({ text: t("prGone"), tone: "subtle" }));
    return;
  }
  const { pr, steps } = found;
  const open = pr.state === "open" || pr.state === "draft";
  const commits = sortEntries(raw).commits.filter(
    (c) => c.repo === pr.repo && (!pr.branch || c.branch === pr.branch),
  );
  const runs = pr.branch
    ? latestRuns(await branchRuns(api, pr.repo, pr.branch).catch(() => []), [])
    : [];
  const failed = runs.filter((r) => runStep(r) === "danger").length;

  // ─── Overview ──────────────────────────────────────────────────────────
  const overview = () => {
    const look = prLook(pr);
    const progress = open ? prProgress(pr, steps) : null;
    const parts: HTMLElement[] = [];
    if (progress)
      parts.push(
        stageBar({
          stages: progress.stages.map((s) => ({
            label: t(`stage_${s.stage}`),
            state: s.state,
          })),
        }),
        notice({
          text: nextText(progress.next),
          tone: NEXT_TONE[progress.next.kind],
          compact: true,
        }),
      );
    parts.push(
      keyValue({
        items: [
          {
            label: t("deployState"),
            value: badge({ text: look.text, tone: look.tone }),
          },
          {
            label: t("branch"),
            // Each branch to its page on GitHub.
            value: branchLinks(pr.repo, [pr.branch, pr.base]),
          },
          ...(pr.author
            ? [{ label: t("prAuthor"), value: reviewer(pr.author).name }]
            : []),
          ...(pr.additions !== null && pr.deletions !== null
            ? [
                {
                  label: t("prSize"),
                  value: diffStat({
                    added: pr.additions,
                    removed: pr.deletions,
                  }),
                },
              ]
            : []),
          {
            label: t("repository"),
            value: link({
              text: pr.repo,
              href: `https://github.com/${pr.repo}`,
            }),
          },
          { label: t("prUpdated"), value: ago(pr.at) },
        ],
      }),
    );
    if (pr.url) {
      const foot = row(
        button({
          label: t("openOnGitHub"),
          icon: "external-link",
          variant: "primary",
          onClick: () => void window.open(pr.url ?? "", "_blank", "noopener"),
        }),
      );
      foot.style.justifyContent = "flex-end";
      parts.push(foot);
    }
    const box = stack(...parts);
    box.style.gap = "0.875rem";
    return box;
  };

  // ─── Workflows ─────────────────────────────────────────────────────────
  let resetWorkflows: (() => void) | undefined;
  const workflows = () => {
    const slot = stack();
    const drawList = () => {
      resetWorkflows = undefined;
      backTo(host, undefined);
      slot.replaceChildren(
        runs.length
          ? list({
              items: runs.map((run) => {
                const timing = runTiming(run);
                return {
                  title: run.name,
                  note: [timing.when, run.event].filter(Boolean).join(" · "),
                  meta: timing.duration,
                  icon: RUN_ICON[runStep(run)],
                  ...(runStep(run) in RUN_TONE && {
                    tone: RUN_TONE[runStep(run) as keyof typeof RUN_TONE],
                  }),
                  aside: [badge(runLook(run))],
                  // Keep pending detail renders off the list after a tab reset.
                  onClick: () => {
                    const detail = stack();
                    slot.replaceChildren(detail);
                    resetWorkflows = drawList;
                    void renderRun(
                      api,
                      detail,
                      { repo: run.repo, runId: run.id, name: run.name },
                      host,
                      drawList,
                    );
                  },
                };
              }),
            })
          : text({ text: t("noWorkflowRuns"), tone: "subtle", size: "sm" }),
      );
    };
    drawList();
    return slot;
  };

  // ─── Reviews ───────────────────────────────────────────────────────────
  let reviewSlot: HTMLElement | undefined;
  const refreshReviews = () => {
    const slot = reviewSlot;
    if (slot) void reviews(api, pr).then((node) => slot.replaceChildren(node));
  };
  const reviewTab = () => {
    reviewSlot = stack(skeleton({ lines: 2 }));
    refreshReviews();
    return reviewSlot;
  };

  // ─── Commits ───────────────────────────────────────────────────────────
  const commitTab = () =>
    list({
      empty: t("noCommits"),
      items: commits.map((c) => ({
        title: c.message,
        lead: [text({ text: c.sha.slice(0, 7), mono: true, size: "xs" })],
        meta: [c.author, ago(c.at)].filter(Boolean).join(" · "),
        ...(c.url && { href: c.url }),
      })),
    });

  const count = (label: string, n: number) => (n ? `${label} · ${n}` : label);
  el.replaceChildren(
    tabs({
      label: `#${pr.number} ${withoutIssueKey(pr.title)}`,
      value: view.tab ?? (failed > 0 ? "workflows" : "overview"),
      onChange: (tab) => {
        resetWorkflows?.();
        resizeForTab(tab);
      },
      tabs: [
        { id: "overview", label: t("prOverview"), content: overview },
        {
          id: "files",
          label: t("reviewFiles"),
          content: () => pullRequestFiles(api, pr, refreshReviews),
        },
        {
          id: "workflows",
          label: count(t("workflowsTitle"), runs.length),
          content: workflows,
        },
        { id: "reviews", label: t("reviewsTitle"), content: reviewTab },
        {
          id: "commits",
          label: count(t("commits"), commits.length),
          content: commitTab,
        },
      ],
    }),
  );
}
