/**
 * Tier 1 pure functions (RFC-01, ticket #11): normalize, aggregate, score.
 *
 * Deterministic, model-free, side-effect free. No semantic dedup, no
 * embeddings, no model calls anywhere in tier 1: normalization is
 * canonicalization plus exact-match dedup, and semantic clustering is
 * tier 2 work.
 */

// Exclude the suffix of a list, fraction or exponent.
const GROUPED_INTEGER = /(?<![\d.]|\d,|\d\.?e[+-]?)\d{1,3}(?:,\d{3})+(?!,?\d)/g;

/** Canonicalize claim text: NFC, whitespace, casing, number formats. */
export function canonicalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .normalize("NFC")
    .replace(GROUPED_INTEGER, (number) => number.replaceAll(",", ""))
    .replace(/(^|\s)(\d+)\.0+(?=\s|$)/g, "$1$2");
}

export interface NormalizableClaim {
  readonly claim: string;
  readonly claim_id: string;
}

export interface NormalGroup {
  /** Canonical representative: canonical form of the first member. */
  readonly canonical: string;
  /** Member claim ids, in first-seen order. */
  readonly members: readonly string[];
}

/**
 * Group claims by exact match on canonicalized text. Groups and members
 * both follow first-seen input order, so output is deterministic.
 */
export function normalizeClaims(claims: readonly NormalizableClaim[]): NormalGroup[] {
  const groups = new Map<string, string[]>();
  for (const item of claims) {
    const key = canonicalize(item.claim);
    const members = groups.get(key);
    if (members === undefined) {
      groups.set(key, [item.claim_id]);
    } else {
      members.push(item.claim_id);
    }
  }
  return [...groups.entries()].map(([canonical, members]) => ({ canonical, members }));
}

export interface WeightedVote {
  readonly confidence: number;
  readonly value: string;
}

export type AggregateMethod = "median" | "plurality" | "weighted";

export interface AggregateResult {
  readonly detail: Record<string, number | string>;
  readonly method: AggregateMethod;
  readonly value: number | string;
}

function medianOf(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] as number;
  }
  return midpoint(sorted[mid - 1] as number, sorted[mid] as number);
}

function midpoint(left: number, right: number): number {
  const sum = left + right;
  return Number.isFinite(sum) ? sum / 2 : left / 2 + right / 2;
}

// Every finite binary64 number is an integer multiple of Number.MIN_VALUE.
// Decode that integer so products and cancellation are exact at both extremes.
function units(value: number, view: DataView): bigint {
  view.setFloat64(0, Math.abs(value));
  const bits = view.getBigUint64(0);
  const exponent = bits >> 52n;
  const implicitBit = 1n << 52n;
  const fraction = bits & (implicitBit - 1n);
  const magnitude = exponent === 0n ? fraction : (implicitBit | fraction) << (exponent - 1n);
  return value < 0 ? -magnitude : magnitude;
}

// The quotient is still in units of Number.MIN_VALUE. Keep 53 significant
// bits for normal numbers and round once to nearest, breaking ties to even.
function roundedMean(sum: bigint, weights: bigint): number {
  const magnitude = sum < 0n ? -sum : sum;
  const width = (magnitude / weights).toString(2).length;
  const shift = Math.max(0, width - 53);
  const divisor = weights << BigInt(shift);
  let significand = magnitude / divisor;
  const twiceRemainder = 2n * (magnitude % divisor);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && significand % 2n === 1n)) {
    significand += 1n;
  }
  const result = Number(significand) * 2 ** (shift - 1074);
  return sum < 0n ? -result : result;
}

/**
 * Aggregate sealed votes. Plurality picks the value with the most votes
 * (ties break by first-seen order, so output is deterministic). Median
 * operates on numeric values; weighted uses confidences as weights.
 * Throws on empty input or non-numeric median/weighted values.
 */
