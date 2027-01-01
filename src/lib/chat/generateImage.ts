/**
 * 传输无关的图片生成逻辑
 *
 * 由服务端路由和浏览器直连两条路径共用。
 * 该模块必须保持同构：不得引入 server-only 模块或 Node API。
 */

import type { GoogleGenAI } from "@google/genai";
import { v7 as uuidv7 } from "uuid";
import type { Attachment } from "@/types";
import type {
  ProviderRuntimeConfig,
  SafeUrlPolicy,
} from "../security/urlPolicy";
import {
  getImagineArtOutboundPolicy,
  getProviderApiKey,
  normalizeProviderBaseUrl,
} from "../security/urlPolicy";
import {
  isGoogleProviderType,
  isImagineArtProviderType,
  isOpenAIProviderType,
} from "../providers/providerTypes";
import {
  type ProviderImageAttachment,
  uploadGoogleImageFiles,
} from "../providers/imageFiles";
import { convertAttachmentsToGemini } from "../utils/attachments";
import { normalizeGeneratedImageAttachments } from "../utils/generatedImages";

export interface GenerateImageOptions {
  provider: ProviderRuntimeConfig;
  modelName: string;
  prompt: string;
  imageCount?: number;
  attachments?: ProviderImageAttachment[];
  signal?: AbortSignal;
}

/**
 * 由调用方注入的运行时。
 *
 * 服务端使用 safeFetchJson 与 ProviderFactory；浏览器使用平台 fetch 并跳过出站校验。
 */
export interface ImageGenerationRuntime {
  beforeDispatch?: () => Promise<void>;
  assertOutboundAllowed: (
    provider: ProviderRuntimeConfig,
    signal?: AbortSignal,
  ) => Promise<void>;
  createGoogleClient: (provider: ProviderRuntimeConfig) => GoogleGenAI;
  fetchJson: (
    url: string,
    init: RequestInit,
    policy?: SafeUrlPolicy,
  ) => Promise<{ response: Response; data: any }>;
}

export type GenerateImageResult =
  | { ok: true; images: Attachment[]; message: string }
  | { ok: false; status: number; error: string };

function appendOpenAIEditImages(
  formData: FormData,
  attachments: ProviderImageAttachment[],
) {
  const images = attachments.filter((attachment) =>
    attachment.mimeType.toLowerCase().startsWith("image/"),
  );
  if (images.length === 0) return false;

  for (const [index, attachment] of images.entries()) {
    if (!attachment.file) {
      throw new Error("Image editing requires uploaded image files.");
    }
    formData.append(
      "image",
      attachment.file,
      attachment.fileName || `edit-source-${index + 1}.png`,
    );
  }

  return true;
}

async function generateOpenAIImage(
  options: GenerateImageOptions,
  runtime: ImageGenerationRuntime,
): Promise<GenerateImageResult> {
  const { provider, modelName, prompt, imageCount, attachments, signal } =
    options;

  const apiKey = getProviderApiKey(provider);
  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      error: "OpenAI API key is not configured",
    };
  }

  const baseUrl = normalizeProviderBaseUrl(provider.baseUrl, provider.type);
  const isEditRequest = Boolean(attachments?.length);
  const url = `${baseUrl}/images/${isEditRequest ? "edits" : "generations"}`;
  const shouldRequestBase64Response = provider.type === "OpenAI";

  await runtime.beforeDispatch?.();
  const { response, data } = isEditRequest
    ? await (async () => {
        const formData = new FormData();
        formData.append("model", modelName);
        formData.append("prompt", prompt);
        if (imageCount) formData.append("n", String(imageCount));
        formData.append("size", "1024x1024");
        if (shouldRequestBase64Response) {
          formData.append("response_format", "b64_json");
        }
        if (!appendOpenAIEditImages(formData, attachments || [])) {
          throw new Error("Image editing requires at least one image.");
        }
        return runtime.fetchJson(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
          body: formData,
          signal,
        });
      })()
    : await runtime.fetchJson(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelName,
          prompt: prompt,
          ...(imageCount ? { n: imageCount } : {}),
          size: "1024x1024",
          ...(shouldRequestBase64Response
            ? { response_format: "b64_json" }
            : {}),
        }),
        signal,
      });

  if (!response.ok) {
    throw new Error(
      `OpenAI Image Error: ${data.error?.message || response.statusText}`,
    );
  }

  if (data.data && data.data.length > 0) {
    const images = normalizeGeneratedImageAttachments(
      data.data.map((item: any) => ({
        id: uuidv7(),
        mimeType: "image/png",
        data: item.b64_json,
        url: item.url,
        fileName: `generated-${Date.now()}.png`,
      })),
    );

    if (images.length > 0) {
      return {
        ok: true,
        images,
        message: `${isEditRequest ? "Edited" : "Generated"} ${images.length} image(s) for prompt: "${prompt}"`,
      };
    }
  }

  return { ok: true, images: [], message: "No images generated." };
}

