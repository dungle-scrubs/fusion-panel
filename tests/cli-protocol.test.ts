/**
 * Acceptance: the bundled CLI, driven as real subprocesses with no hcn
 * anywhere, runs every method through the caller-managed lifecycle
 * (start -> submit per job -> status across invocations -> decision) and
 * rejects the protocol's negative cases (ADR-0003).
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const REPO = process.cwd();
const CLI = join(REPO, "dist", "cli.js");

let root = "";

beforeAll(() => {
  buildSync({
    entryPoints: [join(REPO, "src", "cli.ts")],
    outfile: CLI,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  chmodSync(CLI, 0o755);
}, 60000);

beforeEach(() => {
  // realpath so the test's path matches process.cwd() inside the CLI
  // (macOS resolves /var/folders to /private/var/folders).
  root = realpathSync(mkdtempSync(join(tmpdir(), "fusion-cli-")));
});

interface JsonBody {
  ok: boolean;
  run: string;
  status?: string;
  runId?: string;
  runDir?: string;
  jobs?: { jobId: string; workerId: string; stage: string; prompt: string }[];
  decision?: Record<string, unknown>;
  limitations?: Record<string, string>;
  errors?: { code: string; detail: string }[];
}

function fusionJson(args: string[], input?: string): { code: number | null; body: JsonBody } {
  const proc = spawnSync(process.execPath, [CLI, ...args, "--json"], {
    cwd: root,
    encoding: "utf8",
    input,
    env: { ...process.env, PATH: join(root, "no-executables") },
  });
  const lines = proc.stdout
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  const body = JSON.parse(lines[0] as string) as JsonBody;
  if (body.status === "done" && body.runDir && body.decision) {
    const registration = JSON.parse(readFileSync(join(body.runDir, "run.json"), "utf8")) as {
      pattern: string;
    };
    const docPath = join(REPO, "docs", "methods", `${registration.pattern}.md`);
    const section =
      readFileSync(docPath, "utf8")
        .split("## What the decision record carries")[1]
        ?.split("\n## ")[0] ?? "";
    const fields = [...section.matchAll(/`([A-Za-z][A-Za-z0-9]*)`/g)];
    expect(
      fields.length,
      `${docPath}: document the decision record fields (ADR-0001)`,
    ).toBeGreaterThan(0);
    for (const match of fields) {
      expect(
        body.decision,
        `${docPath}: replace ${match[1]} with the actual decision field (ADR-0001)`,
      ).toHaveProperty(match[1] as string);
    }
  }
  return { body, code: proc.status };
}

function fusionText(args: string[], input?: string): { code: number | null; out: string } {
  const proc = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    input,
    env: { ...process.env, PATH: join(root, "no-executables") },
  });
  return { code: proc.status, out: proc.stdout };
}

const identity = { harness: "codex", model: "gpt-test", sessionId: "sess-42" };

function ok(claims: readonly unknown[], who = identity): string {
  return JSON.stringify({ claims, identity: who });
}

function fail(class_: string, detail?: string): string {
  return JSON.stringify({
    failure: detail === undefined ? { class: class_ } : { class: class_, detail },
  });
}

function submit(
  runId: string,
  jobId: string,
  payload: string,
  useFile = false,
): { code: number | null; body: JsonBody } {
  if (!useFile) {
    return fusionJson(["submit", "--run", runId, "--job", jobId], payload);
  }
  const file = join(root, `${jobId.replace(/:/g, "-")}.json`);
  writeFileSync(file, payload);
  return fusionJson(["submit", "--run", runId, "--job", jobId, file]);
}

function answerClaim(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claim: text,
    claim_id: "C1",
    confidence: 0.8,
    falsifier: "a falsifiable check",
    kind: "answer",
    status: "documented",
    ...extra,
  };
}

function startRun(command: string, args: string[]): JsonBody {
  const { body, code } = fusionJson([command, ...args]);
  expect(code).toBe(0);
  expect(body.ok).toBe(true);
  expect(body.status).toBe("pending");
  expect(body.runId).toMatch(/^r[0-9a-f]{8}$/);
  expect(body.runDir).toBe(join(root, ".fusion", "runs", body.runId as string));
  expect(body.limitations).toMatchObject({
    isolation: expect.stringContaining("caller-enforced"),
    identity: expect.stringContaining("caller-reported"),
  });
  return body;
}

function jobIds(body: JsonBody): string[] {
  return (body.jobs ?? []).map((job) => job.jobId);
}

// ---------------------------------------------------------------------------
// Happy-path lifecycles, one per method
// ---------------------------------------------------------------------------

describe("jury lifecycle", () => {
  it("starts pending, accepts submissions across invocations, decides by plurality", () => {
    const start = startRun("jury", [
      "--task",
      "ship or hold?",
      "--workers",
      "2",
      "--timeout",
      "45",
    ]);
    expect(jobIds(start)).toEqual(["generate:w1", "generate:w2"]);
    const w1 = start.jobs?.[0];
    expect(w1?.prompt).toContain("ship or hold?");
    expect(w1?.prompt).toContain("sealed juror");
    expect(w1?.stage).toBe("generate");
    expect(w1?.workerId).toBe("w1");
    expect(JSON.stringify(start.jobs?.[0])).toContain("timeoutSec");

    const runId = start.runId as string;
    const first = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(first.code).toBe(0);
    expect(first.body.status).toBe("pending");
    expect(jobIds(first.body)).toEqual(["generate:w2"]);

    const mid = fusionJson(["status", "--run", runId]);
    expect(mid.body.status).toBe("pending");
    expect(jobIds(mid.body)).toEqual(["generate:w2"]);

    const last = submit(runId, "generate:w2", ok([answerClaim("Ship It")]));
    expect(last.body.status).toBe("done");
    expect(last.body.decision).toMatchObject({
      cause: "clean",
      decision: "ship it",
      independence: { acceptedAnswers: 2, groups: 1 },
      pattern: "jury",
    });
    expect(last.body.decision?.["provenanceLimits"]).toMatchObject({
      isolation: expect.stringContaining("caller-enforced"),
    });

    const final = fusionJson(["status", "--run", runId]);
    expect(final.body.status).toBe("done");
    expect(final.body.decision).toMatchObject({ decision: "ship it" });

    const events = readFileSync(join(root, ".fusion", "runs", runId, "events.ndjson"), "utf8");
    expect(events).toContain('"source":"caller-reported"');
    expect(events).toContain('"harness":"codex"');
  });

  it("breaks ties by definition order regardless of submission order", () => {
    const start = startRun("jury", ["--task", "pick one", "--workers", "2"]);
    const runId = start.runId as string;
    submit(runId, "generate:w2", ok([answerClaim("hold it")]));
    const last = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(last.body.decision).toMatchObject({ decision: "ship it" });
    expect(last.body.decision?.["independence"]).toMatchObject({ groups: 2 });
  });

  it("runs the blind merge wave when --merge is set, with record-id dependencies", () => {
    const start = startRun("jury", ["--task", "ship wording", "--workers", "2", "--merge"]);
    const runId = start.runId as string;
    submit(runId, "generate:w1", ok([answerClaim("ship the release")]));
    const mergeHandoff = submit(runId, "generate:w2", ok([answerClaim("Release it now")]));
    expect(jobIds(mergeHandoff.body)).toEqual(["verify:w-merge"]);

    const mergePrompt = mergeHandoff.body.jobs?.[0]?.prompt ?? "";
    expect(mergePrompt).toContain("merge judge");
    expect(mergePrompt).not.toContain("codex");
    const listed = [...mergePrompt.matchAll(/^(w[a-z0-9-]+:C[0-9]+) - (.+)$/gm)].map(
      (match) => match[1],
    );
    expect(listed).toEqual(["w1:C1", "w2:C1"]);

    const done = submit(
      runId,
      "verify:w-merge",
      ok([
        {
          claim: "Ship the release",
          claim_id: "C1",
          confidence: 0.9,
          dependencies: listed,
          falsifier: "scope differs",
          kind: "answer",
          status: "inferred",
        },
      ]),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({
      decision: "Ship the release",
      mergeClusters: [
        { label: "Ship the release", members: ["ship the release", "release it now"] },
      ],
    });
  });
});

describe("red-blue lifecycle", () => {
  it("runs claimant, opponent, umpire, judge waves with anonymized prompts", () => {
    const start = startRun("red-blue", ["--task", "is the tree clean?", "--burden", "two sources"]);
    expect(jobIds(start)).toEqual(["generate:w-red"]);
    const runId = start.runId as string;

    const opponentWave = submit(
      runId,
      "generate:w-red",
      ok([
        {
          claim: "the working tree is clean",
          claim_id: "C1",
          confidence: 0.9,
          falsifier: "git status shows changes",
          kind: "finding",
          status: "observed",
        },
      ]),
    );
    expect(jobIds(opponentWave.body)).toEqual(["challenge:w-blue"]);
    const opponentPrompt = opponentWave.body.jobs?.[0]?.prompt ?? "";
    expect(opponentPrompt).toContain('"claim_id":"w-red:C1"');
    expect(opponentPrompt).not.toContain('"provenance"');
    expect(opponentPrompt).not.toContain("codex");

    const verifyWave = submit(
      runId,
      "challenge:w-blue",
      ok([
        {
          claim: "the claim assumes a clean checkout",
          claim_id: "C1",
          confidence: 0.7,
          dependencies: ["w-red:C1"],
          falsifier: "the repo is a scratch clone",
          kind: "objection",
          status: "documented",
        },
      ]),
    );
    expect(jobIds(verifyWave.body)).toEqual(["verify:w-umpire", "verify:w-judge"]);

    submit(
      runId,
      "verify:w-umpire",
      ok([
        {
          claim: "git status is empty in this clone",
          claim_id: "C1",
          confidence: 0.9,
          dependencies: ["w-blue:C1"],
          falsifier: "dirty files appear",
          kind: "evidence",
          requested_action: "revise",
          status: "observed",
        },
      ]),
    );
    const done = submit(
      runId,
      "verify:w-judge",
      ok([answerClaim("the record meets the burden", { requested_action: "accept" })]),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({
      decision: "the record meets the burden",
      judgeVerdict: "accept",
      pattern: "red-blue",
      survivingClaims: ["w-red:C1"],
    });
  });
});

describe("ach lifecycle", () => {
  it("fuses a hypotheses-x-evidence matrix from a single wave", () => {
    const start = startRun("ach", ["--task", "why did latency spike?", "--workers", "2"]);
    const runId = start.runId as string;
    const analyst = (hyp: string, ev: string): string =>
      ok([
        {
          claim: hyp,
          claim_id: "C1",
          confidence: 0.6,
          dependencies: ["C2"],
          falsifier: "the cache metric disagrees",
          kind: "hypothesis",
          status: "inferred",
        },
        {
          claim: ev,
          claim_id: "C2",
          confidence: 0.7,
          dependencies: ["C1"],
          falsifier: "the log line is absent",
          kind: "evidence",
          novelty: "confirms",
          status: "observed",
        },
      ]);
    submit(runId, "generate:w1", analyst("cache cold start", "cache miss ratio jumped"));
    const done = submit(
      runId,
      "generate:w2",
      analyst("deploy regression", "deploy landed at spike time"),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({
      leastDisconfirmed: "w1:C1",
      pattern: "ach",
    });
    expect(done.body.decision?.["hypotheses"]).toEqual(["w1:C1", "w2:C1"]);
  });
});

describe("delphi lifecycle", () => {
  it("runs round 2 per worker and reports convergence vs stability", () => {
    const start = startRun("delphi", ["--task", "estimate the risk", "--workers", "2"]);
    const runId = start.runId as string;
    const round1 = submit(runId, "generate:w1", ok([answerClaim("high")]));
    expect(jobIds(round1.body)).toEqual(["generate:w2"]);
    submit(runId, "generate:w2", ok([answerClaim("high")]));

    const round2Wave = fusionJson(["status", "--run", runId]);
    expect(jobIds(round2Wave.body)).toEqual(["challenge:w1-r2", "challenge:w2-r2"]);
    for (const job of round2Wave.body.jobs ?? []) {
      expect(job.prompt).not.toContain('"provenance":');
      expect(job.prompt).not.toContain(identity.model);
      expect(job.prompt).not.toContain(identity.sessionId);
    }
    const revise = (novelty: string): string =>
      ok([
        {
          claim: "high",
          claim_id: "C1",
          confidence: 0.85,
          falsifier: "the risk register disagrees",
          kind: "answer",
          novelty,
          status: "documented",
        },
      ]);
    submit(runId, "challenge:w2-r2", revise("new"));
    const done = submit(runId, "challenge:w1-r2", revise("confirms"));
    expect(done.body.status).toBe("done");
    const delphi = done.body.decision?.["delphi"] as Record<string, unknown>;
    expect(delphi).toMatchObject({
      round1: { answers: 2, groups: 1 },
      round2: { answers: 2, groups: 1 },
      stabilityRate: 1,
    });
    expect(done.body.decision).toMatchObject({ decision: "high", pattern: "delphi" });
  });
});

describe("shortlist lifecycle", () => {
  it("proposers generate, blind judges score, majority accepts advance", () => {
    const start = startRun("shortlist", [
      "--task",
      "how to name the cli",
      "--rubric",
      "short and pronounceable",
      "--generators",
      "2",
      "--judges",
      "2",
    ]);
    const runId = start.runId as string;
    submit(runId, "generate:w-prop-1", ok([answerClaim("option A")]));
    const judgeWave = submit(runId, "generate:w-prop-2", ok([answerClaim("option B")]));
    expect(jobIds(judgeWave.body)).toEqual(["challenge:w-judge-1", "challenge:w-judge-2"]);
    const judgePrompt = judgeWave.body.jobs?.[0]?.prompt ?? "";
    expect(judgePrompt).toContain('"claim_id":"w-prop-1:C1"');
    expect(judgePrompt).toContain("blind judge");
    expect(judgePrompt).not.toContain('"provenance":');
    expect(judgePrompt).not.toContain(identity.model);
    expect(judgePrompt).not.toContain(identity.sessionId);

    const verdicts = (option: string): string =>
      ok([
        {
          claim: "meets the rubric",
          claim_id: "C1",
          confidence: 0.8,
          dependencies: [`w-prop-1:C${option}`],
          falsifier: "a shorter name exists",
          kind: "answer",
          requested_action: "accept",
          status: "documented",
        },
        {
          claim: "meets the rubric",
          claim_id: "C2",
          confidence: 0.8,
          dependencies: [`w-prop-2:C${option}`],
          falsifier: "a shorter name exists",
          kind: "answer",
          requested_action: "accept",
          status: "documented",
        },
      ]);
    submit(runId, "challenge:w-judge-1", verdicts("1"));
    const done = submit(runId, "challenge:w-judge-2", verdicts("1"));
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({ decision: "option a", pattern: "shortlist" });
    const shortlist = done.body.decision?.["shortlist"] as { canonical: string }[];
    expect(shortlist.map((entry) => entry.canonical)).toEqual(["option a", "option b"]);
  });
});

describe("gonogo lifecycle", () => {
  it("applies the mechanical veto: one NO-GO blocks", () => {
    const start = startRun("gonogo", ["--task", "release 1.2.3", "--reviewers", "3"]);
    const runId = start.runId as string;
    const position = (action: string, claim: string): string =>
      ok([
        {
          claim,
          claim_id: "C1",
          confidence: 0.8,
          falsifier: "the flaky test is fixed",
          kind: "answer",
          requested_action: action,
          status: "observed",
        },
      ]);
    submit(runId, "generate:w-gate-1", position("accept", "green build"));
    submit(runId, "generate:w-gate-2", position("test", "rerun the flaky suite"));
    const done = submit(
      runId,
      "generate:w-gate-3",
      position("escalate", "auth regression unfixed"),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({
      decision: "NO-GO",
      pattern: "gonogo",
      reviewers: 3,
    });
    expect(done.body.decision?.["blockingConcerns"]).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Protocol surface details
// ---------------------------------------------------------------------------

describe("handoff surface", () => {
  it("human output exposes full job briefs, hints default to caller", () => {
    const { code, out } = fusionText(["jury", "--task", "human readable?", "--workers", "2"]);
    expect(code).toBe(0);
    expect(out).toContain("status   pending");
    expect(out).toContain("generate:w1");
    expect(out).toContain("TASK: human readable?");
    expect(out).toContain("caller-enforced");
    expect(out).toContain('"harness":"caller"');
  });

  it("roster hints ride along as caller-overridable hints", () => {
    const start = startRun("jury", [
      "--task",
      "hints",
      "--workers",
      "2",
      "--roster",
      "pi,codex:m1",
    ]);
    const jobs = start.jobs ?? [];
    expect(jobs[0]).toMatchObject({ harness: "pi" });
    expect(jobs[1]).toMatchObject({ harness: "codex", model: "m1" });
  });

  it("submit accepts a file argument and stdin identically", () => {
    const start = startRun("gonogo", ["--task", "gate", "--reviewers", "2"]);
    const runId = start.runId as string;
    const viaFile = submit(
      runId,
      "generate:w-gate-1",
      ok([answerClaim("fine", { requested_action: "accept" })]),
      true,
    );
    expect(viaFile.body.ok).toBe(true);
    const viaStdin = submit(
      runId,
      "generate:w-gate-2",
      ok([answerClaim("fine", { requested_action: "accept" })]),
    );
    expect(viaStdin.body.status).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Negative cases
// ---------------------------------------------------------------------------

describe("negative cases", () => {
  function freshJury(): string {
    return startRun("jury", ["--task", "negativity", "--workers", "2"]).runId as string;
  }

  it("malformed JSON is E104 and leaves the job pending", () => {
    const runId = freshJury();
    const bad = fusionJson(["submit", "--run", runId, "--job", "generate:w1"], "{oops");
    expect(bad.code).toBe(1);
    expect(bad.body.errors?.[0]).toMatchObject({ code: "E104" });
    const status = fusionJson(["status", "--run", runId]);
    expect(jobIds(status.body)).toEqual(["generate:w1", "generate:w2"]);
  });

  it("a failure submission carrying identity is E104 and the job stays pending", () => {
    const runId = freshJury();
    const out = fusionJson(
      ["submit", "--run", runId, "--job", "generate:w1"],
      JSON.stringify({ failure: { class: "timeout" }, identity }),
    );
    expect(out.code).toBe(1);
    expect(out.body.errors?.[0]).toMatchObject({ code: "E104" });
    expect(out.body.errors?.[0]?.detail).toContain("identity");
    const status = fusionJson(["status", "--run", runId]);
    expect(jobIds(status.body)).toEqual(["generate:w1", "generate:w2"]);
  });

  it("same-wave peer references are rejected even after the peer submitted first", () => {
    const runId = freshJury();
    const first = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(first.body.ok).toBe(true);
    const peer = submit(
      runId,
      "generate:w2",
      ok([answerClaim("hold it", { dependencies: ["w1:C1"] })]),
    );
    expect(peer.code).toBe(2);
    expect(peer.body.errors?.[0]).toMatchObject({ code: "E201" });
    expect(peer.body.errors?.[0]?.detail).toContain("same-wave peer");
    // state unchanged: w2 is still pending
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(["generate:w2"]);
    const corrected = submit(runId, "generate:w2", ok([answerClaim("hold it")]));
    expect(corrected.body.ok).toBe(true);
    expect(corrected.body.status).toBe("done");
  });

  it("unknown fields are E104 and an empty juror answer is E201", () => {
    const runId = freshJury();
    const extra = fusionJson(
      ["submit", "--run", runId, "--job", "generate:w1"],
      `${ok([answerClaim("x")]).slice(0, -1)},"retry":true}`,
    );
    expect(extra.body.errors?.[0]?.code).toBe("E104");
    const empty = fusionJson(["submit", "--run", runId, "--job", "generate:w1"], ok([]));
    expect(empty.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toContain("generate:w1");
  });

  it("schema-invalid claims are E201; a corrected resubmission of the same job lands", () => {
    const runId = freshJury();
    const bad = submit(runId, "generate:w1", ok([{ claim_id: "C1", kind: "answer" }]));
    expect(bad.code).toBe(2);
    expect(bad.body.errors?.[0]).toMatchObject({ code: "E201" });
    expect(bad.body.errors?.[0]?.detail).toContain("C1");
    const good = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(good.body.ok).toBe(true);
    expect(jobIds(good.body)).toEqual(["generate:w2"]);
  });

  it("worker-authored provenance is rejected", () => {
    const runId = freshJury();
    const forged = submit(
      runId,
      "generate:w1",
      ok([
        answerClaim("ship it", {
          provenance: { harness: "fake", runId, workerId: "w1" },
        }),
      ]),
    );
    expect(forged.body.errors?.[0]).toMatchObject({ code: "E201" });
    expect(forged.body.errors?.[0]?.detail).toContain("provenance");
  });

  it("unknown run, unknown job, malformed run ids, and path traversal are E102", () => {
    const runId = freshJury();
    expect(
      fusionJson(["submit", "--run", "r00000000", "--job", "generate:w1"], ok([answerClaim("x")]))
        .body.errors?.[0]?.code,
    ).toBe("E102");
    expect(
      fusionJson(["submit", "--run", runId, "--job", "generate:w9"], ok([answerClaim("x")])).body
        .errors?.[0]?.code,
    ).toBe("E102");
    expect(
      fusionJson(["submit", "--run", runId, "--job", "verify:w1"], ok([answerClaim("x")])).body
        .errors?.[0]?.code,
    ).toBe("E102");
    for (const evil of ["../escape", "r/../../etc", "r1234567z", ".."]) {
      const out = fusionJson(["status", "--run", evil]);
      expect(out.body.errors?.[0]?.code).toBe("E102");
    }
    expect(readdirSync(root)).toEqual([".fusion"]);
  });

  it("replaying a submitted job is E204 and counts once", () => {
    const runId = freshJury();
    submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    const replay = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(replay.code).toBe(2);
    expect(replay.body.errors?.[0]).toMatchObject({ code: "E204" });
    submit(runId, "generate:w2", ok([answerClaim("ship it")]));
    const done = fusionJson(["status", "--run", runId]);
    expect(done.body.decision).toMatchObject({
      decision: "ship it",
      independence: { acceptedAnswers: 2 },
    });
  });

  it("submissions to a terminal run are E204", () => {
    const runId = freshJury();
    submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    submit(runId, "generate:w2", fail("timeout"));
    const terminal = submit(runId, "generate:w2", fail("other"));
    expect(terminal.body.errors?.[0]?.code).toBe("E204");
  });

  it("every generation job failing records a failed decision (exit 0, status failed)", () => {
    const runId = freshJury();
    submit(runId, "generate:w1", fail("provider-unavailable", "no route"));
    const last = submit(runId, "generate:w2", fail("timeout"));
    expect(last.code).toBe(0);
    expect(last.body.ok).toBe(true);
    expect(last.body.status).toBe("failed");
    expect(last.body.decision).toMatchObject({ cause: "failed", survivors: 0 });
    const after = fusionJson(["status", "--run", runId]);
    expect(after.body.status).toBe("failed");
  });

  it("a failed worker survives in the record while the run decides", () => {
    const runId = freshJury();
    submit(runId, "generate:w1", fail("provider-unavailable"));
    const done = submit(runId, "generate:w2", ok([answerClaim("ship it")]));
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({
      decision: "ship it",
      failures: [{ class: "provider-unavailable", workerId: "w1" }],
      survivors: 1,
    });
    const { out } = fusionText(["status", "--run", runId]);
    expect(out.match(/^failures +/gm)).toHaveLength(1);
    expect(out).toContain("provider-unavailable");
  });

  it("abort records a failed terminal decision with the reason and keeps events", () => {
    const runId = freshJury();
    submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    const aborted = fusionJson(["abort", "--run", runId, "--reason", "session lost"]);
    expect(aborted.code).toBe(0);
    expect(aborted.body.status).toBe("failed");
    expect(aborted.body.decision).toMatchObject({ cause: "aborted", reason: "session lost" });
    const events = readFileSync(join(root, ".fusion", "runs", runId, "events.ndjson"), "utf8");
    expect(events).toContain('"kind":"claim"');
    expect(fusionJson(["abort", "--run", runId, "--reason", "again"]).body.errors?.[0]?.code).toBe(
      "E204",
    );
    expect(
      fusionJson(["submit", "--run", runId, "--job", "generate:w2"], ok([answerClaim("x")])).body
        .errors?.[0]?.code,
    ).toBe("E204");
  });

  it("rejects pre-caller run formats with a usage error", () => {
    const runDir = join(root, ".fusion", "runs", "r0a1b2c3d");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({ pattern: "jury", runId: "r0a1b2c3d" }),
    );
    for (const args of [
      ["status", "--run", "r0a1b2c3d"],
      ["abort", "--run", "r0a1b2c3d", "--reason", "x"],
    ]) {
      const out = fusionJson(args);
      expect(out.body.errors?.[0]?.code).toBe("E102");
      expect(out.body.errors?.[0]?.detail).toContain("incompatible");
    }
    const submitOut = fusionJson(
      ["submit", "--run", "r0a1b2c3d", "--job", "generate:w1"],
      ok([answerClaim("x")]),
    );
    expect(submitOut.body.errors?.[0]?.detail).toContain("incompatible");
  });

  it("a live lock holder yields E304 without disturbing state", () => {
    const runId = freshJury();
    const runDir = join(root, ".fusion", "runs", runId);
    writeFileSync(
      join(runDir, "lock"),
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid })}\n`,
    );
    const busy = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(busy.code).toBe(3);
    expect(busy.body.errors?.[0]).toMatchObject({ code: "E304" });
    rmSync(join(runDir, "lock"));
    const okNow = submit(runId, "generate:w1", ok([answerClaim("ship it")]));
    expect(okNow.body.ok).toBe(true);
  });

  it("concurrent submissions of different jobs never lose an accepted result", async () => {
    const start = startRun("gonogo", ["--task", "contention", "--reviewers", "2"]);
    const runId = start.runId as string;
    const payload = (worker: string): string =>
      ok([answerClaim("fine", { requested_action: "accept" })], {
        ...identity,
        sessionId: `sess-${worker}`,
      });
    function concurrentSubmit(
      job: string,
      who: string,
    ): Promise<{ status: number | null; stdout: string }> {
      return new Promise((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          [CLI, "submit", "--run", runId, "--job", job, "--json"],
          {
            cwd: root,
            env: { ...process.env, PATH: join(root, "no-executables") },
          },
        );
        let stdout = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (text: string) => {
          stdout += text;
        });
        proc.on("error", reject);
        proc.on("close", (status) => resolve({ status, stdout }));
        proc.stdin.end(payload(who));
      });
    }
    const [first, second] = await Promise.all([
      concurrentSubmit("generate:w-gate-1", "one"),
      concurrentSubmit("generate:w-gate-2", "two"),
    ]);
    expect(first.status).not.toBeNull();
    expect(second.status).not.toBeNull();
    // A busy rejection is legal; retry it explicitly. Accepted results survive.
    for (const [proc, jobId, who] of [
      [first, "generate:w-gate-1", "one"],
      [second, "generate:w-gate-2", "two"],
    ] as const) {
      const body = JSON.parse(String(proc.stdout)) as JsonBody;
      if (body.ok !== true) {
        expect(body.errors?.[0]?.code).toBe("E304");
        const retry = submit(runId, jobId, payload(who));
        expect(retry.body.ok).toBe(true);
      }
    }
    const done = fusionJson(["status", "--run", runId]);
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({ decision: "GO", reviewers: 2 });
    const events = readFileSync(join(root, ".fusion", "runs", runId, "events.ndjson"), "utf8");
    expect(events).toContain("sess-one");
    expect(events).toContain("sess-two");
  });
});

describe("method submission contracts", () => {
  it.each([
    { method: "jury", args: ["--workers", "2"], kind: "evidence" },
    { method: "delphi", args: ["--workers", "2"], kind: "evidence" },
    { method: "ach", args: ["--workers", "2"], kind: "answer" },
    { method: "gonogo", args: ["--reviewers", "2"], kind: "finding" },
    {
      method: "shortlist",
      args: ["--generators", "2", "--rubric", "usefulness"],
      kind: "evidence",
    },
    { method: "red-blue", args: ["--burden", "evidence"], kind: "objection" },
  ])("rejects claims outside $method's worker role before acceptance", ({ method, args, kind }) => {
    const started = startRun(method, ["--task", "role contract", ...args]);
    const runId = started.runId as string;
    const jobId = started.jobs?.[0]?.jobId as string;
    const out = submit(runId, jobId, ok([answerClaim("invalid role", { kind })]));
    expect(out.code).toBe(2);
    expect(out.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(started));
  });

  it("keeps a malformed gate position pending so a corrected NO-GO cannot disappear", () => {
    const started = startRun("gonogo", ["--task", "release", "--reviewers", "2"]);
    const runId = started.runId as string;
    const block = answerClaim("block", { kind: "finding", requested_action: "escalate" });
    expect(submit(runId, "generate:w-gate-1", ok([block])).code).toBe(2);
    const invalidAction = submit(
      runId,
      "generate:w-gate-1",
      ok([{ ...block, kind: "answer", requested_action: "revise" }]),
    );
    expect(invalidAction.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toContain("generate:w-gate-1");
    expect(submit(runId, "generate:w-gate-1", ok([{ ...block, kind: "answer" }])).code).toBe(0);
    const final = submit(
      runId,
      "generate:w-gate-2",
      ok([answerClaim("go", { requested_action: "accept" })]),
    );
    expect(final.body.decision).toMatchObject({ decision: "NO-GO", reviewers: 2 });
  });

  it("rejects a non-objection from the red-blue opponent", () => {
    const started = startRun("red-blue", ["--task", "review", "--burden", "evidence"]);
    const runId = started.runId as string;
    submit(runId, "generate:w-red", ok([answerClaim("claim")]));
    const out = submit(
      runId,
      "challenge:w-blue",
      ok([answerClaim("challenge", { kind: "finding" })]),
    );
    expect(out.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(["challenge:w-blue"]);
  });

  it.each(["jury", "delphi"])("keeps off-vocabulary %s answers pending", (method) => {
    const started = startRun(method, [
      "--task",
      "choose",
      "--workers",
      "2",
      "--vocabulary",
      "ship,hold",
    ]);
    const runId = started.runId as string;
    expect(submit(runId, "generate:w1", ok([answerClaim("maybe")])).body.errors?.[0]?.code).toBe(
      "E201",
    );
    expect(submit(runId, "generate:w1", ok([answerClaim("ship")])).code).toBe(0);
    const next = submit(runId, "generate:w2", ok([answerClaim("hold")]));
    if (method === "delphi") {
      expect(
        submit(runId, "challenge:w1-r2", ok([answerClaim("maybe")])).body.errors?.[0]?.code,
      ).toBe("E201");
    } else {
      expect(next.body.status).toBe("done");
    }
  });

  it("recognizes accepted and failed submissions from an earlier wave as replays", () => {
    const started = startRun("delphi", ["--task", "estimate", "--workers", "2"]);
    const runId = started.runId as string;
    submit(runId, "generate:w1", ok([answerClaim("one")]));
    const next = submit(runId, "generate:w2", fail("timeout"));
    for (const jobId of ["generate:w1", "generate:w2"]) {
      const replay = submit(runId, jobId, ok([answerClaim("replay")]));
      expect(replay.code).toBe(2);
      expect(replay.body.errors?.[0]?.code).toBe("E204");
    }
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(next.body));
  });

  it("collects repeated roster hints and reports limits in terminal human output", () => {
    const started = startRun("jury", [
      "--task",
      "choose",
      "--workers",
      "2",
      "--roster",
      "one:m1",
      "--roster",
      "two:m2",
    ]);
    expect(started.jobs?.[0]).toMatchObject({ harness: "one", model: "m1" });
    expect(started.jobs?.[1]).toMatchObject({ harness: "two", model: "m2" });
    const runId = started.runId as string;
    submit(runId, "generate:w1", ok([answerClaim("ship")]));
    submit(runId, "generate:w2", ok([answerClaim("ship")]));
    const text = fusionText(["status", "--run", runId]).out;
    expect(text).toContain("caller-enforced");
    expect(text).toContain("caller-reported");
    expect(
      text
        .split("\n")
        .some((line) => line.startsWith("identity ") && line.includes("caller-reported")),
    ).toBe(true);
  });

  it("rejects two answers from one juror without granting a second vote", () => {
    const started = startRun("jury", ["--task", "choose", "--workers", "2"]);
    const runId = started.runId as string;
    const rejected = submit(
      runId,
      "generate:w1",
      ok([answerClaim("ship"), answerClaim("hold", { claim_id: "C2" })]),
    );
    expect(rejected.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(started));
  });
});

describe("role actions and reference coverage", () => {
  function shortlistRun(): string {
    const started = startRun("shortlist", [
      "--task",
      "choose",
      "--rubric",
      "useful",
      "--generators",
      "2",
      "--judges",
      "3",
    ]);
    const runId = started.runId as string;
    submit(runId, "generate:w-prop-1", ok([answerClaim("A")]));
    submit(runId, "generate:w-prop-2", ok([answerClaim("B")]));
    return runId;
  }

  const vote = (id: string, target: string, extra: Record<string, unknown> = {}) =>
    answerClaim("verdict", {
      claim_id: id,
      dependencies: [target],
      requested_action: "accept",
      ...extra,
    });

  it.each([
    "missing action",
    "unsupported action",
    "missing target",
    "missing option",
    "duplicate verdict",
  ])("rejects shortlist %s without losing the judge job", (testCase) => {
    const runId = shortlistRun();
    const a = vote("C1", "w-prop-1:C1");
    const b = vote("C2", "w-prop-2:C1");
    const noAction = { ...a };
    delete noAction.requested_action;
    const cases: Record<string, Record<string, unknown>[]> = {
      "missing action": [noAction, b],
      "unsupported action": [{ ...a, requested_action: "test" }, b],
      "missing target": [{ ...a, dependencies: [] }, b],
      "missing option": [a],
      "duplicate verdict": [a, { ...a, claim_id: "C3" }, b],
    };
    const rejected = submit(runId, "challenge:w-judge-1", ok(cases[testCase] ?? []));
    expect(rejected.code).toBe(2);
    expect(rejected.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toContain("challenge:w-judge-1");
  });

  it("requires a genuine majority of counted shortlist verdicts", () => {
    const runId = shortlistRun();
    for (let i = 1; i <= 3; i++) {
      const done = submit(
        runId,
        `challenge:w-judge-${i}`,
        ok([
          vote("C1", "w-prop-1:C1", { requested_action: i === 1 ? "accept" : "abstain" }),
          vote("C2", "w-prop-2:C1", { requested_action: "abstain" }),
        ]),
      );
      expect(done.code).toBe(0);
      if (i === 3) {
        expect(done.body.decision?.shortlist).toEqual([]);
        expect(done.body.decision?.decision).toBeNull();
      }
    }
  });

  const ruling = () =>
    answerClaim("ruling", {
      kind: "evidence",
      dependencies: ["w-blue:C1"],
      requested_action: "revise",
    });

  function redblueRun(): string {
    const started = startRun("red-blue", ["--task", "review", "--burden", "evidence"]);
    const runId = started.runId as string;
    submit(runId, "generate:w-red", ok([answerClaim("claim")]));
    expect(
      submit(
        runId,
        "challenge:w-blue",
        ok([answerClaim("objection", { kind: "objection", dependencies: ["w-red:C1"] })]),
      ).code,
    ).toBe(0);
    return runId;
  }

  it("requires an opponent's target before accepting an objection", () => {
    const started = startRun("red-blue", ["--task", "review", "--burden", "evidence"]);
    const runId = started.runId as string;
    submit(runId, "generate:w-red", ok([answerClaim("claim")]));
    expect(
      submit(
        runId,
        "challenge:w-blue",
        ok([answerClaim("objection", { kind: "objection", dependencies: [] })]),
      ).code,
    ).toBe(2);
  });

  it.each(["missing action", "unsupported action", "missing target", "wrong target", "wrong kind"])(
    "rejects an umpire's %s",
    (testCase) => {
      const runId = redblueRun();
      const claim = ruling();
      const noAction = { ...claim };
      delete noAction.requested_action;
      const cases: Record<string, Record<string, unknown>> = {
        "missing action": noAction,
        "unsupported action": { ...claim, requested_action: "escalate" },
        "missing target": { ...claim, dependencies: [] },
        "wrong target": { ...claim, dependencies: ["w-red:C1"] },
        "wrong kind": { ...claim, kind: "answer" },
      };
      expect(submit(runId, "verify:w-umpire", ok([cases[testCase]])).body.errors?.[0]?.code).toBe(
        "E201",
      );
    },
  );

  it.each(["missing action", "unsupported action", "wrong kind"])(
    "rejects a red-blue judge's %s",
    (testCase) => {
      const runId = redblueRun();
      const claim = answerClaim("assessment", { requested_action: "accept" });
      if (testCase === "missing action") delete claim.requested_action;
      if (testCase === "unsupported action") claim.requested_action = "test";
      if (testCase === "wrong kind") claim.kind = "evidence";
      expect(submit(runId, "verify:w-judge", ok([claim])).body.errors?.[0]?.code).toBe("E201");
    },
  );

  it("accepts complete red-blue role outputs and returns the judge assessment", () => {
    const runId = redblueRun();
    expect(submit(runId, "verify:w-umpire", ok([ruling()])).code).toBe(0);
    const done = submit(
      runId,
      "verify:w-judge",
      ok([answerClaim("assessment", { requested_action: "accept" })]),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision?.judgeVerdict).toBe("accept");
  });

  it("requires merge clusters to partition the listed answer targets", () => {
    const started = startRun("jury", ["--task", "choose", "--workers", "2", "--merge"]);
    const runId = started.runId as string;
    submit(runId, "generate:w1", ok([answerClaim("ship")]));
    submit(runId, "generate:w2", ok([answerClaim("release")]));
    const cluster = answerClaim("ship", { dependencies: ["w1:C1", "w2:C1"] });
    for (const claims of [
      [answerClaim("no targets")],
      [{ ...cluster, dependencies: ["w1:C1"] }],
      [cluster, { ...cluster, claim_id: "C2" }],
    ]) {
      expect(submit(runId, "verify:w-merge", ok(claims)).body.errors?.[0]?.code).toBe("E201");
    }
    const done = submit(runId, "verify:w-merge", ok([cluster]));
    expect(done.body.status).toBe("done");
    expect(done.body.decision?.independence).toMatchObject({ acceptedAnswers: 2 });
  });

  it("requires linked ACH hypotheses and evidence with a consistency judgment", () => {
    const started = startRun("ach", ["--task", "why", "--workers", "2"]);
    const runId = started.runId as string;
    const hypothesis = answerClaim("cause", { kind: "hypothesis", dependencies: ["C2"] });
    const evidence = answerClaim("observation", {
      claim_id: "C2",
      kind: "evidence",
      dependencies: ["C1"],
      novelty: "confirms",
    });
    for (const claims of [
      [{ ...hypothesis, dependencies: [] }, evidence],
      [hypothesis, { ...evidence, novelty: "new" }],
      [hypothesis, { ...evidence, dependencies: [] }],
    ]) {
      expect(submit(runId, "generate:w1", ok(claims)).body.errors?.[0]?.code).toBe("E201");
    }
    expect(submit(runId, "generate:w1", ok([hypothesis, evidence])).code).toBe(0);
    const done = submit(runId, "generate:w2", ok([hypothesis, evidence]));
    expect(done.body.status).toBe("done");
    expect(done.body.decision?.hypotheses).toHaveLength(2);
  });
});

describe("declared role contracts", () => {
  function claimantRun(): string {
    const started = startRun("red-blue", ["--task", "review", "--burden", "evidence"]);
    const runId = started.runId as string;
    expect(submit(runId, "generate:w-red", ok([answerClaim("claim")])).code).toBe(0);
    return runId;
  }

  it("records zero objections as success, skips the umpire, and detects its empty replay", () => {
    const runId = claimantRun();
    const blue = submit(runId, "challenge:w-blue", ok([]));
    expect(blue.code).toBe(0);
    expect(jobIds(blue.body)).toEqual(["verify:w-judge"]);
    expect(submit(runId, "challenge:w-blue", ok([])).body.errors?.[0]?.code).toBe("E204");
    const done = submit(
      runId,
      "verify:w-judge",
      ok([answerClaim("meets the burden", { requested_action: "accept" })]),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision).toMatchObject({ judgeVerdict: "accept", failures: [] });
    const events = readFileSync(join(root, ".fusion", "runs", runId, "events.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const blueEvent = events.find(
      (event) =>
        event.kind === "submission" &&
        (event.payload as Record<string, unknown>).jobId === "challenge:w-blue",
    );
    expect(blueEvent?.payload).toMatchObject({ outcome: "success", identity });
  });

  it("does not fabricate an umpire failure when the opponent reports a real failure", () => {
    const runId = claimantRun();
    const blue = submit(runId, "challenge:w-blue", fail("timeout"));
    expect(jobIds(blue.body)).toEqual(["verify:w-judge"]);
    const done = submit(
      runId,
      "verify:w-judge",
      ok([answerClaim("assessment", { requested_action: "accept" })]),
    );
    expect(done.body.status).toBe("done");
    expect(done.body.decision?.failures).toEqual([{ class: "timeout", workerId: "w-blue" }]);
  });

  it("requires an explicit gate action and accepts a corrected abstention", () => {
    const started = startRun("gonogo", ["--task", "release", "--reviewers", "2"]);
    const runId = started.runId as string;
    const missing = submit(runId, "generate:w-gate-1", ok([answerClaim("cannot verify")]));
    expect(missing.body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(started));
    expect(
      submit(
        runId,
        "generate:w-gate-1",
        ok([answerClaim("cannot verify", { requested_action: "abstain" })]),
      ).code,
    ).toBe(0);
    const done = submit(
      runId,
      "generate:w-gate-2",
      ok([answerClaim("go", { requested_action: "accept" })]),
    );
    expect(done.body.decision?.decision).toBe("NO-GO");
  });

  it.each([
    {
      method: "shortlist",
      args: ["--rubric", "useful", "--generators", "2"],
      job: "generate:w-prop-1",
      count: 4,
    },
    { method: "red-blue", args: ["--burden", "evidence"], job: "generate:w-red", count: 5 },
  ])("enforces the declared $method generation cap", ({ method, args, job, count }) => {
    const started = startRun(method, ["--task", "bounds", ...args]);
    const runId = started.runId as string;
    const claims = Array.from({ length: count }, (_, index) =>
      answerClaim(`option ${index}`, { claim_id: `C${index + 1}` }),
    );
    expect(submit(runId, job, ok(claims)).body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(started));
  });

  it("enforces the opponent's four-objection cap", () => {
    const runId = claimantRun();
    const claims = Array.from({ length: 5 }, (_, index) =>
      answerClaim(`objection ${index}`, {
        claim_id: `C${index + 1}`,
        kind: "objection",
        dependencies: ["w-red:C1"],
      }),
    );
    expect(submit(runId, "challenge:w-blue", ok(claims)).body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(["challenge:w-blue"]);
  });

  it.each(["missing", "duplicate"])("rejects %s umpire coverage for two objections", (problem) => {
    const runId = claimantRun();
    const objections = ["C1", "C2"].map((claim_id) =>
      answerClaim("objection", { claim_id, kind: "objection", dependencies: ["w-red:C1"] }),
    );
    submit(runId, "challenge:w-blue", ok(objections));
    const first = answerClaim("overruled", {
      kind: "evidence",
      dependencies: ["w-blue:C1"],
      requested_action: "revise",
    });
    const claims = problem === "missing" ? [first] : [first, { ...first, claim_id: "C2" }];
    expect(submit(runId, "verify:w-umpire", ok(claims)).body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toContain("verify:w-umpire");
  });

  it.each(["hypotheses", "evidence"])("enforces the ACH three-item cap for %s", (type) => {
    const started = startRun("ach", ["--task", "why", "--workers", "2"]);
    const runId = started.runId as string;
    const hypothesisIds = type === "hypotheses" ? ["C1", "C2", "C3", "C4"] : ["C1"];
    const evidenceIds = type === "hypotheses" ? ["C5"] : ["C2", "C3", "C4", "C5"];
    const claims = [
      ...hypothesisIds.map((claim_id) =>
        answerClaim("cause", { claim_id, kind: "hypothesis", dependencies: evidenceIds }),
      ),
      ...evidenceIds.map((claim_id) =>
        answerClaim("observation", {
          claim_id,
          kind: "evidence",
          dependencies: hypothesisIds,
          novelty: "confirms",
        }),
      ),
    ];
    expect(submit(runId, "generate:w1", ok(claims)).body.errors?.[0]?.code).toBe("E201");
    expect(jobIds(fusionJson(["status", "--run", runId]).body)).toEqual(jobIds(started));
  });
});

// ---------------------------------------------------------------------------
// Parser errors: one standard envelope (ADR-0002, E106)
// ---------------------------------------------------------------------------

describe("parser errors use the standard envelope", () => {
  it("missing required flags on submit/status/abort are E106, exit 1, one JSON object", () => {
    for (const args of [["submit"], ["status"], ["abort"], ["submit", "--run", "r12345678"]]) {
      const out = fusionJson(args);
      expect(out.code).toBe(1);
      expect(out.body.ok).toBe(false);
      expect(out.body.errors?.[0]).toMatchObject({ code: "E106" });
      expect(out.body.errors?.[0]?.detail).toContain("required option");
    }
  });

  it("unknown options and unknown commands are E106 with --json", () => {
    const unknownOption = fusionJson(["status", "--run", "r12345678", "--wat"]);
    expect(unknownOption.code).toBe(1);
    expect(unknownOption.body.errors?.[0]).toMatchObject({ code: "E106" });
    expect(unknownOption.body.errors?.[0]?.detail).toContain("--wat");
    const unknownCommand = fusionJson(["frobnicate"]);
    expect(unknownCommand.code).toBe(1);
    expect(unknownCommand.body.errors?.[0]).toMatchObject({ code: "E106" });
    expect(unknownCommand.body.errors?.[0]?.detail).toContain("frobnicate");
  });

  it("without --json parser errors are human E-code lines", () => {
    const out = fusionText(["submit"]);
    expect(out.code).toBe(1);
    expect(out.out).toContain("E106:");
  });

  it("a bare invocation asks for a command via E106 instead of exiting silently", () => {
    const out = fusionJson([]);
    expect(out.code).toBe(1);
    expect(out.body.errors?.[0]).toMatchObject({ code: "E106" });
  });

  it("help and version still exit 0", () => {
    const root = fusionText(["--help"]);
    expect(root.code).toBe(0);
    expect(root.out).toContain("Usage: fusion");
    for (const args of [["submit", "--help"], ["jury", "--help"], ["help"]]) {
      const out = fusionText(args);
      expect(out.code).toBe(0);
      expect(out.out).toContain("Usage: fusion");
    }
    const version = fusionText(["--version"]);
    expect(version.code).toBe(0);
    expect(version.out).toMatch(/^0\.\d+\.\d+\n$/);
  });
});

// ---------------------------------------------------------------------------
// Frozen evidence
// ---------------------------------------------------------------------------

describe("evidence freeze", () => {
  it("survives the evidence file disappearing between start and submit", () => {
    const evidencePath = join(root, "citations.json");
    writeFileSync(
      evidencePath,
      JSON.stringify({
        data: {
          citations: {
            documents: [
              {
                citedBy: [
                  {
                    claimId: "c1",
                    claimStatus: "verified",
                    locator: "p1",
                    statement: "the build is green",
                    verdict: "supported",
                  },
                ],
                url: "https://example.com/build",
              },
            ],
            unfetched: [],
          },
        },
      }),
    );
    const start = startRun("red-blue", [
      "--task",
      "is the build green?",
      "--burden",
      "two sources",
      "--evidence",
      evidencePath,
    ]);
    const runId = start.runId as string;
    expect(start.jobs?.[0]?.prompt).toContain("RESEARCHED EVIDENCE");
    const frozen = JSON.parse(
      readFileSync(join(root, ".fusion", "runs", runId, "run.json"), "utf8"),
    ) as { evidenceSnapshot?: { content: string; path: string } };
    expect(frozen.evidenceSnapshot?.content).toContain("the build is green");
    rmSync(evidencePath);
    const next = submit(
      runId,
      "generate:w-red",
      ok([
        {
          claim: "the build is green",
          claim_id: "C1",
          confidence: 0.9,
          falsifier: "the build log disagrees",
          kind: "answer",
          status: "documented",
        },
      ]),
    );
    expect(next.body.ok).toBe(true);
    expect(jobIds(next.body)).toEqual(["challenge:w-blue"]);
  });
});

describe("tier-1 envelopes", () => {
  it("validate --json carries every claim's verdict beside its E201 lines", () => {
    const good = {
      claim: "y",
      claim_id: "C2",
      confidence: 0.5,
      falsifier: "f",
      kind: "answer",
      status: "inferred",
    };
    const bad = { ...good, claim_id: "C1", confidence: 2 };
    const result = fusionJson(["validate"], `${JSON.stringify(bad)}\n${JSON.stringify(good)}\n`);
    expect(result.code).toBe(2);
    expect(result.body.ok).toBe(false);
    expect(result.body.errors?.map((e) => e.code)).toEqual(["E201"]);
    const verdicts = (result.body as { verdicts?: { claim_id: string; valid: boolean }[] })
      .verdicts;
    expect(verdicts?.map((v) => [v.claim_id, v.valid])).toEqual([
      ["C1", false],
      ["C2", true],
    ]);
  });
});

describe("decision and input regressions", () => {
  it("breaks a merged tie by juror order even when both lists run backwards", () => {
    const id = startRun("jury", ["--task", "choose", "--workers", "4", "--merge"]).runId as string;
    const answers = ["ship", "hold", "release", "wait"];
    for (const [i, text] of [...answers.entries()].reverse()) {
      submit(id, `generate:w${i + 1}`, ok([answerClaim(text)]));
    }
    const result = submit(
      id,
      "verify:w-merge",
      ok([
        answerClaim("hold", { dependencies: ["w4:C1", "w2:C1"] }),
        answerClaim("ship", { claim_id: "C2", dependencies: ["w3:C1", "w1:C1"] }),
      ]),
    );
    expect(result.body.decision).toMatchObject({
      decision: "ship",
      tie: true,
      minorityReport: [{ canonical: "hold", votes: 2 }],
    });
    expect(fusionJson(["status", "--run", id]).body.decision).toEqual(result.body.decision);
  });

  it("shows failed reviewers alongside a completed gate in human status", () => {
    const id = startRun("gonogo", ["--task", "ship", "--reviewers", "2"]).runId as string;
    submit(id, "generate:w-gate-1", ok([answerClaim("ready", { requested_action: "accept" })]));
    const result = submit(id, "generate:w-gate-2", fail("timeout"));
    expect(result.body.decision).toMatchObject({
      decision: "GO",
      reviewers: 1,
      failures: [{ class: "timeout", workerId: "w-gate-2" }],
    });
    const { out } = fusionText(["status", "--run", id]);
    expect(out).toContain("timeout");
    expect(out).toContain("w-gate-2");
    expect(out.match(/^run +/gm)).toHaveLength(1);
  });

  it("keeps a Delphi revision pending until the worker reports new or confirms", () => {
    const id = startRun("delphi", ["--task", "choose", "--workers", "2"]).runId as string;
    submit(id, "generate:w1", ok([answerClaim("hold")]));
    submit(id, "generate:w2", fail("timeout"));
    for (const novelty of [undefined, "duplicates", "contradicts"]) {
      const rejected = submit(id, "challenge:w1-r2", ok([answerClaim("hold", { novelty })]));
      expect(rejected.body.errors?.[0]?.code).toBe("E201");
    }
    const result = submit(
      id,
      "challenge:w1-r2",
      ok([answerClaim("hold", { novelty: "confirms" })]),
    );
    expect(result.body.decision).toMatchObject({ decision: "hold", delphi: { stabilityRate: 1 } });
  });

  it.each(["jury", "delphi", "ach", "red-blue", "gonogo", "shortlist"])(
    "rejects nonfinite %s timeouts before registration",
    (method) => {
      const required =
        method === "red-blue"
          ? ["--burden", "enough"]
          : method === "shortlist"
            ? ["--rubric", "clear"]
            : [];
      const result = fusionJson([method, "--task", "choose", "--timeout", "Infinity", ...required]);
      expect(result.body.errors?.[0]?.code).toBe("E102");
      expect(result.body.runId).toBeUndefined();
    },
  );

  it("reports the physical JSONL line after a blank line", () => {
    const result = fusionJson(["validate"], `${JSON.stringify(answerClaim("ok"))}\n\n{`);
    expect(result.body.errors).toEqual([{ code: "E104", detail: "line 3: not valid JSON" }]);
  });

  it("identifies malformed nested citations instead of silently discarding them", () => {
    for (const documents of [[null], [{ citedBy: [null] }], [{ citedBy: [{}] }]]) {
      const result = fusionJson(["evidence"], JSON.stringify({ documents }));
      expect(result.body.errors?.[0]?.detail).toContain("documents[0]");
    }
  });

  it("records both command events for the caller guide", () => {
    const result = fusionText(["skill"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("caller-reported");
    const records = readFileSync(join(root, ".fusion", "commands.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.map((r) => [r.command, r.event])).toEqual([
      ["skill", "start"],
      ["skill", "end"],
    ]);
  });
});
