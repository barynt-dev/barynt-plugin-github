import type {
  DownloadFile,
  ModalOptions,
  ModalSize,
  Plugin,
} from "@barynt/plugin-sdk";
import {
  badge,
  button,
  checkbox,
  keyValue,
  type LogLine,
  type LogSection,
  link,
  list,
  logView,
  menuButton,
  navList,
  notice,
  type PipelineStation,
  parseAnsi,
  pipeline,
  row,
  type StepState,
  sectionHeader,
  skeleton,
  stack,
  stepList,
  table,
  tabs,
  text,
  textArea,
  toast,
} from "@barynt/plugin-sdk/ui";
import { lagging } from "./development";
import type { Deployment, DeploymentRun } from "./entries";
import { sortEntries } from "./entries";
import {
  BranchError,
  type Job,
  jobLog,
  logDownloadUrl,
  pendingDeployments,
  rerunFailed,
  rerunWorkflow,
  reviewDeployments,
  runJobs,
} from "./github";
import { t } from "./i18n";
import {
  type DeployConfig,
  OTHER,
  partsOf,
  readConfig,
  type Station,
  type StationState,
  servicesOf,
  stations,
  worst,
} from "./stages";
import { ago, formatDateTime } from "./time";
import { renderRun } from "./workflows";

// Where an issue's work runs (BARY-238): its deployments by stage — the
// project's, in its order — as a line of stops; with two services or more
// a matrix too. A click opens a window: what runs there, the workflow's
// jobs with their logs, the approval it waits for, the history.

type Api = Plugin["api"];
type Open = (options: ModalOptions) => void;

/** What a deployment's window is told. */
export interface DeploymentView {
  repo: string;
  environment: string;
  /** Opened to approve, or at the job that failed. */
  focus?: "approve" | "failed";
}

/** What a stage's window is told: which stage. */
export interface StageView {
  stage: string;
}

const FOLD_SERVICES = "fold:services";
const FOLD_DEPLOY = "fold:deployments";
const DEPLOYMENT_CARDS = 3;
/** How often a running job is asked again (ms). */
const POLL_MS = 5000;

/** A deployment's state in a word, its tone and its stop's state. */
export function deploymentLook(state: DeploymentRun["state"]): {
  step: StepState;
  text: string;
  tone: "success" | "danger" | "info" | "warning" | "neutral";
} {
  switch (state) {
    case "success":
      return { step: "success", text: t("deployReady"), tone: "success" };
    case "failure":
      return { step: "danger", text: t("deployFailed"), tone: "danger" };
    case "waiting":
      return { step: "warning", text: t("deployWaiting"), tone: "warning" };
    case "running":
      return { step: "running", text: t("deploying"), tone: "info" };
    case "pending":
      return { step: "running", text: t("deployQueued"), tone: "info" };
    case "cancelled":
      return { step: "pending", text: t("deployCancelled"), tone: "neutral" };
    default:
      return { step: "pending", text: t("deployInactive"), tone: "neutral" };
  }
}

const STATION_STEP: Record<StationState, StepState> = {
  failure: "danger",
  waiting: "warning",
  running: "running",
  success: "success",
  idle: "pending",
};

/** The environment's own address — not the log's, which `url` falls back
 *  to. */
export function appUrl(d: DeploymentRun): string | null {
  return d.url && d.url !== d.logUrl ? d.url : null;
}

/** The project's setting for deployments. */
export async function configOf(api: Api): Promise<DeployConfig> {
  const values = await api.settings.get().catch(() => ({}));
  return readConfig((values as Record<string, unknown>).deployments);
}

const ICON: Record<string, "eye" | "package" | "globe" | "rocket"> = {
  preview: "eye",
  test: "package",
  staging: "globe",
  production: "rocket",
};

function deploymentUpdate(at: string): string {
  const date = formatDateTime(Date.parse(at));
  return date ? t("deployLastUpdate", { date }) : "";
}

/** One stop of the line: its state over its parts, what it says, where a
 *  click leads. */
function stop(station: Station, open: Open): PipelineStation {
  const { stage } = station;
  const icon = ICON[stage.id] ?? ("rocket" as const);
  const parts = partsOf(station);
  const state = worst(parts.map((p) => p.state));
  const newest = station.deployments[0];
  const done = parts.filter((p) => p.state === "success").length;
  const regions = parts.length > 1 && parts.every((p) => p.placed.region);
  const status =
    parts.length === 1
      ? deploymentLook(newest.state).text
      : state === "failure"
        ? t("deployFailedOf", {
            count: parts.filter((p) => p.state === "failure").length,
            all: parts.length,
          })
        : state === "waiting"
          ? t("deployWaiting")
          : state === "running"
            ? t("deployRunningOf", { done, all: parts.length })
            : state === "idle"
              ? t("deployInactive")
              : regions
                ? t("deployRegions", { done, all: parts.length })
                : t("deployReadyOf", { done, all: parts.length });
  const url =
    parts.length === 1 && newest.state === "success" ? appUrl(newest) : null;
  return {
    label: stage.name,
    icon,
    state: STATION_STEP[state],
    status,
    meta: [
      parts.length === 1 &&
      newest.environment.toLowerCase() !== stage.name.toLowerCase()
        ? newest.environment
        : "",
      deploymentUpdate(newest.at),
    ]
      .filter(Boolean)
      .join(" · "),
    ...(parts.length > 1 && { count: parts.length }),
    ...(url && { link: { href: url, label: t("openApp") } }),
    onClick: () =>
      parts.length === 1
        ? open({
            view: "deployment",
            title: stage.name,
            data: { repo: newest.repo, environment: newest.environment },
          })
        : open({
            view: "stage",
            title: stage.name,
            data: { stage: stage.id },
          }),
  };
}

/** The panel's part: its head, the stops — or, by service, a matrix —
 *  and a line for what needs someone: an approval, a failure. `redraw`
 *  draws the panel again (after switching to the matrix). */
