import type { RouterConfig } from "../config";
import type { UnifiedSimilarityBackend } from "../embed/index";
import type { ModelPort } from "../model/port";
import type {
  AgentStore,
  RouteAction,
  RouteCandidate,
  RouteMethod,
  TopicRow,
} from "../store/db";
import { blobToFloat32 } from "../store/vectors";
import { extractFirstJsonObject, normalizeText } from "../util/text";
import { buildTopicRepresentationText, parseTopicCard } from "../topics/topics";

const ACK_SET = new Set([
  "ok",
  "okay",
  "yes",
  "no",
  "thanks",
  "continue",
  "go on",
  "好",
  "好的",
  "嗯",
  "继续",
  "是",
  "是的",
  "对",
  "可以",
  "行",
  "谢谢",
]);

const REFERENCE_WORDS = [
  "那个",
  "上次",
  "之前",
  "that",
  "previous",
  "earlier",
];

// The assistant_question stay rule must yield when there is positive evidence
// the message belongs elsewhere: another topic matches at least this well.
const RULE_YIELD_FLOOR = 0.05;
// Messages shorter than this are treated as answers to the assistant's
// question, never as independent questions.
const INDEPENDENT_QUESTION_MIN_LENGTH = 6;
const QUESTION_MARKERS = [
  "什么",
  "怎么",
  "怎样",
  "为什么",
  "为啥",
  "多少",
  "哪里",
  "哪个",
  "哪些",
  "谁",
  "？",
  "?",
  "what",
  "how",
  "why",
  "which",
  "who",
];

export interface RouterDecision {
  action: RouteAction;
  topicId: string | null;
  method: RouteMethod;
  candidates: RouteCandidate[];
  reason: string;
  score: number | null;
}

interface RouterInput {
  sessionId: string;
  currentTopicId: string | null;
  message: string;
  previousAssistantAskedQuestion: boolean;
  /** Skip the LLM fallback paths (lightweight decisions, e.g. route.preview). */
  skipLlmFallback?: boolean;
}

function containsReferenceWords(message: string): boolean {
  const lowered = message.toLowerCase();
  return REFERENCE_WORDS.some((word) => lowered.includes(word));
}

function looksLikeAck(message: string): boolean {
  const cleaned = normalizeText(message).toLowerCase();
  const ackKey = cleaned.replace(/[。！!.~，,？?\s]+$/gu, "");
  return cleaned.length <= 2 || ACK_SET.has(ackKey);
}

function looksLikeIndependentQuestion(normalizedMessage: string): boolean {
  if (normalizedMessage.length < INDEPENDENT_QUESTION_MIN_LENGTH) {
    return false;
  }
  const lowered = normalizedMessage.toLowerCase();
  return QUESTION_MARKERS.some((marker) => lowered.includes(marker));
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) {
    return 0;
  }
  if (score < 0) {
    return 0;
  }
  if (score > 1) {
    return 1;
  }
  return score;
}

