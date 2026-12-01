// The components this box process runs besides its own (/health, keys, sessions, the keeper and backups): the indexer,
// the API (services/box/src/sagitta, on services/indexer and packages/sdk) and the share cards (src/og, on services/og).

import type { BoxModule } from "./module";
import { sagittaModules } from "./sagitta/module";

export const MODULES: readonly BoxModule[] = sagittaModules();
