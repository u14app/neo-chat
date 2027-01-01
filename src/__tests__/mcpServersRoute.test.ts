import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRegistryEntries,
  getUsableNames,
  readFakeRegistryPage,
  type FakeRegistryEntry,
} from "./support/fakeMcpRegistry";

const safeFetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/middleware", async () =>
  vi.importActual("../lib/api/middleware"),
);

vi.mock("../lib/security/safeFetch", () => ({
  safeFetchJson: safeFetchJsonMock,
}));

vi.mock("../lib/security/urlPolicy", async () =>
  vi.importActual("../lib/security/urlPolicy"),
);

vi.mock("../lib/utils/safeServerLog", () => ({
  safeServerLogError: vi.fn(),
}));

async function readMarketPages(entries: FakeRegistryEntry[]) {
  safeFetchJsonMock.mockImplementation(async (url: string) => ({
    response: { ok: true },
    data: readFakeRegistryPage(entries, url),
  }));

  const { GET } = await import("../app/api/mcp/servers/route");
  const pages: string[][] = [];
  let cursor = "";
  do {
    const params = new URLSearchParams({ limit: "20" });
    if (cursor) params.set("cursor", cursor);
    const response = await GET(
      new Request(`http://localhost/api/mcp/servers?${params}`),
    );
    const body = await response.json();
    pages.push(body.plugins.map((plugin: { title: string }) => plugin.title));
    cursor = body.nextCursor || "";
  } while (cursor && pages.length < 50);

  return pages;
}

describe("MCP servers route", () => {
  beforeEach(() => {
    vi.resetModules();
    safeFetchJsonMock.mockReset();
  });

  it("passes cursor, search, and latest-version filtering to the MCP registry", async () => {
    safeFetchJsonMock.mockResolvedValue({
      response: { ok: true },
      data: {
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
      },
    });

    const { GET } = await import("../app/api/mcp/servers/route");
    const response = await GET(
      new Request(
        "http://localhost/api/mcp/servers?cursor=start-cursor&search=context&limit=1",
      ) as any,
    );

    expect(response.status).toBe(200);
    const registryUrl = new URL(safeFetchJsonMock.mock.calls[0][0]);
    expect(registryUrl.searchParams.get("cursor")).toBe("start-cursor");
    expect(registryUrl.searchParams.get("search")).toBe("context");
    expect(registryUrl.searchParams.get("version")).toBe("latest");
    expect(registryUrl.searchParams.get("limit")).toBe("100");
    expect(safeFetchJsonMock.mock.calls[0]?.[2]?.policy).toMatchObject({
      allowedProtocols: ["https:"],
      allowedHosts: ["registry.modelcontextprotocol.io"],
    });
    await expect(response.json()).resolves.toMatchObject({
      nextCursor: "next-cursor",
      plugins: [
        {
          source: "mcp",
          title: "io.github/context7",
        },
      ],
    });
  });

  it("continues through sparse registry pages until it fills the requested plugin page", async () => {
    safeFetchJsonMock
      .mockResolvedValueOnce({
        response: { ok: true },
        data: {
          servers: [
            {
              name: "local-only",
              version: "1.0.0",
              packages: [{ registryType: "npm", identifier: "local-only" }],
            },
          ],
          metadata: { nextCursor: "after-empty" },
        },
      })
      .mockResolvedValueOnce({
        response: { ok: true },
        data: {
          servers: [
            {
              name: "remote-docs",
              version: "1.0.0",
              remotes: [
                {
                  type: "streamable-http",
                  url: "https://mcp.example.com/mcp",
                },
              ],
            },
          ],
          metadata: { nextCursor: "after-remote" },
        },
      });

    const { GET } = await import("../app/api/mcp/servers/route");
    const response = await GET(
      new Request("http://localhost/api/mcp/servers?limit=1") as any,
    );

    expect(response.status).toBe(200);
    expect(safeFetchJsonMock).toHaveBeenCalledTimes(2);
    await expect(response.json()).resolves.toMatchObject({
      nextCursor: "after-remote",
      plugins: [{ title: "remote-docs" }],
    });
  });

  it("shows every usable server once and in order across market pages", async () => {
    const entries = createRegistryEntries(250, (index) => index % 7 !== 3);

    const pages = await readMarketPages(entries);

    expect(pages.flat()).toEqual(getUsableNames(entries));
    expect(pages.slice(0, -1).every((page) => page.length === 20)).toBe(true);
    expect(pages.at(-1)).not.toHaveLength(0);
  });

  it("returns a cursor for the servers left over in the last registry page", async () => {
    const entries = createRegistryEntries(30, () => true);

    const pages = await readMarketPages(entries);

    expect(pages.map((page) => page.length)).toEqual([20, 10]);
    expect(pages.flat()).toEqual(getUsableNames(entries));
  });

  it("keeps reading full registry pages when few entries are usable", async () => {
    const entries = createRegistryEntries(450, (index) => index % 50 === 49);

    const pages = await readMarketPages(entries);

    expect(pages).toEqual([getUsableNames(entries)]);
    expect(safeFetchJsonMock).toHaveBeenCalledTimes(5);
  });
});
