import { BaryntError, type Plugin } from "@barynt/plugin-sdk";
import { parse as parseYaml } from "yaml";
import { branchName, DEFAULT_PATTERN, parseRepositories } from "./branch";
import { t } from "./i18n";

// Creating a branch on GitHub for an issue (BARY-230): with the person's
// own token when they keep one, else through the project's GitHub
// connection (BARY-238) — `net.fetch` adds either for api.github.com.

type Api = Plugin["api"];

const GITHUB = "https://api.github.com";
const JSON_HEADERS = {
  Accept: "application/vnd.github+json",
  "Content-Type": "application/json",
};

/** What went wrong, said so a person can act on it. */
export class BranchError extends Error {}

async function github<T>(
  api: Api,
  path: string,
  init: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    asPerson?: boolean;
  } = {},
): Promise<{ status: number; data: T | null }> {
  const res = await api.net.fetch(`${GITHUB}${path}`, {
    method: init.method ?? "GET",
    headers: JSON_HEADERS,
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    ...(init.asPerson && { as: "person" as const }),
  });
  let data: T | null = null;
  try {
    data = res.text ? res.json<T>() : null;
  } catch {}
  return { status: res.status, data };
}

export interface PullRequestFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface ReviewComment {
  id: number;
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  body: string;
  html_url: string;
  created_at?: string;
  in_reply_to_id?: number;
  user: { login: string } | null;
}

export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

function pullPath(repo: string, number: number): string {
  return `/repos/${repo.split("/").map(encodeURIComponent).join("/")}/pulls/${number}`;
}

interface ReviewRevision {
  head: { sha: string; repo?: { full_name: string } | null };
  base: { sha: string };
  changed_files: number;
  state: string;
  draft?: boolean;
}

export async function pullReviewBase(
  api: Api,
  repo: string,
  revision: ReviewRevision,
): Promise<string> {
  const path = `/repos/${repo}/compare/${encodeURIComponent(revision.base.sha)}...${encodeURIComponent(revision.head.sha)}?per_page=1`;
  const result = await github<{ merge_base_commit?: { sha: string } }>(
    api,
    path,
  );
  if (result.status !== 200 || !result.data?.merge_base_commit?.sha)
    throw new Error(t("reviewSourceFailed"));
  return result.data.merge_base_commit.sha;
}

function contentsPath(repo: string, path: string, sha: string): string {
  const segments = (value: string) =>
    value.split("/").map(encodeURIComponent).join("/");
  return `/repos/${segments(repo)}/contents/${segments(path)}?ref=${encodeURIComponent(sha)}`;
}

export async function pullReviewTemplates(api: Api, repo: string, sha: string) {
  type Entry = { name: string; type: string };
  async function directory(path: string): Promise<Entry[]> {
    const { status, data } = await github<Entry[]>(
      api,
      contentsPath(repo, path, sha),
    );
    if (status !== 200 || !Array.isArray(data)) return [];
    return data;
  }
  const root = ".github";
  const dir = `${root}/REVIEW_TEMPLATE`;
  const entries = await directory(root);
  const templates = entries.some(
    (entry) => entry.type === "file" && entry.name === "REVIEW_TEMPLATE.md",
  )
    ? [{ path: `${root}/REVIEW_TEMPLATE.md`, name: "REVIEW_TEMPLATE" }]
    : [];
  if (
    entries.some(
      (entry) => entry.type === "dir" && entry.name === "REVIEW_TEMPLATE",
    )
  ) {
    const files = await directory(dir);
    for (const file of files
      .filter(
        (entry) => entry.type === "file" && /^[^/\\]+\.md$/i.test(entry.name),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 20)) {
      templates.push({
        path: `${dir}/${file.name}`,
        name: file.name.replace(/\.md$/i, ""),
      });
    }
  }
  return templates;
}

