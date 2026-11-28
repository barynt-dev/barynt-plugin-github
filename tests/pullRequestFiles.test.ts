import { afterEach, beforeEach, expect, it } from "bun:test";
import { createApi } from "@barynt/plugin-sdk";
import { createTestHost } from "@barynt/plugin-sdk/testing";
import { parseUnifiedDiff } from "@barynt/plugin-sdk/ui";
import { Window } from "happy-dom";
import type { PullRequest } from "../src/entries";
import { pullRequestFiles } from "../src/pullRequestFiles";
import { fileReference } from "../src/reviewReferences";

const globals = globalThis as { document?: unknown };
let win: Window;
beforeEach(() => {
  win = new Window();
  globals.document = win.document;
});
afterEach(async () => {
  delete globals.document;
  await win.happyDOM.close();
});

const patch =
  "@@ -10,2 +10,2 @@\n-old\n+new\n context\n@@ -25 +24,0 @@\n-gone\n\\ No newline at end of file";
const pr: PullRequest = {
  kind: "pull_request",
  repo: "acme/web",
  number: 42,
  title: "Update",
  state: "open",
  review: null,
  url: null,
  branch: null,
  base: null,
  author: null,
  additions: 1,
  deletions: 2,
  at: "2026-11-28T10:00:00Z",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function view(
  withRename = false,
  saved?: { revision: string; files: string[] },
  initialDraft = false,
  canChangeStage = false,
) {
  let draft = initialDraft;
  let head = "head-before";
  let submitted = 0;
  const writes: unknown[] = [];
  const stageWrites: { as?: string; operation: string; variables: unknown }[] =
    [];
  const templateRefs: (string | null)[] = [];
  const progressWrites: unknown[] = [];
  const host = createTestHost({
    handlers: {
      "storage.get": () => saved ?? null,
      "storage.set": (params) => {
        progressWrites.push(params);
        return null;
      },
      "net.fetch": (raw) => {
        const request = raw as {
          url: string;
          method: string;
          as?: string;
          body?: string;
        };
        const url = new URL(request.url);
        let data: unknown;
        if (url.pathname === "/graphql") {
          const { query, variables } = JSON.parse(request.body ?? "") as {
            query: string;
            variables: unknown;
          };
          if (query.startsWith("query")) {
            data = {
              data: {
                repository: {
                  viewerPermission: "READ",
                  pullRequest: {
                    id: "test-pr",
                    viewerDidAuthor: canChangeStage,
                    state: "OPEN",
                  },
                },
              },
            };
          } else {
            draft = query.includes("convertPullRequestToDraft");
            const operation = draft
              ? "convertPullRequestToDraft"
              : "markPullRequestReadyForReview";
            stageWrites.push({ as: request.as, operation, variables });
            data = {
              data: { [operation]: { pullRequest: { isDraft: draft } } },
            };
          }
        } else if (request.method === "POST") {
          writes.push({ as: request.as, body: JSON.parse(request.body ?? "") });
          data = {};
        } else if (url.pathname.includes("/compare/")) {
          data = { merge_base_commit: { sha: "merge-base" } };
        } else if (url.pathname.endsWith("/contents/.github")) {
          templateRefs.push(url.searchParams.get("ref"));
          data = [
            { type: "file", name: "REVIEW_TEMPLATE.md" },
            { type: "dir", name: "REVIEW_TEMPLATE" },
          ];
        } else if (url.pathname.endsWith("/contents/.github/REVIEW_TEMPLATE")) {
          templateRefs.push(url.searchParams.get("ref"));
          data = [{ type: "file", name: "Security.md" }];
        } else if (url.pathname.endsWith("/REVIEW_TEMPLATE/Security.md")) {
          templateRefs.push(url.searchParams.get("ref"));
          data = {
            type: "file",
            encoding: "base64",
            content: btoa("## Security checklist\n\n- [ ] Check input"),
          };
        } else if (url.pathname.includes("/contents/")) {
          const before = url.searchParams.get("ref") === "merge-base";
          const content = url.pathname.endsWith("setup.md")
            ? "Setup guide\n"
            : url.pathname.endsWith("asset.png")
              ? "\0"
              : [
                  ...Array.from({ length: 9 }, (_, i) => `prefix ${i + 1}`),
                  before ? "old" : "new",
                  "context",
                  ...Array.from({ length: 13 }, (_, i) => `middle ${i + 1}`),
                  ...(before ? ["gone"] : []),
                  "context outside the patch",
                ].join("\n") + "\n";
          data = {
            type: "file",
            size: content.length,
            encoding: "base64",
            content: btoa(content),
          };
        } else if (url.pathname.endsWith("/files")) {
          data = [
            {
              filename: "asset.png",
              status: "added",
              additions: 0,
              deletions: 0,
            },
            {
              filename: "src/change.ts",
              status: "modified",
              additions: 1,
              deletions: 2,
              patch,
            },
            ...(withRename
              ? [
                  {
                    filename: "docs/guides/setup.md",
                    previous_filename: "docs/notes/setup.md",
                    status: "renamed",
                    additions: 0,
                    deletions: 0,
                  },
                ]
              : []),
          ];
        } else if (url.pathname.endsWith("/comments")) {
          data = [
            {
              id: 4,
              path: "src/change.ts",
              line: 10,
              side: "LEFT",
              body: "**question:** Existing comment",
              created_at: "2026-11-28T10:00:00Z",
              user: { login: "alice" },
              html_url: "https://github.com/acme/web/pull/42#discussion_r4",
            },
            {
              id: 5,
              path: "src/change.ts",
              line: null,
              side: "LEFT",
              body: "Thread reply",
              user: { login: "bob" },
              in_reply_to_id: 4,
              html_url: "https://github.com/acme/web/pull/42#discussion_r5",
            },
          ];
        } else {
          data = {
            head: { sha: head },
            base: { sha: "base" },
            changed_files: withRename ? 3 : 2,
            state: "open",
            draft,
          };
        }
        return { status: 200, headers: {}, text: JSON.stringify(data) };
      },
    },
  });
  const root = pullRequestFiles(createApi(host), { ...pr }, () => submitted++);
  document.body.append(root);
  const byText = (label: string, within: ParentNode = root) =>
    [...within.querySelectorAll("button")].find((b) => b.textContent === label);
  return {
    root,
    byText,
    writes,
    stageWrites,
    templateRefs,
    progressWrites,
    submitted: () => submitted,
    changeHead: () => {
      head = "head-after";
    },
  };
}

const byMenuText = (root: HTMLElement, label: string) =>
  [
    ...root.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"], [role="menuitemradio"]',
    ),
  ].find((item) => item.textContent === label);