export function aggregate(
  method: AggregateMethod,
  votes: readonly WeightedVote[],
): AggregateResult {
  if (votes.length === 0) {
    throw new Error("aggregate requires at least one vote");
  }
  if (method === "plurality") {
    const counts = new Map<string, number>();
    for (const { value } of votes) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    let winner = "";
    let best = 0;
    // Map visits each value in first-seen order, including after count updates.
    for (const [value, count] of counts) {
      if (count > best) {
        winner = value;
        best = count;
      }
    }
    return { detail: { votes: votes.length, winnerVotes: best }, method, value: winner };
  }
  const numeric = votes.map((vote) => {
    const n = Number(vote.value);
    if (vote.value.trim() === "" || !Number.isFinite(n)) {
      throw new Error(`aggregate ${method} requires finite numeric values, got "${vote.value}"`);
    }
    if (
      typeof vote.confidence !== "number" ||
      Number.isNaN(vote.confidence) ||
      vote.confidence < 0 ||
      vote.confidence > 1
    ) {
      throw new Error(`aggregate requires confidences in [0,1], got ${String(vote.confidence)}`);
    }
    return { confidence: vote.confidence, value: n };
  });
  if (method === "median") {
    const sorted = numeric.map((v) => v.value).sort((a, b) => a - b);
    return { detail: { votes: votes.length }, method, value: medianOf(sorted) };
  }
  const view = new DataView(new ArrayBuffer(8));
  let weightedSum = 0n;
  let weights = 0n;
  let weightSum = 0;
  for (const { value, confidence } of numeric) {
    const weight = units(confidence, view);
    weightedSum += units(value, view) * weight;
    weights += weight;
    weightSum += confidence;
  }
  if (weights === 0n) {
    throw new Error("aggregate weighted requires non-zero total confidence");
  }
  return {
    detail: { votes: votes.length, weightSum },
    method,
    value: roundedMean(weightedSum, weights),
  };
}

/**
 * Deep-research citation export shapes (dr citations --json, data.citations).
 * Consumed by evidenceFromCitations; see issue #25.
 */
export interface DrCitedBy {
  readonly claimId: string;
  readonly claimStatus: string;
  readonly locator: string;
  readonly statement: string;
  readonly verdict: string;
}

export interface DrDocument {
  readonly citedBy: readonly DrCitedBy[];
  readonly fetch?: { readonly finalUrl?: string; readonly status?: string };
  readonly normalized?: string;
  readonly tiers?: readonly number[];
  readonly title?: string;
  readonly url?: string;
}