function truncateForPrompt(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}...`;
}

export class Router {
  private readonly store: AgentStore;
  private readonly backend: UnifiedSimilarityBackend;
  private readonly config: RouterConfig;
  private readonly model: ModelPort | null;

  constructor(options: {
    store: AgentStore;
    backend: UnifiedSimilarityBackend;
    config: RouterConfig;
    model: ModelPort | null;
  }) {
    this.store = options.store;
    this.backend = options.backend;
    this.config = options.config;
    this.model = options.model;
  }

  async decide(input: RouterInput): Promise<RouterDecision> {
    const topics = this.store.getRoutingTopics(input.sessionId);
    if (topics.length === 0) {
      return {
        action: "create",
        topicId: null,
        method: "similarity",
        candidates: [],
        reason: "no_topics",
        score: null,
      };
    }

    const normalizedMessage = normalizeText(input.message);
    if (input.currentTopicId && looksLikeAck(input.message)) {
      return {
        action: "stay",
        topicId: input.currentTopicId,
        method: "rule",
        candidates: [],
        reason: "ack_or_short",
        score: null,
      };
    }

    const queryRep = await this.backend.represent(input.message);
    const candidates = await this.rankTopics(queryRep, topics);

    if (candidates.length === 0) {
      return {
        action: "create",
        topicId: null,
        method: "similarity",
        candidates: [],
        reason: "no_candidate_scores",
        score: null,
      };
    }

    const best = candidates[0];
    const current = input.currentTopicId
      ? candidates.find((c) => c.topicId === input.currentTopicId) ?? null
      : null;

    if (
      input.currentTopicId &&
      input.previousAssistantAskedQuestion &&
      normalizedMessage.length <= 20
    ) {
      const bestOther =
        candidates.find((c) => c.topicId !== input.currentTopicId) ?? null;
      const yieldToSimilarity =
        looksLikeIndependentQuestion(normalizedMessage) ||
        (bestOther !== null && bestOther.score >= RULE_YIELD_FLOOR);
      if (!yieldToSimilarity) {
        return {
          action: "stay",
          topicId: input.currentTopicId,
          method: "rule",
          candidates,
          reason: "assistant_question",
          score: null,
        };
      }
    }

    const threshold =
      this.config.newTopicThreshold ?? this.backend.defaultNewTopicThreshold;

    // Low-confidence band: when similarity evidence is too weak to trust the
    // sticky/create defaults, let the LLM arbitrate before deciding.
    // - stickyWouldHold: two topics score within the sticky margin, meaning
    //   similarity cannot separate them (the stay-path analogue of the
    //   ambiguity margin). Auto-staying here repeatedly glued unrelated
    //   messages onto the current topic, so the LLM decides instead.
    // - createWouldSplit: the current topic is the best match but below the
    //   create threshold, so a possible follow-up would be split off
    //   (fragmentation risk, e.g. elliptical follow-ups).
    if (
      input.currentTopicId &&
      current &&
      this.config.llmFallback &&
      !input.skipLlmFallback &&
      this.model?.available
    ) {
      const stickyWouldHold =
        best.topicId !== input.currentTopicId &&
        best.score - current.score < this.config.stickyMargin;
      const createWouldSplit =
        best.topicId === input.currentTopicId && best.score < threshold;
      if (stickyWouldHold || createWouldSplit) {
        const llmResult = await this.decideByLlm(input, candidates);
        if (llmResult) {
          return llmResult;
        }
      }
    }

    if (
      input.currentTopicId &&
      best.topicId !== input.currentTopicId &&
      current &&
      best.score - current.score < this.config.stickyMargin
    ) {
      return {
        action: "stay",
        topicId: input.currentTopicId,
        method: "similarity",
        candidates,
        reason: "sticky_margin",
        score: current.score,
      };
    }

    if (best.score < threshold) {
      return {
        action: "create",
        topicId: null,
        method: "similarity",
        candidates,
        reason: "below_new_topic_threshold",
        score: best.score,
      };
    }

    const second = candidates[1];
    const ambiguous =
      Boolean(second) && best.score - second.score <= this.config.ambiguityMargin;
    const refWords = containsReferenceWords(input.message);

    if ((ambiguous || refWords) && this.config.llmFallback && !input.skipLlmFallback && this.model?.available) {
      const llmResult = await this.decideByLlm(input, candidates);
      if (llmResult) {
        return llmResult;
      }
    }

    if (!input.currentTopicId || best.topicId !== input.currentTopicId) {
      return {
        action: "switch",
        topicId: best.topicId,
        method: "similarity",
        candidates,
        reason: "best_similarity",
        score: best.score,
      };
    }
    return {
      action: "stay",
      topicId: best.topicId,
      method: "similarity",
      candidates,
      reason: "best_is_current",
      score: best.score,
    };
  }

  private async rankTopics(
    queryRepresentation: unknown,
    topics: TopicRow[],
  ): Promise<RouteCandidate[]> {
    const rows: RouteCandidate[] = [];
    for (const topic of topics) {
      const topicRep = await this.getTopicRepresentation(topic);
      const score = this.backend.compare(
        queryRepresentation as never,
        topicRep as never,
      );
      rows.push({
        topicId: topic.id,
        title: topic.title,
        score: clampScore(score),
      });
    }
    rows.sort((a, b) => b.score - a.score);
    return rows;
  }

  private async getTopicRepresentation(topic: TopicRow): Promise<unknown> {
    if (this.backend.kind === "vector") {
      if (topic.vector && topic.vector_model === this.backend.name) {
        const vec = blobToFloat32(topic.vector);
        if (vec) {
          return vec;
        }
      }
    }

    const recent = this.store.getTopicMessages(topic.id, 8).reverse();
    const card = parseTopicCard(topic);
    const text = buildTopicRepresentationText(topic, card, recent);
    return this.backend.represent(text);
  }

  private async decideByLlm(
    input: RouterInput,
    candidates: RouteCandidate[],
  ): Promise<RouterDecision | null> {
    if (!this.model?.available) {
      return null;
    }
    const top = candidates.slice(0, this.config.topK);
    const current = input.currentTopicId
      ? candidates.find((c) => c.topicId === input.currentTopicId) ?? null
      : null;
    const currentTopic = input.currentTopicId
      ? this.store.getTopic(input.currentTopicId)
      : null;
    const currentCard = currentTopic ? parseTopicCard(currentTopic) : null;
    const lastUserInCurrent = input.currentTopicId
      ? this.store.getLastNUserMessages(input.currentTopicId, 1)[0] ?? null
      : null;
    const lastAssistantInCurrent = input.currentTopicId
      ? this.store.getLastAssistantMessage(input.currentTopicId)
      : null;
    const candidateLines: string[] = [];
    for (const candidate of top) {
      const topic = this.store.getTopic(candidate.topicId);
      const card = topic ? parseTopicCard(topic) : null;
      const summary = truncateForPrompt(card?.summary ?? "", 150);
      const title = topic?.title ?? candidate.title;
      candidateLines.push(
        `- id=${candidate.topicId} | title=${title} | summary=${summary || "(empty)"} | score=${candidate.score.toFixed(3)}`,
      );
    }

    const prompt = `You are a router for hidden topic sessions.