export async function pullReviewSource(
  api: Api,
  repo: string,
  path: string,
  sha: string,
): Promise<string> {
  const { status, data } = await github<{
    type?: string;
    size?: number;
    encoding?: string;
    content?: string;
  }>(api, contentsPath(repo, path, sha));
  if (status !== 200 || data?.type !== "file")
    throw new Error(t("reviewSourceFailed"));
  if ((data.size ?? 0) > 256 * 1024 || data.encoding === "none")
    throw new Error(t("reviewSourceLarge"));
  if (data.encoding !== "base64" || typeof data.content !== "string")
    throw new Error(t("reviewSourceFailed"));
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(data.content), (char) => char.charCodeAt(0)),
    );
  } catch {
    throw new Error(t("reviewSourceBinary"));
  }
  if (content.includes("\0")) throw new Error(t("reviewSourceBinary"));
  if (content.split("\n", 8001).length > 8000)
    throw new Error(t("reviewSourceLarge"));
  return content;
}

export async function reviewRevision(api: Api, repo: string, number: number) {
  const result = await github<ReviewRevision>(api, pullPath(repo, number));
  if (
    result.status !== 200 ||
    !result.data?.head?.sha ||
    !result.data.base?.sha
  )
    throw new Error(t("reviewFilesFailed"));
  return result.data;
}

export async function pullReviewPage<T>(
  api: Api,
  repo: string,
  number: number,
  resource: "files" | "comments",
  page: number,
): Promise<{ items: T[]; more: boolean }> {
  const res = await api.net.fetch(
    `${GITHUB}${pullPath(repo, number)}/${resource}?per_page=30&page=${page}`,
    { headers: JSON_HEADERS },
  );
  if (res.status !== 200) throw new Error(t("reviewFilesFailed"));
  const items = res.json<T[]>();
  if (!Array.isArray(items)) throw new Error(t("reviewFilesFailed"));
  return { items, more: /rel="next"/.test(res.headers.link ?? "") };
}

export async function pullReviewStageAccess(
  api: Api,
  repo: string,
  number: number,
): Promise<string | null> {
  const [owner, name] = repo.split("/");
  const result = await github<{
    data?: {
      repository?: {
        viewerPermission?: string;
        pullRequest?: { id: string; viewerDidAuthor: boolean; state: string };
      };
    };
  }>(api, "/graphql", {
    method: "POST",
    asPerson: true,
    body: {
      query: `query ReviewStageAccess($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          viewerPermission
          pullRequest(number: $number) { id viewerDidAuthor state }
        }
      }`,
      variables: { owner, name, number },
    },
  });
  const repository = result.data?.data?.repository;
  const pull = repository?.pullRequest;
  if (result.status !== 200 || !pull?.id || pull.state !== "OPEN") return null;
  const canUpdate =
    pull.viewerDidAuthor ||
    ["ADMIN", "MAINTAIN", "WRITE"].includes(repository?.viewerPermission ?? "");
  return canUpdate ? pull.id : null;
}

export async function changePullReviewStage(
  api: Api,
  pullRequestId: string,
  draft: boolean,
) {
  const operation = draft
    ? "convertPullRequestToDraft"
    : "markPullRequestReadyForReview";
  const input = draft
    ? "ConvertPullRequestToDraftInput"
    : "MarkPullRequestReadyForReviewInput";
  const result = await github<{
    data?: Record<string, { pullRequest?: { isDraft: boolean } }>;
  }>(api, "/graphql", {
    method: "POST",
    asPerson: true,
    body: {
      query: `mutation ReviewStage($input: ${input}!) {
        ${operation}(input: $input) { pullRequest { isDraft } }
      }`,
      variables: { input: { pullRequestId } },
    },
  });
  return (
    result.status === 200 &&
    result.data?.data?.[operation]?.pullRequest?.isDraft === draft
  );
}

