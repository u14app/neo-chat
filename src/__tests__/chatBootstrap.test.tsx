// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatBootstrap } from "@/hooks/useChatBootstrap";
import {
  SERVER_DEFAULT_PROVIDER_ID,
  type PublicServerConfig,
} from "@/lib/defaultConfig/shared";

const mocks = vi.hoisted(() => ({ signedApiFetch: vi.fn() }));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/client")>()),
  signedApiFetch: mocks.signedApiFetch,
}));

vi.mock("@/lib/byok/client", () => ({
  buildProviderRuntimeConfig: vi.fn(async () => ({ source: "server-default" })),
  fetchWithByokRetry: (request: () => Promise<Response>) => request(),
}));

type BootstrapOptions = Parameters<typeof useChatBootstrap>[0];

const serverConfig: PublicServerConfig = {
  modelProvider: {
    available: true,
    id: SERVER_DEFAULT_PROVIDER_ID,
    name: "Default provider",
    type: "OpenAI",
    models: [],
    modelMetadata: {},
    defaultModels: {},
  },
  search: { available: false },
  rag: { vectorStoreAvailable: false, documentProcessingAvailable: false },
  voice: {
    elevenLabsAvailable: false,
    mimoAvailable: false,
    defaultSttAvailable: false,
    defaultTtsAvailable: false,
  },
  limits: { attachments: { maxFileBytes: 10 * 1024 * 1024 } },
};