function chooseLayout(root: HTMLElement, label: "Compact" | "Split") {
  root.querySelector<HTMLButtonElement>(".gh-review-layout-menu")?.click();
  byMenuText(root, label)?.click();
}

it("parses old and new line numbers across hunks and keeps the no-newline marker", () => {
  const hunks = parseUnifiedDiff(patch);
  expect(hunks.map((hunk) => hunk.lines)).toEqual([
    [
      { kind: "removed", oldLine: 10, text: "old" },
      { kind: "added", newLine: 10, text: "new" },
      { kind: "context", oldLine: 11, newLine: 11, text: "context" },
    ],
    [
      { kind: "removed", oldLine: 25, text: "gone" },
      { kind: "note", text: "No newline at end of file" },
    ],
  ]);
});

it("shows split diffs, filters files and sends inline drafts with a personal review", async () => {
  const { root, byText, writes, submitted } = view();
  await settle();
  expect(root.querySelector(".gh-review-progress-count")?.textContent).toBe(
    "0 of 2 viewed",
  );
  expect(root.textContent).not.toContain("2 changed files");
  expect(
    root
      .querySelector(".bui-split-pane .bui-code-diff")
      ?.getAttribute("aria-label"),
  ).toBe("src/change.ts");
  expect(
    root
      .querySelector(".gh-review-file[aria-pressed=true]")
      ?.getAttribute("title"),
  ).toBe("src/change.ts");
  expect(
    root.querySelector(".gh-review-file[data-status=added] .bui-diff"),
  ).toBeNull();
  expect(
    root.querySelector(".bui-code-diff-annotation")?.textContent,
  ).toContain("Existing comment");
  const thread = root.querySelector(".gh-review-thread");
  expect(thread?.closest("td")?.colSpan).toBe(2);
  expect(
    thread?.querySelector(".gh-review-comment-heading .bui-badge")?.textContent,
  ).toBe("Question");
  expect(thread?.querySelectorAll(".gh-review-comment")).toHaveLength(2);
  expect(thread?.textContent).toContain("Thread reply");
  expect(root.querySelector(".bui-code-diff-versions")).not.toBeNull();
  expect(
    root.querySelector(".bui-code-diff-added")?.previousElementSibling
      ?.textContent,
  ).toContain("old");
  root
    .querySelector<HTMLButtonElement>(
      '.bui-code-diff-added [aria-label="Comment on line 10"]',
    )
    ?.click();
  const draft = root.querySelector<HTMLTextAreaElement>(
    ".bui-popover textarea",
  );
  expect(draft).not.toBeNull();
  if (draft) {
    draft.value = "Could this use a clearer name?";
    draft.dispatchEvent(new win.Event("input") as unknown as Event);
  }
  byText("Add to review")?.click();
  await settle();
  expect(root.textContent).toContain("1 draft line comment");
  expect(root.querySelector(".bui-popover")).toBeNull();
  const draftCard = root.querySelector(".gh-review-comment-draft");
  expect(
    draftCard?.querySelector(".gh-review-draft-meta")?.textContent,
  ).toContain("After · line 10");
  expect(draftCard?.querySelector(".bui-markdown")?.textContent).toContain(
    "Could this use a clearer name?",
  );

  const search = root.querySelector<HTMLInputElement>('input[type="search"]');
  if (search) {
    search.value = "asset";
    search.dispatchEvent(new win.Event("input") as unknown as Event);
  }
  expect(root.querySelectorAll(".gh-review-file")).toHaveLength(1);
  root.querySelector<HTMLButtonElement>(".gh-review-file")?.click();
  await settle();
  expect(root.textContent).toContain("This is a binary file");

  byText("Submit review")?.click();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Review dialog did not open");
  expect(root.contains(review)).toBe(false);
  expect(
    review.querySelector<HTMLInputElement>('input[value="COMMENT"]')?.checked,
  ).toBe(true);
  expect(review.querySelectorAll('input[type="radio"]')).toHaveLength(3);
  expect(
    review.querySelector(".gh-review-draft-overview")?.textContent,
  ).toContain("1 draft line comment");
  const summary = review.querySelector("textarea");
  if (summary) {
    summary.value = "One clarification";
    summary.dispatchEvent(new win.Event("input") as unknown as Event);
  }
  byText("Submit to GitHub", review)?.click();
  await settle();
  expect(writes).toEqual([
    {
      as: "person",
      body: {
        event: "COMMENT",
        body: "One clarification",
        commit_id: "head-before",
        comments: [
          {
            path: "src/change.ts",
            line: 10,
            side: "RIGHT",
            body: "Could this use a clearer name?",
          },
        ],
      },
    },
  ]);
  expect(submitted()).toBe(1);
  expect(review.open).toBe(false);
  expect(root.textContent).toContain("Review submitted to GitHub");
});

