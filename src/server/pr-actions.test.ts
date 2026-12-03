// Draft and close from the board: the merge's guards (scope, preview then confirm, fresh head and state) with a fake gh.
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmPullRequestAction, previewPullRequestAction, type PullAction } from "../contract";
import { githubMergeApi } from "../paseo/server/pr-merge";
import { PreferenceStore } from "../paseo/server/preferences";
import { githubPullActionApi } from "./pr-actions";
import { ProjectPullRequests } from "./prs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const target = { projectId: "selected", repo: "org/site", number: 7 };
const head = "a".repeat(40);
type Handler = (input: unknown, context: unknown) => Promise<unknown>;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "coord-pr-action-"));
  dirs.push(directory);
  const store = new PreferenceStore(join(directory, "scope.json"));
  store.change(s => {
    s.projects = [target.projectId];
    s.projectRepositories.selected = { mode: "manual", repo: target.repo };
  });
  const p = { id: "PR_node", number: 7, title: "Plain title", state: "OPEN", isDraft: false, headRefName: "topic", headRefOid: head, baseRefName: "main" };
  const repo = { nameWithOwner: target.repo, viewerPermission: "WRITE", isArchived: false, isDisabled: false, pullRequest: p };
  const behavior = {
    now: 10,
    viewer: "viewer",
    preRead: () => {},
    mutate: async (action: string) => {
      if (action === "draft") p.isDraft = true;
      else p.state = "CLOSED";
    },
    listReads: 0,
    invalidations: 0,
  };
  const commands: string[][] = [];
  const api = githubPullActionApi(async args => {
    commands.push(args);
    expect(args.slice(0, 4)).toEqual(["api", "--hostname", "github.com", "graphql"]);
    const text = args.find(s => s.startsWith("query="))!;
    if (text.startsWith("query=mutation ")) {
      expect(args).toContain("id=PR_node");
      const action = text.includes("convertPullRequestToDraft") ? "draft" : "close";
      if (action === "close") expect(text).not.toMatch(/delete/i);
      await behavior.mutate(action);
      const field = action === "draft" ? "convertPullRequestToDraft" : "closePullRequest";
      return JSON.stringify({ data: { [field]: { pullRequest: { id: p.id, state: p.state, isDraft: p.isDraft, headRefOid: p.headRefOid } } } });
    }
    behavior.preRead();
    expect(args).toEqual(expect.arrayContaining(["owner=org", "name=site", "number=7"]));
    return JSON.stringify({ data: { viewer: { id: behavior.viewer }, repository: repo } });
  });
  const sdk = {
    projects: { list: async () => ({ projects: [{ projectId: "selected", projectRootPath: "/selected" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
  };
  const deps = {
    now: () => behavior.now,
    localOrigin: async () => target.repo,
    githubPulls: async () => { behavior.listReads++; return { status: "ok" as const, items: [] }; },
  };
  function load() {
    const merge = githubMergeApi(async () => { throw Error("the merge API is not used here"); });
    const service = new ProjectPullRequests(store, deps, merge, async () => "OPEN", api);
    const handlers = new Map<string, Handler>();
    service.register({ handle: (rpc: { name: string }, fn: Handler) => handlers.set(rpc.name, fn) } as never, () => behavior.invalidations++);
    const preview = async (action: PullAction, t = target) =>
      previewPullRequestAction.output.parse(await handlers.get(previewPullRequestAction.name)!(previewPullRequestAction.input.parse({ ...t, action }), { paseo: sdk }));
    const confirm = async (action: PullAction, token: string | null, t = target) =>
      confirmPullRequestAction.output.parse(await handlers.get(confirmPullRequestAction.name)!(
        confirmPullRequestAction.input.parse({ ...t, action, token }), { paseo: sdk }));
    return { preview, confirm, list: () => service.read(sdk as never) };
  }
  return {
    store, p, repo, behavior, commands, load, ...load(),
    mutations: () => commands.filter(args => args.some(s => s.startsWith("query=mutation "))),
  };
}

test.each(["draft", "close"] as const)("%s: preview reads GitHub without a mutation; confirm sends one and drops the cached PR list", async action => {
  const f = fixture();
  await f.list();
  const v = await f.preview(action);
  expect(v).toMatchObject({ status: "ready", reason: "ready", action, title: "Plain title", headSha: head, headRef: "topic", baseRef: "main" });
  expect(v.token).toEqual(expect.any(String));
  expect(f.mutations()).toHaveLength(0);
  expect(f.behavior.invalidations).toBe(0);
  expect(await f.confirm(action, v.token)).toEqual({ status: "done", reason: "ready", action });
  expect(f.mutations()).toHaveLength(1);
  expect(f.mutations()[0].find(s => s.startsWith("query="))).toContain(action === "draft" ? "convertPullRequestToDraft" : "closePullRequest");
  expect(f.behavior.invalidations).toBe(1);
  await f.list();
  expect(f.behavior.listReads).toBe(2);
  // The same confirmation answers from its result and sends nothing more.
  expect(await f.confirm(action, v.token)).toMatchObject({ status: "done" });
  expect(f.mutations()).toHaveLength(1);
  expect(await f.preview(action)).toMatchObject({ status: "done", reason: action === "close" ? "closed" : "draft", token: null });
});

test("a PR already in the target state, merged, closed, archived or without write access never gets a token", async () => {
  const examples: [PullAction, (f: ReturnType<typeof fixture>) => void, string, string][] = [
    ["draft", f => { f.p.isDraft = true; }, "done", "draft"],
    ["close", f => { f.p.state = "CLOSED"; }, "done", "closed"],
    ["draft", f => { f.p.state = "CLOSED"; }, "blocked", "closed"],
    ["draft", f => { f.p.state = "MERGED"; }, "blocked", "merged"],
    ["close", f => { f.p.state = "MERGED"; }, "blocked", "merged"],
    ["close", f => { f.repo.isArchived = true; }, "blocked", "blocked"],
    ["draft", f => { f.repo.viewerPermission = "TRIAGE"; }, "blocked", "permission"],
    ["close", f => { f.repo.viewerPermission = null as never; }, "blocked", "permission"],
  ];
  for (const [action, change, status, reason] of examples) {
    const f = fixture();
    change(f);
    expect(await f.preview(action)).toMatchObject({ status, reason, token: null });
    expect(f.mutations()).toHaveLength(0);
    expect(f.behavior.invalidations).toBe(1);
  }
  // A draft PR can still be closed.
  const g = fixture();
  g.p.isDraft = true;
  expect(await g.preview("close")).toMatchObject({ status: "ready" });
});

test("head, state, actor and project scope are rechecked on confirmation", async () => {
  const edits: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.p.headRefOid = "d".repeat(40); },
    f => { f.p.baseRefName = "release"; },
    f => { f.behavior.viewer = "other"; },
    f => { f.p.id = "PR_other"; },
  ];
  for (const action of ["draft", "close"] as const) for (const change of edits) {
    const f = fixture(), v = await f.preview(action);
    change(f);
    expect(await f.confirm(action, v.token)).toMatchObject({ status: "changed", reason: "changed" });
    expect(f.mutations()).toHaveLength(0);
  }
  const f = fixture(), v = await f.preview("draft");
  f.p.state = "MERGED";
  expect(await f.confirm("draft", v.token)).toMatchObject({ status: "blocked", reason: "merged" });
  const g = fixture(), w = await g.preview("close");
  g.p.state = "CLOSED";
  expect(await g.confirm("close", w.token)).toMatchObject({ status: "already", reason: "closed" });
  const h = fixture(), x = await h.preview("draft");
  h.repo.viewerPermission = "READ";
  expect(await h.confirm("draft", x.token)).toMatchObject({ status: "blocked", reason: "permission" });
  const i = fixture(), y = await i.preview("close");
  i.behavior.preRead = () => i.store.change(s => { s.projects = []; });
  expect(await i.confirm("close", y.token)).toMatchObject({ status: "blocked", reason: "scope" });
  const j = fixture(), z = await j.preview("close");
  j.store.change(s => { s.projectRepositories.selected = { mode: "manual", repo: "org/elsewhere" }; });
  expect(await j.confirm("close", z.token)).toMatchObject({ status: "blocked", reason: "scope" });
  for (const k of [f, g, h, i, j]) expect(k.mutations()).toHaveLength(0);
});

test("a token works only for its own action, PR, project and board, and expires after five minutes", async () => {
  const f = fixture(), v = await f.preview("draft");
  expect(await f.confirm("close", v.token)).toMatchObject({ status: "changed", reason: "changed", action: "close" });
  expect(await f.confirm("draft", v.token, { ...target, number: 8 })).toMatchObject({ status: "changed" });
  expect(await f.confirm("draft", v.token, { ...target, projectId: "other" })).toMatchObject({ status: "changed" });
  expect(await f.load().confirm("draft", v.token)).toMatchObject({ reason: "expired" });
  f.behavior.now += 300_001;
  expect(await f.confirm("draft", v.token)).toMatchObject({ reason: "expired" });
  expect(f.mutations()).toHaveLength(0);
  const g = fixture();
  g.store.change(s => { s.projects = []; });
  expect(await g.preview("close")).toMatchObject({ status: "blocked", reason: "scope", token: null });
  expect(g.commands).toHaveLength(0);
});

test("two confirmations share one mutation; a second screen at the same time is told the result is unconfirmed", async () => {
  const f = fixture(), first = await f.preview("close"), second = await f.preview("close");
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const called = new Promise<void>(resolve => { started = resolve; });
  f.behavior.mutate = async () => { started(); await gate; f.p.state = "CLOSED"; };
  const one = f.confirm("close", first.token), same = f.confirm("close", first.token);
  await called;
  expect(await f.confirm("close", second.token)).toMatchObject({ status: "unconfirmed" });
  release();
  const [a, b] = await Promise.all([one, same]);
  expect(a).toEqual({ status: "done", reason: "ready", action: "close" });
  expect(b).toEqual(a);
  expect(await f.confirm("close", second.token)).toMatchObject({ status: "already", reason: "closed" });
  expect(f.mutations()).toHaveLength(1);
});

test("a failed or lost mutation is read back, never sent again", async () => {
  const f = fixture(), v = await f.preview("draft");
  f.behavior.mutate = async () => { throw Error("socket timed out"); };
  expect(await f.confirm("draft", v.token)).toMatchObject({ status: "unconfirmed", reason: "unconfirmed" });
  expect(await f.confirm("draft", v.token)).toMatchObject({ status: "unconfirmed" });
  expect(f.mutations()).toHaveLength(1);
  f.p.isDraft = true;
  expect(await f.confirm("draft", v.token)).toMatchObject({ status: "already", reason: "draft" });
  expect(f.mutations()).toHaveLength(1);

  const g = fixture(), w = await g.preview("close");
  g.behavior.mutate = async () => { g.p.state = "CLOSED"; throw Error("connection reset"); };
  expect(await g.confirm("close", w.token)).toMatchObject({ status: "already", reason: "closed" });

  const h = fixture(), x = await h.preview("close");
  h.behavior.mutate = async () => { throw Object.assign(Error("gh failed"), { stderr: "HTTP 403: Resource not accessible by integration" }); };
  expect(await h.confirm("close", x.token)).toMatchObject({ status: "blocked", reason: "permission" });
  expect(await h.confirm("close", x.token)).toMatchObject({ status: "blocked", reason: "permission" });
  expect(h.mutations()).toHaveLength(1);

  const i = fixture(), y = await i.preview("draft");
  i.behavior.preRead = () => { throw Error("network unavailable"); };
  expect(await i.confirm("draft", y.token)).toMatchObject({ status: "unconfirmed", reason: "unavailable" });
  expect(i.mutations()).toHaveLength(0);
  i.behavior.preRead = () => {};
  expect(await i.confirm("draft", y.token)).toMatchObject({ status: "done" });
  expect(i.mutations()).toHaveLength(1);
});

test("a GitHub answer that does not show the PR in the target state is not taken as success", async () => {
  const f = fixture(), v = await f.preview("draft");
  f.behavior.mutate = async () => {};
  expect(await f.confirm("draft", v.token)).toMatchObject({ status: "unconfirmed" });
  expect(f.mutations()).toHaveLength(1);
});