export async function deploymentParts(
  api: Api,
  deployments: Deployment[],
  commits: { sha: string }[],
  open: Open,
  redraw: () => void = () => {},
): Promise<HTMLElement[]> {
  if (deployments.length === 0) return [];
  const config = await configOf(api);
  const list = stations(deployments, config);
  const visible = list.flatMap((s) => s.deployments);
  if (list.length === 0) return [];

  const parts: HTMLElement[] = [];
  const services = servicesOf(list);
  const byService =
    services.length > 1 &&
    (await api.storage.personal
      .get<boolean>(FOLD_SERVICES)
      .catch(() => null)) === true;
  if (byService) {
    parts.push(matrix(list, services, open));
  } else {
    const stops = list.map((stage) => stop(stage, open));
    parts.push(
      pipeline({
        stations: stops.slice(0, DEPLOYMENT_CARDS),
        label: t("deployments"),
      }),
    );
    if (stops.length > DEPLOYMENT_CARDS)
      parts.push(
        pipeline({
          stations: stops.slice(DEPLOYMENT_CARDS),
          label: t("deployMoreStages"),
          layout: "list",
        }),
      );
  }
  if (services.length > 1)
    parts.push(
      button({
        label: byService ? t("deployCombine") : t("deployByService"),
        icon: byService ? "chevron-up" : "chevron-down",
        variant: "ghost",
        size: "sm",
        onClick: async () => {
          await api.storage.personal
            .set(FOLD_SERVICES, !byService)
            .catch(() => {});
          redraw();
        },
      }),
    );

  // What needs someone: the first approval it waits for, the first failure.
  const waiting = visible.find((d) => d.state === "waiting");
  if (waiting)
    parts.unshift(
      notice({
        tone: "warning",
        compact: true,
        text: t("deployWaitingFor", { stage: stageName(list, waiting) }),
        action: button({
          label: t("approveOpen"),
          size: "sm",
          onClick: () =>
            open({
              view: "deployment",
              title: stageName(list, waiting),
              data: {
                repo: waiting.repo,
                environment: waiting.environment,
                focus: "approve",
              },
            }),
        }),
      }),
    );
  const failed = visible.find((d) => d.state === "failure");
  if (failed)
    parts.unshift(
      notice({
        tone: "danger",
        compact: true,
        text:
          failed.environment.toLowerCase() ===
          stageName(list, failed).toLowerCase()
            ? t("deployFailedStage", { stage: stageName(list, failed) })
            : t("deployFailedAt", {
                stage: stageName(list, failed),
                environment: failed.environment,
              }),
        action: button({
          label: t("showLog"),
          size: "sm",
          onClick: () =>
            open({
              view: "deployment",
              title: stageName(list, failed),
              data: {
                repo: failed.repo,
                environment: failed.environment,
                focus: "failed",
              },
            }),
        }),
      }),
    );
  const lag = lagging(
    visible.filter((d) => d.placed.stage !== OTHER),
    commits,
  );
  if (lag && !waiting && !failed)
    parts.push(
      notice({
        tone: "warning",
        compact: true,
        text:
          lag.commits === null
            ? t("deployBehind", {
                behind: lag.behind.environment,
                ahead: lag.ahead.environment,
              })
            : t("deployBehindBy", {
                behind: lag.behind.environment,
                ahead: lag.ahead.environment,
                count: lag.commits,
              }),
      }),
    );
  // Collapsed by default; keep the person’s preference.
  const kept = await api.storage.personal
    .get<boolean>(FOLD_DEPLOY)
    .catch(() => null);
  return [
    sectionHeader({
      size: "sm",
      title: t("deployments"),
      icon: "rocket",
      count: visible.length,
      ...(failed
        ? { status: { text: t("deployFailed"), tone: "danger" as const } }
        : waiting
          ? { status: { text: t("deployWaiting"), tone: "warning" as const } }
          : {}),
      fold: {
        content: parts,
        open: kept === true,
        onToggle: (on) => {
          void api.storage.personal.set(FOLD_DEPLOY, on).catch(() => {});
        },
      },
    }),
  ];
}

const stageName = (list: Station[], d: Deployment) =>
  list.find((s) => s.deployments.some((x) => x === d))?.stage.name ??
  d.environment;

const STATE_COLOR: Record<StationState, string> = {
  failure: "var(--barynt-color-danger)",
  waiting: "var(--barynt-color-warning)",
  running: "var(--barynt-color-info)",
  success: "var(--barynt-color-success)",
  idle: "var(--barynt-color-text-subtle)",
};
const STATE_ICON = {
  failure: "circle-x",
  waiting: "triangle-alert",
  running: "loader-circle",
  success: "circle-check",
  idle: "circle-dashed",
} as const satisfies Record<StationState, string>;

/** Services down, stages across: each cell the service's newest there. */
function matrix(list: Station[], services: string[], open: Open): HTMLElement {
  const columns = list.filter((s) => s.stage.id !== OTHER);
  return table({
    caption: t("deployments"),
    columns: [
      { key: "service", label: t("deployService") },
      ...columns.map((c) => ({ key: c.stage.id, label: c.stage.name })),
    ],
    rows: services.map((service) => ({
      service: text({ text: service, weight: "semibold", size: "sm" }),
      ...Object.fromEntries(
        columns.map((c) => {
          const d = c.deployments.find((x) => x.placed.service === service);
          if (!d) return [c.stage.id, text({ text: "–", tone: "subtle" })];
          const state = worst([d.state]);
          const b = button({
            label: `${service} · ${c.stage.name}: ${deploymentLook(d.state).text}`,
            icon: STATE_ICON[state],
            iconOnly: true,
            variant: "ghost",
            size: "sm",
            onClick: () =>
              open({
                view: "deployment",
                title: `${c.stage.name} · ${service}`,
                data: { repo: d.repo, environment: d.environment },
              }),
          });
          b.style.color = STATE_COLOR[state];
          return [c.stage.id, b];
        }),
      ),
    })),
  });
}