it("opens complete revisions and searches beyond the diff context", async () => {
  const { root, byText } = view();
  await settle();
  expect(
    root.querySelector(".gh-review-header .bui-input-frame"),
  ).not.toBeNull();
  const searchActions = root.querySelector<HTMLElement>(
    ".bui-input-frame .gh-review-search-actions",
  );
  expect(searchActions?.hidden).toBe(true);
  const layout = root.querySelector<HTMLButtonElement>(
    ".gh-review-layout-menu",
  );
  expect(layout?.textContent).toBe("Split");
  layout?.click();
  const compact = byMenuText(root, "Compact");
  const split = byMenuText(root, "Split");
  expect(compact?.getAttribute("aria-checked")).toBe("false");
  expect(split?.getAttribute("aria-checked")).toBe("true");
  expect(compact?.querySelectorAll("svg")).toHaveLength(1);
  expect(split?.querySelectorAll("svg")).toHaveLength(2);
  split?.click();
  expect(byText("Full file")).toBeUndefined();
  const diff = root.querySelector(".bui-code-diff");
  expect(diff?.querySelector("thead")?.textContent).toBe("BeforeAfter");
  expect(diff?.textContent).toContain("prefix 1");
  expect(diff?.textContent).toContain("context outside the patch");
  expect(diff?.querySelectorAll("tr[data-change]")).toHaveLength(2);
  expect(
    diff
      ?.querySelector(".bui-code-diff-line:has(code)")
      ?.querySelector("button"),
  ).toBeNull();

  const query = root.querySelector<HTMLInputElement>('input[type="search"]');
  if (!query) throw new Error("Missing review search");
  query.value = "outside";
  query.dispatchEvent(new win.Event("input") as unknown as Event);
  await new Promise((resolve) => setTimeout(resolve, 180));
  expect(searchActions?.hidden).toBe(false);
  expect(root.querySelector("mark.bui-code-diff-match")?.textContent).toBe(
    "outside",
  );
});