function options(): BootstrapOptions {
  return {
    chatHasHydrated: true,
    settingsHasHydrated: true,
    coreHasHydrated: true,
    useSearch: false,
    useDeepResearch: false,
    useReasoning: false,
    reasoningMode: "off",
    currentSearchCompatibility: {
      enabled: false,
      mode: "unavailable",
      provider: "firecrawl",
      reason: "missing_model_provider",
    },
    setChatConfig: vi.fn(),
    updateSessionConfig: vi.fn(),
    fetchModelMetadata: vi.fn(),
    ensureBuiltInPlugins: vi.fn(),
    applyCoreServerConfig: vi.fn(),
    applySettingsServerConfig: vi.fn(),
    providers: [
      {
        id: SERVER_DEFAULT_PROVIDER_ID,
        name: "Default provider",
        type: "OpenAI",
        baseUrl: "default",
        apiKey: "",
        enabled: true,
        models: [],
        modelsList: [],
        isServerDefault: true,
      },
    ],
    updateProvider: vi.fn(),
    availableModels: [],
    selectedModel: "",
    setModel: vi.fn(),
    sessions: [],
    currentSessionId: null,
    createSession: vi.fn(),
    modelMetadata: {},
    customModelMetadata: {},
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(serverConfig)),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.signedApiFetch.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("chat bootstrap with an unavailable default AI service", () => {
  it("finishes startup when the model API rejects the configured credentials", async () => {
    mocks.signedApiFetch.mockResolvedValue(
      Response.json({ error: "Invalid API key" }, { status: 401 }),
    );
    const initial = options();
    const { result } = renderHook(() => useChatBootstrap(initial));

    await waitFor(() => {
      expect(result.current.serverModelBootstrapReady).toBe(true);
    });
  });

  it("keeps startup usable while the model API does not respond", async () => {
    mocks.signedApiFetch.mockImplementation(() => new Promise(() => {}));
    const initial = options();
    const { result } = renderHook(() => useChatBootstrap(initial));

    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalled());
    expect(result.current.serverModelBootstrapReady).toBe(true);
  });

  it("preserves a saved default model selection while discovery is pending", async () => {
    mocks.signedApiFetch.mockImplementation(() => new Promise(() => {}));
    const initial = options();
    initial.selectedModel = `${SERVER_DEFAULT_PROVIDER_ID}:preferred-model`;
    const { result } = renderHook(() => useChatBootstrap(initial));
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());

    expect(result.current.serverModelBootstrapReady).toBe(true);
    expect(initial.setModel).not.toHaveBeenCalled();
  });

  it("finishes startup after a model failure even if providers change during the request", async () => {
    let rejectRequest!: (error: Error) => void;
    mocks.signedApiFetch.mockImplementation(
      () =>
        new Promise<Response>((_, reject) => {
          rejectRequest = reject;
        }),
    );
    const initial = options();
    const { result, rerender } = renderHook(
      (props) => useChatBootstrap(props),
      { initialProps: initial },
    );
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalled());

    rerender({ ...initial, providers: [...initial.providers] });
    await act(async () => rejectRequest(new TypeError("Failed to fetch")));

    expect(result.current.serverModelBootstrapReady).toBe(true);
  });

  it("applies models discovered after startup without clearing an available local model", async () => {
    let resolveRequest!: (response: Response) => void;
    mocks.signedApiFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    const initial = options();
    initial.availableModels = [
      {
        name: "LOCAL:local-model",
        displayName: "Local model",
        description: "Local provider",
        providerName: "Local",
      },
    ];
    initial.selectedModel = "LOCAL:local-model";
    const { result } = renderHook(() => useChatBootstrap(initial));
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());

    expect(result.current.serverModelBootstrapReady).toBe(true);
    expect(initial.setModel).not.toHaveBeenCalled();
    await act(async () =>
      resolveRequest(Response.json({ models: ["chat-model"] })),
    );

    expect(initial.updateProvider).toHaveBeenCalledExactlyOnceWith(
      SERVER_DEFAULT_PROVIDER_ID,
      { models: ["chat-model"], modelsList: ["chat-model"] },
    );
  });

  it("does not repeatedly request or overwrite models when discovery returns an empty list", async () => {
    mocks.signedApiFetch.mockResolvedValue(Response.json({ models: [] }));
    const initial = options();
    const { result, rerender } = renderHook(
      (props) => useChatBootstrap(props),
      { initialProps: initial },
    );
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());
    await act(async () => {});
    rerender({ ...initial, providers: [...initial.providers] });

    expect(result.current.serverModelBootstrapReady).toBe(true);
    expect(mocks.signedApiFetch).toHaveBeenCalledOnce();
    expect(initial.updateProvider).not.toHaveBeenCalled();
  });

  it("skips discovery when cached models are already available", async () => {
    const initial = options();
    initial.providers[0].models = ["cached-model"];
    initial.providers[0].modelsList = ["cached-model"];
    const { result } = renderHook(() => useChatBootstrap(initial));

    await waitFor(() =>
      expect(result.current.serverModelBootstrapReady).toBe(true),
    );
    expect(mocks.signedApiFetch).not.toHaveBeenCalled();
  });

  it("aborts background model discovery after 20 seconds", async () => {
    vi.useFakeTimers();
    mocks.signedApiFetch.mockImplementation(() => new Promise(() => {}));
    const initial = options();
    initial.selectedModel = `${SERVER_DEFAULT_PROVIDER_ID}:unavailable-model`;
    const { result } = renderHook(() => useChatBootstrap(initial));
    await act(async () => {});
    const signal = mocks.signedApiFetch.mock.calls[0][1].signal as AbortSignal;

    expect(signal.aborted).toBe(false);
    expect(initial.setModel).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(signal.aborted).toBe(true);
    expect(result.current.serverModelBootstrapReady).toBe(true);
    expect(initial.updateProvider).not.toHaveBeenCalled();
    expect(initial.setModel).toHaveBeenCalledExactlyOnceWith("");
  });

  it("cancels obsolete requests and ignores their late model responses", async () => {
    let resolveRequest!: (response: Response) => void;
    mocks.signedApiFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    const initial = options();
    const { rerender } = renderHook((props) => useChatBootstrap(props), {
      initialProps: initial,
    });
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());
    const signal = mocks.signedApiFetch.mock.calls[0][1].signal as AbortSignal;

    rerender({ ...initial, providers: [] });
    await act(async () =>
      resolveRequest(Response.json({ models: ["stale-model"] })),
    );

    expect(signal.aborted).toBe(true);
    expect(initial.updateProvider).not.toHaveBeenCalled();
  });

  it("keeps only the replacement provider's models when requests finish out of order", async () => {
    const requests: Array<{
      signal: AbortSignal;
      resolve: (response: Response) => void;
    }> = [];
    mocks.signedApiFetch.mockImplementation(
      (_url, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          requests.push({ signal: init.signal as AbortSignal, resolve });
        }),
    );
    const initial = options();
    const { rerender } = renderHook((props) => useChatBootstrap(props), {
      initialProps: initial,
    });
    await waitFor(() => expect(requests).toHaveLength(1));

    rerender({
      ...initial,
      providers: [{ ...initial.providers[0], type: "Google" }],
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    await act(async () =>
      requests[1].resolve(Response.json({ models: ["new-model"] })),
    );
    await act(async () =>
      requests[0].resolve(Response.json({ models: ["old-model"] })),
    );

    expect(requests[0].signal.aborted).toBe(true);
    expect(initial.updateProvider).toHaveBeenCalledExactlyOnceWith(
      SERVER_DEFAULT_PROVIDER_ID,
      { models: ["new-model"], modelsList: ["new-model"] },
    );
  });

  it("preserves models configured manually while discovery was pending", async () => {
    let resolveRequest!: (response: Response) => void;
    mocks.signedApiFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    const initial = options();
    const { rerender } = renderHook((props) => useChatBootstrap(props), {
      initialProps: initial,
    });
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());
    const manualProvider = {
      ...initial.providers[0],
      models: ["manual-model"],
      modelsList: ["manual-model"],
    };

    rerender({ ...initial, providers: [manualProvider] });
    await act(async () =>
      resolveRequest(Response.json({ models: ["old-model"] })),
    );

    expect(initial.updateProvider).not.toHaveBeenCalled();
    expect(mocks.signedApiFetch).toHaveBeenCalledOnce();
  });

  it("ignores model responses received after unmounting", async () => {
    let resolveRequest!: (response: Response) => void;
    mocks.signedApiFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    const initial = options();
    const { unmount } = renderHook(() => useChatBootstrap(initial));
    await waitFor(() => expect(mocks.signedApiFetch).toHaveBeenCalledOnce());
    const signal = mocks.signedApiFetch.mock.calls[0][1].signal as AbortSignal;

    unmount();
    await act(async () =>
      resolveRequest(Response.json({ models: ["old-model"] })),
    );

    expect(signal.aborted).toBe(true);
    expect(initial.updateProvider).not.toHaveBeenCalled();
  });
});