// ─── The window ──────────────────────────────────────────────────────────────

/** What the window needs from outside: closing it, the settings. */
export interface WindowHost {
  close(): void;
  openSettings(level: "personal" | "project"): void;
  download(file: DownloadFile): void;
  /** The back arrow in the window's head — `null`: none. */
  setBack(onBack: (() => void) | null): void;
  setSize(size: ModalSize | null): void;
}

/** Shows the window's back arrow for `onBack` — taken away once used. */
export function backTo(
  host: WindowHost,
  onBack: (() => void) | undefined,
  size: ModalSize | null = null,
) {
  host.setSize(size);
  host.setBack(
    onBack
      ? () => {
          host.setBack(null);
          onBack();
        }
      : null,
  );
}

function stateIcon(state: DeploymentRun["state"]) {
  return state === "success"
    ? ("circle-check" as const)
    : state === "failure"
      ? ("circle-x" as const)
      : state === "waiting"
        ? ("triangle-alert" as const)
        : state === "running" || state === "pending"
          ? ("loader-circle" as const)
          : ("circle-dashed" as const);
}

/** A stage's window: its parts — previews, regions, services — each a
 *  click away from its details. */
export async function renderStage(
  api: Api,
  el: HTMLElement,
  issueId: string,
  view: StageView,
  host: WindowHost,
): Promise<void> {
  const [data, config] = await Promise.all([
    api.issueData.list([issueId]),
    configOf(api),
  ]);
  const { deployments } = sortEntries(data[issueId] ?? []);
  const station = stations(deployments, config).find(
    (s) => s.stage.id === view.stage,
  );
  if (!station) {
    el.replaceChildren(text({ text: t("deployGone"), tone: "subtle" }));
    return;
  }
  backTo(host, undefined);
  const parts = partsOf(station);
  const multipleRepos = new Set(parts.map(({ repo }) => repo)).size > 1;
  const environments = list({
    items: parts.map((part) => {
      const look = deploymentLook(part.state);
      const url = part.state === "success" ? appUrl(part) : null;
      return {
        title: part.environment,
        note: [multipleRepos ? part.repo : "", deploymentUpdate(part.at)]
          .filter(Boolean)
          .join(" · "),
        icon: stateIcon(part.state),
        aside: [
          badge({ text: look.text, tone: look.tone }),
          ...(url ? [link({ text: t("openApp"), href: url })] : []),
        ],
        onClick: () =>
          void renderDeployment(
            api,
            el,
            issueId,
            { repo: part.repo, environment: part.environment },
            host,
            () => void renderStage(api, el, issueId, view, host),
          ),
      };
    }),
  });
  el.replaceChildren(environments);
}

/** The precise deployed commit, displayed as a short SHA. */
function commitVersion(repo: string, sha: string): string | HTMLElement {
  const short = sha.slice(0, 7);
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return short;
  const repository = repo.split("/").map(encodeURIComponent).join("/");
  return link({
    text: short,
    href: `https://github.com/${repository}/commit/${sha}`,
  });
}

const footOf = (actions: HTMLElement[]) => {
  const foot = row(...actions);
  foot.style.justifyContent = "flex-end";
  foot.style.flexWrap = "wrap";
  return foot;
};

/** Older deployment entries may only have the GitHub Actions log link. */
function deploymentRunId(repo: string, run: DeploymentRun): number | null {
  if (run.runId) return run.runId;
  if (!run.logUrl) return null;
  try {
    const url = new URL(run.logUrl);
    const [, owner, name, id] =
      url.pathname.match(/^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:\/|$)/) ??
      [];
    if (
      url.origin !== "https://github.com" ||
      `${owner}/${name}`.toLowerCase() !== repo.toLowerCase()
    )
      return null;
    const runId = Number(id);
    return Number.isSafeInteger(runId) && runId > 0 ? runId : null;
  } catch {
    return null;
  }
}

/** One environment's window: what runs there, the approval it waits for,
 *  the workflow's jobs, the history; running it again, the app. */