export async function submitPullReview(
  api: Api,
  repo: string,
  number: number,
  review: {
    commit_id: string;
    event: ReviewEvent;
    body?: string;
    comments?: {
      path: string;
      line: number;
      side: "LEFT" | "RIGHT";
      body: string;
    }[];
  },
) {
  return github(api, `${pullPath(repo, number)}/reviews`, {
    method: "POST",
    asPerson: true,
    body: review,
  });
}

/** Reads timestamps for pull requests stored before webhook timing was saved. */
export async function pullRequestTiming(
  api: Api,
  repo: string,
  number: number,
) {
  const result = await github<{
    created_at?: string;
    closed_at?: string | null;
    merged_at?: string | null;
  }>(api, `/repos/${repo}/pulls/${number}`).catch(() => null);
  if (result?.status !== 200 || !result.data) return null;
  return result.data;
}

/** The project's settings for branches, defaults filled in. */
export async function branchSettings(api: Api) {
  const s = await api.settings.get();
  return {
    repositories: parseRepositories(s.repositories),
    pattern:
      typeof s.branchPattern === "string" && s.branchPattern.trim()
        ? s.branchPattern
        : DEFAULT_PATTERN,
    assign: s.branchAssign !== false,
    status: typeof s.branchStatus === "string" ? s.branchStatus : null,
  };
}

/** The name a branch for this issue gets — with the person's login when
 *  their token is there, else without it. */
export async function proposedName(
  api: Api,
  issueId: string,
  pattern: string,
): Promise<string> {
  const issue = await api.issues.get(issueId);
  let user = "";
  try {
    const me = await github<{ login?: string }>(api, "/user");
    user = me.data?.login ?? "";
  } catch {}
  return branchName(pattern, {
    user,
    key: issue.ref,
    title: issue.title,
    type: issue.type,
  });
}

/**
 * Creates the issue's branch in one of the project's repositories — `repo`,
 * else its first — from its default branch — under the next free name if it's taken (`-2` … `-5`).
 * Then, as the project set it, assigns the issue to the person and sets
 * its status. Throws a `BranchError` that says what to do.
 */
export async function createBranch(
  api: Api,
  issueId: string,
  pick?: string,
  /** What the person set in the window: its name, and the branch it
   *  starts from — else the proposed name, from the default branch. */
  chosen: { name?: string; base?: string } = {},
): Promise<{ repo: string; name: string }> {
  const settings = await branchSettings(api);
  // Only one the project works with — never anything else.
  const repo =
    pick && settings.repositories.includes(pick)
      ? pick
      : settings.repositories[0];
  if (!repo) throw new BranchError(t("pickRepository"));
  const name =
    chosen.name?.trim() || (await proposedName(api, issueId, settings.pattern));
  if (!validBranchName(name)) throw new BranchError(t("badBranchName"));
  const info = await github<{ default_branch?: string }>(api, `/repos/${repo}`);
  if (info.status === 404) throw new BranchError(t("repoNotShown", { repo }));
  if (info.status === 401) throw new BranchError(t("tokenRefused"));
  const base = chosen.base?.trim() || info.data?.default_branch;
  if (!base)
    throw new BranchError(t("answeredFor", { status: info.status, repo }));
  const head = await github<{ object?: { sha?: string } }>(
    api,
    `/repos/${repo}/git/ref/heads/${base.split("/").map(encodeURIComponent).join("/")}`,
  );
  const sha = head.data?.object?.sha;
  if (!sha) throw new BranchError(t("noBase", { repo, base }));

  for (let n = 1; n <= 5; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    const made = await github(api, `/repos/${repo}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${candidate}`, sha },
    });
    if (made.status === 201) {
      // GitHub doesn't tell the app what it did itself: kept here.
      await recordBranch(api, issueId, repo, candidate, false);
      if (settings.assign || settings.status)
        await api.issues.update(issueId, {
          ...(settings.assign && { assignee: "me" }),
          ...(settings.status && { status: settings.status }),
        });
      return { repo, name: candidate };
    }
    // Taken: try the next name. Anything else is an answer to pass on.
    if (made.status !== 422)
      throw new BranchError(
        made.status === 403 || made.status === 404
          ? t("noWriteRight", { repo })
          : t("answered", { status: made.status }),
      );
  }
  throw new BranchError(t("namesTaken", { name, repo }));
}

