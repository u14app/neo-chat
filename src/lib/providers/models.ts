import { PROVIDER_MODEL_LIMITS } from "@/config/limits";
import type { ProviderType } from "@/types";
import {
  isGoogleProviderType,
  isImagineArtProviderType,
} from "./providerTypes";

export function normalizeProviderModelId(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const modelId = value.trim().replace(/^models\//, "");
  if (!modelId) return null;

  return modelId.slice(0, PROVIDER_MODEL_LIMITS.maxModelIdChars);
}

export function extractProviderModelIds(
  providerType: ProviderType | "Gemini",
  data: any,
): string[] {
  const isGoogle = isGoogleProviderType(providerType);
  const isImagineArt = isImagineArtProviderType(providerType);
  const models = isGoogle ? data?.models : data?.data;
  if (!Array.isArray(models)) return [];

  const seen = new Set<string>();
  const result: string[] = [];

  for (const model of models) {
    if (isImagineArt) {
      // ImagineArt is image-only here. Skip video, deprecated, and
      // edit/upscale models whose required inputs go beyond a prompt;
      // those need public image URLs Neo Chat does not upload for them.
      const inputs = model?.inputs;
      if (
        model?.type !== "image" ||
        model?.deprecated_at ||
        !Array.isArray(inputs) ||
        inputs.some((input: any) => input?.required && input?.name !== "prompt")
      ) {
        continue;
      }
    }

    if (isGoogle) {
      const methods = model?.supportedGenerationMethods;
      if (!Array.isArray(methods) || !methods.includes("generateContent")) {
        continue;
      }
    }

    const modelId = normalizeProviderModelId(
      isGoogle ? model?.name : model?.id,
    );
    if (!modelId || seen.has(modelId)) continue;

    seen.add(modelId);
    result.push(modelId);

    if (result.length >= PROVIDER_MODEL_LIMITS.maxModels) break;
  }

  return result;
}
