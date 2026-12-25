export type { GenUiCardTarget, GenUiPage } from "./contract.js";
export { genUiAutoFixCoordinator } from "./app/autoFix.js";
export { createGenUiPage } from "./adapters/page.js";
export {
  acquireGenUiPage,
  genUiProjectPool,
  setGenUiMaxRetainedProjects,
  type RetainedGenUiPage,
} from "./adapters/retainedPage.js";