/**
 * Runs a deployment's workflow run again — every job, as GitHub's "Re-run
 * all jobs" — with the person's token or the connection's app (Actions:
 * write). Throws a `BranchError` that says what to do.
 */
export async function rerunWorkflow(
  api: Api,
  repo: string,
  runId: number,
): Promise<void> {
  const res = await github<{ message?: string }>(
    api,
    `/repos/${repo}/actions/runs/${runId}/rerun`,
    { method: "POST" },
  );
  if (res.status === 201) return;
  throw new BranchError(
    res.status === 403
      ? /month|too old/i.test(res.data?.message ?? "")
        ? t("rerunTooOld")
        : t("workflowNoRight")
      : res.status === 404
        ? t("rerunGone")
        : t("answered", { status: res.status }),
  );
}

/** The environments a repository has deployed to lately — production and
 *  staging, say, that an issue hasn't reached yet. Empty when GitHub
 *  doesn't answer. */
export async function recentEnvironments(
  api: Api,
  repo: string,
): Promise<{ environment: string; production: boolean; at: string | null }[]> {
  const res = await github<
    {
      environment?: string;
      production_environment?: boolean;
      created_at?: string;
    }[]
  >(api, `/repos/${repo}/deployments?per_page=100`).catch(() => null);
  if (res?.status !== 200 || !Array.isArray(res.data)) return [];
  const seen = new Map<string, { production: boolean; at: string | null }>();
  for (const d of res.data)
    if (typeof d.environment === "string" && !seen.has(d.environment))
      seen.set(d.environment, {
        production:
          d.production_environment ??
          d.environment.toLowerCase() === "production",
        at: d.created_at ?? null,
      });
  return [...seen].map(([environment, v]) => ({ environment, ...v }));
}

/** Git's rules for a branch's name, the ones a person runs into. */
export function validBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 250 &&
    !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock") &&
    !name.includes("//")
  );
}

const repoPath = (repo: string) =>
  `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
const refPath = (name: string) =>
  name.split("/").map(encodeURIComponent).join("/");

/** A repository's branches to start from: its default first, then the
 *  others by name — up to a hundred. */
export async function branchesOf(
  api: Api,
  repo: string,
): Promise<{ base: string | null; branches: string[] }> {
  const [info, list] = await Promise.all([
    github<{ default_branch?: string }>(api, repoPath(repo)),
    github<{ name?: string }[]>(api, `${repoPath(repo)}/branches?per_page=100`),
  ]);
  const base = info.data?.default_branch ?? null;
  const names = (Array.isArray(list.data) ? list.data : [])
    .map((b) => b.name)
    .filter((n): n is string => typeof n === "string" && n !== base)
    .sort((a, b) => a.localeCompare(b));
  return { base, branches: base ? [base, ...names] : names };
}

/** The plugin-data key Barynt keeps a branch under — the same as its
 *  GitHub link does, so a later event updates this one. */
export async function branchKey(repo: string, name: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(name),
  );
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
  return `branch:${repo.replace(/[^A-Za-z0-9_.-]/g, ":")}:${hex}`;
}

/** Keeps the issue's entry for a branch — GitHub doesn't report back what
 *  the app did itself. Best effort: the branch is there either way. */
export async function recordBranch(
  api: Api,
  issueId: string,
  repo: string,
  name: string,
  deleted: boolean,
): Promise<void> {
  try {
    await api.issueData.set(issueId, await branchKey(repo, name), {
      kind: "branch",
      repo,
      name,
      url: deleted ? null : `https://github.com/${repo}/tree/${refPath(name)}`,
      deleted,
      at: new Date().toISOString(),
    });
  } catch {}
}

