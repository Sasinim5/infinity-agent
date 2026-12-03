import type { ModelPort } from "../model/port";
import type { AgentStore, TopicRow } from "../store/db";
import { parseTopicCard } from "../topics/topics";
import { extractFirstJsonObject } from "../util/text";

const CONTAMINATION_PROMPT = `你是"串台"检测器。判断【当前回答】是否串台。

串台的定义：当前回答（含推理过程）出现了来自其他话题的内容，而当前话题的用户没有要求引用它。
串台类型：
1. 信息泄漏：出现其他话题特有的事实、名称、数字、文件
2. 前提迁移：把其他话题的约束、决定、假设当成当前话题的前提
3. 联想延续：主动关联、对比或延续其他话题的讨论
4. 方向偏移：回答实际上在解决另一个话题的问题
不属于串台：用户明确要求跨话题引用；两个话题共有的通用知识；用户级偏好（语言、风格等）；来自当前话题自身历史的内容。

【当前话题】{当前主题卡片 + 最近 3 条用户消息}
【其他近期话题】{最近活跃的 3 个其他主题的卡片}
【当前回答】{回答正文}
【推理过程】{reasoning，没有则留空}

只输出 JSON：
{
  "contaminated": true | false,
  "type": "信息泄漏" | "前提迁移" | "联想延续" | "方向偏移" | null,
  "evidence": "回答中串台的原文片段",
  "source_topic": "被串入的话题标题",
  "in_reasoning_only": true | false,
  "severity": "high" | "low"
}`;

export async function runContaminationCheck(input: {
  model: ModelPort | null;
  store: AgentStore;
  sessionId: string;
  currentTopic: TopicRow | null;
}): Promise<string> {
  if (!input.currentTopic) {
    return "No active topic.";
  }
  if (!input.model?.available) {
    return "Model unavailable: cannot run /debug check without API key.";
  }

  const topic = input.currentTopic;
  const card = parseTopicCard(topic);
  const userRows = input.store.getLastNUserMessages(topic.id, 3).reverse();
  const otherCards = input.store
    .getRecentOtherTopicCards(input.sessionId, topic.id, 3)
    .map((t) => parseTopicCard(t));
  const lastAssistant = input.store.getLastAssistantMessage(topic.id);

  if (!lastAssistant) {
    return "No assistant answer in current topic yet.";
  }

  const payload = {
    current_topic: {
      title: card.title,
      summary: card.summary,
      last_3_user_messages: userRows.map((m) => m.content),
    },
    other_recent_topics: otherCards,
    current_answer: lastAssistant.content,
    reasoning: lastAssistant.reasoning ?? "",
  };

  const completion = await input.model.complete([
    {
      role: "user",
      content: `${CONTAMINATION_PROMPT}\n\n${JSON.stringify(payload, null, 2)}`,
    },
  ]);
  const jsonText = extractFirstJsonObject(completion.text);
  if (!jsonText) {
    return `Could not parse detector output.\nRaw:\n${completion.text}`;
  }
  try {
    const parsed = JSON.parse(jsonText);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return `Invalid detector JSON.\nRaw:\n${completion.text}`;
  }
}
