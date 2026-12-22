import { describe, expect, test } from "bun:test";
import { consolidate, type VerdictEnvelope } from "../../src/review/consolidate";
import { postToPr, renderAgentComment } from "../../src/review/post";
import type { Run, RunResult } from "../../src/runtime/exec";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

// A fixed "updated" timestamp so header rendering is deterministic in tests.
const AT = "2026-07-24T12:00:00Z";

const ENV: VerdictEnvelope = {
  verdict: "block",
  must_fix: [{ lens: "security", file: "x.ts", line: 42, finding: "validate token", raised_by: ["codex"] }],
  nice_fix: [{ lens: "clarity", file: "y.ts", line: null, finding: "rename", raised_by: ["claude", "codex"] }],
  nits: [],
  reviewers: { claude: "approve", codex: "block" },
  session: "abc123",
};

interface HistoricComment {
  id: string;
  url: string;
  body: string;
}

const historic = (reviewer: "claude" | "codex", round: number, id = `${reviewer}-${round}`): HistoricComment => ({
  id,
  url: `https://github.test/comments/${id}`,
  body: `<!-- dual-review:${reviewer} -->\n<!-- dual-review:round=${round} -->\n\n**Dual-review (${reviewer}) — round ${round} · updated old · verdict: clean**\n\nold ${reviewer} ${round}`,
});

const legacyHistoric = (reviewer: "claude" | "codex", round: number, id = `${reviewer}-legacy`): HistoricComment => ({
  id,
  url: `https://github.test/comments/${id}`,
  body: `<!-- dual-review:${reviewer} -->\n\n**Dual-review (${reviewer}) — round ${round} · updated old · verdict: clean**\n\nlegacy ${reviewer}`,
});

// Stateful-enough gh boundary for the per-round model. Historic comments are
// emitted as base64 JSON tuples so bodies (including newlines) stay lossless.
function harness(options: {
  comments?: HistoricComment[];
  legacyIds?: string[];
  failPost?: "claude" | "codex" | "both";
  emptyPostUrl?: "claude" | "codex" | "both";
  failPatchIds?: string[];
  afterPost?: (reviewer: "claude" | "codex") => void;
} = {}) {
  const calls: string[][] = [];
  const run: Run = async (cmd) => {
    calls.push(cmd);
    const joined = cmd.join(" ");
    if (joined.includes("gh repo view")) return ok("jvrck/wux-review\n");
    if (joined.includes("gh api user")) return ok("jvrck\n");
    if (joined.includes("--paginate")) {
      if (joined.includes("wux-review -->")) return ok(`${(options.legacyIds ?? []).join("\n")}\n`);
      const rows = (options.comments ?? []).map((c) => Buffer.from(JSON.stringify([c.id, c.url, c.body])).toString("base64"));
      return ok(rows.join("\n"));
    }
    if (cmd.includes("POST")) {
      const reviewer = bodyArg(cmd).includes("dual-review:claude") ? "claude" : "codex";
      if (options.failPost === reviewer || options.failPost === "both") {
        return { code: 1, stdout: "", stderr: `${reviewer}: nested failure` };
      }
      if (options.emptyPostUrl === reviewer || options.emptyPostUrl === "both") return ok("\n");
      options.afterPost?.(reviewer);
      return ok(`https://github.test/comments/new-${reviewer}\n`);
    }
    if (cmd.includes("PATCH")) {
      const id = cmd.find((arg) => arg.includes("/issues/comments/"))!.split("/").at(-1)!;
      if (options.failPatchIds?.includes(id)) return { code: 1, stdout: "", stderr: "pointer exploded" };
      return ok(`https://github.test/comments/${id}\n`);
    }
    if (cmd[1] === "api" && cmd.some((arg) => arg.includes("/issues/comments/")) && !cmd.includes("DELETE")) {
      const comment = options.comments?.find((c) => cmd.includes(`repos/jvrck/wux-review/issues/comments/${c.id}`));
      return comment ? ok(JSON.stringify({ body: comment.body })) : { code: 1, stdout: "", stderr: "comment unavailable" };
    }
    return ok("");
  };
  return { run, calls };
}