/** Renames one of the issue's branches; its entry follows. */
export async function renameBranch(
  api: Api,
  issueId: string,
  repo: string,
  from: string,
  to: string,
): Promise<void> {
  if (!validBranchName(to)) throw new BranchError(t("badBranchName"));
  const res = await github(
    api,
    `${repoPath(repo)}/branches/${refPath(from)}/rename`,
    { method: "POST", body: { new_name: to } },
  );
  if (res.status !== 201)
    throw new BranchError(
      res.status === 422
        ? t("branchNameTaken", { name: to })
        : res.status === 403 || res.status === 404
          ? t("noWriteRight", { repo })
          : t("answered", { status: res.status }),
    );
  try {
    await api.issueData.delete(issueId, await branchKey(repo, from));
  } catch {}
  await recordBranch(api, issueId, repo, to, false);
}

/** Deletes one of the issue's branches on GitHub; its entry says so. */
export async function deleteBranch(
  api: Api,
  issueId: string,
  repo: string,
  name: string,
): Promise<void> {
  const res = await github(
    api,
    `${repoPath(repo)}/git/refs/heads/${refPath(name)}`,
    { method: "DELETE" },
  );
  // Gone already counts as done.
  if (res.status !== 204 && res.status !== 422)
    throw new BranchError(
      res.status === 403 || res.status === 404
        ? t("noWriteRight", { repo })
        : t("answered", { status: res.status }),
    );
  await recordBranch(api, issueId, repo, name, true);
}

/** Whether GitHub lets this person at a repository — through their own
 *  account or the project's connection. */
export async function canReach(api: Api, repo: string): Promise<boolean> {
  try {
    return (await github(api, `/repos/${repo}`)).status === 200;
  } catch (error) {
    if (error instanceof BaryntError) return false;
    throw error;
  }
}

// ─── A run's jobs, logs and approvals (BARY-238) ─────────────────────────────

export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  steps: {
    name: string;
    number: number;
    status: string;
    conclusion: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }[];
}

/** A workflow run's jobs, as GitHub lists them — `null` when it can't. */
export async function runJobs(
  api: Api,
  repo: string,
  runId: number,
): Promise<Job[] | null> {
  type Raw = {
    id: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    html_url?: string | null;
    started_at?: string | null;
    completed_at?: string | null;
    steps?: {
      name?: string;
      number?: number;
      status?: string;
      conclusion?: string | null;
      started_at?: string | null;
      completed_at?: string | null;
    }[];
  };
  const res = await github<{ jobs?: Raw[] }>(
    api,
    `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100&filter=latest`,
  ).catch(() => null);
  if (res?.status !== 200) return null;
  return (res.data?.jobs ?? []).map((j) => ({
    id: j.id,
    name: j.name ?? "job",
    status: j.status ?? "queued",
    conclusion: j.conclusion ?? null,
    url: j.html_url ?? null,
    startedAt: j.started_at ?? null,
    completedAt: j.completed_at ?? null,
    steps: (j.steps ?? []).map((st) => ({
      name: st.name ?? "",
      number: st.number ?? 0,
      status: st.status ?? "queued",
      conclusion: st.conclusion ?? null,
      startedAt: st.started_at ?? null,
      completedAt: st.completed_at ?? null,
    })),
  }));
}

/** A job's log as text — `null` while there's none yet (it runs) or no
 *  more (GitHub keeps them 90 days). GitHub hands it to its storage. */
export async function jobLog(
  api: Api,
  repo: string,
  jobId: number,
): Promise<
  { text: string } | { missing: "running" | "gone" | "denied" | "large" }
