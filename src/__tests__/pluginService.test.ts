import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SYSTEM_SETTINGS } from "../config/defaults";
import type { SystemSettings } from "../lib/settings/types";
import type { Plugin } from "../types";
import {
  createRegistryEntries,
  getUsableNames,
  readFakeRegistryPage,
} from "./support/fakeMcpRegistry";

const encryptSecretMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  state: {} as {
    system: SystemSettings;
    marketPlugins: Plugin[];
    marketPluginsTimestamp: number;
    marketMcpServers: Plugin[];
    marketMcpServersTimestamp: number;
    setMarketPlugins: ReturnType<typeof vi.fn>;
    setMarketMcpServers: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("@/store/core/settingsStore", () => ({
  useSettingsStore: {
    getState: () => storeMock.state,
  },
}));

vi.mock("../lib/utils/devLogger", () => ({
  logDevError: vi.fn(),
  logDevInfo: vi.fn(),
  logDevWarn: vi.fn(),
}));

vi.mock("../lib/api/client", async () => {
  const actual = await vi.importActual("../lib/api/client");
  return {
    ...actual,
    signedApiFetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, init),
    ),
  };
});

vi.mock("../lib/byok/client", () => ({
  BYOK_CONTEXTS: {
    pluginAuth: (pluginId: string) => `plugin:${pluginId}:auth`,
  },
  encryptSecret: encryptSecretMock,
  fetchWithByokRetry: vi.fn((requestFactory) => requestFactory()),
}));

const pluginA: Plugin = {
  id: "example.com:alpha",
  title: "Alpha",
  description: "Alpha plugin",
  logoUrl: "",
  manifestUrl: "https://example.com/alpha.json",
  functions: [],
};

const pluginB: Plugin = {
  id: "example.com:beta",
  title: "Beta",
  description: "Beta plugin",
  logoUrl: "",
  manifestUrl: "https://example.com/beta.json",
  functions: [],
};

const jsonResponse = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

function getFetchCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
}