async function generateGoogleImage(
  options: GenerateImageOptions,
  runtime: ImageGenerationRuntime,
): Promise<GenerateImageResult> {
  const { provider, modelName, prompt, imageCount, attachments, signal } =
    options;

  await runtime.assertOutboundAllowed(provider, signal);
  const ai = runtime.createGoogleClient(provider);

  if (attachments?.length) {
    const prepared = await uploadGoogleImageFiles(
      ai,
      [],
      attachments,
      signal,
      runtime.beforeDispatch,
    );
    try {
      await runtime.beforeDispatch?.();
      const response: any = await ai.models.generateContent({
        model: modelName,
        contents: {
          parts: [
            { text: prompt },
            ...(convertAttachmentsToGemini(prepared.attachments) as any[]),
          ],
        },
        config: {
          responseModalities: ["TEXT", "IMAGE"],
          abortSignal: signal,
        },
      });
      const parts = response.candidates?.[0]?.content?.parts || [];
      const images = normalizeGeneratedImageAttachments(
        parts
          .filter((part: any) => part.inlineData)
          .map((part: any) => ({
            id: uuidv7(),
            mimeType: part.inlineData.mimeType || "image/png",
            data: part.inlineData.data,
            fileName: `gemini-edit-${Date.now()}.png`,
          })),
      );
      const text = parts
        .map((part: any) => (typeof part.text === "string" ? part.text : ""))
        .join("")
        .trim();

      if (images.length > 0) {
        return {
          ok: true,
          images,
          message: text || `Generated image for: "${prompt}"`,
        };
      }

      return {
        ok: true,
        images: [],
        message: text || "No images generated.",
      };
    } finally {
      await prepared.cleanup();
    }
  }

  await runtime.beforeDispatch?.();
  const response: any = await ai.models.generateImages({
    model: modelName,
    prompt: prompt,
    config: {
      ...(imageCount ? { numberOfImages: imageCount } : {}),
      aspectRatio: "1:1",
      abortSignal: signal,
    },
  });

  if (response.generatedImages && response.generatedImages.length > 0) {
    const images = normalizeGeneratedImageAttachments(
      response.generatedImages.map((img: any) => ({
        id: uuidv7(),
        mimeType: img.image?.mimeType || "image/png",
        data: img.image?.imageBytes,
        fileName: `imagen-${Date.now()}.png`,
      })),
    );

    if (images.length > 0) {
      return {
        ok: true,
        images,
        message: `Generated image for: "${prompt}"`,
      };
    }
  }

  return { ok: true, images: [], message: "No images generated." };
}

const IMAGINEART_POLL_INTERVAL_MS = 3_000;
const IMAGINEART_POLL_TIMEOUT_MS = 10 * 60_000;
const IMAGINEART_MAX_PROMPT_CHARS = 2_000;
const IMAGINEART_MAX_IMAGE_COUNT = 4;

