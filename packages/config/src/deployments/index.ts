// The deployment-record types and loader. A chain's own record is imported from its module
// (`@sagitta/config/deployments/46630`), never from here, so a build carries only the records it asks for.
// Elysium's records (`./99901`, `./99801`) have their own shape and loader: parseElysiumDeployment.
export { elysiumFeedId, elysiumRelayedFeeds, FEED_ID_PREFIX, parseDeployment, parseElysiumDeployment } from "./types";
export type { DeployedCoin, DeployedFeed, DeployedStock, DeployedV4Coin, Deployment, ElysiumBurn, ElysiumDeployment, ElysiumFeed, Hex32 } from "./types";