describe("plugin market service cache", () => {
  beforeEach(() => {
    vi.resetModules();
    encryptSecretMock.mockReset();
    storeMock.state = {
      system: { ...DEFAULT_SYSTEM_SETTINGS },
      marketPlugins: [],
      marketPluginsTimestamp: 0,
      marketMcpServers: [],
      marketMcpServersTimestamp: 0,
      setMarketPlugins: vi.fn((plugins: Plugin[]) => {
        storeMock.state.marketPlugins = plugins;
        storeMock.state.marketPluginsTimestamp = Date.now();
      }),
      setMarketMcpServers: vi.fn((plugins: Plugin[]) => {
        storeMock.state.marketMcpServers = plugins;
        storeMock.state.marketMcpServersTimestamp = Date.now();
      }),
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    [true, true, "https://sandbox.example", true],
    [true, true, "", false],
    [true, false, "https://sandbox.example", false],
    [false, true, "https://sandbox.example", false],
  ] as const)(
    "negotiates MCP Apps discovery only under both toggles and valid deployment (%j, %j, %j)",
    async (enabled, intelligent, origin, expected) => {
      storeMock.state.system = {
        ...DEFAULT_SYSTEM_SETTINGS,
        enableMcpApps: enabled,
        enableIntelligentUi: intelligent,
      };
      vi.stubEnv("NEXT_PUBLIC_MCP_APPS_SANDBOX_ORIGIN", origin);
      const plugin: Plugin = {
        ...pluginA,
        source: "mcp",
        mcp: {
          serverUrl: "https://mcp.example/mcp",
          serverName: "test",
          transport: "streamable-http",
        },
      };
      const fetchMock = vi.fn(async () => jsonResponse({ plugin }));
      vi.stubGlobal("fetch", fetchMock);
      const { installPlugin } = await import("../services/api/pluginService");
      await installPlugin(plugin);
      const payload = JSON.parse(String(getFetchCalls(fetchMock)[0][1]?.body));
      expect(payload.enableMcpApps).toBe(expected ? true : undefined);
    },
  );

  it("returns valid cached plugins without fetching", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const plugins = await fetchApiGuruList();

    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject(pluginA);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a valid cached first MCP page without fetching", async () => {
    storeMock.state.marketMcpServers = [pluginA];
    storeMock.state.marketMcpServersTimestamp = Date.now();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { fetchMcpServerPageResult } =
      await import("../services/api/pluginService");
    const result = await fetchMcpServerPageResult({ limit: 20 });

    expect(result).toMatchObject({
      status: "cache",
      source: "mcp:cache",
      data: { plugins: [expect.objectContaining(pluginA)] },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps cached plugins fresh for 72 hours", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now() - 48 * 60 * 60 * 1000;
    const fetchMock = vi.fn(async () => jsonResponse({ plugins: [pluginB] }));
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const plugins = await fetchApiGuruList();

    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject(pluginA);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes cached plugins after 72 hours", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now() - 73 * 60 * 60 * 1000;
    const fetchMock = vi.fn(async () => jsonResponse({ plugins: [pluginB] }));
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const plugins = await fetchApiGuruList();

    expect(getFetchCalls(fetchMock)[0]?.[0]).toBe("/api/plugins/list");
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject(pluginB);
  });

  it("force refresh bypasses cache and stores fresh plugins", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now();
    const fetchMock = vi.fn(async () => jsonResponse({ plugins: [pluginB] }));
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const plugins = await fetchApiGuruList(true);

    expect(getFetchCalls(fetchMock)[0]?.[0]).toBe("/api/plugins/list");
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject(pluginB);
    expect(storeMock.state.setMarketPlugins).toHaveBeenCalledWith([
      expect.objectContaining(pluginB),
    ]);
  });

  it("falls back to stale cache when refreshing fails", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now() - 25 * 60 * 60 * 1000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "failed" }, { status: 500 })),
    );

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const plugins = await fetchApiGuruList();

    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject(pluginA);
  });

  it("reports stale plugin data separately from an empty market", async () => {
    const fetchedAt = Date.now() - 73 * 60 * 60 * 1000;
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = fetchedAt;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "failed" }, { status: 500 })),
    );

    const { fetchApiGuruListResult } =
      await import("../services/api/pluginService");
    const result = await fetchApiGuruListResult();

    expect(result).toMatchObject({
      status: "stale",
      source: "plugins:cache",
      fetchedAt,
      data: [expect.objectContaining(pluginA)],
      error: { retryable: true },
    });
  });

  it("distinguishes a fresh empty plugin market from a load error", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ plugins: [] }))
      .mockResolvedValueOnce(
        jsonResponse({ error: "failed" }, { status: 500 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruListResult } =
      await import("../services/api/pluginService");
    await expect(fetchApiGuruListResult(true)).resolves.toMatchObject({
      status: "fresh",
      source: "plugins:api",
      data: [],
    });
    await expect(fetchApiGuruListResult()).resolves.toMatchObject({
      status: "cache",
      source: "plugins:cache",
      data: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(fetchApiGuruListResult(true)).resolves.toMatchObject({
      status: "stale",
      source: "plugins:cache",
      data: [],
      error: { retryable: true },
    });
  });

  it("reuses an in-flight plugin list request", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchApiGuruList } = await import("../services/api/pluginService");
    const first = fetchApiGuruList();
    const second = fetchApiGuruList();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch?.(jsonResponse({ plugins: [pluginA] }));

    await expect(first).resolves.toEqual([expect.objectContaining(pluginA)]);
    await expect(second).resolves.toEqual([expect.objectContaining(pluginA)]);
  });

  it("caches MCP server market data separately from OpenAPI plugins", async () => {
    storeMock.state.marketPlugins = [pluginA];
    storeMock.state.marketPluginsTimestamp = Date.now();
    const mcpPlugin: Plugin = {
      id: "mcp:io.github/context7:1.2.3",
      title: "io.github/context7",
      description: "Context-aware docs lookup.",
      logoUrl: "/mcp-logo.svg",
      manifestUrl:
        "https://registry.modelcontextprotocol.io/v0.1/servers/io.github%2Fcontext7/versions/1.2.3",
      source: "mcp",
      functions: [],
      category: "MCP",
      categories: ["MCP"],
      auth: { type: "none", required: false },
      mcp: {
        transport: "streamable-http",
        serverUrl: "https://mcp.example.com/mcp",
        serverName: "io.github/context7",
        serverVersion: "1.2.3",
        toolNameMap: {},
      },
    };
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        plugins: [mcpPlugin],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchMcpServerList, fetchApiGuruList } =
      await import("../services/api/pluginService");
    const mcpServers = await fetchMcpServerList(true);
    const openApiPlugins = await fetchApiGuruList();

    const requestUrl = new URL(
      String(getFetchCalls(fetchMock)[0]?.[0]),
      "http://localhost",
    );
    expect(requestUrl.pathname).toBe("/api/mcp/servers");
    expect(mcpServers).toEqual([
      expect.objectContaining({
        id: "mcp:io.github/context7:1.2.3",
        source: "mcp",
        title: "io.github/context7",
      }),
    ]);
    expect(openApiPlugins).toEqual([expect.objectContaining(pluginA)]);
    expect(storeMock.state.setMarketMcpServers).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "mcp:io.github/context7:1.2.3",
        source: "mcp",
      }),
    ]);
  });

  it("fetches paged MCP servers from the MCP server route", async () => {
    const mcpPlugin: Plugin = {
      id: "mcp:io.github/context7:1.2.3",
      title: "io.github/context7",
      description: "Context-aware docs lookup.",
      logoUrl: "/mcp-logo.svg",
      manifestUrl:
        "https://registry.modelcontextprotocol.io/v0.1/servers/io.github%2Fcontext7/versions/1.2.3",
      source: "mcp",
      functions: [],
      category: "MCP",
      categories: ["MCP"],
      auth: { type: "none", required: false },
      mcp: {
        transport: "streamable-http",
        serverUrl: "https://mcp.example.com/mcp",
        serverName: "io.github/context7",
        serverVersion: "1.2.3",
        toolNameMap: {},
      },
    };
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        plugins: [mcpPlugin],
        nextCursor: "next-cursor",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchMcpServerPageResult } =
      await import("../services/api/pluginService");
    const result = await fetchMcpServerPageResult({
      cursor: "start-cursor",
      search: "context",
      limit: 1,
    });
    const page = result.data;

    const requestUrl = new URL(
      String(getFetchCalls(fetchMock)[0]?.[0]),
      "http://localhost",
    );
    expect(requestUrl.pathname).toBe("/api/mcp/servers");
    expect(requestUrl.searchParams.get("cursor")).toBe("start-cursor");
    expect(requestUrl.searchParams.get("search")).toBe("context");
    expect(requestUrl.searchParams.get("limit")).toBe("1");
    expect(page).toEqual({
      plugins: [
        expect.objectContaining({
          id: "mcp:io.github/context7:1.2.3",
          source: "mcp",
          title: "io.github/context7",
          mcp: expect.objectContaining({
            serverUrl: "https://mcp.example.com/mcp",
          }),
        }),
      ],
      nextCursor: "next-cursor",
    });
    expect(storeMock.state.setMarketMcpServers).not.toHaveBeenCalled();
  });

  it("uses the MCP server route first and falls back to direct registry fetching", async () => {
    const mcpPlugin: Plugin = {
      id: "mcp:io.github/context7:1.2.3",
      title: "io.github/context7",
      description: "Context-aware docs lookup.",
      logoUrl: "",
      manifestUrl: "",
      source: "mcp",
      functions: [],
      auth: { type: "none", required: false },
      mcp: {
        transport: "streamable-http",
        serverUrl: "https://mcp.example.com/mcp",
        serverName: "io.github/context7",
        serverVersion: "1.2.3",
        toolNameMap: {},
      },
    };
    const fetchMock = vi.fn(async () =>
      fetchMock.mock.calls.length === 1
        ? jsonResponse({ error: "registry unavailable" }, { status: 503 })
        : jsonResponse({
            servers: [
              {
                name: "io.github/context7",
                version: "1.2.3",
                description: "Context-aware docs lookup.",
                remotes: [
                  {
                    type: "streamable-http",
                    url: "https://mcp.example.com/mcp",
                  },
                ],
              },
            ],
            metadata: { nextCursor: "next-cursor" },
          }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchMcpServerPageResult } =
      await import("../services/api/pluginService");
    const result = await fetchMcpServerPageResult({
      cursor: "start-cursor",
      search: "context",
      limit: 1,
    });
    const page = result.data;

    const requestUrl = new URL(
      String(getFetchCalls(fetchMock)[0]?.[0]),
      "http://localhost",
    );
    expect(requestUrl.pathname).toBe("/api/mcp/servers");
    expect(requestUrl.searchParams.get("cursor")).toBe("start-cursor");
    expect(requestUrl.searchParams.get("search")).toBe("context");
    expect(requestUrl.searchParams.get("limit")).toBe("1");
    const directUrl = new URL(String(getFetchCalls(fetchMock)[1]?.[0]));
    expect(directUrl.origin).toBe("https://registry.modelcontextprotocol.io");
    expect(result).toMatchObject({
      status: "fallback",
      source: "mcp:registry-direct",
      error: { retryable: true },
    });
    expect(page).toEqual({
      plugins: [
        expect.objectContaining({
          id: mcpPlugin.id,
          title: mcpPlugin.title,
          source: "mcp",
          mcp: expect.objectContaining({
            serverUrl: mcpPlugin.mcp?.serverUrl,
            serverName: mcpPlugin.mcp?.serverName,
          }),
        }),
      ],
      nextCursor: "next-cursor",
    });
    expect(storeMock.state.setMarketMcpServers).not.toHaveBeenCalled();
  });

  it("shows every usable server once when reading the registry directly", async () => {
    const entries = createRegistryEntries(250, (index) => index % 7 !== 3);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/")
        ? jsonResponse({ error: "registry unavailable" }, { status: 503 })
        : jsonResponse(readFakeRegistryPage(entries, String(input))),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchMcpServerPage } =
      await import("../services/api/pluginService");
    const titles: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await fetchMcpServerPage({
        cursor,
        limit: 20,
        forceRefresh: true,
      });
      titles.push(...page.plugins.map((plugin) => plugin.title));
      cursor = page.nextCursor;
    } while (cursor && titles.length < 1_000);

    expect(titles).toEqual(getUsableNames(entries));
  });

  it("surfaces marketplace plugin install API errors", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error:
            "MCP server requires authentication before tools can be listed",
        },
        { status: 400 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { installPlugin } = await import("../services/api/pluginService");

    await expect(
      installPlugin({
        id: "mcp:private:1.0.0",
        title: "private",
        description: "",
        logoUrl: "",
        manifestUrl: "",
        source: "mcp",
        functions: [],
        auth: {
          type: "bearer",
          name: "Authorization",
          in: "header",
          required: true,
        },
        mcp: {
          transport: "streamable-http",
          serverUrl: "https://mcp.example.com/mcp",
          serverName: "private",
          serverVersion: "1.0.0",
          toolNameMap: {},
        },
      }),
    ).rejects.toThrow(
      "MCP server requires authentication before tools can be listed",
    );
  });

  it("encrypts marketplace MCP auth before install-time discovery", async () => {
    encryptSecretMock.mockResolvedValue({
      v: 1,
      kid: "test-key",
      alg: "RSA-OAEP-256+A256GCM",
      iv: "iv",
      wrappedKey: "wrappedKey",
      ciphertext: "ciphertext",
      context: "plugin:mcp:private:1.0.0:auth",
    });
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body || "{}"));
        return jsonResponse({ plugin: payload.plugin });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const plugin: Plugin = {
      id: "mcp:private:1.0.0",
      title: "private",
      description: "",
      logoUrl: "",
      manifestUrl: "",
      source: "mcp",
      functions: [],
      auth: {
        type: "apiKey",
        name: "X-API-Key",
        in: "header",
        required: true,
      },
      mcp: {
        transport: "streamable-http",
        serverUrl: "https://mcp.example.com/mcp",
        serverName: "private",
        serverVersion: "1.0.0",
        toolNameMap: {},
      },
    };

    const { installPlugin } = await import("../services/api/pluginService");
    await installPlugin(plugin, "market-secret");

    expect(encryptSecretMock).toHaveBeenCalledWith(
      "market-secret",
      "plugin:mcp:private:1.0.0:auth",
    );
    const [, requestInit] = getFetchCalls(fetchMock)[0];
    const serializedBody = String(requestInit?.body || "");
    const payload = JSON.parse(serializedBody);
    expect(serializedBody).not.toContain("market-secret");
    expect(payload).toMatchObject({
      plugin: { id: plugin.id },
      authConfig: {
        type: "apiKey",
        key: "X-API-Key",
        addTo: "header",
        valueSecret: {
          context: "plugin:mcp:private:1.0.0:auth",
        },
      },
    });
  });

  it("installs a custom MCP server without auth through the shared install API", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body || "{}"));
        return jsonResponse({
          plugin: {
            ...payload.plugin,
            functions: [
              {
                name: "mcp_private_docs__search",
                description: "Search docs.",
                parameters: { type: "object", properties: {} },
                mcpToolName: "search",
              },
            ],
          },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const { installCustomMcpServer } =
      await import("../services/api/pluginService");
    const plugin = await installCustomMcpServer({
      name: "Private Docs",
      serverUrl: "http://192.168.1.10/mcp",
    });

    const [, requestInit] = getFetchCalls(fetchMock)[0];
    const payload = JSON.parse(String(requestInit?.body || "{}"));
    expect(getFetchCalls(fetchMock)[0]?.[0]).toBe("/api/plugins/install");
    expect(payload).toMatchObject({
      plugin: {
        id: expect.stringMatching(/^custom-mcp-private-docs-\d+$/),
        source: "mcp",
        title: "Private Docs",
        logoUrl: "/mcp-logo.svg",
        auth: { type: "none", required: false },
        mcp: {
          transport: "streamable-http",
          serverUrl: "http://192.168.1.10/mcp",
          serverName: "Private Docs",
          serverVersion: "custom",
          toolNameMap: {},
        },
      },
    });
    expect(payload.authConfig).toBeUndefined();
    expect(encryptSecretMock).not.toHaveBeenCalled();
    expect(plugin).toMatchObject({
      source: "mcp",
      functions: [
        expect.objectContaining({
          mcpToolName: "search",
        }),
      ],
    });
  });

  it("encrypts a custom MCP bearer token for install-time tool discovery", async () => {
    encryptSecretMock.mockResolvedValue({
      v: 1,
      kid: "test-key",
      alg: "RSA-OAEP-256+A256GCM",
      iv: "iv",
      wrappedKey: "wrappedKey",
      ciphertext: "ciphertext",
      context: "plugin:custom-mcp-private-docs-123:auth",
    });
    vi.spyOn(Date, "now").mockReturnValue(123);
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body || "{}"));
        return jsonResponse({
          plugin: {
            ...payload.plugin,
            functions: [
              {
                name: "mcp_private_docs__search",
                description: "Search docs.",
                parameters: { type: "object", properties: {} },
                mcpToolName: "search",
              },
            ],
          },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const { installCustomMcpServer } =
      await import("../services/api/pluginService");
    await installCustomMcpServer({
      name: "Private Docs",
      serverUrl: "https://mcp.example.com/mcp",
      bearerToken: "secret-token",
    });

    expect(encryptSecretMock).toHaveBeenCalledWith(
      "secret-token",
      "plugin:custom-mcp-private-docs-123:auth",
    );
    const [, requestInit] = getFetchCalls(fetchMock)[0];
    const payload = JSON.parse(String(requestInit?.body || "{}"));
    expect(payload).toMatchObject({
      plugin: {
        id: "custom-mcp-private-docs-123",
        auth: {
          type: "bearer",
          name: "Authorization",
          in: "header",
          required: true,
        },
      },
      authConfig: {
        type: "bearer",
        key: "Authorization",
        addTo: "header",
        valueSecret: {
          context: "plugin:custom-mcp-private-docs-123:auth",
        },
      },
    });
  });

  it("discovers bridge servers without sending plaintext tokens or commands", async () => {
    encryptSecretMock.mockResolvedValue({
      v: 1,
      kid: "test-key",
      alg: "RSA-OAEP-256+A256GCM",
      iv: "iv",
      wrappedKey: "wrappedKey",
      ciphertext: "ciphertext",
      context: "mcp:bridge-discovery",
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        servers: [
          {
            id: "private-docs",
            label: "Private Docs",
            source: "bridge",
            transport: "streamable-http",
            serverUrl: "http://mcp-bridge:3400/mcp/private-docs",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { discoverMcpBridgeServers } =
      await import("../services/api/pluginService");
    const servers = await discoverMcpBridgeServers({
      manifestUrl: "http://mcp-bridge:3400/servers",
      bearerToken: "bridge-plaintext-token",
    });

    expect(encryptSecretMock).toHaveBeenCalledWith(
      "bridge-plaintext-token",
      "mcp:bridge-discovery",
    );
    const [url, requestInit] = getFetchCalls(fetchMock)[0];
    expect(url).toBe("/api/plugins/mcp-bridge/discover");
    const serializedBody = String(requestInit?.body || "");
    expect(serializedBody).not.toContain("bridge-plaintext-token");
    expect(serializedBody).not.toContain("command");
    expect(serializedBody).not.toContain("args");
    expect(serializedBody).not.toContain("env");
    expect(JSON.parse(serializedBody)).toEqual({
      manifestUrl: "http://mcp-bridge:3400/servers",
      tokenSecret: expect.objectContaining({
        context: "mcp:bridge-discovery",
      }),
    });
    expect(servers).toEqual([
      {
        id: "private-docs",
        label: "Private Docs",
        source: "bridge",
        transport: "streamable-http",
        serverUrl: "http://mcp-bridge:3400/mcp/private-docs",
      },
    ]);
  });

  it("marks bridge imports in ordinary streamable HTTP MCP metadata", async () => {
    encryptSecretMock.mockResolvedValue({
      v: 1,
      kid: "test-key",
      alg: "RSA-OAEP-256+A256GCM",
      iv: "iv",
      wrappedKey: "wrappedKey",
      ciphertext: "ciphertext",
      context: "plugin:custom-mcp-private-docs-123:auth",
    });
    vi.spyOn(Date, "now").mockReturnValue(123);
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body || "{}"));
        return jsonResponse({ plugin: payload.plugin });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const { installCustomMcpServer } =
      await import("../services/api/pluginService");
    const plugin = await installCustomMcpServer({
      name: "Private Docs",
      serverUrl: "http://mcp-bridge:3400/mcp/private-docs",
      bearerToken: "bridge-token",
      source: "bridge",
    });

    expect(plugin.mcp).toMatchObject({
      transport: "streamable-http",
      source: "bridge",
    });
  });
});
