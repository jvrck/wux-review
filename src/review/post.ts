import { run as defaultRun, type Run } from "../runtime/exec";
import { oneLine, WuxReviewError } from "../runtime/errors";
import type { ConsolidatedFinding, VerdictEnvelope } from "./consolidate";
import type { ReviewerName, Severity } from "./types";

// One new comment per reviewer per posted round. Earlier comments stay as the
// audit trail and receive a short pointer to their replacement.
const REVIEWERS: ReviewerName[] = ["claude", "codex"];
const markerFor = (reviewer: ReviewerName): string => `<!-- dual-review:${reviewer} -->`;
const ROUND_MARKER_PREFIX = "<!-- dual-review:round=";
const SUPERSEDED = /^> Superseded by round \d+: /;
// The pre-#62 single-comment marker. Swept on post so upgrading from the old
// consolidated comment to the per-agent comments leaves no orphan behind.
const LEGACY_MARKER = "<!-- wux-review -->";

// The positive per-leg result of a post: which reviewer, the comment URL it
// landed at (from `.html_url`), and the round it carried (#100). The CLI prints
// these as a "verdict posted (round N)" signal so a driving session gets a clear
// completion signal with the fresh URLs and without polling the PR.
export interface PostResult {
  reviewer: ReviewerName;
  url: string;
  round: number;
  failures?: Array<{ reviewer: ReviewerName; error: string }>;
}

interface HistoricComment {
  id: string;
  url: string;
  body: string;
  reviewer: ReviewerName;
  round: number;
}