const findAll = (calls: string[][], token: string) => calls.filter((c) => c.includes(token));
const bodyArg = (cmd: string[]) => cmd.find((a) => a.startsWith("body="))!;

describe("postToPr", () => {
  test("posts a new round-1 comment per reviewer with marker and round key", async () => {
    const env = { ...ENV };
    const { run, calls } = harness();
    const results = await postToPr(42, env, run, () => AT);

    const posts = findAll(calls, "POST");
    expect(posts).toHaveLength(2);
    expect(findAll(calls, "PATCH")).toHaveLength(0);
    const bodies = posts.map((p) => bodyArg(p));
    const claudeBody = bodies.find((b) => b.includes("<!-- dual-review:claude -->"))!;
    const codexBody = bodies.find((b) => b.includes("<!-- dual-review:codex -->"))!;
    expect(claudeBody).toBeDefined();
    expect(codexBody).toBeDefined();
    expect(claudeBody.startsWith("body=<!-- dual-review:claude -->\n<!-- dual-review:round=1 -->\n")).toBe(true);
    expect(codexBody.startsWith("body=<!-- dual-review:codex -->\n<!-- dual-review:round=1 -->\n")).toBe(true);
    // Each comment carries its OWN reviewer's verdict (claude approves, codex blocks).
    expect(claudeBody).toContain("claude: 🟢 approve");
    expect(codexBody).toContain("codex: 🔴 block");
    expect(results.map((r) => r.round)).toEqual([1, 1]);
    expect(env.round).toBe(1);
  });

  test("posts round 2, then points both prior comments to the new reviewer URLs", async () => {
    const oldClaude = historic("claude", 1, "111");
    const oldCodex = historic("codex", 1, "222");
    const { run, calls } = harness({ comments: [oldClaude, oldCodex] });
    const results = await postToPr(42, { ...ENV, round: 1 }, run, () => AT);
    expect(findAll(calls, "POST")).toHaveLength(2);
    const patches = findAll(calls, "PATCH");
    expect(patches).toHaveLength(2);
    const claudePatch = patches.find((p) => p.join(" ").includes("comments/111"))!;
    const codexPatch = patches.find((p) => p.join(" ").includes("comments/222"))!;
    expect(bodyArg(claudePatch)).toBe(`body=<!-- dual-review:claude -->\n> Superseded by round 2: https://github.test/comments/new-claude\n${oldClaude.body.split("\n").slice(1).join("\n")}`);
    expect(bodyArg(codexPatch)).toBe(`body=<!-- dual-review:codex -->\n> Superseded by round 2: https://github.test/comments/new-codex\n${oldCodex.body.split("\n").slice(1).join("\n")}`);
    expect(results.every((r) => r.round === 2)).toBe(true);
  });

  test("pointer preserves an author's edit made during the new POST, including fresh line endings", async () => {
    const comment = historic("claude", 1, "111");
    const fresh = "<!-- dual-review:claude -->\r\n<!-- dual-review:round=1 -->\r\n\r\nEdited findings.  \r\n";
    const { run, calls } = harness({
      comments: [comment],
      afterPost: (reviewer) => { if (reviewer === "claude") comment.body = fresh; },
    });
    await postToPr(42, { ...ENV }, run, () => AT);
    const patches = findAll(calls, "PATCH");
    expect(patches).toHaveLength(1);
    expect(bodyArg(patches[0]!)).toBe("body=" + fresh.replace("\r\n", "\r\n> Superseded by round 2: https://github.test/comments/new-claude\r\n"));
    const get = calls[calls.indexOf(patches[0]!) - 1]!;
    expect(get).toContain("repos/jvrck/wux-review/issues/comments/111");
    expect(get).not.toContain("PATCH");
  });

  test.each(["already pointed", "marker changed", "read failed", "round raised", "round lowered"])("pointer skips a fresh comment when %s", async (reason) => {
    const comment = historic("claude", 2, "111");
    const comments = [comment];
    const { run, calls } = harness({ comments, afterPost: (reviewer) => {
      if (reviewer !== "claude") return;
      if (reason === "already pointed") comment.body = comment.body.replace("\n", "\n> Superseded by round 2: previous\n");
      if (reason === "marker changed") comment.body = comment.body.replace("dual-review:claude", "dual-review:codex");
      if (reason === "read failed") comments.pop();
      if (reason === "round raised") comment.body = historic("claude", 9).body;
      if (reason === "round lowered") comment.body = legacyHistoric("claude", 1).body;
    } });
    const stderr: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      expect(await postToPr(42, { ...ENV }, run, () => AT)).toHaveLength(2);
      expect(findAll(calls, "PATCH")).toHaveLength(0);
      if (reason !== "already pointed") expect(stderr.join("")).toContain("could not mark claude comment 111 superseded");
    } finally {
      process.stderr.write = original;
    }
  });

  test("PR history raises the posted round above the session round and updates the envelope", async () => {
    const env = { ...ENV, round: 1 };
    const { run, calls } = harness({ comments: [historic("claude", 3), historic("codex", 3)] });
    const results = await postToPr(42, env, run, () => AT);
    expect(results.every((r) => r.round === 4)).toBe(true);
    expect(env.round).toBe(4);
    for (const post of findAll(calls, "POST")) {
      expect(bodyArg(post)).toContain("<!-- dual-review:round=4 -->");
      expect(bodyArg(post)).toContain("— round 4 ");
    }
  });

  test("never lowers a higher session round", async () => {
    const env = { ...ENV, round: 8 };
    const { run } = harness({ comments: [historic("claude", 3), historic("codex", 3)] });
    const results = await postToPr(42, env, run, () => AT);
    expect(results.every((r) => r.round === 8)).toBe(true);
    expect(env.round).toBe(8);
  });

  test("counts an unnumbered legacy Claude+Codex pair as one historic round", async () => {
    const { run } = harness({ comments: [legacyHistoric("claude", 7), legacyHistoric("codex", 7)] });
    const results = await postToPr(42, { ...ENV, round: 1 }, run, () => AT);
    expect(results.every((r) => r.round === 8)).toBe(true);
  });

  test("an unnumbered legacy comment without a numbered header counts as round 1", async () => {
    const comment = legacyHistoric("claude", 1, "legacy-no-round");
    comment.body = "<!-- dual-review:claude -->\n\nlegacy body without a round header";
    const { run } = harness({ comments: [comment] });
    const results = await postToPr(42, { ...ENV, round: 1 }, run, () => AT);
    expect(results.every((result) => result.round === 2)).toBe(true);
  });

  test.each(["7.5", "7days", "-1", "seven", ""])("an invalid legacy round token '%s' stops all writes", async (token) => {
    const comment = legacyHistoric("codex", 7);
    comment.body = comment.body.replace("round 7", `round ${token}`);
    const { run, calls } = harness({ comments: [comment], legacyIds: ["old"] });
    await expect(postToPr(42, { ...ENV }, run)).rejects.toThrow("unreadable owned historic comment");
    expect(calls.filter((call) => call.includes("-X"))).toHaveLength(0);
  });

  test("a legacy header naming the other reviewer leaves the comment at round one", async () => {
    const comment = legacyHistoric("claude", 7);
    comment.body = comment.body.replace("Dual-review (claude)", "Dual-review (codex)");
    const { run } = harness({ comments: [comment] });
    const posted = await postToPr(42, { ...ENV }, run);
    expect(posted.map((leg) => leg.round)).toEqual([2, 2]);
  });

  test("a quoted header in legacy findings cannot set the next round", async () => {
    const comment = legacyHistoric("codex", 7);
    comment.body = "<!-- dual-review:codex -->\n\n## Prior verdict\n\nQuoted report follows\n" + comment.body.split("\n")[2];
    const { run } = harness({ comments: [comment] });
    const results = await postToPr(42, { ...ENV }, run, () => AT);
    expect(results.map((result) => result.round)).toEqual([2, 2]);
  });

  test("a legacy header retains its fixed position relative to an existing pointer", async () => {
    const comment = legacyHistoric("claude", 4);
    comment.body = comment.body.replace("\n", "\n> Superseded by round 5: previous\n");
    const { run } = harness({ comments: [comment] });
    const results = await postToPr(42, { ...ENV }, run, () => AT);
    expect(results.map((result) => result.round)).toEqual([5, 5]);
  });

  test("forced gh colour preserves the round and the older comment's pointer", async () => {
    const comment = historic("claude", 4, "111");
    const fake = harness({ comments: [comment] });
    const run: Run = async (cmd) => {
      const result = await fake.run(cmd);
      if (cmd.includes("-X") || cmd[1] !== "api") return result;
      // gh prints jq string results raw, but can colour ordinary JSON even
      // over a pipe. Exercise that distinction in a child with forced colour.
      const fakeGh = `
        for arg do
          if [ "$arg" = "--jq" ]; then cat; exit; fi
        done
        if [ "$CLICOLOR_FORCE" = 1 ]; then printf '\\033[32m'; fi
        cat
        if [ "$CLICOLOR_FORCE" = 1 ]; then printf '\\033[0m'; fi
      `;
      const child = Bun.spawnSync(["/bin/sh", "-c", fakeGh, ...cmd], {
        env: { ...process.env, CLICOLOR_FORCE: "1" },
        stdin: Buffer.from(result.stdout),
      });
      return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
    };
    const posted = await postToPr(42, { ...ENV }, run);
    expect(posted.map((leg) => leg.round)).toEqual([5, 5]);
    const patches = findAll(fake.calls, "PATCH");
    expect(patches).toHaveLength(1);
    expect(bodyArg(patches[0]!)).toContain("> Superseded by round 5: https://github.test/comments/new-claude");
  });

  test("reads and supersedes a CRLF historic comment without changing its other bytes", async () => {
    const comment = historic("claude", 1, "crlf");
    comment.body = comment.body.replaceAll("\n", "\r\n");
    const { run, calls } = harness({ comments: [comment] });
    await postToPr(42, { ...ENV }, run, () => AT);
    const patch = findAll(calls, "PATCH").find((call) => call.join(" ").includes("comments/crlf"))!;
    const expected = comment.body.replace(
      "<!-- dual-review:claude -->\r\n",
      "<!-- dual-review:claude -->\r\n> Superseded by round 2: https://github.test/comments/new-claude\r\n",
    );
    expect(bodyArg(patch)).toBe(`body=${expected}`);
  });

  test("scopes the single history lookup to our own comments, without --slurp", async () => {
    const { run, calls } = harness();
    await postToPr(42, ENV, run);
    // Two lookups: the legacy sweep and one lossless history read.
    const lookups = findAll(calls, "--paginate");
    expect(lookups).toHaveLength(2);
    for (const lookup of lookups) {
      expect(lookup.join(" ")).toContain(".user.login");
      expect(lookup).not.toContain("--slurp");
    }
  });

  test("sweeps a legacy consolidated comment (DELETE) before posting the per-agent comments", async () => {
    const { run, calls } = harness({ legacyIds: ["777"] });
    await postToPr(42, ENV, run);
    const deletes = findAll(calls, "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.join(" ")).toContain("repos/jvrck/wux-review/issues/comments/777");
    // and still posts exactly the two per-agent comments
    expect(findAll(calls, "POST")).toHaveLength(2);
  });

  test("deletes nothing when there is no legacy comment", async () => {
    const { run, calls } = harness();
    await postToPr(42, ENV, run);
    expect(findAll(calls, "DELETE")).toHaveLength(0);
  });

  test("errors cleanly when the repo cannot be resolved", async () => {
    const run: Run = async (cmd) => (cmd.join(" ").includes("gh repo view") ? ok("\n") : ok(""));
    await expect(postToPr(42, ENV, run)).rejects.toThrow("could not resolve the repository");
  });

  test("returns each new leg's URL + round, requests .html_url, and stamps the header", async () => {
    const { run, calls } = harness();
    const env: VerdictEnvelope = { ...ENV, round: 3 };
    const results = await postToPr(42, env, run, () => AT);

    expect(results).toEqual([
      { reviewer: "claude", url: "https://github.test/comments/new-claude", round: 3 },
      { reviewer: "codex", url: "https://github.test/comments/new-codex", round: 3 },
    ]);
    // Each write asks gh for the resulting comment's html_url.
    for (const write of calls.filter((c) => c.includes("POST"))) {
      expect(write).toContain("--jq");
      expect(write).toContain(".html_url");
    }
    // The visible header carries round + updated-at + THAT leg's verdict.
    const bodies = calls.filter((c) => c.includes("POST")).map(bodyArg);
    const claudeBody = bodies.find((b) => b.includes("dual-review:claude"))!;
    expect(claudeBody).toContain("**Dual-review (claude) — round 3 · updated 2026-07-24T12:00:00Z · verdict: clean**");
    const codexBody = bodies.find((b) => b.includes("dual-review:codex"))!;
    expect(codexBody).toContain("**Dual-review (codex) — round 3 · updated 2026-07-24T12:00:00Z · verdict: must-fix**");
  });

  test("unreadable owned history fails before writes and identifies the comment", async () => {
    const malformed: HistoricComment[] = [
      {
        id: "bad-round",
        url: "https://github.test/comments/bad-round",
        body: "<!-- dual-review:claude -->\n<!-- dual-review:round=not-a-number -->\n\n**Dual-review (claude) — round 7**",
      },
      {
        id: "bad-round-under-pointer",
        url: "https://github.test/comments/bad-round-under-pointer",
        body: "<!-- dual-review:claude -->\n> Superseded by round 3: next\n<!-- dual-review:round=broken -->",
      },
      {
        id: "unknown-marker",
        url: "https://github.test/comments/unknown-marker",
        body: "<!-- dual-review:other -->\n<!-- dual-review:round=3 -->\n\nbody",
      },
      {
        id: "out-of-range",
        url: "https://github.test/comments/out-of-range",
        body: "<!-- dual-review:codex -->\n<!-- dual-review:round=0 -->\n\nbody",
      },
      {
        id: "garbage-body",
        url: "https://github.test/comments/garbage-body",
        body: "garbage",
      },
    ];
    for (const comment of malformed) {
      const { run, calls } = harness({ comments: [comment] });
      let message = "";
      try {
        await postToPr(42, { ...ENV }, run, () => AT);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(comment.id);
      expect(message).toContain(comment.url);
      expect(findAll(calls, "POST")).toHaveLength(0);
      expect(findAll(calls, "PATCH")).toHaveLength(0);
    }
  });

  test("validates unreadable history before deleting a legacy consolidated comment", async () => {
    const comment = historic("claude", 1, "bad-before-delete");
    comment.body = comment.body.replace("round=1", "round=bad");
    const { run, calls } = harness({ comments: [comment], legacyIds: ["legacy-777"] });
    await expect(postToPr(42, { ...ENV }, run, () => AT)).rejects.toThrow("bad-before-delete");
    expect(findAll(calls, "DELETE")).toHaveLength(0);
    expect(findAll(calls, "POST")).toHaveLength(0);
    expect(findAll(calls, "PATCH")).toHaveLength(0);
  });

  test("finding text that looks superseded does not suppress the fixed-position pointer", async () => {
    const spoofed = historic("claude", 1, "spoofed");
    spoofed.body += "\n\n> Superseded by round 999: reviewer-controlled";
    const { run, calls } = harness({ comments: [spoofed] });
    await postToPr(42, { ...ENV }, run, () => AT);
    const patch = findAll(calls, "PATCH").find((call) => call.join(" ").includes("comments/spoofed"));
    expect(patch).toBeDefined();
    expect(bodyArg(patch!)).toContain("\n> Superseded by round 2: https://github.test/comments/new-claude\n");
  });

  test("a real pointer directly after the reviewer marker is never added twice", async () => {
    const pointed = historic("claude", 1, "pointed");
    pointed.body = pointed.body.replace(
      "\n<!-- dual-review:round=1 -->",
      "\n> Superseded by round 2: https://github.test/comments/new-claude\n<!-- dual-review:round=1 -->",
    );
    const { run, calls } = harness({ comments: [pointed] });
    await postToPr(42, { ...ENV, round: 2 }, run, () => AT);
    expect(findAll(calls, "PATCH").some((call) => call.join(" ").includes("comments/pointed"))).toBe(false);
  });

  test("a round key inside finding text cannot change or invalidate the historic round", async () => {
    const comment = historic("claude", 1, "injected-key");
    comment.body += "\n\nreviewer text\n<!-- dual-review:round=5 -->\nmore text";
    const { run, calls } = harness({ comments: [comment] });
    const results = await postToPr(42, { ...ENV }, run, () => AT);
    expect(results.every((result) => result.round === 2)).toBe(true);
    expect(findAll(calls, "PATCH").some((call) => call.join(" ").includes("comments/injected-key"))).toBe(true);
  });

  test("a half-post reports the exact success and failure and only advances that reviewer's pointer", async () => {
    const stderr: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const { run, calls } = harness({
        comments: [historic("claude", 1, "c1"), historic("codex", 1, "x1")],
        failPost: "codex",
      });
      const results = await postToPr(42, { ...ENV, round: 1 }, run, () => AT);
      expect(results).toEqual([{
        reviewer: "claude",
        url: "https://github.test/comments/new-claude",
        round: 2,
        failures: [{ reviewer: "codex", error: expect.stringContaining("codex: nested failure") }],
      }]);
      expect(findAll(calls, "PATCH").some((p) => p.join(" ").includes("comments/c1"))).toBe(true);
      expect(findAll(calls, "PATCH").some((p) => p.join(" ").includes("comments/x1"))).toBe(false);
      expect(stderr).toEqual([]);
    } finally {
      process.stderr.write = original;
    }
  });

  test("both reviewer POST failures throw instead of reporting a partial result", async () => {
    const { run, calls } = harness({ failPost: "both" });
    let message = "";
    try {
      await postToPr(42, { ...ENV }, run, () => AT);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("claude: nested failure");
    expect(message).toContain("codex: nested failure");
    expect(findAll(calls, "POST")).toHaveLength(2);
    expect(findAll(calls, "PATCH")).toHaveLength(0);
  });

  test("an empty POST URL is a failed leg and never receives a superseded pointer", async () => {
    const stderr: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const { run, calls } = harness({
        comments: [historic("claude", 1, "c-empty"), historic("codex", 1, "x-ok")],
        emptyPostUrl: "claude",
      });
      const results = await postToPr(42, { ...ENV }, run, () => AT);
      expect(results.map((result) => result.reviewer)).toEqual(["codex"]);
      expect(findAll(calls, "PATCH").some((call) => call.join(" ").includes("comments/c-empty"))).toBe(false);
      expect(findAll(calls, "PATCH").some((call) => call.join(" ").includes("comments/x-ok"))).toBe(true);
      expect(results[0]?.failures).toEqual([{ reviewer: "claude", error: expect.stringContaining("empty .html_url") }]);
      expect(stderr).toEqual([]);
    } finally {
      process.stderr.write = original;
    }
  });

  test("two empty POST URLs take the total-failure path", async () => {
    const { run, calls } = harness({ emptyPostUrl: "both" });
    await expect(postToPr(42, { ...ENV }, run, () => AT)).rejects.toThrow("all reviewer comments failed");
    expect(findAll(calls, "PATCH")).toHaveLength(0);
  });

  test("fails before posting when the next PR round would overflow", async () => {
    const comment = historic("claude", Number.MAX_SAFE_INTEGER, "max-round");
    const { run, calls } = harness({ comments: [comment] });
    await expect(postToPr(42, { ...ENV }, run, () => AT)).rejects.toThrow("safe integer");
    expect(findAll(calls, "POST")).toHaveLength(0);
    expect(findAll(calls, "PATCH")).toHaveLength(0);
  });

  test("the retry after a half-post uses the next round and points every unsuperseded older comment", async () => {
    const comments = [
      { ...historic("claude", 1, "c1"), body: historic("claude", 1, "c1").body.replace("\n<!-- dual-review:round=1 -->", "\n> Superseded by round 2: https://github.test/comments/new-claude\n<!-- dual-review:round=1 -->") },
      historic("claude", 2, "c2"),
      historic("codex", 1, "x1"),
    ];
    const { run, calls } = harness({ comments });
    const results = await postToPr(42, { ...ENV, round: 1 }, run, () => AT);
    expect(results.every((r) => r.round === 3)).toBe(true);
    const patchedIds = findAll(calls, "PATCH").map((p) => p.find((a) => a.includes("/issues/comments/"))!.split("/").at(-1));
    expect(patchedIds).toEqual(expect.arrayContaining(["c2", "x1"]));
    expect(patchedIds).not.toContain("c1");
  });

  test("a superseded-pointer PATCH failure warns but does not undo either successful post", async () => {
    const stderr: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const { run } = harness({ comments: [historic("claude", 1, "c1")], failPatchIds: ["c1"] });
      const results = await postToPr(42, { ...ENV }, run, () => AT);
      expect(results).toHaveLength(2);
      expect(stderr.join("")).toContain("could not mark claude comment c1 superseded");
    } finally {
      process.stderr.write = original;
    }
  });
});

