import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../mcp/src/server";

// Rules that used to live only as prose in AGENTS.md and the plugin skill.

const root = new URL("..", import.meta.url).pathname;
const files = (dir: string, extension: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name), extension)
      : entry.name.endsWith(extension)
        ? [join(dir, entry.name)]
        : [],
  );
const read = (path: string) => readFileSync(join(root, path), "utf8");
const sources = [...files("src", ".ts"), ...files("mcp/src", ".ts")];

it("deletes records only through Store", () => {
  expect(
    sources.filter((path) => /DELETE\s+FROM\s+records/i.test(read(path))),
  ).toEqual(["src/storage/database.ts"]);
});

it("keeps -- comments out of migrations, which tests run with newlines stripped", () => {
  expect(
    files("migrations", ".sql").filter((path) => read(path).includes("--")),
  ).toEqual([]);
});

it("reaches the network only through platformFetch", () => {
  // workerd rejects redirect: "error"; platformFetch enforces it by hand.
  expect(
    sources.filter((path) =>
      /(globalThis\.|[^.\w])fetch\(/.test(
        read(path).replace(/\basync fetch\(/g, ""),
      ),
    ),
  ).toEqual(["src/tesla/fetch.ts"]);
  expect(
    sources.filter((path) =>
      /new Request\([^;]*redirect:\s*"error"/s.test(read(path)),
    ),
  ).toEqual([]);
});

it("names only tools and fields that exist in the plugin skill", async () => {
  const server = createServer(
    "https://tesla.example.com",
    "m".repeat(64),
    async () => Response.json({}),
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const tools = new Set((await client.listTools()).tools.map((t) => t.name));
  await client.close();
  await server.close();

  const skill = read("plugin/teslabot/skills/proactive-tesla/SKILL.md");
  const code = sources.map(read).join("\n");
  const identifiers = [...skill.matchAll(/`([a-z][a-z0-9_.]*)`/g)].flatMap(
    (match) => match[1].split("."),
  );
  expect(identifiers.length).toBeGreaterThan(10);
  expect(
    identifiers.filter((name) =>
      name.startsWith("tesla_") ? !tools.has(name) : !code.includes(name),
    ),
  ).toEqual([]);
});