// Post one new comment per reviewer for this round. Additive: never changes the
// verdict and never edits code. PR history is authoritative when it has advanced
// beyond the review session, so every posted representation uses one round.
// `run` is injected so the gh boundary is mockable; `now` supplies the header's
// "updated" timestamp (injected so tests are deterministic). Returns each leg's
// comment URL + round (#100).
export async function postToPr(
  pr: number,
  envelope: VerdictEnvelope,
  run: Run = defaultRun,
  // Second-precision ISO (trim the `.mmm`) — the "updated" stamp is a human/at-a-
  // glance marker, so milliseconds are noise; this also matches the documented
  // header examples.
  now: () => string = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
): Promise<PostResult[]> {
  const repo = (await capture(run, ["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  if (repo === "") {
    throw new WuxReviewError("--post-to-pr: could not resolve the repository (is this a gh-tracked checkout?)");
  }
  // Scope updates to OUR OWN marker comments: matching a marker alone would let a
  // comment authored by anyone else (who happened to prefix it) be overwritten.
  // GitHub usernames are `[A-Za-z0-9-]`, so embedding the viewer login is safe.
  const viewer = (await capture(run, ["gh", "api", "user", "--jq", ".login"])).trim();

  const history = await listHistoricComments(run, repo, viewer, pr);
  const previousRound = history.reduce((max, comment) => Math.max(max, comment.round), 0);
  if (previousRound === Number.MAX_SAFE_INTEGER) {
    throw new WuxReviewError("--post-to-pr: next round exceeds the maximum safe integer");
  }
  const round = Math.max(envelope.round ?? 1, previousRound + 1);
  if (!Number.isSafeInteger(round) || round < 1) {
    throw new WuxReviewError(`--post-to-pr: round must be a positive safe integer (received ${round})`);
  }

  // Sweep pre-#62 consolidated comments only after all round history is valid,
  // so an unreadable-history failure leaves the PR completely unchanged.
  await removeLegacyComments(run, repo, viewer, pr);
  const updatedAt = now();
  const results: PostResult[] = [];
  const failures = new Map<ReviewerName, string>();
  const postedEnvelope = { ...envelope, round };
  for (const reviewer of REVIEWERS) {
    const marker = markerFor(reviewer);
    const body = `${marker}\n<!-- dual-review:round=${round} -->\n\n${renderAgentComment(postedEnvelope, reviewer, updatedAt)}`;
    try {
      const url = (
        await capture(run, [
          "gh", "api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`,
          "-f", `body=${body}`, "--jq", ".html_url",
        ])
      ).trim();
      if (url === "") {
        throw new WuxReviewError(`${reviewer} POST returned an empty .html_url`);
      }
      results.push({ reviewer, url, round });
      await pointOlderComments(run, repo, reviewer, round, url, history);
    } catch (err) {
      failures.set(reviewer, errorDetail(err));
    }
  }
  if (results.length > 0) {
    // Keep the caller's in-memory presentation aid aligned with the posted round.
    envelope.round = round;
  }
  if (results.length === 0) {
    const status = REVIEWERS.map((reviewer) => `${reviewer} failed: ${failures.get(reviewer)}`).join("; ");
    throw new WuxReviewError(`all reviewer comments failed: ${status}`);
  }
  if (failures.size > 0) {
    results[0]!.failures = [...failures].map(([reviewer, error]) => ({ reviewer, error }));
  }
  return results;
}

// Both clients report the same posted URLs and per-reviewer failures.
export function postedVerdictMessage(posted: PostResult[]): string {
  const failures = posted.flatMap((result) => result.failures ?? []);
  const legs = [
    ...posted.map((result) => `${result.reviewer} ${result.url}`),
    ...failures.map((failure) => `${failure.reviewer} failed: ${oneLine(failure.error)}`),
  ].join(" · ");
  const qualifier = failures.length === 0 ? "posted" : "partially posted";
  return `verdict ${qualifier} (round ${posted[0]!.round}) — ${legs}`;
}

// Delete this viewer's pre-#62 `<!-- wux-review -->` comment(s), if any. The
// legacy marker can never match a new per-agent marker (different prefix), so
// this only ever removes the old consolidated comment.
async function removeLegacyComments(run: Run, repo: string, viewer: string, pr: number): Promise<void> {
  const ids = (
    await capture(run, [
      "gh",
      "api",
      `repos/${repo}/issues/${pr}/comments`,
      "--paginate",
      "--jq",
      `.[] | select((.body | startswith("${LEGACY_MARKER}")) and .user.login == "${viewer}") | .id`,
    ])
  )
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (const id of ids) {
    await capture(run, ["gh", "api", "-X", "DELETE", `repos/${repo}/issues/comments/${id}`]);
  }
}

// Read all of this viewer's per-reviewer comments losslessly. Base64 keeps each
// id/url/body tuple on one line across gh's paginated stream. An unreadable owned
// comment makes round allocation untrustworthy, so fail before posting anything.
async function listHistoricComments(
  run: Run,
  repo: string,
  viewer: string,
  pr: number,
): Promise<HistoricComment[]> {
  const output = await capture(run, [
    "gh", "api", `repos/${repo}/issues/${pr}/comments`, "--paginate", "--jq",
    `.[] | select((.body | startswith("<!-- dual-review:")) and .user.login == "${viewer}") | [.id, .html_url, .body] | @base64`,
  ]);
  const comments: HistoricComment[] = [];
  for (const [index, row] of output.split(/\r?\n/).filter(Boolean).entries()) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(row, "base64").toString("utf8"));
      const validId = Array.isArray(parsed) && (typeof parsed[0] === "string" || typeof parsed[0] === "number");
      if (!Array.isArray(parsed) || parsed.length !== 3 || !validId || typeof parsed[1] !== "string") {
        throw new WuxReviewError(`unreadable owned historic comment row ${index + 1}: expected [id, url, body]`);
      }
      const id = String(parsed[0]);
      const url = parsed[1];
      if (typeof parsed[2] !== "string") {
        throw historicCommentError(id, url, "body is not readable text");
      }
      const body = parsed[2];
      const lines = body.split(/\r?\n/);
      const firstLine = lines[0] ?? "";
      const reviewer = REVIEWERS.find((candidate) => firstLine === markerFor(candidate));
      if (reviewer === undefined) {
        throw historicCommentError(id, url, `unknown reviewer marker: ${firstLine || "(empty)"}`);
      }
      const round = commentRound(lines, reviewer, id, url);
      comments.push({ id, url, body, reviewer, round });
    } catch (err) {
      if (err instanceof WuxReviewError) throw err;
      throw new WuxReviewError(`unreadable owned historic comment row ${index + 1}: ${errorDetail(err)}`);
    }
  }
  return comments;
}

