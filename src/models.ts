export type Protocol = "chat" | "responses";
export type Provider = "zen" | "mercury" | "tokenrouter" | "orcarouter" | "openrouter" | "apinex" | "outrun" | "bansos";

export interface MeteorModel {
  key: string;
  name: string;
  zenId: string;
  apiModel: string;
  protocol: Protocol;
  provider: Provider;
  baseUrl?: string;
  description: string;
  /** Input types the model accepts besides text. Uploads of other types are blocked in the app. */
  inputs: Array<"image" | "video" | "file">;
}

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";

export const BANSOS_BASE_URL = "https://bansos.gratis/v1";

export const MODELS: Record<string, MeteorModel> = {
  "glm-5.4": {
    key: "glm-5.4",
    name: "Mercur 1.0",
    zenId: "glm-5.4",
    apiModel: "glm-5.4",
    protocol: "chat",
    provider: "bansos",
    baseUrl: BANSOS_BASE_URL,
    description: "Mercur 1.0 — GLM 5.4 via Bansos",
    inputs: [],
  },
  "gpt-6.2-astra": {
    key: "gpt-6.2-astra",
    name: "astra Jupiter 1.0",
    zenId: "gpt-6.2-astra",
    apiModel: "gpt-6.2-astra",
    protocol: "chat",
    provider: "bansos",
    baseUrl: BANSOS_BASE_URL,
    description: "astra Jupiter 1.0 — GPT 6.2 Astra via Bansos",
    inputs: [],
  },
};

// Models that were removed, mapped to their replacement so saved settings keep working.
const RETIRED_MODELS: Record<string, string> = {
  "sunlight-2": "glm-5.4",
  "sunlight-2.1": "glm-5.4",
  "sunlight-2-pro": "glm-5.4",
  "sunlight-2-lite": "glm-5.4",
};

// Reasoning efforts exposed in the UI; unsupported provider values are not forwarded.
// "" = Default (model default, nothing sent). Ordered low → high.
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;
export type ReasoningEffortValue = (typeof REASONING_EFFORTS)[number];
export const REASONING_EFFORT_LABELS: Record<ReasoningEffortValue, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
};

export const DEFAULT_MODEL = "glm-5.4";

export function resolveModel(input: string | undefined): MeteorModel {
  if (!input) return MODELS[DEFAULT_MODEL];
  const normalized = input.toLowerCase().replace(/^meteor\//, "");
  if (MODELS[normalized]) return MODELS[normalized];
  if (RETIRED_MODELS[normalized]) return MODELS[RETIRED_MODELS[normalized]];
  for (const m of Object.values(MODELS)) {
    if (
      normalized === m.name.toLowerCase() ||
      normalized.replace(/\s+/g, "-") === m.name.toLowerCase().replace(/\s+/g, "-") ||
      normalized === m.zenId ||
      normalized === m.apiModel ||
      normalized.endsWith(m.apiModel)
    ) {
      return m;
    }
  }
  throw new Error(
    `Unknown model "${input}". Available: ${Object.values(MODELS).map((m) => `${m.key} (${m.name})`).join(", ")}`,
  );
}