export async function renderDeployment(
  api: Api,
  el: HTMLElement,
  issueId: string,
  view: DeploymentView,
  host: WindowHost,
  onBack?: () => void,
): Promise<void> {
  const data = await api.issueData.list([issueId]);
  const { deployments, commits } = sortEntries(data[issueId] ?? []);
  const deployment = deployments.find(
    (x) => x.repo === view.repo && x.environment === view.environment,
  );
  if (!deployment) {
    el.replaceChildren(text({ text: t("deployGone"), tone: "subtle" }));
    return;
  }
  const again = () =>
    void renderDeployment(
      api,
      el,
      issueId,
      { repo: view.repo, environment: view.environment },
      host,
      onBack,
    );
  const runId = deploymentRunId(deployment.repo, deployment);
  const d = { ...deployment, runId };
  const workflowName =
    d.workflow ?? d.workflowFile ?? (runId ? `#${runId}` : "");
  const look = deploymentLook(d.state);
  const url = appUrl(d);
  const by = [
    formatDateTime(Date.parse(d.at)),
    d.creator && t("deployBy", { name: d.creator }),
  ]
    .filter(Boolean)
    .join(" · ");
  let tabView: ReturnType<typeof tabs> | undefined;
  const details = keyValue({
    items: [
      {
        label: t("deployState"),
        value: badge({ text: look.text, tone: look.tone }),
      },
      {
        label: t("deployEnvironment"),
        value: text({ text: d.environment, mono: true }),
      },
      ...(workflowName
        ? [
            {
              label: t("deployWorkflowFile"),
              value: runId
                ? link({
                    text: workflowName,
                    onClick: () => tabView?.selectTab("workflow"),
                  })
                : workflowName,
            },
          ]
        : []),
      ...(url
        ? [
            {
              label: t("deployAddress"),
              value: link({ text: url.replace(/^https?:\/\//, ""), href: url }),
            },
          ]
        : []),
      {
        label: t("deployVersion"),
        value: text({
          text: d.sha
            ? [commitVersion(d.repo, d.sha), ...(d.ref ? [` · ${d.ref}`] : [])]
            : (d.ref ?? "—"),
          mono: true,
        }),
      },
      { label: t("repository"), value: d.repo },
      { label: t("deployUpdated"), value: by },
    ],
  });

  const overview = stack(details);
  overview.style.gap = "0.875rem";

  // The approval it waits for — asked as the person.
  if (d.state === "waiting" && d.runId) {
    const slot = stack(skeleton({ lines: 2 }));
    overview.append(slot);
    void approvalBox(api, d, d.runId, host, again).then((node) => {
      if (!slot.isConnected) return;
      slot.replaceChildren(node);
      if (view.focus === "approve" && !slot.closest("[hidden]"))
        slot.scrollIntoView({ block: "nearest" });
    });
  }

  const workflowSlot = stack();
  const historySlot = stack();
  const showWorkflow = (openFailed = false) => {
    if (!runId) return;
    const detail = stack();
    workflowSlot.replaceChildren(detail);
    void renderRun(
      api,
      detail,
      { repo: d.repo, runId, name: workflowName },
      host,
      onBack,
      { openFailed },
    );
  };
  const runs: DeploymentRun[] = [d, ...(d.history ?? [])];
  const showHistory = () => {
    backTo(host, onBack);
    historySlot.replaceChildren(
      list({
        items: runs.map((r, i) => {
          const l = deploymentLook(r.state);
          const active = i === 0 && r.state === "success";
          const id = deploymentRunId(d.repo, r);
          const sha = r.sha;
          const message = sha
            ? commits.find(
                (commit) =>
                  commit.repo === d.repo && commit.sha.startsWith(sha),
              )?.message
            : undefined;
          const title =
            message?.split("\n")[0] ||
            r.workflow ||
            r.ref ||
            t("deployVersion");
          return {
            title,
            note: [r.ref, r.workflow]
              .filter((value) => value && value !== title)
              .join(" · "),
            icon: stateIcon(r.state),
            meta: formatDateTime(Date.parse(r.at)),
            ...(id
              ? {
                  onClick: () => {
                    const detail = stack();
                    historySlot.replaceChildren(detail);
                    void renderRun(
                      api,
                      detail,
                      {
                        repo: d.repo,
                        runId: id,
                        name: r.workflow ?? d.workflowFile ?? `#${id}`,
                      },
                      host,
                      showHistory,
                    );
                  },
                }
              : r.logUrl
                ? { href: r.logUrl }
                : {}),
            aside: [
              ...(sha ? [commitVersion(d.repo, sha)] : []),
              badge({
                text: active ? t("deployActive") : l.text,
                tone: active ? "success" : l.tone,
              }),
            ],
          };
        }),
      }),
    );
  };

  const actions: HTMLElement[] = [];
  if (runId && d.state === "failure")
    actions.push(
      button({
        label: t("rerunFailedJobs"),
        icon: "refresh-cw",
        onClick: () => rerun(api, d.repo, { runId }, again),
      }),
    );
  else if (runId && (d.state === "success" || d.state === "cancelled"))
    actions.push(
      button({
        label: t("redeploy"),
        icon: "refresh-cw",
        onClick: async () => {
          try {
            await rerunWorkflow(api, d.repo, runId);
            toast(t("redeployStarted", { environment: d.environment }), {
              tone: "success",
            });
          } catch (error) {
            toast(
              error instanceof BranchError
                ? error.message
                : t("redeployFailed"),
              { tone: "danger" },
            );
          }
        },
      }),
    );
  if (d.logUrl && !runId)
    actions.push(
      button({
        label: t("onGitHub"),
        icon: "external-link",
        variant: url ? "secondary" : "primary",
        onClick: () => void window.open(d.logUrl ?? "", "_blank", "noopener"),
      }),
    );
  if (url)
    actions.push(
      button({
        label: t("openApp"),
        icon: "external-link",
        variant: "primary",
        onClick: () => void window.open(url, "_blank", "noopener"),
      }),
    );
  if (actions.length) overview.append(footOf(actions));

  backTo(host, onBack);
  const hasHistory = runs.length > 1;
  if (!runId && !hasHistory) {
    el.replaceChildren(overview);
    return;
  }
  const initialTab = runId && view.focus === "failed" ? "workflow" : "overview";
  tabView = tabs({
    label: d.environment,
    value: initialTab,
    tabs: [
      { id: "overview", label: t("prOverview"), content: overview },
      ...(runId
        ? [{ id: "workflow", label: t("workflow"), content: workflowSlot }]
        : []),
      ...(hasHistory
        ? [
            {
              id: "history",
              label: `${t("deployHistory")} · ${runs.length}`,
              content: historySlot,
            },
          ]
        : []),
    ],
    onChange: (id) => {
      workflowSlot.replaceChildren();
      historySlot.replaceChildren();
      backTo(host, onBack);
      if (id === "workflow") showWorkflow();
      if (id === "history") showHistory();
    },
  });
  el.replaceChildren(tabView);
  if (initialTab === "workflow") showWorkflow(true);
}

async function rerun(
  api: Api,
  repo: string,
  target: { runId: number } | { jobId: number },
  after: () => void,
) {
  try {
    await rerunFailed(api, repo, target);
    toast(t("rerunStarted"), { tone: "success" });
    setTimeout(after, 2000);
  } catch (error) {
    toast(error instanceof BranchError ? error.message : t("redeployFailed"), {
      tone: "danger",
    });
  }
}

/** Approving or rejecting — or who may, when this person can't. */
async function approvalBox(
  api: Api,
  d: Deployment,
  runId: number,
  host: WindowHost,
  after: () => void,
): Promise<HTMLElement> {
  const pending = await pendingDeployments(api, d.repo, runId);
  if (pending === null)
    return notice({
      tone: "warning",
      title: t("approveTitle"),
      text: t("approveConnect"),
      action: button({
        label: t("approveConnectButton"),
        size: "sm",
        onClick: () => {
          host.close();
          host.openSettings("personal");
        },
      }),
    });
  if (pending.length === 0)
    return notice({ tone: "info", compact: true, text: t("approveNothing") });
  const mine = pending.filter((p) => p.canApprove);
  if (mine.length === 0)
    return notice({
      tone: "warning",
      title: t("approveTitle"),
      text: t("approveOthers", {
        names:
          [...new Set(pending.flatMap((p) => p.reviewers))].join(", ") || "—",
      }),
      action: button({
        label: t("onGitHub"),
        size: "sm",
        icon: "external-link",
        onClick: () => void window.open(d.logUrl ?? "", "_blank", "noopener"),
      }),
    });
  const picks = mine.map((p) =>
    checkbox({ label: p.environment, checked: true }),
  );
  const comment = textArea({
    label: t("approveComment"),
    rows: 2,
    placeholder: t("approveCommentHint"),
  });
  const send = (state: "approved" | "rejected") => async () => {
    const ids = mine
      .filter((_, i) => picks[i].value)
      .map((p) => p.environmentId);
    if (ids.length === 0) return;
    try {
      await reviewDeployments(api, d.repo, runId, ids, state, comment.value);
      toast(
        state === "approved"
          ? t("approvedToast", { count: ids.length })
          : t("rejectedToast", { count: ids.length }),
        { tone: "success" },
      );
      setTimeout(after, 2500);
    } catch (error) {
      toast(error instanceof BranchError ? error.message : t("approveFailed"), {
        tone: "danger",
      });
    }
  };
  const box = stack(
    notice({
      tone: "warning",
      title: t("approveTitle"),
      text: t("approveWaitsSince", { when: ago(d.at) }),
    }),
    ...(picks.length > 1 ? picks.map((p) => p.el) : []),
    comment.el,
    footOf([
      button({
        label: t("reject"),
        variant: "secondary",
        onClick: send("rejected"),
      }),
      button({
        label: t("approve"),
        icon: "check",
        variant: "primary",
        onClick: send("approved"),
      }),
    ]),
  );
  box.style.gap = "0.5rem";
  return box;
}

/** A job's or a step's state as a step. */
export function jobStep(status: string, conclusion: string | null): StepState {
  if (status !== "completed")
    return status === "waiting"
      ? "warning"
      : status === "in_progress"
        ? "running"
        : "pending";
  if (conclusion === "success") return "success";
  if (
    conclusion === "skipped" ||
    conclusion === "cancelled" ||
    conclusion === "neutral"
  )
    return "pending";
  return "danger";
}

/** How long, as people read it: 38s, 4:12. */
function duration(start: string | null, end: string | null): string {
  if (!start) return "";
  const s = Math.max(
    0,
    Math.round(
      ((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000,
    ),
  );
  if (s === 0) return "";
  return s < 60
    ? `${s}s`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Jobs together: a reusable workflow's (`deploy / migrate`) or a
 *  matrix's (`e2e (chrome)`) by what's before. */
export function groupJobs(jobs: Job[]): { name: string; jobs: Job[] }[] {
  const groups: { name: string; jobs: Job[] }[] = [];
  for (const job of jobs) {
    const name = job.name
      .split(" / ")[0]
      .replace(/\s*\(.*\)$/, "")
      .trim();
    const g = groups.find((x) => x.name === name);
    if (g) g.jobs.push(job);
    else groups.push({ name, jobs: [job] });
  }
  return groups;
}

function stepIcon(step: StepState) {
  return step === "success"
    ? ("circle-check" as const)
    : step === "danger"
      ? ("circle-x" as const)
      : step === "running"
        ? ("loader-circle" as const)
        : step === "warning"
          ? ("triangle-alert" as const)
          : ("circle-dashed" as const);
}

/** The run's jobs, with groups collapsed by default; asked again while
 *  one runs. A click on a job shows its log. */
export async function jobsBox(
  api: Api,
  el: HTMLElement,
  d: Deployment,
  runId: number,
  openFailed: boolean,
  back: () => void,
  slot: HTMLElement,
  host: WindowHost,
  expandedGroups = new Map<string, boolean>(),
): Promise<void> {
  // Jobs the run skipped (`if:` false) aren't part of it.
  const jobs = (await runJobs(api, d.repo, runId))?.filter(
    (j) => j.conclusion !== "skipped",
  );
  if (!slot.isConnected) return;
  if (!jobs) {
    slot.replaceChildren(
      text({ text: t("jobsUnavailable"), tone: "subtle", size: "sm" }),
    );
    return;
  }
  const failed = jobs.find((j) => jobStep(j.status, j.conclusion) === "danger");
  if (openFailed && failed) {
    void renderLog(api, el, d, failed, back, host);
    return;
  }
  const doneCount = jobs.filter((j) => j.status === "completed").length;
  const jobItem = (job: Job) => {
    const look = jobLook(job);
    return {
      label: job.name,
      icon: stepIcon(jobStep(job.status, job.conclusion)),
      tone: look.tone === "neutral" ? undefined : look.tone,
      trailing: badge(look),
      meta: duration(job.startedAt, job.completedAt),
      onClick: () => void renderLog(api, el, d, job, back, host),
    };
  };
  const items = groupJobs(jobs).map(({ name, jobs }) => {
    if (jobs.length === 1) return jobItem(jobs[0]);
    const state =
      jobStates.find((state) => jobs.some((job) => jobState(job) === state)) ??
      "neutral";
    return {
      label: `${name} · ${t("jobCount", { count: jobs.length })}`,
      icon: stepIcon(
        state === "cancelled" || state === "neutral" ? "pending" : state,
      ),
      trailing: badge(jobStatusLook(state)),
      meta: "",
      group: {
        items: jobs.map(jobItem),
        open: expandedGroups.get(name),
        onToggle: (open: boolean) => expandedGroups.set(name, open),
      },
    };
  });
  slot.replaceChildren(
    sectionHeader({
      size: "sm",
      title: t("jobs"),
      icon: "terminal",
      meta: t("jobsDone", { done: doneCount, all: jobs.length }),
    }),
    navList({ items }),
  );
  // Still running: ask again.
  if (jobs.some((j) => j.status !== "completed"))
    setTimeout(() => {
      if (slot.isConnected)
        void jobsBox(
          api,
          el,
          d,
          runId,
          false,
          back,
          slot,
          host,
          expandedGroups,
        );
    }, POLL_MS);
}

const TIME = /^\uFEFF?(\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)(\.\d+)?Z) ?/;
const ANSI = /\u001b\[[\d;]*[A-Za-z]/g;

/** What a line says, by its words — when GitHub didn't mark it. */
function toneOf(text: string): LogLine["tone"] {
  if (
    /^\s*(error|fatal|err!|fail(ed|ure)?)\b|\b(error|exception)\s*[:[]|✗|✖|×\s|\bFAIL\b|exit code [1-9]/i.test(
      text,
    )
  )
    return "danger";
  if (/^\s*warn(ing)?\b|\bwarning\s*[:[]|\bdeprecated\b|⚠/i.test(text))
    return "warning";
  if (
    /✓|✔|\b(passed|succeeded|successfully|done in|compiled successfully)\b|\b0 (errors|failed)\b/i.test(
      text,
    )
  )
    return "success";
  return undefined;
}

/** GitHub's log, line by line: each as shown, and when it was written. */
function readLog(raw: string): { line: LogLine; at: number | null }[] {
  const out: { line: LogLine; at: number | null }[] = [];
  for (const source of raw.split(/\r?\n/)) {
    const m = TIME.exec(source);
    const at = m ? Date.parse(m[1]) : null;
    const stamp = m ? { time: m[2] } : {};
    const coloured = source.replace(TIME, "");
    const bare = coloured.replace(ANSI, "");
    if (bare.startsWith("##[endgroup]")) continue;
    const marked =
      /^##\[(group|error|warning|debug|command|notice)\](.*)$/.exec(bare);
    let line: LogLine;
    if (marked) {
      const [, kind, rest] = marked;
      line =
        kind === "group"
          ? { text: rest, heading: true, ...stamp }
          : kind === "error"
            ? { text: rest, tone: "danger", ...stamp }
            : kind === "warning"
              ? { text: rest, tone: "warning", ...stamp }
              : { text: rest, tone: "muted", ...stamp };
    } else if (bare.startsWith("[command]"))
      line = { text: bare.slice(9), tone: "muted", ...stamp };
    else {
      const parts = coloured.includes("\u001b")
        ? parseAnsi(coloured)
        : undefined;
      const styled = parts?.some((p) => p.color || p.bold);
      // Coloured by the tool already (a script GitHub echoes in cyan): its
      // colours say it, not its words.
      const tone = styled ? undefined : toneOf(bare);
      line = {
        text: bare,
        ...(styled && { parts }),
        ...(tone && { tone }),
        ...stamp,
      };
    }
    out.push({ line, at });
  }
  while (out.length && !out[out.length - 1].line.text) out.pop();
  return out;
}

/**
 * GitHub's log as lines: the time apart, the terminal's colours kept,
 * `##[group]` a heading the lines after fold under, `##[error]` and
 * `##[warning]` marked — and lines that say they failed, warn or passed
 * marked by their words. Commands quiet.
 */
export function logLines(raw: string): LogLine[] {
  return readLog(raw).map((l) => l.line);
}

/**
 * A job's log by its steps, as GitHub shows it. GitHub starts each step's
 * lines with `##[group]Run …` (or `Post …`): the lines before the first
 * are setting up the job, each marker moves on to the next step that ran,
 * and what comes after the last step ended is completing the job. A step
 * that didn't run has no lines.
 */
export function stepSections(raw: string, steps: Job["steps"]): LogSection[] {
  const ordered = [...steps].sort((a, b) => a.number - b.number);
  const ran = ordered.filter((s) => s.startedAt && s.conclusion !== "skipped");
  const lines = new Map<number, LogLine[]>(ordered.map((s) => [s.number, []]));
  // The last step that ran is completing the job when there's more than
  // one; its lines come after the step before it ended.
  const closing = ran.length > 2 ? ran[ran.length - 1] : null;
  const lastWork = closing ? ran[ran.length - 2] : null;
  const workEnd = lastWork?.completedAt
    ? // To the second: the whole of the second it ended in.
      Math.floor(Date.parse(lastWork.completedAt) / 1000) * 1000 + 1000
    : null;
  let at = 0;
  for (const { line, at: written } of readLog(raw)) {
    const marker = line.heading && /^(Run|Post) /.test(line.text);
    const limit = closing ? ran.length - 2 : ran.length - 1;
    if (marker && at < limit) at++;
    else if (
      closing &&
      written !== null &&
      workEnd !== null &&
      written >= workEnd &&
      at >= ran.length - 2
    )
      at = ran.length - 1;
    const step = ran[at];
    if (step) lines.get(step.number)?.push(line);
    // A step that failed ends with its exit code: what follows completes
    // the job.
    if (
      closing &&
      line.tone === "danger" &&
      /^Process completed with exit code/.test(line.text)
    )
      at = ran.length - 1;
  }
  return ordered.map((step) => ({
    title: step.name,
    state: jobStep(step.status, step.conclusion),
    ...(duration(step.startedAt, step.completedAt) && {
      meta: duration(step.startedAt, step.completedAt),
    }),
    lines: lines.get(step.number) ?? [],
  }));
}

// A group's badge reflects the first state present in this order.
const jobStates = [
  "danger",
  "warning",
  "running",
  "pending",
  "cancelled",
  "neutral",
  "success",
] as const;
type JobState = (typeof jobStates)[number];

function jobState(job: Job): JobState {
  const state = jobStep(job.status, job.conclusion);
  if (state !== "pending" || job.status !== "completed") return state;
  return job.conclusion === "cancelled" ? "cancelled" : "neutral";
}

function jobStatusLook(state: JobState) {
  switch (state) {
    case "danger":
      return { text: t("jobsGroupFailed"), tone: "danger" as const };
    case "warning":
      return { text: t("deployWaiting"), tone: "warning" as const };
    case "running":
      return { text: t("jobRunning"), tone: "info" as const };
    case "pending":
      return { text: t("deployQueued"), tone: "neutral" as const };
    case "cancelled":
      return { text: t("deployCancelled"), tone: "neutral" as const };
    case "neutral":
      return { text: t("jobNeutral"), tone: "neutral" as const };
    case "success":
      return { text: t("jobsGroupDone"), tone: "success" as const };
  }
}

/** A job's state as a badge. */
function jobLook(job: Job) {
  return jobStatusLook(jobState(job));
}

/** The file a job's log is saved as. */
const logFileName = (job: { id: number; name: string }) =>
  `${job.name.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "job"}-${job.id}.log`;

/** Saves all of a job's log, as one file — not by steps. */
function downloadButton(
  job: { id: number; name: string },
  logText: string,
  host: WindowHost,
): HTMLElement {
  return button({
    label: t("downloadLog"),
    icon: "download",
    iconOnly: true,
    variant: "ghost",
    size: "sm",
    onClick: () => host.download({ name: logFileName(job), text: logText }),
  });
}

function downloadRunLogs(api: Api, repo: string, runId: number): HTMLElement {
  return button({
    label: t("allLogs"),
    icon: "download",
    iconOnly: true,
    variant: "ghost",
    size: "sm",
    onClick: async () => {
      // GitHub issues a short-lived link on demand.
      const zip = await logDownloadUrl(api, repo, { runId });
      if (zip) window.open(zip, "_blank", "noopener");
      else toast(t("logDenied"), { tone: "danger" });
    },
  });
}

/** Shows the logs for a single workflow run, grouped by job. */
export async function renderWorkflowLogs(
  api: Api,
  el: HTMLElement,
  repo: string,
  runId: number,
  name: string,
  runUrl: string,
  back: () => void,
  host: WindowHost,
): Promise<void> {
  backTo(host, back, "xl");
  const label = t("workflowLogs");
  const download = downloadRunLogs(api, repo, runId);
  const rawLogs: { title: string; text: string }[] = [];
  const moreActions = () =>
    menuButton({
      label: t("logActions"),
      items: [
        ...(rawLogs.length
          ? [
              {
                label: t("copyLog"),
                icon: "copy" as const,
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(
                      rawLogs
                        .map(({ title, text }) => `--- ${title} ---\n${text}`)
                        .join("\n\n"),
                    );
                    toast(t("copiedLog"));
                  } catch {
                    toast(t("copyLogFailed"), { tone: "danger" });
                  }
                },
              },
            ]
          : []),
        {
          label: t("onGitHub"),
          icon: "external-link",
          onClick: () => void window.open(runUrl, "_blank", "noopener"),
        },
      ],
    });
  const more = moreActions();
  const actions = row(download, more);
  const heading = row(sectionHeader({ title: label, meta: name }), actions);
  heading.style.justifyContent = "space-between";
  const content = stack(skeleton({ lines: 4 }));
  el.replaceChildren(stack(heading, content));

  const jobs = await runJobs(api, repo, runId);
  if (!content.isConnected) return;
  if (!jobs) {
    content.replaceChildren(
      notice({ text: t("jobsUnavailable"), tone: "info" }),
    );
    return;
  }
  const included = jobs.filter((job) => job.conclusion !== "skipped");
  const finished = included.filter((job) => job.status === "completed");
  const sections: LogSection[] = [];
  // Limit parallel requests and stop fetching when the user leaves the view.
  for (let start = 0; start < finished.length; start += 4) {
    const batch = finished.slice(start, start + 4);
    const logs = await Promise.all(
      batch.map((job) => jobLog(api, repo, job.id)),
    );
    if (!content.isConnected) return;
    for (const [index, log] of logs.entries()) {
      if (!("text" in log) || !log.text) continue;
      const job = batch[index];
      rawLogs.push({ title: job.name, text: log.text });
      sections.push({
        title: job.name,
        state: jobStep(job.status, job.conclusion),
        meta: duration(job.startedAt, job.completedAt),
        lines: logLines(log.text),
        open: true,
      });
    }
  }
  if (rawLogs.length) more.replaceWith(moreActions());
  content.replaceChildren(
    ...(sections.length < included.length || !sections.length
      ? [
          notice({
            text: t(
              sections.length
                ? "workflowLogsPartial"
                : "workflowLogsUnavailable",
            ),
            tone: "info",
            compact: true,
          }),
        ]
      : []),
    ...(sections.length
      ? [
          logView({
            label,
            sections,
            tools: true,
            bulkFold: false,
            maxHeight: "none",
            maxStepsHeight: 460,
          }),
        ]
      : []),
  );
}

/** The rarer things to do with a log, in a menu: raw, copied, on
 *  GitHub. */
function logMenu(
  api: Api,
  repo: string,
  job: { id: number; name: string; url: string | null },
  logText: string,
  host: WindowHost,
): HTMLElement {
  return menuButton({
    label: t("logActions"),
    items: [
      {
        label: t("rawLog"),
        icon: "file",
        onClick: async () => {
          // The link works a minute: asked for on the click.
          const url = await logDownloadUrl(api, repo, { jobId: job.id });
          if (url) window.open(url, "_blank", "noopener");
          else toast(t("logDenied"), { tone: "danger" });
        },
      },
      ...(logText
        ? [
            {
              label: t("copyLog"),
              icon: "copy" as const,
              onClick: async () => {
                await navigator.clipboard.writeText(logText).catch(() => {});
                toast(t("copiedLog"));
              },
            },
          ]
        : []),
      ...(job.url
        ? [
            {
              label: t("onGitHub"),
              icon: "external-link" as const,
              onClick: () =>
                void window.open(job.url ?? "", "_blank", "noopener"),
            },
          ]
        : []),
    ],
  });
}

const logMissing = (missing: "running" | "gone" | "denied" | "large") =>
  notice({
    tone: "info",
    compact: true,
    text:
      missing === "gone"
        ? t("logGone")
        : missing === "running"
          ? t("logNotYet")
          : missing === "large"
            ? t("logLarge")
            : t("logDenied"),
  });

/** Which job this is, and where: its name and state, then the workflow,
 *  where it ran, how long — and on the right what to do with its log. */
function jobHead(
  job: Job,
  deployment: Deployment,
  actions: HTMLElement[] = [],
): HTMLElement {
  const title = row(
    text({ text: job.name, weight: "semibold", size: "base" }),
    badge(jobLook(job)),
  );
  title.style.alignItems = "center";
  title.style.flexWrap = "wrap";
  const {
    workflow,
    workflowFile,
    workflowFileUrl,
    environment,
    runNumber,
    logUrl,
  } = deployment;
  const location =
    workflowFile && workflowFileUrl
      ? link({ text: workflowFile, href: workflowFileUrl })
      : (workflowFile ?? environment);
  const facts = [
    workflow ?? "",
    runNumber != null && logUrl
      ? link({ text: `#${runNumber}`, href: logUrl })
      : "",
    location,
    duration(job.startedAt, job.completedAt),
  ].filter(Boolean);
  const left = stack(
    title,
    text({
      text: facts.flatMap((fact, index) => (index ? [" · ", fact] : [fact])),
      size: "xs",
      tone: "subtle",
    }),
  );
  left.style.gap = "0.25rem";
  left.style.flex = "1";
  left.style.minWidth = "0";
  const right = row(...actions);
  right.style.alignItems = "center";
  const head = row(left, right);
  head.style.alignItems = "flex-start";
  head.style.flexWrap = "wrap";
  return head;
}

/** Shows each step’s log in its own scrollable area. */
function jobLogView(log: string, job: Job, label: string): HTMLElement {
  return logView({
    sections: stepSections(log, job.steps),
    tools: true,
    bulkFold: false,
    maxHeight: 420,
    maxStepsHeight: 460,
    label,
  });
}

/** All of a job's log in one, as it came — no steps. */
function wholeLogView(log: string, label: string): HTMLElement {
  return logView({
    lines: logLines(log),
    tools: true,
    maxHeight: 420,
    label,
  });
}

/** Shows the log by step for a finished job and polls steps while it runs. */
export async function renderLog(
  api: Api,
  el: HTMLElement,
  d: Deployment,
  job: Job,
  back: () => void,
  host: WindowHost,
): Promise<void> {
  const state = jobStep(job.status, job.conclusion);
  backTo(host, back, "xl");
  const headSlot = stack(jobHead(job, d));
  const logSlot = stack(skeleton({ lines: 4 }));
  const body = stack(headSlot, logSlot);
  body.style.gap = "0.75rem";
  body.style.padding = "0.25rem 0";
  el.replaceChildren(body);

  if (job.status === "completed") {
    const log = await jobLog(api, d.repo, job.id);
    if (!logSlot.isConnected) return;
    const logText = "text" in log ? log.text : "";
    const actions = [
      ...(logText ? [downloadButton(job, logText, host)] : []),
      logMenu(api, d.repo, job, logText, host),
    ];
    if (logText && job.steps.length) {
      const fullLog = button({
        label: t("fullLog"),
        variant: "secondary",
        size: "sm",
        onClick: () => {
          const fullBody = stack(
            jobHead(job, d, [
              downloadButton(job, logText, host),
              logMenu(api, d.repo, job, logText, host),
            ]),
            wholeLogView(logText, job.name),
          );
          fullBody.style.gap = body.style.gap;
          fullBody.style.padding = body.style.padding;
          el.replaceChildren(fullBody);
          backTo(
            host,
            () => {
              el.replaceChildren(body);
              backTo(host, back, "xl");
              fullLog.focus();
            },
            "xl",
          );
        },
      });
      actions.unshift(fullLog);
    }
    headSlot.replaceChildren(jobHead(job, d, actions));
    logSlot.replaceChildren(
      "text" in log
        ? job.steps.length
          ? jobLogView(log.text, job, job.name)
          : wholeLogView(log.text, job.name)
        : logMissing(log.missing),
    );
  } else {
    logSlot.replaceChildren(
      stepList({
        steps: job.steps.map((s) => ({
          label: s.name,
          state: jobStep(s.status, s.conclusion),
          meta: duration(s.startedAt, s.completedAt),
        })),
      }),
      notice({ tone: "info", compact: true, text: t("logWhileRunning") }),
    );
    // Its steps go on: ask again.
    setTimeout(async () => {
      if (!body.isConnected || !d.runId) return;
      const jobs = await runJobs(api, d.repo, d.runId);
      const now = jobs?.find((j) => j.id === job.id);
      if (now && body.isConnected) void renderLog(api, el, d, now, back, host);
    }, POLL_MS);
  }

  if (state === "danger")
    body.append(
      footOf([
        button({
          label: t("rerunJob"),
          icon: "refresh-cw",
          variant: "primary",
          onClick: () => rerun(api, d.repo, { jobId: job.id }, back),
        }),
      ]),
    );
}