function commentRound(lines: string[], reviewer: ReviewerName, id: string, url: string): number {
  // Numbered marker wins. Pre-numbering comments fall back to their visible
  // header, or round 1 if even that old header had no number. Taking the max
  // later means a legacy Claude+Codex pair counts as one round, not two.
  const pointerOffset = SUPERSEDED.test(lines[1] ?? "") ? 1 : 0;
  const roundKey = lines[1 + pointerOffset];
  const markerRound = roundKey?.match(/^<!-- dual-review:round=(\d+) -->$/)?.[1];
  if (roundKey?.startsWith(ROUND_MARKER_PREFIX) === true && markerRound === undefined) {
    throw historicCommentError(id, url, `invalid round key: ${roundKey}`);
  }
  let token = markerRound;
  if (token === undefined) {
    const header = lines[2 + pointerOffset]?.match(/^\*\*Dual-review \((claude|codex)\) — round\b(.*)$/);
    if (header?.[1] !== reviewer) return 1;
    // The visible header may end its bold span immediately after the number.
    token = header[2]!.trim().split(/\s+/, 1)[0]!.replace(/\*\*$/, "");
    if (!/^\d+$/.test(token)) {
      throw historicCommentError(id, url, `invalid legacy round: ${token || "(missing)"}`);
    }
  }
  const round = Number(token);
  if (!Number.isSafeInteger(round) || round < 1) {
    throw historicCommentError(id, url, `round is out of range: ${token}`);
  }
  return round;
}

async function pointOlderComments(
  run: Run,
  repo: string,
  reviewer: ReviewerName,
  round: number,
  url: string,
  history: HistoricComment[],
): Promise<void> {
  for (const comment of history) {
    const lines = comment.body.split(/\r?\n/);
    const pointerLine = lines[1] ?? "";
    if (comment.reviewer !== reviewer || comment.round >= round || SUPERSEDED.test(pointerLine)) continue;
    const endpoint = `repos/${repo}/issues/comments/${comment.id}`;
    try {
      // A jq string is raw even under forced colour. JSON encoding keeps the
      // body's line endings distinct from gh's output newline.
      const freshBody: unknown = JSON.parse(await capture(run, ["gh", "api", endpoint, "--jq", "{body} | @json"]))?.body;
      const marker = markerFor(reviewer);
      if (typeof freshBody !== "string") throw new WuxReviewError("fresh comment body is unreadable");
      const freshLines = freshBody.split(/\r?\n/);
      if (freshLines[0] !== marker) {
        throw new WuxReviewError("fresh comment is missing its reviewer marker");
      }
      const freshRound = commentRound(freshLines, reviewer, comment.id, comment.url);
      if (freshRound !== comment.round || freshRound >= round) {
        throw new WuxReviewError(`expected older round ${comment.round}, found ${freshRound} before posting pointer to round ${round}`);
      }
      if (SUPERSEDED.test(freshLines[1] ?? "")) continue;
      const rest = freshBody.slice(marker.length);
      const eol = rest.startsWith("\r\n") ? "\r\n" : "\n";
      const body = `${marker}${eol}> Superseded by round ${round}: ${url}${rest}`;
      await capture(run, [
        "gh", "api", "-X", "PATCH", endpoint,
        "-f", `body=${body}`, "--jq", ".html_url",
      ]);
    } catch (err) {
      process.stderr.write(
        `wux-review: --post-to-pr could not mark ${reviewer} comment ${comment.id} superseded: ${errorDetail(err)}\n`,
      );
    }
  }
}

