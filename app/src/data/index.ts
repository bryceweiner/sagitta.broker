// The site's single data client. Production and staging read the API (packages/api-types) and the chain
// (@sagitta/sdk); only the mock board's dev build (`--mode mock`) bundles ./mock, which every other build resolves to
// ./mock-off.ts (vite.config.ts), so `MOCK` is false and `mock` null there.
import { chainReader } from "../chain/reads";
import { API_URL } from "../config";
import { siteFetch } from "../session";
import { ApiClient } from "./api";
import type { DataClient } from "./client";
import * as M from "./mock";

const Mock: typeof M.MockClient | null = M.MockClient;
/** Whether this build is the mock board. */
export const MOCK: boolean = M.MOCK;
export const mock: InstanceType<typeof M.MockClient> | null = Mock ? new Mock() : null;
/** The live client, or null on the mock board. Every call carries the page's site token (../session). */
export const live: ApiClient | null = mock ? null : new ApiClient(API_URL, chainReader(), siteFetch);
export const client: DataClient = mock ?? live!;
export { MOCK_COPY, MockNotice } from "./mock";

export type { BookScope, DataClient, FeedQuery, PostedReading, Write } from "./client";
export * from "./types";