describe("renderAgentComment", () => {
  test("renders only the reviewer's own findings and its own verdict", () => {
    const claude = renderAgentComment(ENV, "claude", AT);
    expect(claude).toContain("wux-review · claude: 🟢 approve");
    expect(claude).toContain("### Nice-fix (1)");
    expect(claude).toContain("rename");
    expect(claude).not.toContain("validate token"); // codex-only must-fix is absent from claude's comment
    expect(claude).not.toContain("Must-fix");
    expect(claude).toContain("session `abc123`");

    const codex = renderAgentComment(ENV, "codex", AT);
    expect(codex).toContain("wux-review · codex: 🔴 block");
    expect(codex).toContain("### Must-fix (1)");
    expect(codex).toContain("**[security]** `x.ts:42` — validate token _(raised by codex)_");
    expect(codex).toContain("### Nice-fix (1)"); // the shared finding appears for codex too
  });

  test("a reviewer with no findings says so", () => {
    const env: VerdictEnvelope = { ...ENV, must_fix: [], nice_fix: [], nits: [] };
    const claude = renderAgentComment(env, "claude", AT);
    expect(claude).toContain("🟢 approve");
    expect(claude).toContain("No findings.");
  });

  test("renders a file-less finding as general in the reviewer comment", () => {
    const env: VerdictEnvelope = {
      ...ENV,
      must_fix: [],
      nice_fix: [],
      nits: [{ lens: "testing", file: "", line: 7, finding: "add coverage", raised_by: ["claude"] }],
      reviewers: { claude: "approve", codex: "approve" },
    };
    expect(renderAgentComment(env, "claude", AT)).toContain("**[testing]** `(general)` — add coverage");
  });

  test("the header line carries round, updated timestamp, and THIS leg's verdict (#100)", () => {
    const env: VerdictEnvelope = { ...ENV, round: 4 }; // claude approves, codex blocks
    expect(renderAgentComment(env, "claude", AT)).toContain(
      "**Dual-review (claude) — round 4 · updated 2026-07-24T12:00:00Z · verdict: clean**",
    );
    expect(renderAgentComment(env, "codex", AT)).toContain(
      "**Dual-review (codex) — round 4 · updated 2026-07-24T12:00:00Z · verdict: must-fix**",
    );
  });

  test("round defaults to 1 when the envelope carries no round (one-shot --post-to-pr)", () => {
    expect(renderAgentComment(ENV, "claude", AT)).toContain("round 1 · updated 2026-07-24T12:00:00Z");
  });

  test("shows a must-fix finding's repro inline in the raising leg's comment (#101)", () => {
    const env: VerdictEnvelope = {
      ...ENV,
      must_fix: [{ lens: "security", file: "x.ts", line: 42, finding: "sql injection", raised_by: ["codex"], perReviewer: { codex: "must-fix" }, repro: { codex: "node -e 'inject()'" } }],
      reviewers: { claude: "approve", codex: "block" },
    };
    const codex = renderAgentComment(env, "codex", AT);
    expect(codex).toContain("repro: `node -e 'inject()'`");
    // claude did not raise it and has no repro for it → its comment shows no repro line
    expect(renderAgentComment(env, "claude", AT)).not.toContain("repro:");
  });

  test("wraps a repro containing backticks in a widened code fence (backtick-safe) (#101)", () => {
    const env: VerdictEnvelope = {
      ...ENV,
      must_fix: [{ lens: "security", file: "x.ts", line: 1, finding: "cmd injection", raised_by: ["codex"], perReviewer: { codex: "must-fix" }, repro: { codex: "sh -c '`whoami`'" } }],
      reviewers: { claude: "approve", codex: "block" },
    };
    const codex = renderAgentComment(env, "codex", AT);
    // A plain single-backtick span would break on the embedded `; the fence widens
    // to `` and the full command is preserved intact.
    expect(codex).toContain("repro: ``sh -c '`whoami`'``");
  });

  test("tags a demoted finding `persistent-unproven` in the raising leg's comment (#101 AC4)", () => {
    const env: VerdictEnvelope = {
      verdict: "approve",
      must_fix: [],
      nice_fix: [
        {
          lens: "security",
          file: "x.ts",
          line: 42,
          finding: "regex $ matches before a trailing newline",
          raised_by: ["codex"],
          perReviewer: { codex: "nice-fix" },
          persistentUnproven: { codex: true },
        },
      ],
      nits: [],
      reviewers: { claude: "approve", codex: "approve" },
      session: "s101",
    };
    const codex = renderAgentComment(env, "codex", AT);
    expect(codex).toContain("regex $ matches before a trailing newline");
    expect(codex).toContain("`persistent-unproven`"); // demoted, still visible, flagged
    // claude did not raise it → it is absent from claude's comment (never tagged there)
    expect(renderAgentComment(env, "claude", AT)).not.toContain("persistent-unproven");
  });

  test("buckets each agent's comment by THAT agent's own severity, not the consolidated max", () => {
    // The SAME finding: claude rates it nice-fix, codex rates it must-fix.
    const shared = { lens: "security", file: "x.ts", line: 7, finding: "Validate the token" };
    const env = consolidate(
      { reviewer: "claude", verdict: "approve", findings: [{ ...shared, severity: "nice-fix" }] },
      { reviewer: "codex", verdict: "block", findings: [{ ...shared, severity: "must-fix" }] },
      "sess-mix",
    );

    const claude = renderAgentComment(env, "claude", AT);
    expect(claude).toContain("wux-review · claude: 🟢 approve");
    expect(claude).toContain("### Nice-fix (1)"); // claude sees its OWN nice-fix…
    expect(claude).not.toContain("Must-fix"); // …never the escalated max
    // cross-agreement stays visible in claude's comment
    expect(claude).toContain("**[security]** `x.ts:7` — Validate the token _(raised by claude, codex)_");

    const codex = renderAgentComment(env, "codex", AT);
    expect(codex).toContain("wux-review · codex: 🔴 block");
    expect(codex).toContain("### Must-fix (1)"); // codex sees its OWN must-fix
    expect(codex).not.toContain("Nice-fix");
    expect(codex).toContain("**[security]** `x.ts:7` — Validate the token _(raised by claude, codex)_");
  });

  test("a single-reviewer finding renders under that reviewer's severity, unchanged", () => {
    const env = consolidate(
      { reviewer: "claude", verdict: "block", findings: [{ lens: "bug", file: "a.ts", line: 1, severity: "must-fix", finding: "npe" }] },
      { reviewer: "codex", verdict: "approve", findings: [] },
      "s",
    );
    const claude = renderAgentComment(env, "claude", AT);
    expect(claude).toContain("### Must-fix (1)");
    expect(claude).toContain("**[bug]** `a.ts:1` — npe _(raised by claude)_");
    const codex = renderAgentComment(env, "codex", AT);
    expect(codex).toContain("No findings.");
  });
});