it("filters file statuses and sorts by number of changes", async () => {
  const { root } = view();
  await settle();
  const sort = root.querySelector<HTMLButtonElement>(
    'button[aria-label="Sort files"]',
  );
  sort?.click();
  byMenuText(root, "Most changes")?.click();
  expect(sort?.textContent).toBe("By size");
  expect(root.querySelector(".gh-review-file")?.getAttribute("title")).toBe(
    "src/change.ts",
  );
  const filter = root.querySelector<HTMLButtonElement>(
    'button[aria-label="Filter files"]',
  );
  filter?.click();
  byMenuText(root, "Added")?.click();
  expect(filter?.textContent).toBe("Added");
  expect(root.querySelectorAll(".gh-review-file")).toHaveLength(1);
  expect(root.querySelector(".gh-review-file")?.getAttribute("title")).toBe(
    "asset.png",
  );
});

it("shows both paths for a rename in the compact and split views", async () => {
  const { root } = view(true);
  await settle();
  chooseLayout(root, "Compact");
  root
    .querySelector<HTMLButtonElement>('.gh-review-file[data-status="renamed"]')
    ?.click();
  expect(root.querySelector(".bui-path-change-parent")?.textContent).toBe(
    "docs/",
  );
  expect(
    [...root.querySelectorAll(".bui-path-change-changed")].map(
      (segment) => segment.textContent,
    ),
  ).toEqual(["notes", "guides"]);
  expect(root.textContent).toContain("Moved");
  expect(root.textContent).toContain("File contents unchanged.");
  chooseLayout(root, "Split");
  await settle();
  const headers = root.querySelectorAll(".bui-code-diff-versions th");
  expect([...headers].map((th) => th.textContent)).toEqual([
    "Beforedocs/notes/setup.md",
    "Afterdocs/guides/setup.md",
  ]);
  expect(root.querySelector(".bui-code-diff")?.textContent).toContain(
    "Setup guide",
  );
});