> {
  const res = await api.net
    .fetch(`${GITHUB}/repos/${repo}/actions/jobs/${jobId}/logs`, {
      headers: { Accept: "application/vnd.github+json" },
      follow: true,
    })
    .catch((error: unknown) =>
      // Over what Barynt hands through: open it raw instead.
      String(error).includes("upstream_failed") ? ("large" as const) : null,
    );
  if (res === "large") return { missing: "large" };
  if (!res) return { missing: "denied" };
  if (res.status === 200) return { text: res.text };
  if (res.status === 404) return { missing: "running" };
  if (res.status === 410) return { missing: "gone" };
  return { missing: "denied" };
}

/** Where GitHub keeps a job's raw log, or a run's logs as a zip — a link
 *  that works for a minute, to open in a tab. `null` when it won't say. */
export async function logDownloadUrl(
  api: Api,
  repo: string,
  target: { jobId: number } | { runId: number },
): Promise<string | null> {
  const path =
    "jobId" in target
      ? `/repos/${repo}/actions/jobs/${target.jobId}/logs`
      : `/repos/${repo}/actions/runs/${target.runId}/logs`;
  const res = await api.net
    .fetch(`${GITHUB}${path}`, {
      headers: { Accept: "application/vnd.github+json" },
    })
    .catch(() => null);
  return res && res.status >= 300 && res.status < 400
    ? (res.headers.location ?? null)
    : null;
}

export interface PendingDeployment {
  environmentId: number;
  environment: string;
  canApprove: boolean;
  reviewers: string[];
}

/** What a run waits for, asked as the person — whether they may approve.
 *  `null` when they can't be asked as (no GitHub account of their own). */
export async function pendingDeployments(
  api: Api,
  repo: string,
  runId: number,
): Promise<PendingDeployment[] | null> {
  const res = await github<
    {
      environment?: { id?: number; name?: string };
      current_user_can_approve?: boolean;
      reviewers?: {
        type?: string;
        reviewer?: { login?: string; name?: string; slug?: string };
      }[];
    }[]
  >(api, `/repos/${repo}/actions/runs/${runId}/pending_deployments`, {
    asPerson: true,
  }).catch(() => null);
  if (res?.status !== 200 || !Array.isArray(res.data)) return null;
  return res.data.flatMap((p) =>
    typeof p.environment?.id === "number"
      ? [
          {
            environmentId: p.environment.id,
            environment: p.environment.name ?? "",
            canApprove: p.current_user_can_approve === true,
            reviewers: (p.reviewers ?? []).map((r) =>
              r.type === "Team"
                ? `@${r.reviewer?.slug ?? r.reviewer?.name ?? "team"}`
                : (r.reviewer?.login ?? "?"),
            ),
          },
        ]
      : [],
  );
}

/** Approves or rejects what a run waits for, as the person. */
export async function reviewDeployments(
  api: Api,
  repo: string,
  runId: number,
  environmentIds: number[],
  state: "approved" | "rejected",
  comment: string,
): Promise<void> {
  const res = await github(
    api,
    `/repos/${repo}/actions/runs/${runId}/pending_deployments`,
    {
      method: "POST",
      body: { environment_ids: environmentIds, state, comment },
      asPerson: true,
    },
  );
  if (res.status === 200) return;
  throw new BranchError(
    res.status === 403 || res.status === 422
      ? t("approveNotAllowed")
      : t("answered", { status: res.status }),
  );
}

/** Runs a run's failed jobs again, or one job. */
export async function rerunFailed(
  api: Api,
  repo: string,
  target: { runId: number } | { jobId: number },
): Promise<void> {
  const path =
    "runId" in target
      ? `/repos/${repo}/actions/runs/${target.runId}/rerun-failed-jobs`
      : `/repos/${repo}/actions/jobs/${target.jobId}/rerun`;
  const res = await github(api, path, { method: "POST" });
  if (res.status === 201) return;
  throw new BranchError(
    res.status === 403
      ? t("workflowNoRight")
      : t("answered", { status: res.status }),
  );
}

