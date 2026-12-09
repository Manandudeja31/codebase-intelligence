
import { Buffer } from "node:buffer";
import "dotenv/config";
// GitHub API response types
export interface GitTreeEntry {
    path: string;
    sha: string;
    type: "blob" | "tree" | "commit";
}

export interface SourceFile {
    path: string;
    sha: string;
}

export interface IngestedFile {
    path: string;
    content: string;
}

export interface RepositoryMetadata {
    owner: string;
    repo: string;
    defaultBranch: string;
}

export interface IngestRepositoryOptions {
    maxFiles?: number;
    concurrency?: number;
}

export interface IngestRepositoryResult {
    metadata: RepositoryMetadata;
    files: IngestedFile[];
    totalSourceFiles: number;
}

interface GitTreeResponse {
    tree: GitTreeEntry[];
    truncated: boolean;
}

function buildGitHubHeaders(): Record<string, string> {
    return {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(process.env.GITHUB_TOKEN
            ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
            : {})
    };
}

function assertGitHubResponseOk(response: Response, context: string): void {
    if (response.ok) {
        return;
    }

    const remaining = response.headers.get("x-ratelimit-remaining");
    if ((response.status === 403 || response.status === 429) && remaining === "0") {
        const resetHeader = response.headers.get("x-ratelimit-reset");
        const resetTime = resetHeader
            ? new Date(Number(resetHeader) * 1000).toISOString()
            : "unknown";
        throw new Error(
            `GitHub API rate limit exceeded during ${context} (status ${response.status}). ` +
            `Rate limit resets at ${resetTime}. Set GITHUB_TOKEN in .env for higher limits.`
        );
    }

    if (response.status === 404) {
        throw new Error(
            `GitHub resource not found or repository is private during ${context} (404 Not Found).`
        );
    }

    throw new Error(`${context} error: ${response.status} ${response.statusText}`);
}

export async function fetchRepositoryMetadata(
    owner: string,
    repo: string
): Promise<RepositoryMetadata> {
    const baseUrl = `https://api.github.com/repos/${owner}/${repo}`;
    const headers = buildGitHubHeaders();

    const response = await fetch(baseUrl, { headers });
    assertGitHubResponseOk(response, "Repository metadata");

    const data = await response.json();
    if (!data.default_branch) {
        throw new Error("Default branch not found");
    }

    return {
        owner,
        repo,
        defaultBranch: data.default_branch
    };
}

export async function fetchRepositoryTree(
    owner: string,
    repo: string,
    defaultBranch?: string
): Promise<GitTreeEntry[]> {

    const baseUrl = `https://api.github.com/repos/${owner}/${repo}`;
    const headers = buildGitHubHeaders();

    const branchName = defaultBranch ?? (await fetchRepositoryMetadata(owner, repo)).defaultBranch;

    // Fetch branch reference
    const branchResponse = await fetch(
        `${baseUrl}/git/ref/heads/${encodeURIComponent(branchName)}`,
        { headers }
    );

    assertGitHubResponseOk(branchResponse, "Branch");

    const branchData = await branchResponse.json();
    const commitSha = branchData.object?.sha;

    if (!commitSha) {
        throw new Error("Commit SHA not found");
    }

    // Fetch commit to obtain actual tree SHA
    const commitResponse = await fetch(
        `${baseUrl}/git/commits/${commitSha}`,
        { headers }
    );

    assertGitHubResponseOk(commitResponse, "Commit");

    const commitData = await commitResponse.json();
    const treeSha = commitData.tree?.sha;

    if (!treeSha) {
        throw new Error("Tree SHA not found");
    }

    // Fetch recursive Git tree
    const treeResponse = await fetch(
        `${baseUrl}/git/trees/${treeSha}?recursive=1`,
        { headers }
    );

    assertGitHubResponseOk(treeResponse, "Tree");

    const treeData: GitTreeResponse = await treeResponse.json();

    if (treeData.truncated) {
        throw new Error("Repository tree is truncated");
    }

    return treeData.tree;
}


// Filter JavaScript and TypeScript files
export function filterSourceFiles(tree: GitTreeEntry[]): SourceFile[] {

    const extensions = [".js", ".jsx", ".ts", ".tsx"];

    return tree
        .filter(item =>
            item.type === "blob" &&
            extensions.some(ext =>
                item.path.toLowerCase().endsWith(ext)
            )
        )
        .map(file => ({
            path: file.path,
            sha: file.sha
        }));
}


// Download and decode individual file content
export async function fetchFileContent(
    owner: string,
    repo: string,
    sha: string
): Promise<string> {

    const baseUrl = `https://api.github.com/repos/${owner}/${repo}`;
    const headers = buildGitHubHeaders();

    const response = await fetch(
        `${baseUrl}/git/blobs/${sha}`,
        { headers }
    );

    assertGitHubResponseOk(response, "Blob");

    const fileContentJson = await response.json();

    if (fileContentJson.encoding !== "base64") {
        throw new Error("Unsupported file encoding");
    }

    if (typeof fileContentJson.content !== "string") {
        throw new Error("File content not found");
    }

    const decodedContent = Buffer
        .from(fileContentJson.content, "base64")
        .toString("utf-8");

    return decodedContent;
}

export async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    task: (item: T) => Promise<R>
): Promise<R[]> {

    if ((limit <= 0) || !Number.isInteger(limit)) {
        throw new Error("Limit must be a positive integer")
    }

    const results: R[] = [];
    const workers = Array.from({ length: limit }, (_, index) => {
        return index
    })
    let currentIndex = 0;

    const workerTasks = workers.map(async () => {
        while (currentIndex < items.length) {

            const index = currentIndex;
            currentIndex++;

            // Execute task on items[index]
            const item = items[index];
            if (item === undefined) {
                continue;
            }
            const result = await task(item);
            results[index] = result
        }
    });
    await Promise.all(workerTasks)
    return results
}


export async function ingestRepository(
    owner: string,
    repo: string,
    options: IngestRepositoryOptions = {}
): Promise<IngestRepositoryResult> {
    const concurrency = options.concurrency ?? 5;

    // Step 1: Fetch repository metadata and tree
    const metadata = await fetchRepositoryMetadata(owner, repo);
    const tree = await fetchRepositoryTree(owner, repo, metadata.defaultBranch);

    // Step 2: Filter source files (optionally capped by maxFiles)
    const allSourceFiles = filterSourceFiles(tree);
    const files = options.maxFiles !== undefined
        ? allSourceFiles.slice(0, options.maxFiles)
        : allSourceFiles;

    // Step 3: Download files with bounded concurrency
    const fileContents = await mapWithConcurrency(
        files,
        concurrency,
        async (file) => ({
            path: file.path,
            content: await fetchFileContent(owner, repo, file.sha)
        })
    );

    return {
        metadata,
        files: fileContents,
        totalSourceFiles: allSourceFiles.length
    };
}