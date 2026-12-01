import { describe, it, expect } from "vitest";
import {
  parseAgyModelsOutput,
  FALLBACK_MODELS,
  getEffectiveEffortForModel,
  buildConfigOptionsForModel,
  resolveCompatibleModel,
  ALL_THINKING_LEVELS,
} from "../src/protocol.js";

describe("Dynamic Model & Effort Discovery", () => {
  const sampleAgyOutput = `Fetching available models...
gemini-3.7-flash-high\tGemini 3.7 Flash (High)
gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)
gemini-3.7-flash-low\tGemini 3.7 Flash (Low)
gemini-3.6-flash-high\tGemini 3.6 Flash (High)
gemini-3.1-pro-high\tGemini 3.1 Pro (High)
gemini-3.1-pro-low\tGemini 3.1 Pro (Low)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)
claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;

  it("should parse tab-separated agy models output and extract per-model supported efforts", () => {
    const models = parseAgyModelsOutput(sampleAgyOutput);

    expect(models.length).toBe(6);

    const g37 = models.find((m) => m.modelId === "gemini-3.7-flash");
    expect(g37).toBeDefined();
    expect(g37?.supportedEfforts).toEqual(["high", "medium", "low"]);

    const g31 = models.find((m) => m.modelId === "gemini-3.1-pro");
    expect(g31).toBeDefined();
    expect(g31?.supportedEfforts).toEqual(["high", "low"]); // No medium!

    const claude = models.find((m) => m.modelId === "claude-sonnet-4-6");
    expect(claude).toBeDefined();
    expect(claude?.supportedEfforts).toEqual([]); // No effort options

    const gpt = models.find((m) => m.modelId === "gpt-oss-120b");
    expect(gpt).toBeDefined();
    expect(gpt?.supportedEfforts).toEqual(["medium"]);
  });

  it("should resolve effective effort per model correctly", () => {
    const models = parseAgyModelsOutput(sampleAgyOutput);

    // Claude does not support effort -> undefined
    expect(getEffectiveEffortForModel("claude-sonnet-4-6", "high", models)).toBeUndefined();
    expect(getEffectiveEffortForModel("claude-opus-4-6-thinking", "low", models)).toBeUndefined();

    // Gemini 3.1 Pro only supports high and low. If medium requested, fallback to high
    expect(getEffectiveEffortForModel("gemini-3.1-pro", "medium", models)).toBe("high");
    expect(getEffectiveEffortForModel("gemini-3.1-pro", "low", models)).toBe("low");
    expect(getEffectiveEffortForModel("gemini-3.1-pro", "high", models)).toBe("high");

    // Gemini 3.7 supports high, medium, low
    expect(getEffectiveEffortForModel("gemini-3.7-flash", "medium", models)).toBe("medium");
    expect(getEffectiveEffortForModel("gemini-3.7-flash", "low", models)).toBe("low");
  });

  it("should build reactive configOptions tailored to the active model", () => {
    const models = parseAgyModelsOutput(sampleAgyOutput);

    // Claude -> empty configOptions (no thinking selector)
    const claudeOptions = buildConfigOptionsForModel("claude-sonnet-4-6", "high", models);
    expect(claudeOptions).toEqual([]);

    // Gemini 3.1 Pro -> select option with only Low and High (no Medium)
    const g31Options = buildConfigOptionsForModel("gemini-3.1-pro", "high", models);
    expect(g31Options.length).toBe(1);
    expect(g31Options[0].options.map((o) => o.value)).toEqual(["high", "low"]);

    // Gemini 3.7 Flash -> select option with High, Medium, Low
    const g37Options = buildConfigOptionsForModel("gemini-3.7-flash", "medium", models);
    expect(g37Options.length).toBe(1);
    expect(g37Options[0].options.map((o) => o.value)).toEqual(["high", "medium", "low"]);
    expect(g37Options[0].currentValue).toBe("medium");
  });

  it("parses xhigh effort variants and orchestrator models without effort flags", () => {
    const v1521Output = `Fetching available models...
gemini-4-neon-high             Gemini 4 Neon (High)
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)
gemini-4-neon-medium           Gemini 4 Neon (Medium)
gemini-4-neon-low              Gemini 4 Neon (Low)
gemini-4-carbon-medium         Gemini 4 Carbon (Medium)
gemini-4-carbon-high           Gemini 4 Carbon (High)
gemini-4-carbon-low            Gemini 4 Carbon (Low)
gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh        Gemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon   Orchestrator (Neon)
gemini-pro-orchestrator        Orchestrator (Carbon)
gemini-pro-orchestrator-argon  Orchestrator (Argon)
claude-opus-5-5-low            Claude Opus 5.5 (Low)
claude-opus-5-5-medium         Claude Opus 5.5 (Medium)
claude-opus-5-5-high           Claude Opus 5.5 (High)
claude-sonnet-5-5-low          Claude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high         Claude Sonnet 5.5 (High)
`;
    const models = parseAgyModelsOutput(v1521Output);
    expect(models.length).toBe(8);

    const neon = models.find((m) => m.modelId === "gemini-4-neon");
    expect(neon?.supportedEfforts).toEqual(["high", "xhigh", "medium", "low"]);
    expect(getEffectiveEffortForModel("gemini-4-neon", "xhigh", models)).toBe("xhigh");
    expect(ALL_THINKING_LEVELS["xhigh"]?.name).toBe("XHigh");

    const orch = models.find((m) => m.modelId === "gemini-pro-orchestrator-argon");
    expect(orch).toBeDefined();
    expect(orch?.supportedEfforts).toEqual([]);
    expect(getEffectiveEffortForModel("gemini-pro-orchestrator-argon", "high", models)).toBeUndefined();
    expect(buildConfigOptionsForModel("gemini-pro-orchestrator-argon", "high", models)).toEqual([]);

    // Retired model migration resolves gemini-4-argon and gemini-3.8-flash to active live models
    const argonResolved = resolveCompatibleModel("gemini-4-argon", models);
    expect(argonResolved.migratedFrom).toBe("gemini-4-argon");
    expect(argonResolved.model?.modelId).toBe("gemini-4-neon");

    const flashResolved = resolveCompatibleModel("gemini-3.8-flash", models);
    expect(flashResolved.migratedFrom).toBe("gemini-3.8-flash");
    expect(flashResolved.model?.modelId).toBe("gemini-4-carbon");

    // Unknown non-retired models stay null
    expect(resolveCompatibleModel("nonexistent-model", models).model).toBeNull();
  });
});