it("groups files by directory and moves between them without opening every folder", async () => {
  const { root } = view(true);
  await settle();
  const folder = root.querySelector<HTMLDetailsElement>(
    'details[data-group="docs/guides/"]',
  );
  expect(folder?.open).toBe(false);
  root
    .querySelector<HTMLButtonElement>('button[aria-label="Previous file"]')
    ?.click();
  expect(folder?.open).toBe(true);
  expect(
    root
      .querySelector('.gh-review-file[aria-pressed="true"]')
      ?.getAttribute("title"),
  ).toBe("docs/guides/setup.md");
  expect(root.querySelector(".gh-review-file-nav")?.textContent).toBe("1 / 3");
});

it("can switch the file tree to a flat list without changing the selected file", async () => {
  const { root } = view(true);
  await settle();
  const sort = root.querySelector<HTMLButtonElement>(
    'button[aria-label="Sort files"]',
  );
  sort?.click();
  byMenuText(root, "Files only")?.click();
  expect(root.querySelector(".gh-review-list details")).toBeNull();
  expect(
    [...root.querySelectorAll(".gh-review-file")].map((file) =>
      file.getAttribute("title"),
    ),
  ).toEqual(["asset.png", "src/change.ts", "docs/guides/setup.md"]);
  expect(
    root
      .querySelector('.gh-review-file[aria-pressed="true"]')
      ?.getAttribute("title"),
  ).toBe("src/change.ts");
  sort?.click();
  byMenuText(root, "By path")?.click();
  expect(root.querySelector(".gh-review-list details")).not.toBeNull();
});

it("restores personal progress for the current revision and filters viewed files", async () => {
  const { root, progressWrites } = view(false, {
    revision: "base:head-before",
    files: ["src/change.ts"],
  });
  await settle();
  expect(
    root.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow"),
  ).toBe("1");
  const filter = root.querySelector<HTMLButtonElement>(
    'button[aria-label="Filter files"]',
  );
  filter?.click();
  byMenuText(root, "Unviewed files")?.click();
  expect(root.querySelectorAll(".gh-review-file")).toHaveLength(1);
  expect(root.querySelector(".gh-review-file")?.getAttribute("title")).toBe(
    "asset.png",
  );
  root
    .querySelector<HTMLButtonElement>('button[aria-label="Next file"]')
    ?.click();
  root
    .querySelector<HTMLInputElement>(".gh-review-viewed-control input")
    ?.click();
  await settle();
  expect(
    root.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow"),
  ).toBe("2");
  expect(root.querySelectorAll(".gh-review-file")).toHaveLength(0);
  expect(progressWrites).toEqual([
    {
      key: "pr-review:acme/web:42",
      personal: true,
      value: {
        revision: "base:head-before",
        files: ["src/change.ts", "asset.png"],
      },
    },
  ]);
});

it("preserves the review when the PR changes before submission", async () => {
  const { root, byText, writes, changeHead } = view();
  await settle();
  byText("Submit review")?.click();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Review dialog did not open");
  const outcome = chooseOutcome(review, "APPROVE");
  expect(outcome.checked).toBe(true);
  byText("Cancel", review)?.click();
  await settle();
  expect(review.open).toBe(false);
  byText("Submit review")?.click();
  expect(review.open).toBe(true);
  expect(outcome.checked).toBe(true);
  changeHead();
  byText("Submit to GitHub", review)?.click();
  await settle();
  expect(writes).toEqual([]);
  expect(review.textContent).toContain("The pull request changed");
  expect(byText("Submit to GitHub", review)?.disabled).toBe(true);
});

