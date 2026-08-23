import { isUnsafeRuntimePath, readRuntimeFile } from "./safe-files.ts";

export function assertNoLiveBroker(pidPath: string): void {
  let pid: number;
  try {
    pid = Number.parseInt(readRuntimeFile(pidPath).trim(), 10);
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
    return;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return;

  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw new Error(`Refusing to replace live intercom broker process ${pid}`);
}