/** A repository's workflows: their files and names. */
export async function repoWorkflows(
  api: Api,
  repo: string,
): Promise<{ file: string; name: string; updatedAt: string | null }[]> {
  const res = await github<{
    workflows?: {
      path?: string;
      name?: string;
      updated_at?: string;
      state?: string;
    }[];
  }>(api, `/repos/${repo}/actions/workflows?per_page=100`).catch(() => null);
  if (res?.status !== 200) return [];
  return (res.data?.workflows ?? []).flatMap((w) =>
    w.path?.startsWith(".github/workflows/")
      ? [
          {
            file: w.path.split("/").pop() ?? w.path,
            name: w.name ?? w.path,
            updatedAt: w.updated_at ?? null,
          },
        ]
      : [],
  );
}

// ─── Workflows: runs on a branch, what they take, starting one (BARY-238) ────

export interface WorkflowRun {
  id: number;
  name: string;
  /** Its file in `.github/workflows`, `ci.yml`. */
  file: string;
  fileUrl?: string;
  status: string;
  conclusion: string | null;
  /** What started it: `push`, `pull_request`, `workflow_dispatch` … */
  event: string;
  branch: string | null;
  sha: string | null;
  actor: string | null;
  number: number | null;
  startedAt: string | null;
  createdAt?: string | null;
  updatedAt: string | null;
  url: string | null;
  repo: string;
}

type RawRun = {
  id: number;
  name?: string;
  path?: string;
  status?: string;
  conclusion?: string | null;
  event?: string;
  head_branch?: string | null;
  head_sha?: string | null;
  actor?: { login?: string } | null;
  triggering_actor?: { login?: string } | null;
  run_number?: number;
  run_started_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  html_url?: string | null;
};