it("writes Markdown, applies a comment tag and sends a GitHub code suggestion", async () => {
  const { root, byText, writes } = view();
  await settle();
  root
    .querySelector<HTMLButtonElement>(
      '.bui-code-diff-added [aria-label="Comment on line 10"]',
    )
    ?.click();
  const editor = root.querySelector<HTMLElement>(".bui-popover");
  if (!editor) throw new Error("Missing line editor");
  editor
    .querySelector<HTMLButtonElement>('button[aria-label="Comment tag"]')
    ?.click();
  byMenuText(editor, "Suggestion")?.click();
  expect(byText("Add to review", editor)?.disabled).toBe(true);
  editor
    .querySelector<HTMLButtonElement>(
      'button[aria-label="More comment actions"]',
    )
    ?.click();
  byMenuText(editor, "Suggest code change")?.click();
  const area = editor.querySelector("textarea");
  if (!area) throw new Error("Missing Markdown field");
  expect(area.value.slice(area.selectionStart, area.selectionEnd)).toBe("new");
  area.setRangeText("better", area.selectionStart, area.selectionEnd, "end");
  area.dispatchEvent(new win.Event("input") as unknown as Event);
  byText("Preview", editor)?.click();
  expect(editor.querySelector(".bui-markdown strong")?.textContent).toBe(
    "suggestion:",
  );
  expect(editor.querySelector(".bui-markdown code")?.textContent).toBe(
    "better\n",
  );
  byText("Add to review", editor)?.click();
  await settle();
  byText("Submit review")?.click();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Missing review dialog");
  const jump = review.querySelector<HTMLButtonElement>(".gh-review-draft-jump");
  expect(jump?.textContent).toContain("src/change.ts · After · line 10");
  jump?.click();
  await settle();
  const edited = root.querySelector<HTMLTextAreaElement>(
    ".bui-popover textarea",
  );
  expect(edited?.value).toContain("better");
  byText("Update draft")?.click();
  await settle();
  byText("Submit review")?.click();
  chooseOutcome(review, "APPROVE");
  byText("Submit to GitHub", review)?.click();
  await settle();
  expect(writes).toMatchObject([
    {
      body: {
        comments: [
          {
            side: "RIGHT",
            line: 10,
            body: "**suggestion:**\n\n```suggestion\nbetter\n```",
          },
        ],
      },
    },
  ]);
});

it("inserts a repository review template from the base revision and previews it locally", async () => {
  const { byText, templateRefs, writes } = view();
  await settle();
  expect(templateRefs).toEqual([]);
  byText("Submit review")?.click();
  await settle();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Missing review dialog");
  const area = review.querySelector("textarea");
  if (!area) throw new Error("Missing summary");
  area.value = "**Existing notes** <img src=x onerror=alert(1)>";
  byText("Insert template", review)?.click();
  expect(byMenuText(review, "Review template")).toBeDefined();
  byMenuText(review, "Security")?.click();
  await settle();
  expect(templateRefs).toEqual(["base", "base", "base"]);
  expect(area.value).toContain("**Existing notes**");
  expect(area.value).toContain("## Security checklist");
  byText("Preview", review)?.click();
  expect(review.querySelector(".bui-markdown h2")?.textContent).toBe(
    "Security checklist",
  );
  expect(review.querySelector(".bui-markdown strong")?.textContent).toBe(
    "Existing notes",
  );
  expect(review.querySelector(".bui-markdown img")).toBeNull();
  expect(
    review.querySelector('.bui-markdown input[type="checkbox"][disabled]'),
  ).not.toBeNull();
  expect(writes).toEqual([]);
});

function chooseOutcome(
  review: HTMLElement,
  value: "APPROVE" | "REQUEST_CHANGES",
) {
  const input = review.querySelector<HTMLInputElement>(
    `input[value="${value}"]`,
  );
  if (!input) throw new Error("Review outcome missing");
  input.checked = true;
  input.dispatchEvent(new win.Event("change") as unknown as Event);
  return input;
}

