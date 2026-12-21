import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateImage,
  type ImageGenerationRuntime,
} from "../lib/chat/generateImage";
import { extractProviderModelIds } from "../lib/providers/models";
import { normalizeModelProvider } from "../lib/providers/config";
import {
  getDefaultProviderBaseUrl,
  getImagineArtOutboundPolicy,
  getProviderModelsUrl,
  normalizeProviderBaseUrl,
  validateOutboundUrl,
} from "../lib/security/urlPolicy";

vi.mock("server-only", () => ({}));

function jsonResponse(status: number, data: any, headers?: HeadersInit) {
  return {
    response: new Response(JSON.stringify(data), { status, headers }),
    data,
  };
}

function createRuntime(
  fetchJson: ImageGenerationRuntime["fetchJson"],
): ImageGenerationRuntime {
  return {
    assertOutboundAllowed: vi.fn(async () => undefined),
    createGoogleClient: vi.fn(() => {
      throw new Error("Google client should not be created");
    }) as never,
    fetchJson,
  };
}

const provider = {
  type: "ImagineArt" as const,
  apiKey: "test-key",
};

describe("ImagineArt image provider", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("submits and polls until the image is ready (mocked API)", async () => {
    vi.useFakeTimers();
    const fetchJson = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(202, {
          status: "success",
          data: { id: "gen_1", status: "pending" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          status: "success",
          data: { id: "gen_1", status: "processing" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          status: "success",
          data: {
            id: "gen_1",
            status: "completed",
            images: [{ url: "https://cdn.example.com/cat.png" }],
          },
        }),
      );

    const resultPromise = generateImage(
      {
        provider,
        modelName: "imagineart-2.0",
        prompt: "a cat in a library",
      },
      createRuntime(fetchJson),
    );
    await vi.advanceTimersByTimeAsync(6_000);
    const result = await resultPromise;

    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.images).toHaveLength(1);
      expect(result.images[0].url).toBe("https://cdn.example.com/cat.png");
    }

    expect(fetchJson).toHaveBeenCalledTimes(3);
    const [submitUrl, submitInit, submitPolicy] = fetchJson.mock.calls[0];
    expect(submitUrl).toBe("https://api.imagine.art/v1/image/generate");
    expect(submitInit.method).toBe("POST");
    expect(submitInit.headers.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(submitInit.body)).toEqual({
      model: "imagineart-2.0",
      input: { prompt: "a cat in a library" },
    });
    expect(submitPolicy.allowedHosts).toEqual(["api.imagine.art"]);
    expect(submitPolicy.allowedProtocols).toEqual(["https:"]);
    expect(fetchJson.mock.calls[1][0]).toBe(
      "https://api.imagine.art/v1/generations/gen_1/status",
    );
  });

  it("waits out a 429 while polling (mocked API)", async () => {
    vi.useFakeTimers();
    const fetchJson = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(202, { data: { id: "gen_2", status: "pending" } }),
      )
      .mockResolvedValueOnce(
        jsonResponse(429, { message: "slow down" }, { "Retry-After": "5" }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          data: {
            id: "gen_2",
            status: "completed",
            images: [{ url: "https://cdn.example.com/dog.png" }],
          },
        }),
      );

    const resultPromise = generateImage(
      { provider, modelName: "imagineart-1.5", prompt: "a dog" },
      createRuntime(fetchJson),
    );
    await vi.advanceTimersByTimeAsync(8_000);

    await expect(resultPromise).resolves.toMatchObject({ ok: true });
    expect(fetchJson).toHaveBeenCalledTimes(3);
  });

  it("surfaces a failed generation (mocked API)", async () => {
    const fetchJson = vi.fn().mockResolvedValueOnce(
      jsonResponse(202, {
        data: { id: "gen_3", status: "failed", message: "prompt rejected" },
      }),
    );

    await expect(
      generateImage(
        { provider, modelName: "imagineart-2.0", prompt: "nope" },
        createRuntime(fetchJson),
      ),
    ).rejects.toThrow("prompt rejected");
  });

  it("times out after ten minutes of polling (mocked API)", async () => {
    vi.useFakeTimers();
    const fetchJson = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(202, { data: { id: "gen_4", status: "processing" } }),
      );

    const resultPromise = generateImage(
      { provider, modelName: "imagineart-2.0", prompt: "slow" },
      createRuntime(fetchJson),
    );
    const assertion = expect(resultPromise).rejects.toThrow(
      /still running after 10 minutes/,
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await assertion;
  });

  it("requires an API key and a prompt within the API limit", async () => {
    const fetchJson = vi.fn();
    const runtime = createRuntime(fetchJson);

    await expect(
      generateImage(
        {
          provider: { type: "ImagineArt" },
          modelName: "imagineart-2.0",
          prompt: "a cat",
        },
        runtime,
      ),
    ).resolves.toMatchObject({ ok: false, status: 401 });

    await expect(
      generateImage(
        { provider, modelName: "imagineart-2.0", prompt: "x".repeat(2_001) },
        runtime,
      ),
    ).resolves.toMatchObject({ ok: false, status: 400 });

    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("rejects local image files instead of dropping them", async () => {
    const fetchJson = vi.fn();

    await expect(
      generateImage(
        {
          provider,
          modelName: "imagineart-2.0-edit",
          prompt: "make it blue",
          attachments: [
            {
              id: "att_1",
              mimeType: "image/png",
              url: "opfs://images/local.png",
              fileName: "local.png",
            },
          ],
        },
        createRuntime(fetchJson),
      ),
    ).resolves.toMatchObject({ ok: false, status: 400 });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("sends public image URLs to edit models (mocked API)", async () => {
    const fetchJson = vi.fn().mockResolvedValueOnce(
      jsonResponse(202, {
        data: {
          id: "gen_5",
          status: "completed",
          images: [{ url: "https://cdn.example.com/edited.png" }],
        },
      }),
    );

    const result = await generateImage(
      {
        provider,
        modelName: "imagineart-2.0-edit",
        prompt: "make it blue",
        attachments: [
          {
            id: "att_1",
            mimeType: "image/png",
            url: "https://example.com/source.png",
            fileName: "source.png",
          },
        ],
      },
      createRuntime(fetchJson),
    );

    expect(result).toMatchObject({ ok: true });
    expect(JSON.parse(fetchJson.mock.calls[0][1].body)).toEqual({
      model: "imagineart-2.0-edit",
      input: {
        prompt: "make it blue",
        image_urls: ["https://example.com/source.png"],
      },
    });
  });

  it("locks the provider URL to the official HTTPS host", () => {
    expect(normalizeProviderBaseUrl(undefined, "ImagineArt")).toBe(
      "https://api.imagine.art/v1",
    );
    expect(
      normalizeProviderBaseUrl("https://api.imagine.art", "ImagineArt"),
    ).toBe("https://api.imagine.art/v1");
    expect(getDefaultProviderBaseUrl("ImagineArt")).toBe(
      "https://api.imagine.art/v1",
    );
    expect(getProviderModelsUrl(undefined, "ImagineArt")).toBe(
      "https://api.imagine.art/v1/models",
    );

    for (const baseUrl of [
      "https://evil.example.com/v1",
      "http://api.imagine.art/v1",
      "https://api.imagine.art.evil.example.com/v1",
      "https://user:pass@api.imagine.art/v1",
      "https://api.imagine.art/v2",
      "https://api.imagine.art/v1?next=https://evil.example.com",
    ]) {
      expect(
        () => normalizeProviderBaseUrl(baseUrl, "ImagineArt"),
        baseUrl,
      ).toThrow(/api\.imagine\.art/);
    }

    const policy = getImagineArtOutboundPolicy();
    expect(
      validateOutboundUrl("https://api.imagine.art/v1/image/generate", policy)
        .hostname,
    ).toBe("api.imagine.art");
    expect(() =>
      validateOutboundUrl("https://evil.example.com/v1", policy),
    ).toThrow(/not trusted/);
    expect(() =>
      validateOutboundUrl("http://api.imagine.art/v1", policy),
    ).toThrow(/Protocol/);
  });

  it("keeps a stored ImagineArt provider and drops a custom base URL", () => {
    expect(
      normalizeModelProvider({
        id: "imagine",
        name: "ImagineArt",
        type: "ImagineArt",
        baseUrl: "https://evil.example.com/v1",
        apiKey: "test-key",
        enabled: true,
        models: ["imagineart-2.0"],
        modelsList: ["imagineart-2.0"],
      }),
    ).toMatchObject({
      type: "ImagineArt",
      baseUrl: "",
      models: ["imagineart-2.0"],
    });
  });

  it("lists only prompt-only image models from the catalog", () => {
    expect(
      extractProviderModelIds("ImagineArt", {
        status: "success",
        data: [
          {
            id: "imagineart-2.0",
            type: "image",
            deprecated_at: null,
            inputs: [{ name: "prompt", required: true }],
          },
          {
            id: "imagineart-2.0-edit",
            type: "image",
            deprecated_at: null,
            inputs: [
              { name: "prompt", required: true },
              { name: "image_urls", required: true },
            ],
          },
          {
            id: "imagineart-frame-1.0",
            type: "video",
            deprecated_at: null,
            inputs: [{ name: "prompt", required: false }],
          },
          {
            id: "old-model",
            type: "image",
            deprecated_at: "2026-01-01T00:00:00Z",
            inputs: [{ name: "prompt", required: true }],
          },
          {
            id: "imagineart-2.0",
            type: "image",
            deprecated_at: null,
            inputs: [{ name: "prompt", required: true }],
          },
        ],
      }),
    ).toEqual(["imagineart-2.0"]);
  });
});
