// Draft or close an open pull request from the board, with the merge's guards (src/paseo/server/pr-merge.ts):
// the project's repository mapping is checked (mergeScope), a preview reads GitHub and hands out a five-minute
// token, and only a person's confirm with that token sends the mutation, after a fresh read shows the same pull
// request, head commit and state. GitHub's convertPullRequestToDraft and closePullRequest take no expected head,
// so that fresh read is the last check. Closing never deletes the branch.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { repositorySlug, type MergeTarget } from "../paseo/shared/prs";
import type { PullAction, PullActionPreview, PullActionReason, PullActionResult } from "../contract";

const query = `query BoardPullAction($owner:String!, $name:String!, $number:Int!) {
  viewer { id }
  repository(owner:$owner,name:$name) {
    nameWithOwner viewerPermission isArchived isDisabled
    pullRequest(number:$number) { id number title state isDraft headRefName headRefOid baseRefName }
  }
}`;
const mutations: Record<PullAction, string> = {
  draft: `mutation BoardPullDraft($id:ID!) {
  convertPullRequestToDraft(input:{pullRequestId:$id}) { pullRequest { id state isDraft headRefOid } }
}`,
  close: `mutation BoardPullClose($id:ID!) {
  closePullRequest(input:{pullRequestId:$id}) { pullRequest { id state isDraft headRefOid } }
}`,
};
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const pullDetails = z.object({
  id: z.string().min(1), number: z.number().int().positive(), title: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(),
  headRefName: z.string(), headRefOid: sha, baseRefName: z.string(),
});
const repository = z.object({
  nameWithOwner: repositorySlug, viewerPermission: z.string().nullable(),
  isArchived: z.boolean(), isDisabled: z.boolean(), pullRequest: pullDetails,
});
const response = z.object({
  errors: z.never().optional(),
  data: z.object({ viewer: z.object({ id: z.string().min(1) }), repository }),
});
const changed = z.object({ id: z.string(), state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), headRefOid: sha });
const mutationResponse = {
  draft: z.object({ errors: z.never().optional(), data: z.object({ convertPullRequestToDraft: z.object({ pullRequest: changed }) }) }),
  close: z.object({ errors: z.never().optional(), data: z.object({ closePullRequest: z.object({ pullRequest: changed }) }) }),
};
type Repo = z.infer<typeof repository>;
type Pull = Repo["pullRequest"];
export type PullActionState = { viewer: string; repo: Repo };
type Target = MergeTarget & { action: PullAction };
type Request = Target & { token: string };

type Gh = (args: string[]) => Promise<string>;
export function githubPullActionApi(gh: Gh) {
  const graphql = (fields: string[]) => gh(["api", "--hostname", "github.com", "graphql", ...fields]);
  return {
    async inspect(target: MergeTarget): Promise<PullActionState> {
      const [owner, name] = target.repo.split("/");
      const output = await graphql(["-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + target.number]);
      const { data } = response.parse(JSON.parse(output));
      if (data.repository.nameWithOwner !== target.repo || data.repository.pullRequest.number !== target.number)
        throw Error("GitHub response target mismatch");
      return { viewer: data.viewer.id, repo: data.repository };
    },
    async apply(state: PullActionState, action: PullAction): Promise<void> {
      const pull = state.repo.pullRequest;
      const output = await graphql(["-f", "query=" + mutations[action], "-f", "id=" + pull.id]);
      const parsed = mutationResponse[action].parse(JSON.parse(output)).data;
      const after = "convertPullRequestToDraft" in parsed ? parsed.convertPullRequestToDraft.pullRequest : parsed.closePullRequest.pullRequest;
      if (after.id !== pull.id || !reached(after, action)) throw Error("GitHub response state mismatch");
    },
  };
}
type Api = ReturnType<typeof githubPullActionApi>;

const unsafeText = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const safe = (s: string) => s.replace(unsafeText, " ");
/** Where the action leaves the pull request. */
function reached(p: Pick<Pull, "state" | "isDraft">, action: PullAction) {
  return action === "close" ? p.state === "CLOSED" : p.state === "OPEN" && p.isDraft;
}
function readiness(repo: Repo, action: PullAction): PullActionReason | "done" {
  const p = repo.pullRequest;
  if (reached(p, action)) return "done";
  if (p.state === "MERGED") return "merged";
  if (p.state === "CLOSED") return "closed";
  if (repo.isArchived || repo.isDisabled) return "blocked";
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission ?? "")) return "permission";
  return "ready";
}
function view(state: PullActionState, action: PullAction): PullActionPreview {
  const p = state.repo.pullRequest, why = readiness(state.repo, action);
  return {
    status: why === "ready" ? "ready" : why === "done" ? "done" : "blocked",
    reason: why === "done" ? (action === "close" ? "closed" : "draft") : why,
    action, title: safe(p.title).slice(0, 512), headSha: p.headRefOid,
    headRef: safe(p.headRefName), baseRef: safe(p.baseRefName), token: null,
  };
}
function fingerprint(state: PullActionState) {
  const p = state.repo.pullRequest;
  return JSON.stringify([state.viewer, p.id, p.state, p.isDraft, p.headRefOid, p.headRefName, p.baseRefName]);
}
function blank(reason: PullActionReason, action: PullAction): PullActionPreview {
  return { status: "blocked", reason, action, title: "", headSha: "", headRef: "", baseRef: "", token: null };
}
type Voucher = {
  target: Target; fingerprint: string; pullId: string; head: string; expires: number;
  submitted?: boolean; attempt?: Promise<PullActionResult>; result?: PullActionResult;
};
const sameTarget = (a: Target, b: Target) =>
  a.projectId === b.projectId && a.repo === b.repo && a.number === b.number && a.action === b.action;
