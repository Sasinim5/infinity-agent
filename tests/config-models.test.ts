import { describe, expect, test } from "bun:test";
import { mergeConfig } from "../src/config";
import { createModel } from "../src/model/factory";

const catalogOnlyAux = {
  provider: "kimi-code-plan-cn",
  model: "k3.2-flash",
};

describe("model selection loading", () => {
  test("preserves an aux provider that is supplied later by the models.dev catalog", () => {
    const config = mergeConfig({
      models: {
        main: { provider: "kimi-code-cn", model: "kimi-for-coding" },
        aux: catalogOnlyAux,
      },
    });

    // Regression: config parsing used to replace this with
    // kimi-code-cn/kimi-for-coding because the catalog was not loaded yet.
    expect(config.models.aux).toEqual(catalogOnlyAux);
  });

  test("resolves the preserved aux selection through the merged provider state", () => {
    const config = mergeConfig({ models: { aux: catalogOnlyAux } });
    const resolved = createModel("aux", config, undefined, {
      resolveProvider: (providerName) =>
        providerName === catalogOnlyAux.provider
          ? {
              type: "openai-compatible",
              baseURL: "https://catalog-provider.invalid/v1",
              apiKeyEnv: "",
              headers: {},
              models: { [catalogOnlyAux.model]: {} },
            }
          : null,
    });

    expect(resolved.providerName).toBe(catalogOnlyAux.provider);
    expect(resolved.modelId).toBe(catalogOnlyAux.model);
  });

  test("keeps the existing fallback for an unknown configured main provider", () => {
    const config = mergeConfig({
      models: {
        main: { provider: "provider-that-does-not-exist", model: "unknown" },
        aux: catalogOnlyAux,
      },
    });

    expect(config.models.main).toMatchObject({
      provider: "kimi-code-cn",
      model: "kimi-for-coding",
    });
    expect(config.models.aux).toEqual(catalogOnlyAux);
  });
});
