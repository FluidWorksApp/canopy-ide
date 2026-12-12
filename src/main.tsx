import { startStartupHeartbeat } from "./startupHeartbeat";
import { applyZoom, loadZoom } from "./zoom";

async function start() {
  startStartupHeartbeat();
  await applyZoom(loadZoom()).catch(() => {});
  await import("./localMain");
}
void start();
