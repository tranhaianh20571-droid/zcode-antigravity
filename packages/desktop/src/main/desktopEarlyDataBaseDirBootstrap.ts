import { app } from "electron";
import { applyEarlyDataBaseDirBootstrap } from "./desktopDataBaseDirBootstrap.js";

applyEarlyDataBaseDirBootstrap({
  appRuntime: {
    isPackaged: app.isPackaged,
    getPath: (name) => app.getPath(name),
  },
});