type Scope = () => Promise<() => boolean>;

export class PullActions {
  private readonly vouchers = new Map<string, Voucher>();
  private readonly busy = new Set<string>();
  constructor(private readonly api: Api, private readonly now: () => number, private readonly invalidate: (repo: string) => void) {}

  async preview(target: Target, scope: Scope): Promise<PullActionPreview> {
    let current: () => boolean;
    try { current = await scope(); } catch { return blank("scope", target.action); }
    if (!current()) return blank("scope", target.action);
    let state: PullActionState;
    try { state = await this.api.inspect(target); } catch { return blank("unavailable", target.action); }
    if (!current()) return blank("scope", target.action);
    const result = view(state, target.action);
    if (result.status !== "ready") {
      // The open list is stale for this repository: drop it so the card follows GitHub.
      this.invalidate(target.repo);
      return result;
    }
    for (const [key, v] of this.vouchers) if (v.expires <= this.now() && !v.attempt) this.vouchers.delete(key);
    if (this.vouchers.size >= 512) return { ...result, status: "blocked", reason: "unavailable" };
    const token = randomUUID();
    this.vouchers.set(token, {
      target: { ...target }, fingerprint: fingerprint(state), pullId: state.repo.pullRequest.id,
      head: result.headSha, expires: this.now() + 300_000,
    });
    return { ...result, token };
  }

  async confirm(request: Request, scope: Scope): Promise<PullActionResult> {
    const { action } = request;
    const outcome = (status: PullActionResult["status"], reason: PullActionReason): PullActionResult => ({ status, reason, action });
    const v = this.vouchers.get(request.token);
    if (!v || v.expires <= this.now()) return outcome("changed", "expired");
    if (!sameTarget(request, v.target)) return outcome("changed", "changed");
    let current: () => boolean;
    try { current = await scope(); } catch { return outcome("blocked", "scope"); }
    if (!current()) return outcome("blocked", "scope");
    if (v.attempt) return v.attempt;
    if (v.result && v.result.status !== "unconfirmed") return v.result;
    const key = request.repo + "#" + request.number;
    if (this.busy.has(key)) return outcome("unconfirmed", "unconfirmed");
    this.busy.add(key);
    const attempt = this.apply(v, request, current, outcome).then(result => {
      v.result = result;
      this.invalidate(request.repo);
      return result;
    });
    v.attempt = attempt;
    try { return await attempt; }
    finally { this.busy.delete(key); delete v.attempt; }
  }

  private async apply(v: Voucher, request: Request, current: () => boolean,
    outcome: (status: PullActionResult["status"], reason: PullActionReason) => PullActionResult): Promise<PullActionResult> {
    const { action } = request;
    let state: PullActionState;
    try { state = await this.api.inspect(request); } catch { return outcome("unconfirmed", "unavailable"); }
    if (!current()) return outcome("blocked", "scope");
    const pull = state.repo.pullRequest, live = view(state, action);
    if (pull.id !== v.pullId || pull.headRefOid !== v.head) return outcome("changed", "changed");
    if (live.status === "done") return outcome("already", live.reason);
    if (live.status !== "ready") return outcome("blocked", live.reason);
    if (fingerprint(state) !== v.fingerprint) return outcome("changed", "changed");
    // An ambiguous mutation is never re-sent by pressing the same confirmation again.
    if (v.submitted) return outcome("unconfirmed", "unconfirmed");
    if (v.expires <= this.now()) return outcome("changed", "expired");
    v.submitted = true;
    try {
      await this.api.apply(state, action);
      return outcome("done", live.reason);
    } catch (error) {
      if (!current()) return outcome("unconfirmed", "scope");
      try {
        const after = await this.api.inspect(request), p = after.repo.pullRequest;
        if (!current()) return outcome("unconfirmed", "scope");
        if (p.id !== v.pullId) return outcome("changed", "changed");
        const latest = view(after, action);
        if (latest.status === "done") return outcome("already", latest.reason);
        if (p.headRefOid !== v.head) return outcome("changed", "changed");
        if (latest.status !== "ready") return outcome("blocked", latest.reason);
      } catch {
        return outcome("unconfirmed", "unconfirmed");
      }
      const failure = error as { stderr?: string; message?: string };
      const detail = [failure?.stderr, failure?.message].filter(s => typeof s === "string").join(" ");
      if (/HTTP 403|Resource not accessible|not authorized|permission denied/i.test(detail)) return outcome("blocked", "permission");
      return outcome("unconfirmed", "unconfirmed");
    }
  }
}