Given current user message and candidate topic cards, select one action.
Output JSON only: {"topic_id": string|null, "action":"stay"|"switch"|"create", "reason": string}

Current topic:
id: ${currentTopic?.id ?? input.currentTopicId ?? "null"}
title: ${currentTopic?.title ?? "null"}
summary: ${truncateForPrompt(currentCard?.summary ?? "", 300) || "(empty)"}
Current topic score: ${current?.score ?? "n/a"}

Previous exchange in current topic:
last_user: ${truncateForPrompt(lastUserInCurrent?.content ?? "(none)", 300)}
last_assistant: ${truncateForPrompt(lastAssistantInCurrent?.content ?? "(none)", 300)}

User message:
${input.message}

Candidates:
${candidateLines.join("\n")}

Rules:
- choose "create" when message does not fit existing topics.
- choose "stay" only when topic_id is current topic id.
- choose "switch" for another topic_id.
- If the message is an elliptical follow-up (e.g. '...呢？', 'what about X?') that continues the previous exchange's question pattern, prefer stay.
`;
    try {
      const completion = await this.model.complete([{ role: "user", content: prompt }]);
      const jsonText = extractFirstJsonObject(completion.text);
      if (!jsonText) {
        return null;
      }
      const parsed = JSON.parse(jsonText) as {
        topic_id?: string | null;
        action?: RouteAction;
        reason?: string;
      };
      if (
        parsed.action !== "stay" &&
        parsed.action !== "switch" &&
        parsed.action !== "create"
      ) {
        return null;
      }
      const parsedTopicId = typeof parsed.topic_id === "string" ? parsed.topic_id : null;
      let resultTopicId: string | null = null;
      if (parsed.action === "stay") {
        if (!input.currentTopicId) {
          return null;
        }
        resultTopicId = parsedTopicId ?? input.currentTopicId;
        if (resultTopicId !== input.currentTopicId) {
          return null;
        }
      } else if (parsed.action === "switch") {
        if (!parsedTopicId) {
          return null;
        }
        if (parsedTopicId === input.currentTopicId) {
          return null;
        }
        if (!top.some((c) => c.topicId === parsedTopicId)) {
          return null;
        }
        resultTopicId = parsedTopicId;
      } else {
        if (parsedTopicId !== null) {
          return null;
        }
      }
      return {
        action: parsed.action,
        topicId: resultTopicId,
        method: "llm",
        candidates,
        reason: parsed.reason ?? "llm_fallback",
        score: resultTopicId
          ? candidates.find((c) => c.topicId === resultTopicId)?.score ?? null
          : null,
      };
    } catch {
      return null;
    }
  }
}