function getImagineArtErrorMessage(data: any, fallback: string): string {
  const message =
    data?.message ||
    data?.error?.message ||
    data?.data?.message ||
    data?.data?.error?.message ||
    data?.data?.error;
  return typeof message === "string" && message.trim()
    ? message.trim().slice(0, 500)
    : fallback;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function generateImagineArtImage(
  options: GenerateImageOptions,
  runtime: ImageGenerationRuntime,
): Promise<GenerateImageResult> {
  const { provider, modelName, prompt, imageCount, attachments, signal } =
    options;

  const apiKey = getProviderApiKey(provider);
  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      error: "ImagineArt API key is not configured",
    };
  }

  if (!prompt.trim() || prompt.length > IMAGINEART_MAX_PROMPT_CHARS) {
    return {
      ok: false,
      status: 400,
      error: `ImagineArt prompts must be 1-${IMAGINEART_MAX_PROMPT_CHARS} characters`,
    };
  }

  // Edit models take public HTTPS image URLs. Local files are not uploaded
  // anywhere by this provider, so reject them instead of silently dropping
  // the attachment and generating from the prompt alone.
  const imageUrls: string[] = [];
  for (const attachment of attachments || []) {
    if (!attachment.mimeType.toLowerCase().startsWith("image/")) continue;
    if (!attachment.url?.startsWith("https://")) {
      return {
        ok: false,
        status: 400,
        error:
          "ImagineArt image editing needs public HTTPS image URLs; local image files are not uploaded",
      };
    }
    imageUrls.push(attachment.url);
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeProviderBaseUrl(provider.baseUrl, provider.type);
  } catch {
    return {
      ok: false,
      status: 400,
      error: "ImagineArt provider URL must be https://api.imagine.art/v1",
    };
  }

  const policy = getImagineArtOutboundPolicy();
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  const count = Math.min(
    IMAGINEART_MAX_IMAGE_COUNT,
    Math.max(1, Math.floor(imageCount || 1)),
  );
  const images: Attachment[] = [];

  await runtime.assertOutboundAllowed(provider, signal);

  for (let index = 0; index < count; index++) {
    await runtime.beforeDispatch?.();
    const submitted = await runtime.fetchJson(
      `${baseUrl}/image/generate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelName,
          input: {
            prompt,
            ...(imageUrls.length ? { image_urls: imageUrls } : {}),
          },
        }),
        signal,
      },
      policy,
    );
    if (!submitted.response.ok) {
      throw new Error(
        `ImagineArt Image Error: ${getImagineArtErrorMessage(submitted.data, submitted.response.statusText)}`,
      );
    }

    let generation = submitted.data?.data;
    const generationId = generation?.id;
    if (!generationId || typeof generationId !== "string") {
      throw new Error("ImagineArt did not return a generation id");
    }

    const deadline = Date.now() + IMAGINEART_POLL_TIMEOUT_MS;
    let delayMs = IMAGINEART_POLL_INTERVAL_MS;
    while (
      generation?.status === "pending" ||
      generation?.status === "processing"
    ) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `ImagineArt generation ${generationId} was still running after 10 minutes. Check it in your ImagineArt API history.`,
        );
      }
      await sleep(Math.min(delayMs, remainingMs), signal);
      delayMs = IMAGINEART_POLL_INTERVAL_MS;

      const polled = await runtime.fetchJson(
        `${baseUrl}/generations/${encodeURIComponent(generationId)}/status`,
        { method: "GET", headers, signal },
        policy,
      );
      if (polled.response.status === 429) {
        const retryAfter = Number(polled.response.headers.get("Retry-After"));
        delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(Math.max(retryAfter * 1_000, 1_000), 30_000)
            : IMAGINEART_POLL_INTERVAL_MS;
        continue;
      }
      if (!polled.response.ok) {
        throw new Error(
          `ImagineArt Image Error: ${getImagineArtErrorMessage(polled.data, polled.response.statusText)}`,
        );
      }
      generation = polled.data?.data;
    }

    if (generation?.status === "failed") {
      throw new Error(
        getImagineArtErrorMessage(
          { data: generation },
          "ImagineArt generation failed. Failed generations are refunded.",
        ),
      );
    }
    if (generation?.status !== "completed") {
      throw new Error(
        `ImagineArt generation ${generationId} ended with an unexpected status`,
      );
    }

    const outputs = Array.isArray(generation.images) ? generation.images : [];
    const completed = normalizeGeneratedImageAttachments(
      outputs.map((item: any) => ({
        id: uuidv7(),
        mimeType: "image/png",
        url: typeof item === "string" ? item : item?.url,
        fileName: `imagineart-${Date.now()}.png`,
      })),
    );
    if (completed.length === 0) {
      throw new Error(
        "ImagineArt generation completed without a usable image URL",
      );
    }
    images.push(...completed);
  }

  return {
    ok: true,
    images,
    message: `${imageUrls.length ? "Edited" : "Generated"} ${images.length} image(s) for prompt: "${prompt}"`,
  };
}

export async function generateImage(
  options: GenerateImageOptions,
  runtime: ImageGenerationRuntime,
): Promise<GenerateImageResult> {
  const { provider } = options;

  if (isOpenAIProviderType(provider.type)) {
    return generateOpenAIImage(options, runtime);
  }

  if (isGoogleProviderType(provider.type)) {
    return generateGoogleImage(options, runtime);
  }

  if (isImagineArtProviderType(provider.type)) {
    return generateImagineArtImage(options, runtime);
  }

  return {
    ok: false,
    status: 400,
    error: `${provider.type} does not support image generation`,
  };
}