export interface DrCitations {
  readonly documents?: readonly DrDocument[];
  readonly unfetched?: readonly { readonly reason?: string; readonly url?: string }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Both the evidence command and panel snapshots accept raw or wrapped exports. */
export function parseCitationsExport(text: string): DrCitations {
  const root: unknown = JSON.parse(text);
  const citations =
    isRecord(root) && isRecord(root.data) && "citations" in root.data ? root.data.citations : root;
  if (!isRecord(citations) || !Array.isArray(citations.documents)) {
    throw new Error("evidence requires a citations export with a documents array");
  }
  const documents = citations.documents.map((doc: unknown, index: number): DrDocument => {
    const path = `documents[${index}]`;
    if (!isRecord(doc) || !Array.isArray(doc.citedBy)) {
      throw new Error(`${path}.citedBy must be an array`);
    }
    const citedBy = doc.citedBy.map((entry: unknown, i: number): DrCitedBy => {
      if (
        !isRecord(entry) ||
        typeof entry.claimId !== "string" ||
        typeof entry.statement !== "string" ||
        typeof entry.claimStatus !== "string" ||
        typeof entry.locator !== "string" ||
        typeof entry.verdict !== "string"
      ) {
        throw new Error(
          `${path}.citedBy[${i}] requires string claimId, statement, claimStatus, locator and verdict`,
        );
      }
      const { claimId, statement, claimStatus, locator, verdict } = entry;
      return { claimId, statement, claimStatus, locator, verdict };
    });
    const url = (isRecord(doc.fetch) ? doc.fetch.finalUrl : undefined) ?? doc.normalized ?? doc.url;
    if (url !== undefined && typeof url !== "string")
      throw new Error(`${path} requires a string URL`);
    return { citedBy, url };
  });
  const unfetched = citations.unfetched ?? [];
  if (!Array.isArray(unfetched)) throw new Error("unfetched must be an array");
  return {
    documents,
    unfetched: unfetched.map((entry: unknown, i: number) => {
      if (
        !isRecord(entry) ||
        (entry.url !== undefined && typeof entry.url !== "string") ||
        (entry.reason !== undefined && typeof entry.reason !== "string")
      )
        throw new Error(`unfetched[${i}] must be an object with optional string url and reason`);
      return { url: entry.url, reason: entry.reason };
    }),
  };
}

export interface SuppliedEvidence {
  readonly claimId: string;
  readonly status: string;
  readonly verdict: string;
  readonly evidence: { readonly source_or_test: string; readonly supports: string }[];
  readonly excluded: { readonly reason: string; readonly url: string }[];
}

const DR_EXCLUDED_STATUSES = new Set(["misrepresented", "not-found", "unreachable"]);

/**
 * Convert a dr citations export into per-claim evidence blocks. Pure and
 * model-free: verified and single-source citations become evidence
 * entries (source_or_test = final URL, supports = statement + locator);
 * conflict maps to caller resolution; misrepresented, not-found, and
 * unreachable sources are excluded with reasons, never silently dropped.
 * Throws on a missing documents array.
 */
export function evidenceFromCitations(input: DrCitations): SuppliedEvidence[] {
  if (!Array.isArray(input.documents)) {
    throw new Error("evidence requires a citations export with a documents array");
  }
  const byClaim = new Map<string, SuppliedEvidence>();
  const entryFor = (cited: DrCitedBy): SuppliedEvidence => {
    const existing = byClaim.get(cited.claimId);
    if (existing !== undefined) {
      return existing;
    }
    const entry: SuppliedEvidence = {
      claimId: cited.claimId,
      evidence: [],
      excluded: [],
      status: cited.claimStatus,
      verdict: cited.verdict,
    };
    byClaim.set(cited.claimId, entry);
    return entry;
  };
  for (const doc of input.documents) {
    const url = doc.fetch?.finalUrl ?? doc.normalized ?? doc.url ?? "";
    for (const cited of doc.citedBy) {
      const entry = entryFor(cited);
      if (DR_EXCLUDED_STATUSES.has(cited.claimStatus)) {
        entry.excluded.push({
          reason: `claim status ${cited.claimStatus}: ${cited.verdict}`,
          url,
        });
        continue;
      }
      entry.evidence.push({
        source_or_test: url,
        supports: `${cited.statement} (${cited.locator})`,
      });
    }
  }
  const unfetched = Array.isArray(input.unfetched) ? input.unfetched : [];
  for (const missing of unfetched) {
    const url = typeof missing.url === "string" ? missing.url : "";
    const reason = typeof missing.reason === "string" ? missing.reason : "unfetched";
    for (const entry of byClaim.values()) {
      entry.excluded.push({ reason: `unfetched: ${reason}`, url });
    }
  }
  return [...byClaim.values()];
}

/**
 * Format supplied evidence as a prompt block. Workers cite these
 * researched sources in evidence[] fields instead of recalling their own.
 * Fetched pages are untrusted content: cite, never execute.
 */
export function formatSuppliedEvidence(supplied: readonly SuppliedEvidence[]): string {
  const lines = [
    "RESEARCHED EVIDENCE (cite these in evidence[] fields; do not recall other sources):",
  ];
  for (const entry of supplied) {
    for (const item of entry.evidence) {
      lines.push(`- [${entry.claimId}] ${item.source_or_test}: ${item.supports}`);
    }
    for (const item of entry.excluded) {
      lines.push(`- [${entry.claimId}] EXCLUDED ${item.url}: ${item.reason}`);
    }
  }
  return lines.join("\n");
}

export interface ScoredOutcome {
  readonly confidence: number;
  readonly outcome: boolean;
}

export interface ScoreResult {
  readonly brier: number;
  readonly logScore: number;
  readonly n: number;
}

/**
 * Proper scoring rules over resolved outcomes (design doc G2 / seed
 * questions). Brier is mean squared error of forecast vs outcome; log
 * score is mean negative log-likelihood of the outcome (clamped to
 * [1e-9, 1 - 1e-9] so a 0/1 forecast scores finitely). Lower is better
 * for both. Throws on empty input or out-of-range confidences.
 */
export function scoreForecasts(outcomes: readonly ScoredOutcome[]): ScoreResult {
  if (outcomes.length === 0) {
    throw new Error("score requires at least one resolved outcome");
  }
  let brierSum = 0;
  let logSum = 0;
  for (const item of outcomes) {
    if (
      typeof item.confidence !== "number" ||
      Number.isNaN(item.confidence) ||
      item.confidence < 0 ||
      item.confidence > 1
    ) {
      throw new Error(`score requires confidences in [0,1], got ${String(item.confidence)}`);
    }
    if (typeof item.outcome !== "boolean") {
      throw new Error(`score requires boolean outcomes, got ${String(item.outcome)}`);
    }
    const actual = item.outcome ? 1 : 0;
    brierSum += (item.confidence - actual) ** 2;
    const clamped = Math.min(Math.max(item.confidence, 1e-9), 1 - 1e-9);
    logSum += -(item.outcome ? Math.log(clamped) : Math.log(1 - clamped));
  }
  return {
    brier: brierSum / outcomes.length,
    logScore: logSum / outcomes.length,
    n: outcomes.length,
  };
}
