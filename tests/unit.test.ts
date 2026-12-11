import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
    filterSourceFiles,
    ingestRepository,
    mapWithConcurrency
} from "../src/ingestion/github.js";
import { parseSourceCode } from "../src/processing/chunker.js";
import { cosineSimilarity, dotProduct, magnitude } from "../src/processing/vectorUtils.js";
import { normalizeRepositoryUrl, parseGitHubUrl } from "../src/services/repositoryService.js";
import { buildContext } from "../src/rag/contextBuilder.js";
import { generateChatCompletion } from "../src/llm/llmClient.js";
import type { SearchResult } from "../src/services/searchService.js";

describe("Vector Utilities", () => {
    it("computes dotProduct, magnitude, and cosineSimilarity accurately", () => {
        assert.equal(dotProduct([1, 2, 3], [4, 5, 6]), 32);
        assert.equal(magnitude([3, 4]), 5);
        assert.ok(Math.abs(cosineSimilarity([1, 2], [2, 4]) - 1) < 1e-9);
        assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1]) - 0) < 1e-9);
        assert.ok(Math.abs(cosineSimilarity([1, 2], [-1, -2]) - -1) < 1e-9);
    });

    it("throws on dimension mismatch or zero vectors", () => {
        assert.throws(() => dotProduct([1, 2], [1]), /equal dimensions/i);
        assert.throws(() => cosineSimilarity([0, 0], [1, 2]), /zero vectors/i);
    });
});

describe("AST Code Chunker", () => {
    it("extracts functions, classes, and methods and splits oversized functions", () => {
        const small = `
function greet(name: string) {
    return "Hello " + name;
}
class EmptyService {}
class UserService {
    login(u: string) { return u; }
}
`;
        const chunks = parseSourceCode(small, "sample.ts");
        assert.ok(chunks.some((c) => c.type === "function" && c.name === "greet"));
        assert.ok(chunks.some((c) => c.type === "method" && c.name === "login"));
        assert.ok(!chunks.some((c) => c.name === "EmptyService" && c.code.trim() === ""));

        const large = `function big() {\n${"console.log('x');\n".repeat(120)}}`;
        const largeChunks = parseSourceCode(large, "big.ts");
        assert.ok(largeChunks.length > 1);
        assert.equal(largeChunks[0]?.partIndex, 1);
        assert.equal(largeChunks[0]?.totalParts, largeChunks.length);
        assert.ok(largeChunks.every((c) => c.length <= 1500));
    });
});

describe("GitHub URL Parsing & Normalization", () => {
    it("normalizes trailing slashes, .git suffixes, and casing", () => {
        const parsed = parseGitHubUrl("https://github.com/Vercel/Next.js.git/");
        assert.equal(parsed.owner, "Vercel");
        assert.equal(parsed.repo, "Next.js");
        assert.equal(parsed.normalizedUrl, "https://github.com/vercel/next.js");
        assert.equal(
            normalizeRepositoryUrl("https://github.com/vercel/next.js/"),
            "https://github.com/vercel/next.js"
        );
    });

    it("rejects invalid URLs and non-GitHub hosts", () => {
        assert.throws(() => parseGitHubUrl(""), /empty/i);
        assert.throws(() => parseGitHubUrl("not-a-url"), /Invalid repository URL/i);
        assert.throws(() => parseGitHubUrl("https://gitlab.com/a/b"), /Only github.com/i);
        assert.throws(() => parseGitHubUrl("https://github.com/onlyowner"), /Expected format/i);
    });
});

