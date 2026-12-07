import { defineConfig } from "vite";
import { daemonOrigin } from "./src/server/daemon/daemonConfig";

export default defineConfig({
  server: { proxy: { "/api": { target: daemonOrigin } } },
});