it("formats review text and links a renamed file's previous Markdown lines", async () => {
  const { byText } = view(true);
  await settle();
  byText("Submit review")?.click();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Missing review dialog");
  expect(review.dataset.size).toBe("wide");
  const area = review.querySelector("textarea");
  if (!area) throw new Error("Missing Markdown field");
  area.value = "Check ";
  area.setSelectionRange(0, 5);
  review.querySelector<HTMLButtonElement>('button[aria-label="Bold"]')?.click();
  expect(area.value).toBe("**Check** ");
  expect(byText("Link code", review)).toBeUndefined();
  const href =
    "https://github.com/acme/web/blob/merge-base/docs/notes/setup.md?plain=1#L12-L18";
  area.value += fileReference("acme/web", "merge-base", "docs/notes/setup.md", {
    from: 12,
    to: 18,
  });
  expect(area.value).toBe(`**Check** [docs/notes/setup.md:12–18](${href})`);
  byText("Preview", review)?.click();
  expect(review.querySelector(".bui-markdown a")?.getAttribute("href")).toBe(
    href,
  );
});

it("skips the outcome picker and submits a comment for draft pull requests", async () => {
  const { byText, writes } = view(false, undefined, true);
  await settle();
  byText("Submit review")?.click();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Missing review dialog");
  const progress = review.querySelector(".gh-review-submit-progress");
  expect(progress?.textContent).toContain("Files viewed");
  expect(progress?.textContent).toContain("0 / 2");
  expect(
    progress?.querySelector('[role="progressbar"]')?.getAttribute("aria-label"),
  ).toBe("0 of 2 files viewed");
  expect(review.querySelector(".gh-review-outcome")).toBeNull();
  const area = review.querySelector("textarea");
  if (!area) throw new Error("Missing summary");
  area.value = "Draft feedback";
  area.dispatchEvent(new win.Event("input") as unknown as Event);
  byText("Submit to GitHub", review)?.click();
  await settle();
  expect(writes).toMatchObject([
    { body: { event: "COMMENT", body: "Draft feedback" } },
  ]);
});

it("changes the PR stage through GitHub and preserves the unsent review", async () => {
  const { byText, writes, stageWrites } = view(false, undefined, false, true);
  await settle();
  byText("Submit review")?.click();
  await settle();
  const review = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!review) throw new Error("Missing review dialog");
  const area = review.querySelector("textarea");
  if (!area) throw new Error("Missing summary");
  area.value = "Still working on this review";
  area.dispatchEvent(new win.Event("input") as unknown as Event);
  expect(review.querySelector(".gh-review-outcome")).not.toBeNull();
  byText("Convert to draft", review)?.click();
  await settle();
  expect(review.querySelector(".gh-review-outcome")).toBeNull();
  expect(area.value).toBe("Still working on this review");
  expect(review.textContent).toContain(
    "The pull request is a draft on GitHub.",
  );
  byText("Mark ready for review", review)?.click();
  await settle();
  expect(review.querySelector(".gh-review-outcome")).not.toBeNull();
  expect(area.value).toBe("Still working on this review");
  expect(review.textContent).toContain(
    "The pull request is ready for review on GitHub.",
  );
  expect(stageWrites).toEqual([
    {
      as: "person",
      operation: "convertPullRequestToDraft",
      variables: { input: { pullRequestId: "test-pr" } },
    },
    {
      as: "person",
      operation: "markPullRequestReadyForReview",
      variables: { input: { pullRequestId: "test-pr" } },
    },
  ]);
  expect(writes).toEqual([]);
});

it("inserts a permalink to the current line directly from its comment editor", async () => {
  const { root } = view();
  await settle();
  root
    .querySelector<HTMLButtonElement>(
      '.bui-code-diff-added [aria-label="Comment on line 10"]',
    )
    ?.click();
  const editor = root.querySelector<HTMLElement>(".bui-popover");
  if (!editor) throw new Error("Missing line editor");
  editor
    .querySelector<HTMLButtonElement>(
      'button[aria-label="More comment actions"]',
    )
    ?.click();
  byMenuText(editor, "Link this line")?.click();
  await settle();
  const result = editor.querySelector("textarea")?.value;
  expect(result).toContain(
    "https://github.com/acme/web/blob/head-before/src/change.ts#L10",
  );
  expect(result).toContain("[src/change.ts:10]");
});
