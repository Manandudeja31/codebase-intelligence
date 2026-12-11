import type { Pool, PoolClient } from "pg";
import { pgPool } from "../db.js";

export type Queryable = Pool | PoolClient;

export interface Repository {
    repository_name: string;
    owner: string;
    url: string;
    branch: string;
}

export interface RepositoryRecord extends Repository {
    id: number;
}

export interface ParsedGitHubUrl {
    owner: string;
    repo: string;
    normalizedUrl: string;
}

/**
 * Parses and validates a public GitHub repository URL, returning canonical
 * lowercase owner/repo identifiers and a normalized HTTPS URL.
 */
export function parseGitHubUrl(rawUrl: string): ParsedGitHubUrl {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new Error("Repository URL cannot be empty.");
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`Invalid repository URL: "${rawUrl}"`);
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Unsupported URL protocol "${parsed.protocol}". Expected https://github.com/owner/repo.`);
    }

    const hostname = parsed.hostname.toLowerCase();
    if (hostname !== "github.com" && hostname !== "www.github.com") {
        throw new Error(`Unsupported host "${parsed.hostname}". Only github.com URLs are supported.`);
    }

    const segments = parsed.pathname
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean);

    if (segments.length < 2) {
        throw new Error(`Invalid GitHub repository URL "${rawUrl}". Expected format: https://github.com/owner/repo`);
    }

    const owner = segments[0]!;
    const rawRepo = segments[1]!;
    const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;

    if (!owner || !repo) {
        throw new Error(`Invalid GitHub repository URL "${rawUrl}". Owner and repository name are required.`);
    }

    return {
        owner,
        repo,
        normalizedUrl: `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}`
    };
}

/**
 * Normalizes a repository URL so trailing slashes, `.git` suffixes, and
 * casing differences resolve to the same canonical record.
 */
export function normalizeRepositoryUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new Error("Repository URL cannot be empty.");
    }

    try {
        const parsed = new URL(trimmed);
        const host = parsed.hostname.toLowerCase();
        if (host === "github.com" || host === "www.github.com") {
            return parseGitHubUrl(trimmed).normalizedUrl;
        }
        const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
        return `${parsed.protocol}//${host}${cleanPath}`;
    } catch {
        return trimmed.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
    }
}

/**
 * Saves a repository if it does not exist yet, or returns the existing ID.
 * Handles concurrent insertions safely: if `ON CONFLICT DO NOTHING` yields
 * 0 rows, a follow-up `SELECT` retrieves the winning transaction's row.
 */
export async function saveRepository(
    repository: Repository,
    client: Queryable = pgPool
): Promise<number> {
    const normalizedUrl = normalizeRepositoryUrl(repository.url);

    try {
        const insertResult = await client.query<{ id: number }>(
            `INSERT INTO repositories (repository_name, owner, url, branch)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (url) DO NOTHING
             RETURNING id`,
            [repository.repository_name, repository.owner, normalizedUrl, repository.branch]
        );

        const insertedId = insertResult.rows[0]?.id;
        if (insertedId !== undefined) {
            return insertedId;
        }

        const existingResult = await client.query<{ id: number }>(
            `SELECT id FROM repositories WHERE url = $1`,
            [normalizedUrl]
        );

        const existingId = existingResult.rows[0]?.id;
        if (existingId === undefined) {
            throw new Error(`Repository "${normalizedUrl}" could not be inserted or retrieved.`);
        }

        return existingId;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to save repository "${normalizedUrl}": ${message}`, { cause: error });
    }
}

export async function getRepositoryByUrl(
    url: string,
    client: Queryable = pgPool
): Promise<RepositoryRecord | null> {
    const normalizedUrl = normalizeRepositoryUrl(url);
    const result = await client.query<RepositoryRecord>(
        `SELECT id, repository_name, owner, url, branch
         FROM repositories
         WHERE url = $1`,
        [normalizedUrl]
    );
    return result.rows[0] ?? null;
}

export async function getRepositoryById(
    id: number,
    client: Queryable = pgPool
): Promise<RepositoryRecord | null> {
    const result = await client.query<RepositoryRecord>(
        `SELECT id, repository_name, owner, url, branch
         FROM repositories
         WHERE id = $1`,
        [id]
    );
    return result.rows[0] ?? null;
}

export async function listRepositories(
    client: Queryable = pgPool
): Promise<RepositoryRecord[]> {
    const result = await client.query<RepositoryRecord>(
        `SELECT id, repository_name, owner, url, branch
         FROM repositories
         ORDER BY id ASC`
    );
    return result.rows;
}

export async function updateRepositoryBranch(
    id: number,
    branch: string,
    client: Queryable = pgPool
): Promise<void> {
    await client.query(
        `UPDATE repositories SET branch = $1 WHERE id = $2`,
        [branch, id]
    );
}