function runOf(repo: string, r: RawRun): WorkflowRun {
  // The REST path can include the workflow's own ref after the filename.
  const [, path = "", sourceRef] =
    r.path?.match(/^(\.github\/workflows\/[^/]+?\.ya?ml)(?:@(.+))?$/i) ?? [];
  const ref = sourceRef?.replace(/^refs\/(?:heads|tags)\//, "");
  const revision =
    ref && ref !== r.head_branch ? ref : (r.head_sha ?? ref ?? r.head_branch);
  const encodePath = (value: string) =>
    value.split("/").map(encodeURIComponent).join("/");
  return {
    id: r.id,
    name: r.name ?? (path || "workflow"),
    file: path.split("/").pop() ?? "",
    ...(path &&
      revision && {
        fileUrl: `https://github.com/${encodePath(repo)}/blob/${encodePath(revision)}/${encodePath(path)}`,
      }),
    status: r.status ?? "queued",
    conclusion: r.conclusion ?? null,
    event: r.event ?? "",
    branch: r.head_branch ?? null,
    sha: r.head_sha ?? null,
    actor: r.triggering_actor?.login ?? r.actor?.login ?? null,
    number: r.run_number ?? null,
    startedAt: r.run_started_at ?? null,
    createdAt: r.created_at ?? null,
    updatedAt: r.updated_at ?? null,
    url: r.html_url ?? null,
    repo,
  };
}

/** The workflow runs on a branch, newest first. */
export async function branchRuns(
  api: Api,
  repo: string,
  branch: string,
): Promise<WorkflowRun[]> {
  const res = await github<{ workflow_runs?: RawRun[] }>(
    api,
    `/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=50`,
  ).catch(() => null);
  if (res?.status !== 200) return [];
  return (res.data?.workflow_runs ?? []).map((r) => runOf(repo, r));
}

/** One run, as GitHub has it now. */
export async function getRun(
  api: Api,
  repo: string,
  runId: number,
): Promise<WorkflowRun | null> {
  const res = await github<RawRun>(
    api,
    `/repos/${repo}/actions/runs/${runId}`,
  ).catch(() => null);
  return res?.status === 200 && res.data ? runOf(repo, res.data) : null;
}

/** One input a workflow takes when started by hand (`workflow_dispatch`). */
export interface WorkflowInput {
  name: string;
  type: "string" | "boolean" | "choice" | "number" | "environment";
  description: string | null;
  required: boolean;
  default: string | boolean | null;
  options: string[];
}

/** What a workflow's file says it takes when started by hand — `null`
 *  when it can't be started by hand (no `workflow_dispatch`) or the file
 *  can't be read. */
export function readInputs(yamlText: string): WorkflowInput[] | null {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch {
    return null;
  }
  const on = (doc as Record<string, unknown> | null)?.on;
  const dispatch =
    on === "workflow_dispatch"
      ? {}
      : Array.isArray(on)
        ? on.includes("workflow_dispatch")
          ? {}
          : undefined
        : on && typeof on === "object" && "workflow_dispatch" in on
          ? ((on as Record<string, unknown>).workflow_dispatch ?? {})
          : undefined;
  if (dispatch === undefined) return null;
  const inputs =
    (dispatch as { inputs?: Record<string, Record<string, unknown>> }).inputs ??
    {};
  return Object.entries(inputs).map(([name, raw]) => {
    const i = raw ?? {};
    const type = ["boolean", "choice", "number", "environment"].includes(
      String(i.type),
    )
      ? (i.type as WorkflowInput["type"])
      : "string";
    const value = i.default;
    return {
      name,
      type,
      description: typeof i.description === "string" ? i.description : null,
      required: i.required === true,
      default:
        typeof value === "boolean"
          ? value
          : value === undefined || value === null
            ? null
            : String(value),
      options: Array.isArray(i.options) ? i.options.map(String) : [],
    };
  });
}

/** A workflow's inputs, read from its file. */
export async function workflowInputs(
  api: Api,
  repo: string,
  file: string,
  ref?: string,
): Promise<WorkflowInput[] | null> {
  const res = await github<{ content?: string; encoding?: string }>(
    api,
    `/repos/${repo}/contents/.github/workflows/${encodeURIComponent(file)}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
  ).catch(() => null);
  if (res?.status !== 200 || !res.data?.content) return null;
  try {
    const bytes = Uint8Array.from(
      atob(res.data.content.replace(/\s/g, "")),
      (c) => c.charCodeAt(0),
    );
    return readInputs(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** A repository's environments, by name. */
export async function repoEnvironmentNames(
  api: Api,
  repo: string,
): Promise<string[]> {
  const res = await github<{ environments?: { name?: string }[] }>(
    api,
    `/repos/${repo}/environments?per_page=100`,
  ).catch(() => null);
  if (res?.status !== 200) return [];
  return (res.data?.environments ?? []).flatMap((e) =>
    e.name ? [e.name] : [],
  );
}

/**
 * Starts a workflow by hand on a branch, with its inputs — as the person
 * when they have a GitHub account here, else through the connection's
 * app. Throws a `BranchError` that says what to do.
 */
export async function dispatchWorkflow(
  api: Api,
  repo: string,
  file: string,
  ref: string,
  inputs: Record<string, string>,
): Promise<"person" | "app"> {
  const path = `/repos/${repo}/actions/workflows/${encodeURIComponent(file)}/dispatches`;
  const body = { ref, inputs };
  const asPerson = await github(api, path, {
    method: "POST",
    body,
    asPerson: true,
  }).catch(() => null);
  if (asPerson?.status === 204 || asPerson?.status === 200) return "person";
  const res = await github<{ message?: string }>(api, path, {
    method: "POST",
    body,
  });
  if (res.status === 204 || res.status === 200) return "app";
  throw new BranchError(
    res.status === 404
      ? t("workflowNotFound", { workflow: file, repo })
      : res.status === 422
        ? t("workflowInputsRefused", {
            message: res.data?.message ?? "",
          }).trim()
        : res.status === 403
          ? t("workflowNoRight")
          : t("answered", { status: res.status }),
  );
}
