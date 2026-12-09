import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface RuntimeState {
  /** Last selected main model as "provider/modelId" (persisted across restarts). */
  mainModel?: string;
  /** Last selected workspace/session in the UI. */
  currentSessionId?: string;
  /** Last selected topic per session in the UI. */
  viewTopicBySession?: Record<string, string>;
}

const FILE_NAME = "runtime-state.json";

export async function loadRuntimeState(dataDirAbs: string): Promise<RuntimeState> {
  try {
    const raw = await readFile(join(dataDirAbs, FILE_NAME), "utf8");
    const parsed = JSON.parse(raw) as RuntimeState;
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveRuntimeState(
  dataDirAbs: string,
  state: RuntimeState,
): Promise<void> {
  try {
    await mkdir(dataDirAbs, { recursive: true });
    await writeFile(join(dataDirAbs, FILE_NAME), JSON.stringify(state, null, 2), "utf8");
  } catch {
    // state persistence must never break the app
  }
}
