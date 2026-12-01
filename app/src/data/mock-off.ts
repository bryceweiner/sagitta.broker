// What every build but the mock board's bundles in place of ./mock (vite.config.ts, `noMock`): no simulation, no
// universe, no banner and none of the mock board's words. It exports what the shared code reads from ./mock, empty.
import type * as Mock from "./mock";

export const MOCK: boolean = false;
export const MockClient: typeof Mock.MockClient | null = null;
export const MockNotice: (props: Parameters<typeof Mock.MockNotice>[0]) => null = () => null;
export const MOCK_COPY: typeof Mock.MOCK_COPY = { sent: "", burnerBalance: () => "", touchAssumes: "", noCards: "" };
