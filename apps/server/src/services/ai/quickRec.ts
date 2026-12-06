import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { MediaCacheRow } from "../../db/schema.js";
import { logger } from "../../lib/logger.js";
import { searchAndCacheByTitle } from "../mediaCache.js";
import { getAnthropic, ONBOARDING_MODEL } from "./client.js";
import { aiTimeoutSignal, withAiTimeout } from "./aiTimeout.js";
import { quickRecSystemPrompt } from "./prompts/quickRec.js";
import { QuickRecOutputSchema, type QuickRecOutput } from "./schemas.js";
import { canonicalizeTitle, matchesKnown } from "./titleMatching.js";

const QUICK_REC_MODEL = ONBOARDING_MODEL;
const WHY_MAX_WORDS = 18;

type Candidate = QuickRecOutput["candidates"][number];

export interface QuickRecPick {
  cacheRow: MediaCacheRow;
  why: string;
}

/**
 * One model call, then verify candidates against TMDB / Open Library in
 * order and return the first real one. null means "unknown": the model
 * couldn't identify the input, or none of its candidates verified.
 */
export async function generateQuickRec(
  inputTitle: string,
): Promise<QuickRecPick | null> {
  const response = await withAiTimeout(() =>
    getAnthropic().messages.parse(
      {
        model: QUICK_REC_MODEL,
        max_tokens: 600,
        system: quickRecSystemPrompt(),
        messages: [{ role: "user", content: `They typed: ${inputTitle}` }],
        output_config: {
          format: zodOutputFormat(
            QuickRecOutputSchema as unknown as Parameters<
              typeof zodOutputFormat
            >[0],
          ),
        },
      },
      { signal: aiTimeoutSignal() },
    ),
  );

  logger.info(
    {
      feature: "resonance.publicQuickRec",
      model: QUICK_REC_MODEL,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
    "ai call complete",
  );

  if (!response.parsed_output) {
    throw new Error(`Quick rec failed (stop_reason=${response.stop_reason})`);
  }
  const output = QuickRecOutputSchema.parse(response.parsed_output);
  if (!output.input) return null;

  // Both what they typed and what the model resolved it to: "lotr fellowship"
  // canonicalizes to nothing useful, the resolved title does.
  const inputCanonicals = new Set([
    canonicalizeTitle(inputTitle),
    canonicalizeTitle(output.input.title),
  ]);
  const usable = output.candidates
    .slice(0, 3)
    .filter((c) => isUsable(c, inputCanonicals));

  const settlements = await Promise.allSettled(
    usable.map((c) => verifyCandidate(c)),
  );
  for (let i = 0; i < settlements.length; i++) {
    const s = settlements[i]!;
    const c = usable[i]!;
    if (s.status === "rejected") {
      logger.warn({ title: c.title, err: s.reason }, "quickRec: search failed");
      continue;
    }
    const row = s.value;
    if (row && !matchesKnown(row.normalizedData.title, inputCanonicals)) {
      return { cacheRow: row, why: c.why.trim() };
    }
  }
  logger.info(
    { candidates: output.candidates.map((c) => c.title) },
    "quickRec: no candidate verified",
  );
  return null;
}

function isUsable(c: Candidate, inputCanonicals: Set<string>): boolean {
  if (matchesKnown(c.title, inputCanonicals)) return false;
  if (/[—–]/.test(c.why)) return false;
  return c.why.trim().split(/\s+/).length <= WHY_MAX_WORDS;
}

/**
 * Real-title check, same source of truth as collectRealCandidates: the
 * adapter search via searchAndCacheByTitle. Stricter than the batch pipeline
 * because we return exactly one pick: the hit must be the same work by
 * canonical title, and within a year of the model's claim when both are known.
 */
async function verifyCandidate(c: Candidate): Promise<MediaCacheRow | null> {
  const hits = await searchAndCacheByTitle(c.mediaType, c.title);
  const want = canonicalizeTitle(c.title);
  return (
    hits.find((h) => {
      if (canonicalizeTitle(h.normalizedData.title) !== want) return false;
      const year = h.normalizedData.year;
      return c.year == null || year == null || Math.abs(year - c.year) <= 1;
    }) ?? null
  );
}