describe("GitHub Ingestion & Concurrency", () => {
    it("filters only JS/JSX/TS/TSX blob entries", () => {
        const filtered = filterSourceFiles([
            { path: "README.md", sha: "1", type: "blob" },
            { path: "src", sha: "2", type: "tree" },
            { path: "src/app.ts", sha: "3", type: "blob" },
            { path: "src/ui.tsx", sha: "4", type: "blob" },
            { path: "src/legacy.jsx", sha: "5", type: "blob" }
        ]);
        assert.deepEqual(
            filtered.map((f) => f.path),
            ["src/app.ts", "src/ui.tsx", "src/legacy.jsx"]
        );
    });

    it("mapWithConcurrency preserves order and enforces positive integer limit", async () => {
        await assert.rejects(() => mapWithConcurrency([1], 0, async (x) => x), /positive integer/i);
        const out = await mapWithConcurrency([1, 2, 3, 4], 2, async (x) => x * 10);
        assert.deepEqual(out, [10, 20, 30, 40]);
    });

    it("reports clear errors for 404 private/missing repos and 403 rate limits", async () => {
        const originalFetch = globalThis.fetch;
        try {
            globalThis.fetch = mock.fn(async () => new Response(null, { status: 404, statusText: "Not Found" })) as typeof fetch;
            await assert.rejects(() => ingestRepository("missing", "repo"), /404 Not Found/);

            globalThis.fetch = mock.fn(
                async () =>
                    new Response(null, {
                        status: 403,
                        statusText: "Forbidden",
                        headers: {
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset": "1700000000"
                        }
                    })
            ) as typeof fetch;
            await assert.rejects(() => ingestRepository("any", "repo"), /rate limit exceeded/i);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

describe("Context Builder", () => {
    it("deduplicates contained spans, sorts by similarity, and respects token budget", () => {
        const results: SearchResult[] = [
            {
                id: 1,
                repositoryId: 1,
                filePath: "src/auth.ts",
                name: "verifyJwt",
                type: "function",
                code: "function verifyJwt(token: string) { return token.length > 0; }",
                startOffset: 0,
                endOffset: 62,
                partIndex: 1,
                totalParts: 1,
                distance: 0.1,
                similarity: 0.9
            },
            {
                id: 2,
                repositoryId: 1,
                filePath: "src/auth.ts",
                name: "verifyJwt",
                type: "function",
                code: "function verifyJwt(token: string) { return token.length > 0; }",
                startOffset: 0,
                endOffset: 62,
                partIndex: 1,
                totalParts: 1,
                distance: 0.2,
                similarity: 0.8
            },
            {
                id: 3,
                repositoryId: 1,
                filePath: "src/db.ts",
                name: "connectDb",
                type: "function",
                code: "function connectDb() { " + "x".repeat(400) + " }",
                startOffset: 0,
                endOffset: 430,
                partIndex: 1,
                totalParts: 1,
                distance: 0.3,
                similarity: 0.7
            }
        ];

        const built = buildContext(results, { maxTokens: 80 });
        assert.equal(built.includedChunks.length, 1);
        assert.equal(built.includedChunks[0]?.filePath, "src/auth.ts");
        assert.equal(built.droppedCount, 2);
        assert.ok(built.contextText.includes("src/auth.ts"));
    });
});

describe("LLM Client", () => {
    it("generates completion via OpenAI-compatible endpoint and handles API errors", async () => {
        const originalFetch = globalThis.fetch;
        try {
            globalThis.fetch = mock.fn(async () =>
                new Response(
                    JSON.stringify({
                        choices: [{ message: { content: "Authentication is in src/auth.ts." } }]
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } }
                )
            ) as typeof fetch;

            const reply = await generateChatCompletion(
                [{ role: "user", content: "Where is auth?" }],
                { config: { apiKey: "test-key", baseUrl: "https://example.invalid/v1", model: "test-model" } }
            );
            assert.equal(reply, "Authentication is in src/auth.ts.");

            globalThis.fetch = mock.fn(
                async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" })
            ) as typeof fetch;

            await assert.rejects(
                () =>
                    generateChatCompletion([{ role: "user", content: "hi" }], {
                        config: { apiKey: "bad-key", baseUrl: "https://example.invalid/v1", model: "m" }
                    }),
                /401 Unauthorized/
            );
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

