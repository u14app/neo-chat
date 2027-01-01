export interface FakeRegistryEntry {
  name: string;
  version: string;
  remotes?: Array<{ type: string; url: string }>;
  packages?: Array<{ registryType: string; identifier: string }>;
}

export function createRegistryEntries(
  count: number,
  isUsable: (index: number) => boolean,
): FakeRegistryEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `io.example/server-${String(index).padStart(4, "0")}`;
    return isUsable(index)
      ? {
          name,
          version: "1.0.0",
          remotes: [
            { type: "streamable-http", url: `https://mcp${index}.example/mcp` },
          ],
        }
      : {
          name,
          version: "1.0.0",
          packages: [{ registryType: "npm", identifier: name }],
        };
  });
}

/**
 * Pages like the official registry: the cursor names the last entry of the
 * page, and is only sent when the page is full.
 */
export function readFakeRegistryPage(
  entries: FakeRegistryEntry[],
  requestUrl: string,
) {
  const params = new URL(requestUrl).searchParams;
  const limit = Number(params.get("limit"));
  const cursor = params.get("cursor");
  const start = cursor
    ? entries.findIndex(
        (entry) => `${entry.name}:${entry.version}` === cursor,
      ) + 1
    : 0;
  const page = entries.slice(start, start + limit);
  const last = page.at(-1);

  return {
    servers: page.map((server) => ({ server })),
    metadata: {
      count: page.length,
      ...(last && page.length === limit
        ? { nextCursor: `${last.name}:${last.version}` }
        : {}),
    },
  };
}

export function getUsableNames(entries: FakeRegistryEntry[]): string[] {
  return entries.filter((entry) => entry.remotes).map((entry) => entry.name);
}
