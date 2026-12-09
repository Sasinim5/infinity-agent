import { describe, expect, test } from "bun:test";
import {
  HISTORY_WINDOW_TRIM_RATIO,
  selectSteppedHistoryWindow,
  type MessageRow,
} from "../src/store/db";

function makeMessage(id: number, tokenEstimate: number, role: MessageRow["role"] = "user"): MessageRow {
  return {
    id,
    session_id: "s",
    topic_id: "t",
    role,
    origin: "user",
    content: `m${id}`,
    reasoning: null,
    created_at: "2026-01-01T00:00:00.000Z",
    token_estimate: tokenEstimate,
    compacted: 0,
    meta_json: null,
  };
}

describe("selectSteppedHistoryWindow", () => {
  test("keeps all messages under budget", () => {
    const rows = [makeMessage(1, 10), makeMessage(2, 10), makeMessage(3, 10)];
    const result = selectSteppedHistoryWindow({
      rows,
      tokenBudget: 40,
      anchorMessageId: null,
      trimRatio: HISTORY_WINDOW_TRIM_RATIO,
    });
    expect(result.anchorMessageId).toBe(1);
    expect(result.rows.map((row) => row.id)).toEqual([1, 2, 3]);
  });

  test("trims to ratio budget and keeps anchor fixed across next turn", () => {
    const initialRows = [
      makeMessage(1, 10),
      makeMessage(2, 10),
      makeMessage(3, 10),
      makeMessage(4, 10),
      makeMessage(5, 10),
      makeMessage(6, 10),
      makeMessage(7, 10),
    ];
    const trimmed = selectSteppedHistoryWindow({
      rows: initialRows,
      tokenBudget: 50,
      anchorMessageId: 1,
      trimRatio: HISTORY_WINDOW_TRIM_RATIO,
    });
    expect(trimmed.anchorMessageId).toBe(5);
    expect(trimmed.rows.map((row) => row.id)).toEqual([5, 6, 7]);

    const nextTurn = selectSteppedHistoryWindow({
      rows: [...initialRows, makeMessage(8, 10)],
      tokenBudget: 50,
      anchorMessageId: trimmed.anchorMessageId,
      trimRatio: HISTORY_WINDOW_TRIM_RATIO,
    });
    expect(nextTurn.anchorMessageId).toBe(5);
    expect(nextTurn.rows.map((row) => row.id)).toEqual([5, 6, 7, 8]);
  });

  test("excludeIds are filtered but do not change anchor movement", () => {
    const rows = [
      makeMessage(1, 10),
      makeMessage(2, 10),
      makeMessage(3, 10),
      makeMessage(4, 10),
      makeMessage(5, 10),
      makeMessage(6, 10),
    ];
    const result = selectSteppedHistoryWindow({
      rows,
      tokenBudget: 50,
      anchorMessageId: 1,
      excludeIds: [6],
      trimRatio: HISTORY_WINDOW_TRIM_RATIO,
    });
    expect(result.anchorMessageId).toBe(4);
    expect(result.rows.map((row) => row.id)).toEqual([4, 5]);
  });
});