// Render one reviewer's section of the verdict: that reviewer's own verdict and
// the findings it raised, each bucketed by the severity THAT reviewer assigned —
// not the consolidated max — so a reviewer is never shown an escalated severity
// in its own comment. A finding both raised shows `raised by claude, codex`, so
// cross-agreement stays visible in each comment. `updatedAt` (an ISO timestamp)
// and the envelope's round drive the visible header line (#100) on each new
// per-round comment.
export function renderAgentComment(envelope: VerdictEnvelope, reviewer: ReviewerName, updatedAt: string): string {
  // Walk the consolidated buckets and re-file each of this reviewer's findings
  // under its OWN severity (perReviewer), falling back to the consolidated bucket
  // when a per-reviewer severity is absent. The consolidated envelope is never
  // mutated — buckets here are local.
  const mine: Record<Severity, ConsolidatedFinding[]> = { "must-fix": [], "nice-fix": [], nit: [] };
  const consolidated: [Severity, ConsolidatedFinding[]][] = [
    ["must-fix", envelope.must_fix],
    ["nice-fix", envelope.nice_fix],
    ["nit", envelope.nits],
  ];
  for (const [severity, findings] of consolidated) {
    for (const finding of findings) {
      if (!finding.raised_by.includes(reviewer)) {
        continue;
      }
      const own = finding.perReviewer?.[reviewer] ?? severity;
      mine[own].push(finding);
    }
  }

  const lines: string[] = [];
  // Visible header (#100): round number, updated-at, and this leg's verdict. A
  // human or orchestrator can pair it with the hidden round key on the comment.
  const headerVerdict = envelope.reviewers[reviewer] === "block" ? "must-fix" : "clean";
  lines.push(`**Dual-review (${reviewer}) — round ${envelope.round ?? 1} · updated ${updatedAt} · verdict: ${headerVerdict}**`);
  lines.push("");
  lines.push(`## wux-review · ${reviewer}: ${envelope.reviewers[reviewer] === "block" ? "🔴 block" : "🟢 approve"}`);

  section(lines, "Must-fix", mine["must-fix"], reviewer);
  section(lines, "Nice-fix", mine["nice-fix"], reviewer);
  section(lines, "Nits", mine.nit, reviewer);

  if (mine["must-fix"].length === 0 && mine["nice-fix"].length === 0 && mine.nit.length === 0) {
    lines.push("");
    lines.push("No findings.");
  }
  lines.push("");
  lines.push(`<sub>session \`${envelope.session}\`</sub>`);
  return lines.join("\n");
}

function section(lines: string[], title: string, findings: ConsolidatedFinding[], reviewer: ReviewerName): void {
  if (findings.length === 0) {
    return;
  }
  lines.push("");
  lines.push(`### ${title} (${findings.length})`);
  for (const finding of findings) {
    const where = finding.file === "" ? "`(general)`" : finding.line === null ? `\`${finding.file}\`` : `\`${finding.file}:${finding.line}\``;
    // A finding the refutation-ledger guard demoted for THIS leg is tagged, so a
    // human sees it was a blocker that lost its block power to the ledger — demoted,
    // not deleted; the full history stays visible (#101).
    const tag = finding.persistentUnproven?.[reviewer] === true ? " — `persistent-unproven`" : "";
    lines.push(`- **[${finding.lens}]** ${where} — ${finding.finding} _(raised by ${finding.raised_by.join(", ")})_${tag}`);
    // Show this leg's runnable proof inline so a human can verify / re-run it (#101).
    const repro = finding.repro?.[reviewer];
    if (repro !== undefined && repro.trim() !== "") {
      lines.push(`  - repro: ${inlineCode(repro.replace(/\s+/g, " ").trim())}`);
    }
  }
}

// Wrap text as a Markdown inline-code span that survives backticks in the content
// (common in shell command substitution) — CommonMark: fence with one more
// backtick than the longest run inside, and pad with a space when the content
// starts/ends with a backtick. A plain `...` span would break on an embedded `.
function inlineCode(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

async function capture(run: Run, cmd: string[]): Promise<string> {
  const result = await run(cmd);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit ${result.code}`;
    // Show the command but never the (potentially large) comment body payload.
    const label = cmd.filter((arg) => !arg.startsWith("body=")).join(" ");
    throw new WuxReviewError(`${label}: ${detail}`);
  }
  return result.stdout;
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function historicCommentError(id: string, url: string, reason: string): WuxReviewError {
  return new WuxReviewError(`unreadable owned historic comment ${id} (${url}): ${reason}`);
}
