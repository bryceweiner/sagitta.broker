// Where the local stack listens (e2e/local/stack.ts), shared with the flow without importing the stack itself.
export const ANVIL_PORT = Number(process.env.LOCAL_ANVIL_PORT ?? 8546);
export const BOX_PORT = Number(process.env.LOCAL_BOX_PORT ?? 8798);
export const STACK_PORT = Number(process.env.LOCAL_STACK_PORT ?? 8797);
export const ANVIL = `http://127.0.0.1:${ANVIL_PORT}`;
export const BOX = `http://127.0.0.1:${BOX_PORT}`;
