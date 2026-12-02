import { constants, readSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { logMetadata } from "./log";
import { sessionStateFile, withPrivateFile } from "./private-state";

export const RETAIN_NOTICE_THRESHOLD = 2;

export function retainFailureMessage(error: unknown): string {
  const { errorCode, errorClass } = logMetadata({ error });
  return `Memory write-back is failing (${errorCode ?? errorClass}).`;
}

/** Stop hooks are separate processes. One private byte counts a session's consecutive failures. */
export async function shouldShowRetainNotice(harness: string, key: string, failed: boolean): Promise<boolean> {
  const file = sessionStateFile(harness, key, ".retain-notice");
  try {
    // The native lock is staged only with the keychain. Without it, count unlocked: a race
    // between concurrent Stops can only delay or repeat this optional notice.
    const tryLock = await import("fs-native-extensions").then(
      (native) => native.tryLock,
      () => undefined,
    );
    // A concurrent Stop may be recording its outcome. Bound the wait for this optional notice.
    const deadline = Date.now() + 50;
    do {
      const notice = withPrivateFile(file, constants.O_RDWR | (failed ? constants.O_CREAT : 0), (fd) => {
        if (tryLock !== undefined && !tryLock(fd)) return undefined;
        const counter = Buffer.alloc(1);
        readSync(fd, counter, 0, counter.length, 0);
        const previous = counter[0];
        counter[0] = failed ? Math.min(previous + 1, RETAIN_NOTICE_THRESHOLD) : 0;
        if (counter[0] !== previous) writeSync(fd, counter, 0, counter.length, 0);
        return failed && previous === RETAIN_NOTICE_THRESHOLD - 1;
      });
      if (notice !== undefined) return notice;
      await delay(10);
    } while (Date.now() < deadline);
    return false;
  } catch {
    // Notice state must never interfere with retention or diagnostic logging.
    return false;
  }
}
