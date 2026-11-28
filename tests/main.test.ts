import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestHost, loadPlugin } from "@barynt/plugin-sdk/testing";
import { Window } from "happy-dom";
import manifest from "../manifest.json";
import type { PullRequest } from "../src/entries";
import GitHub from "../src/main";

// The plugin against the SDK's test host. Barynt reads GitHub's webhooks
// itself (`handle: "link"`); the plugin draws what it keeps on the issues.

const g = globalThis as { document?: unknown };
let window: Window;
beforeAll(() => {
  window = new Window();
  g.document = window.document;
});
afterAll(async () => {
  delete g.document;
  await window.happyDOM.close();
});

describe("the GitHub plugin", () => {
  it("answers a board's badges with one call for the whole batch", async () => {
    const host = createTestHost({
      context: { slot: { kind: "badges", id: "badges" } },
      handlers: {
        "issueData.list": () => ({
          "i-1": [
            {
              key: "pr:acme:web:42",
              value: {
                kind: "pull_request",
                repo: "acme/web",
                number: 42,
                title: "Keep the cookie",
                state: "open",
                review: "approved",
                url: null,
                branch: "web-1",
                base: "main",
                author: "ada",
                additions: null,
                deletions: null,
                at: "2026-11-19T10:00:00Z",
              },
              updatedAt: "2026-11-19T10:00:00Z",
            },
          ],
        }),
      },
    });
    const { plugin, unload } = await loadPlugin(GitHub, host);
    const badges = await host.badges([
      { id: "i-1", ref: "WEB-1" },
      { id: "i-2", ref: "WEB-2" },
    ]);
    // One for the batch — and the project's stages for deployments.
    expect(host.calls).toEqual([
      { method: "issueData.list", params: { issueIds: ["i-1", "i-2"] } },
      { method: "settings.get", params: {} },
    ]);
    expect(Object.keys(badges)).toEqual(["i-1"]);
    expect(badges["i-1"][0]).toMatchObject({ text: "#42 Approved" });
    expect(plugin).toBeDefined();
    await unload();
  });

  it("draws the Development panel; Details opens the pull request's window, reviews with the person's token", async () => {
    const pr: PullRequest = {
      kind: "pull_request",
      repo: "acme/web",
      number: 42,
      title: "Keep the cookie",
      state: "open",
      review: null,
      url: "https://github.com/acme/web/pull/42",
      branch: "web-1",
      base: "main",
      author: "ada",
      additions: 120,
      deletions: 34,
      at: "2026-11-19T10:00:00Z",
      createdAt: "2026-11-18T10:00:00Z",
    };
    const frame = (net: () => unknown, modal?: unknown, pullRequest = pr) => {
      const root = document.createElement("div");
      return {
        root,
        host: createTestHost({
          root: root as unknown as HTMLElement,
          context: {
            slot: { kind: "issuePanel", id: "development" },
            issueId: "i-1",
            focus: "pull-requests",
            ...(modal ? { modal: modal as never } : {}),
          },
          handlers: {
            "issueData.list": () => ({
              "i-1": [
                {
                  key: "pr",
                  value: { ...pullRequest },
                  updatedAt: pullRequest.at,
                },
              ],
            }),
            "net.fetch": net as never,
          },
        }),
      };
    };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const reviewsOk = () => ({
      status: 200,
      headers: {},
      text: JSON.stringify([{ user: { login: "tom" }, state: "APPROVED" }]),
    });

    const panel = frame(reviewsOk);
    await loadPlugin(GitHub, panel.host);
    await settle();
    // One repository: the number alone.
    expect(panel.root.textContent).toContain("#42 Keep the cookie");
    expect(panel.root.textContent).toContain("Waiting for a review");
    const timing = panel.root.querySelector(".bui-card-desc");
    expect(timing?.textContent).toContain("Opened");
    expect(timing?.textContent).toContain("Open for");
    // The card stays short: Details opens the pull request's window.
    (
      panel.root.querySelector("button.bui-card-more") as unknown as {
        click(): void;
      }
    ).click();
    expect(panel.host.openedModals[0]).toMatchObject({
      view: "pull-request",
      size: "lg",
      data: { repo: "acme/web", number: 42, tab: "overview" },
    });

    expect(panel.host.openedModals[0].height).toBeUndefined();

    for (const state of ["closed", "merged"] as const) {
      const older = { ...pr, state, createdAt: undefined };
      const timingResponse = () => ({
        status: 200,
        headers: {},
        text: JSON.stringify({
          created_at: "2026-11-18T10:00:00Z",
          [state === "merged" ? "merged_at" : "closed_at"]:
            "2026-11-20T10:00:00Z",
        }),
      });
      const finished = frame(timingResponse, undefined, older);
      const { unload } = await loadPlugin(GitHub, finished.host);
      await settle();
      const card = finished.root.querySelector<HTMLElement>(
        ".bui-card[data-clickable]",
      );
      expect(card?.textContent).toContain("#42 Keep the cookie");
      expect(card?.querySelector(".bui-card-desc")?.textContent).toContain(
        state === "merged" ? "Merged after 2 days" : "Closed after 2 days",
      );
      expect(
        finished.host.calls.some(
          ({ method, params }) =>
            method === "net.fetch" &&
            (params as { url: string }).url.endsWith("/pulls/42"),
        ),
      ).toBe(true);
      card?.click();
      const modal = finished.host.openedModals[0];
      expect(modal).toMatchObject({
        view: "pull-request",
        data: { repo: "acme/web", number: 42, tab: "overview" },
      });
      await unload();

      const details = frame(reviewsOk, modal, { ...pr, state });
      const loaded = await loadPlugin(GitHub, details.host);
      await settle();
      expect(details.root.querySelectorAll('[role="tab"]')).toHaveLength(5);
      await loaded.unload();
    }

    // Its Reviews tab, with the person's token.
    const window = frame(reviewsOk, {
      view: "pull-request",
      data: { repo: "acme/web", number: 42, tab: "reviews" },
    });
    await loadPlugin(GitHub, window.host);
    await settle();
    await settle();
    expect(window.root.textContent).toContain("tom");
    const tab = (id: string) =>
      [...window.root.querySelectorAll<HTMLElement>('[role="tab"]')].find(
        (button) => button.textContent === id,
      );
    expect(window.host.modalHeightOverride).toBeNull();
    tab("Files")?.click();
    expect(window.host.modalHeightOverride).toBe("full");
    expect(window.host.modalSizeOverride).toBe("xl");
    tab("Overview")?.click();
    expect(window.host.modalHeightOverride).toBeNull();
    expect(window.host.modalSizeOverride).toBeNull();
    expect(
      window.host.calls.find(
        (c) =>
          c.method === "net.fetch" &&
          String((c.params as { url: string }).url).includes("/reviews"),
      ),
    ).toMatchObject({
      params: {
        url: "https://api.github.com/repos/acme/web/pulls/42/reviews?per_page=100",
      },
    });

    const noToken = frame(
      () => {
        // As Barynt refuses a request without the person's token.
        throw new Error("credential_missing");
      },
      {
        view: "pull-request",
        data: { repo: "acme/web", number: 42, tab: "reviews" },
      },
    );
    await loadPlugin(GitHub, noToken.host);
    await settle();
    await settle();
    expect(noToken.root.textContent).toContain("or keep your own token");
  });

  it("loads workflow inputs for the issue branch before dispatching", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const requests: { url: string; method: string; body?: string }[] = [];
    const yaml =
      "on:\n  workflow_dispatch:\n    inputs:\n      seed:\n        type: string\n        required: true\n";
    const host = createTestHost({
      root,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
        modal: { view: "start" },
      },
      handlers: {
        "issues.get": () =>
          ({ id: "i-1", ref: "WEB-1", title: "Build" }) as never,
        "issueData.list": () => ({
          "i-1": [
            {
              key: "branch",
              updatedAt: "2026-11-19T10:00:00Z",
              value: {
                kind: "branch",
                name: "feature/build",
                repo: "acme/web",
                deleted: false,
                at: "2026-11-19T10:00:00Z",
              },
            },
          ],
        }),
        "settings.get": () => ({
          repositories: ["acme/web"],
          deployments: { workflows: [{ workflow: "build.yml", start: true }] },
        }),
        "net.fetch": (params) => {
          const request = params as (typeof requests)[number];
          requests.push(request);
          return request.method === "POST"
            ? { status: 204, headers: {}, text: "" }
            : {
                status: 200,
                headers: {},
                text: JSON.stringify(
                  request.url.includes("/contents/")
                    ? { content: btoa(yaml) }
                    : { environments: [] },
                ),
              };
        },
      },
    });
    const { unload } = await loadPlugin(GitHub, host);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      await settle();
      expect(
        requests.some(({ url }) =>
          url.endsWith("/build.yml?ref=feature%2Fbuild"),
        ),
      ).toBe(true);
      const input = [...root.querySelectorAll<HTMLInputElement>("input")].find(
        ({ value }) => value === "",
      );
      expect(input).toBeDefined();
      if (!input) return;
      input.value = "sample";
      [...root.querySelectorAll("button")]
        .find((button) => button.textContent === "Start")
        ?.click();
      await settle();
      expect(requests.filter(({ method }) => method === "POST")).toHaveLength(
        1,
      );
      expect(
        JSON.parse(
          requests.find(({ method }) => method === "POST")?.body ?? "{}",
        ),
      ).toEqual({
        ref: "feature/build",
        inputs: { seed: "sample" },
      });
      expect(host.closedModals).toBe(1);
    } finally {
      await unload();
      root.remove();
    }
  });

  it("returns to the workflow list when reselecting the tab or switching back", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const entry = {
      kind: "pull_request",
      repo: "acme/web",
      number: 42,
      title: "Add tests",
      state: "open",
      branch: "web-1",
      base: "main",
      at: "2026-11-19T10:00:00Z",
    };
    const run = {
      id: 7,
      name: "Build checks",
      path: ".github/workflows/build.yml",
      status: "completed",
      conclusion: "success",
      run_started_at: "2026-11-19T10:00:00Z",
      updated_at: "2026-11-19T10:00:37Z",
    };
    const response = (data: unknown) => ({
      status: 200,
      headers: {},
      text: JSON.stringify(data),
    });
    const delayedRun = Promise.withResolvers<ReturnType<typeof response>>();
    let runRequests = 0;
    const host = createTestHost({
      root,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
        modal: {
          view: "pull-request",
          data: { repo: "acme/web", number: 42, tab: "workflows" },
        },
      },
      handlers: {
        "issueData.list": () => ({
          "i-1": [{ key: "pr", value: entry, updatedAt: entry.at }],
        }),
        "net.fetch": (params) => {
          const { url } = params as { url: string };
          if (url.includes("/actions/runs?"))
            return response({ workflow_runs: [run] });
          if (url.endsWith("/actions/runs/7")) {
            runRequests++;
            return runRequests === 1 ? response(run) : delayedRun.promise;
          }
          return response({ jobs: [] });
        },
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const press = (selector: string) => {
      const button = root.querySelector<HTMLButtonElement>(selector);
      if (!button) throw new Error(`Missing button: ${selector}`);
      button.click();
    };
    const { unload } = await loadPlugin(GitHub, host);
    try {
      await settle();
      const start = new Intl.DateTimeFormat("en", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(run.run_started_at));
      expect(root.querySelector(".bui-list-note")?.textContent).toBe(
        `Started ${start}`,
      );
      expect(root.querySelector(".bui-list-meta")?.textContent).toBe("37s");
      press("button.bui-list-title");
      await settle();
      expect(root.textContent).toContain("Entire run log");
      expect(host.modalSizeOverride).toBeNull();
      expect(root.textContent).toContain(`Started ${start} · Duration 37s`);
      expect(host.back).toBeFunction();

      press('[role="tab"][data-tab="workflows"]');
      expect(root.textContent).not.toContain("Entire run log");
      expect(host.back).toBeNull();
      expect(host.modalSizeOverride).toBeNull();
      press("button.bui-list-title");

      press('[role="tab"][data-tab="overview"]');
      press('[role="tab"][data-tab="workflows"]');
      delayedRun.resolve(response(run));
      await settle();
      expect(root.querySelector("button.bui-list-title")?.textContent).toBe(
        "Build checks",
      );
      expect(root.textContent).not.toContain("Entire run log");
      expect(host.back).toBeNull();
      expect(host.modalSizeOverride).toBeNull();
    } finally {
      await unload();
      root.remove();
    }
  });

  it("shows complete scrollable logs inside each workflow job step", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const log = "##[group]Checking out\nBuild finished\n##[endgroup]";
    const host = createTestHost({
      root,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
        modal: { view: "run", data: { repo: "acme/web", runId: 42 } },
      },
      handlers: {
        "net.fetch": (params) => {
          const { url } = params as { url: string };
          const content = url.endsWith("/logs")
            ? log
            : JSON.stringify(
                url.includes("/jobs?")
                  ? {
                      jobs: [
                        {
                          id: 7,
                          name: "Build job",
                          status: "completed",
                          conclusion: "success",
                          steps: [
                            {
                              name: "Checkout",
                              number: 1,
                              started_at: "2026-11-28T10:00:00Z",
                            },
                          ],
                        },
                        {
                          id: 8,
                          name: "Test (Chrome)",
                          status: "completed",
                          conclusion: "success",
                        },
                        {
                          id: 9,
                          name: "Test (Firefox)",
                          status: "completed",
                          conclusion: "success",
                        },
                      ],
                    }
                  : {
                      id: 42,
                      name: "CI run",
                      run_number: 12,
                      path: ".github/workflows/build.yml@refs/heads/feature/logs",
                      head_branch: "feature/logs",
                      head_sha: "abcd1234",
                      status: "completed",
                      conclusion: "success",
                    },
              );
          return { status: 200, headers: {}, text: content };
        },
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const press = (label: string) => {
      const control = [...root.querySelectorAll("button")].find(
        (button) =>
          (
            button.querySelector(".bui-nav-label") ?? button
          ).textContent?.trim() === label,
      );
      if (!control) throw new Error(`Missing button: ${label}`);
      control.click();
    };
    const { unload } = await loadPlugin(GitHub, host);
    try {
      await settle();
      const jobRow = root.querySelector(".bui-nav-item");
      expect(jobRow?.closest("details")).toBeNull();
      expect(
        jobRow?.querySelector(".bui-badge[data-tone=success]")?.textContent,
      ).toBe("Passed");
      const group = root.querySelector("details.bui-nav-group");
      expect(group?.closest("ul")).toBe(jobRow?.closest("ul"));
      expect(group?.querySelectorAll("button.bui-nav-item")).toHaveLength(2);
      expect(group?.hasAttribute("open")).toBe(false);
      const toggle = group?.querySelector<HTMLElement>("summary");
      expect(toggle?.firstElementChild?.className).toBe("bui-nav-disclosure");
      expect(jobRow?.querySelector(".bui-nav-disclosure")).toBeNull();
      toggle?.click();
      expect(group?.hasAttribute("open")).toBe(true);
      toggle?.click();
      expect(group?.hasAttribute("open")).toBe(false);
      expect(
        group?.querySelector("summary .bui-badge")?.getAttribute("data-tone"),
      ).toBe("success");
      const runUrl = "https://github.com/acme/web/actions/runs/42";
      const runLink = () => root.querySelector(`a[href="${runUrl}"]`);
      expect(runLink()?.textContent).toBe("#12");
      expect(root.querySelectorAll(".bui-logstep")).toHaveLength(0);
      expect(
        host.calls.some(
          ({ method, params }) =>
            method === "net.fetch" &&
            (params as { url: string }).url.endsWith("/logs"),
        ),
      ).toBe(false);
      press("Entire run log");
      await settle();
      expect(host.modalSizeOverride).toBe("xl");
      const runLogs = root.querySelectorAll("details.bui-logstep[open]");
      expect(runLogs).toHaveLength(3);
      expect(runLogs[0].querySelector('[role="log"]')?.textContent).toContain(
        "Build finished",
      );
      expect(
        root.querySelector(
          'button[data-icon-only][aria-label="All logs (zip)"]',
        ),
      ).not.toBeNull();
      expect(
        root.querySelector(
          'button[aria-label="More for this log"][aria-haspopup="menu"]',
        ),
      ).not.toBeNull();
      expect(host.openedModals).toHaveLength(0);
      expect(host.back).toBeFunction();
      host.back?.();
      await settle();
      expect(root.querySelectorAll(".bui-logstep")).toHaveLength(0);
      expect(host.modalSizeOverride).toBeNull();
      press("Build job");
      await settle();
      expect(runLink()?.textContent).toBe("#12");
      expect(host.modalSizeOverride).toBe("xl");
      const workflowFile = root.querySelector('a[href$="/build.yml"]');
      expect(workflowFile?.textContent).toBe("build.yml");
      expect(workflowFile?.getAttribute("href")).toBe(
        "https://github.com/acme/web/blob/abcd1234/.github/workflows/build.yml",
      );
      const step = root.querySelector(".bui-logstep");
      expect(step?.textContent).toContain("Checkout");
      expect(step?.hasAttribute("open")).toBe(false);
      step?.querySelector<HTMLElement>("summary")?.click();
      await settle();
      const stepLog = step?.querySelector<HTMLElement>('[role="log"]');
      expect(stepLog?.style.maxHeight).toBe("420px");
      expect(stepLog?.textContent).toContain("Checking out");
      expect(stepLog?.textContent).toContain("Build finished");
      expect(stepLog?.querySelector("details")).toBeNull();
      const callsBeforeFullLog = host.calls.length;

      press("Full log");
      expect(host.openedModals).toHaveLength(0);
      expect(root.querySelector(".bui-logstep")).toBeNull();
      expect(root.querySelector('[role="log"]')?.textContent).toContain(
        "Build finished",
      );
      expect(host.calls).toHaveLength(callsBeforeFullLog);
      expect(host.back).toBeFunction();
      host.back?.();
      expect(root.querySelector(".bui-logstep")).toBe(step);
      expect(host.back).toBeFunction();
      host.back?.();
      await settle();
      expect(root.textContent).toContain("CI run");
      expect(host.back).toBeNull();
    } finally {
      await unload();
      root.remove();
    }
  });

  it("opens on the branch — the pull requests too when a badge asked", async () => {
    const pr = {
      kind: "pull_request",
      repo: "acme/web",
      number: 42,
      title: "Keep the cookie",
      state: "open",
      review: null,
      url: "https://github.com/acme/web/pull/42",
      branch: "web-1",
      base: "main",
      author: "ada",
      additions: 1,
      deletions: 0,
      at: "2026-11-19T10:00:00Z",
    };
    const folds = async (focus?: string) => {
      const root = document.createElement("div") as unknown as HTMLElement;
      const host = createTestHost({
        root,
        context: {
          slot: { kind: "issuePanel", id: "development" },
          issueId: "i-1",
          ...(focus && { focus }),
        },
        handlers: {
          "issueData.list": () => ({
            "i-1": [
              { key: "pr", value: pr, updatedAt: pr.at },
              {
                key: "b",
                value: {
                  kind: "branch",
                  repo: "acme/web",
                  name: "web-1",
                  url: null,
                  deleted: false,
                  at: pr.at,
                },
                updatedAt: pr.at,
              },
            ],
          }),
          "net.fetch": (() => ({
            status: 200,
            headers: {},
            text: "[]",
          })) as never,
        },
      });
      await loadPlugin(GitHub, host);
      await new Promise((r) => setTimeout(r, 0));
      return [...root.querySelectorAll("details.bui-fold")].map(
        (d) => (d as unknown as { open: boolean }).open,
      );
    };
    // Branch, pull requests, commits.
    expect(await folds()).toEqual([true, false, false]);
    expect(await folds("pull-requests")).toEqual([true, true, false]);
  });

  it("shows three deployment stage cards and lists the remaining stages below", async () => {
    const root = document.createElement("div");
    const at = "2026-11-20T10:00:00Z";
    const host = createTestHost({
      root,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
      },
      handlers: {
        "issueData.list": () => ({
          "i-1": [
            ...["production", "pr-42", "test", "staging"].map(
              (environment) => ({
                key: `deployment:${environment}`,
                updatedAt: at,
                value: {
                  kind: "deployment",
                  repo: "acme/web",
                  environment,
                  production: environment === "production",
                  state: environment === "production" ? "failure" : "success",
                  ref: "main",
                  sha: "abc",
                  url: null,
                  at,
                },
              }),
            ),
            {
              key: "branch:main",
              updatedAt: at,
              value: {
                kind: "branch",
                repo: "acme/web",
                name: "main",
                url: null,
                deleted: false,
                at,
              },
            },
          ],
        }),
        "net.fetch": () => ({
          status: 200,
          headers: {},
          text: JSON.stringify({
            workflow_runs: [
              {
                id: 1,
                name: "CI",
                path: ".github/workflows/ci.yml",
                status: "completed",
                conclusion: "failure",
              },
            ],
          }),
        }),
      },
    });
    const { unload } = await loadPlugin(GitHub, host);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const sections = [...root.querySelectorAll("details.bui-fold")];
      expect(
        sections.map(
          (section) => section.querySelector(".bui-section-title")?.textContent,
        ),
      ).toEqual([
        "Branch",
        "Pull requests",
        "Workflows",
        "Deployments",
        "Commits",
      ]);
      expect(sections[2].hasAttribute("open")).toBe(false);
      expect(sections[3].hasAttribute("open")).toBe(false);
      expect(
        sections[2].querySelector(".bui-section-status")?.textContent,
      ).toBe("1 failed");
      expect(
        sections[3].querySelector(".bui-section-status")?.textContent,
      ).toBe("Failed");
      const layouts = [...root.querySelectorAll(".bui-pipeline")];
      expect(layouts).toHaveLength(2);
      expect(layouts[0].hasAttribute("data-layout")).toBe(false);
      expect(layouts[1].getAttribute("data-layout")).toBe("list");
      const labels = (layout: Element) =>
        [...layout.querySelectorAll(".bui-station-label")].map(
          (label) => label.textContent,
        );
      expect(labels(layouts[0])).toEqual(["Preview", "Test", "Staging"]);
      expect(labels(layouts[1])).toEqual(["Production"]);
    } finally {
      await unload();
    }
  });

  it("draws where it runs as stops, and opens one's window", async () => {
    const deploy = {
      kind: "deployment",
      repo: "acme/web",
      environment: "staging",
      production: false,
      id: 7,
      state: "success",
      ref: "main",
      sha: "ccc1111aaaa",
      url: "https://staging.acme.dev",
      logUrl: "https://github.com/acme/web/actions/runs/70",
      workflow: "Deploy",
      runId: 70,
      creator: "ada",
      at: "2026-11-20T10:00:00Z",
      history: [
        {
          id: 6,
          state: "inactive",
          ref: "main",
          sha: "bbb2222",
          url: null,
          logUrl: "https://github.com/acme/web/actions/runs/60/job/123",
          at: "2026-11-19T10:00:00Z",
        },
      ],
    };
    const handlers = {
      "issueData.list": () => ({
        "i-1": [{ key: "d", value: deploy, updatedAt: deploy.at }],
      }),
      // The repository also deploys to production, but this issue has no deployment there.
      "net.fetch": ((params: { url: string }) => {
        const run = params.url.match(/\/actions\/runs\/(\d+)$/)?.[1];
        const content = run
          ? {
              id: Number(run),
              name: `Deploy run ${run}`,
              status: "completed",
              conclusion: "success",
              path: ".github/workflows/deploy.yml",
            }
          : params.url.includes("/jobs?")
            ? { jobs: [] }
            : [
                { environment: "production", production_environment: true },
                { environment: "staging" },
              ];
        return { status: 200, headers: {}, text: JSON.stringify(content) };
      }) as never,
    };
    const root = document.createElement("div") as unknown as HTMLElement;
    const host = createTestHost({
      root,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
      },
      handlers,
    });
    await loadPlugin(GitHub, host);
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.bui-pipeline[data-layout="list"]')).toBeNull();
    const stops = [...root.querySelectorAll(".bui-station")];
    expect(
      stops.map((s) => s.querySelector(".bui-station-label")?.textContent),
    ).toEqual(["Staging"]);
    expect(stops[0].getAttribute("data-state")).toBe("success");
    expect(
      stops[0].querySelector("a.bui-station-link")?.getAttribute("href"),
    ).toBe("https://staging.acme.dev/");
    expect(
      stops[0].querySelector(".bui-station-link")?.getAttribute("aria-label"),
    ).toBe("Open app");
    expect(stops[0].querySelector(".bui-station-meta")?.textContent).toContain(
      "Updated",
    );
    (stops[0].querySelector("button") as HTMLButtonElement).click();
    expect(host.openedModals).toEqual([
      {
        view: "deployment",
        title: "Staging",
        data: { repo: "acme/web", environment: "staging" },
      },
    ]);

    // The window: details, the history, and its buttons.
    const modalRoot = document.createElement("div");
    document.body.append(modalRoot);
    const inModal = modalRoot as unknown as HTMLElement;
    const modalHost = createTestHost({
      root: inModal,
      context: {
        slot: { kind: "issuePanel", id: "development" },
        issueId: "i-1",
        modal: host.openedModals[0],
      },
      handlers,
    });
    const { unload } = await loadPlugin(GitHub, modalHost);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    try {
      await settle();
      const tab = (id: string) =>
        inModal.querySelector<HTMLButtonElement>(
          `[role="tab"][data-tab="${id}"]`,
        );
      const selected = () =>
        inModal
          .querySelector('[role="tab"][aria-selected="true"]')
          ?.getAttribute("data-tab");
      expect(selected()).toBe("overview");
      const currentCommit = inModal.querySelector(
        'a[href="https://github.com/acme/web/commit/ccc1111aaaa"]',
      );
      expect(currentCommit?.textContent).toBe("ccc1111");
      expect(currentCommit?.getAttribute("target")).toBe("_blank");
      expect(tab("history")?.textContent).toBe("History · 2");
      expect(inModal.querySelectorAll(".bui-list-item")).toHaveLength(0);
      const workflow =
        inModal.querySelector<HTMLButtonElement>("button.bui-link");
      expect(workflow?.textContent).toBe("Deploy");
      expect(
        [...inModal.querySelectorAll(".bui-button")].map((b) => b.textContent),
      ).toEqual(["Deploy again", "Open app"]);

      workflow?.click();
      await settle();
      expect(selected()).toBe("workflow");
      expect(inModal.textContent).toContain("Deploy run 70");
      expect(inModal.textContent).toContain("Entire run log");
      expect(modalHost.openedModals).toHaveLength(0);
      expect(modalHost.back).toBeNull();

      tab("history")?.click();
      expect(selected()).toBe("history");
      expect(inModal.querySelectorAll(".bui-list-item")).toHaveLength(2);
      const previousCommit = inModal.querySelector(
        'a[href="https://github.com/acme/web/commit/bbb2222"]',
      );
      expect(previousCommit?.textContent).toBe("bbb2222");
      const previous = previousCommit
        ?.closest(".bui-list-item")
        ?.querySelector<HTMLButtonElement>("button.bui-list-title");
      expect(previous).toBeDefined();
      previous?.click();
      await settle();
      expect(inModal.textContent).toContain("Deploy run 60");
      expect(selected()).toBe("history");
      expect(modalHost.back).toBeFunction();
      modalHost.back?.();
      expect(inModal.querySelectorAll(".bui-list-item")).toHaveLength(2);
      tab("overview")?.click();
      expect(selected()).toBe("overview");
      expect(inModal.querySelector("button.bui-link")?.textContent).toBe(
        "Deploy",
      );
    } finally {
      await unload();
      modalRoot.remove();
    }
  });

  it("with nothing linked, says where to start", async () => {
    const panel = (
      repositories: string[],
      net: () => unknown,
    ): { root: HTMLElement; host: ReturnType<typeof createTestHost> } => {
      const root = document.createElement("div") as unknown as HTMLElement;
      return {
        root,
        host: createTestHost({
          root,
          context: {
            slot: { kind: "issuePanel", id: "development" },
            issueId: "i-1",
          },
          handlers: {
            "issueData.list": () => ({ "i-1": [] }),
            "settings.get": () => ({ repositories }),
            "issues.get": () =>
              ({
                id: "i-1",
                ref: "MOB-2",
                title: "Add a timer",
                type: null,
              }) as never,
            "net.fetch": net as never,
          },
        }),
      };
    };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const click = (root: HTMLElement, label: string) =>
      (
        [...root.querySelectorAll("button")].find((b) =>
          b.textContent?.includes(label),
        ) as unknown as { click: () => void }
      ).click();

    // No repository: the project's settings.
    const noRepo = panel([], () => ({ status: 200, headers: {}, text: "{}" }));
    await loadPlugin(GitHub, noRepo.host);
    await settle();
    expect(noRepo.root.textContent).toContain("No repository set");
    click(noRepo.root, "Connect repository");
    expect(noRepo.host.openedSettings).toEqual(["project"]);

    // No way into GitHub: the person's.
    const noAccess = panel(["acme/web"], () => {
      throw new Error("credential_missing");
    });
    await loadPlugin(GitHub, noAccess.host);
    await settle();
    expect(noAccess.root.textContent).toContain("No access to GitHub");
    click(noAccess.root, "Connect GitHub");
    expect(noAccess.host.openedSettings).toEqual(["personal"]);

    // Else: create one — or copy its name.
    const ready = panel(["acme/web"], () => ({
      status: 200,
      headers: {},
      text: "{}",
    }));
    await loadPlugin(GitHub, ready.host);
    await settle();
    expect(ready.root.textContent).toContain("Create branch");
    expect(ready.root.textContent?.toLowerCase()).toContain("mob-2");
    click(ready.root, "Create branch");
    expect(ready.host.started).toEqual([{ actionId: "create-branch" }]);
  });

  it("lets Barynt read GitHub's webhooks, with no server of its own", () => {
    const [hook] = manifest.contributes.inboundHooks;
    expect(hook).toMatchObject({
      id: "github",
      provider: "github",
      handle: "link",
    });
    // Rules Barynt runs as the plugin's app (BARY-227): it may set a status.
    expect(hook.rules.map((r) => r.on)).toEqual([
      "pull_request.draft",
      "pull_request.opened",
      "pull_request.review_requested",
      "pull_request.approved",
      "pull_request.changes_requested",
      "pull_request.merged",
      "pull_request.closed",
      "checks.failed",
      "deployment.test",
      "deployment.production",
    ]);
    expect(manifest.capabilities).toContain("issues:write");
    expect("service" in manifest).toBe(false);
  });
});
