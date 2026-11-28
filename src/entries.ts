// What Barynt keeps on an issue for this plugin, read from GitHub's
// webhooks (`handle: "link"`): one entry per pull request, branch, commit,
// checks and environment deployed to. The shapes are Barynt's — see its docs/dev/plugins-manifest.md,
// "handle: link". Read with `api.issueData.list`.

export interface PullRequest {
  kind: "pull_request";
  repo: string;
  number: number;
  title: string;
  state: "draft" | "open" | "merged" | "closed";
  review: "approved" | "changes_requested" | null;
  url: string | null;
  branch: string | null;
  base: string | null;
  author: string | null;
  additions: number | null;
  deletions: number | null;
  createdAt?: string;
  endedAt?: string;
  at: string;
}

export interface Branch {
  kind: "branch";
  repo: string;
  name: string;
  url: string | null;
  deleted: boolean;
  at: string;
}

export interface Commit {
  kind: "commit";
  repo: string;
  sha: string;
  message: string;
  url: string | null;
  author: string | null;
  branch: string | null;
  at: string;
}

export type CheckState = "pending" | "success" | "failure" | "neutral";

export interface Checks {
  kind: "checks";
  repo: string;
  branch: string;
  sha: string;
  state: CheckState;
  runs: { name: string; state: CheckState; url: string | null }[];
  at: string;
}

/** One deployment to an environment — the latest, or one before it. */
export interface DeploymentRun {
  id?: number | null;
  /** `pending` queued, `running`, `waiting` for an approval, `cancelled`,
   *  `inactive` replaced by a newer one. */
  state:
    | "success"
    | "failure"
    | "pending"
    | "running"
    | "waiting"
    | "cancelled"
    | "inactive";
  ref: string | null;
  sha: string | null;
  /** The environment's address, else the log's. */
  url: string | null;
  logUrl?: string | null;
  workflow?: string | null;
  runId?: number | null;
  creator?: string | null;
  at: string;
}

export interface Deployment extends DeploymentRun {
  kind: "deployment";
  repo: string;
  environment: string;
  production: boolean;
  /** A workflow's run counted as a deployment: its file. */
  workflowFile?: string;
  workflowFileUrl?: string;
  runNumber?: number;
  /** The ones before it, newest first. */
  history?: DeploymentRun[];
}

export type Entry = PullRequest | Branch | Commit | Checks | Deployment;

/** An issue's entries, by kind — anything Barynt doesn't send is left out. */
export function sortEntries(raw: { key: string; value: unknown }[]) {
  const all = raw
    .map((e) => e.value as Entry)
    .filter((v) => v && typeof v === "object" && "kind" in v);
  const newest = <T extends Entry>(list: T[]) =>
    [...list].sort((a, b) => b.at.localeCompare(a.at));
  return {
    pullRequests: newest(
      all.filter((e): e is PullRequest => e.kind === "pull_request"),
    ),
    branches: newest(all.filter((e): e is Branch => e.kind === "branch")),
    commits: newest(all.filter((e): e is Commit => e.kind === "commit")),
    checks: newest(all.filter((e): e is Checks => e.kind === "checks")),
    deployments: newest(
      all.filter((e): e is Deployment => e.kind === "deployment"),
    ),
  };
}
