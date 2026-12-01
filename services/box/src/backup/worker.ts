// Bun Worker entry: runs one snapshot job off the main thread, so the API and keeper keep answering while the copy,
// gzip and upload run. Receives a SnapshotJob, posts back { ok: true, result } or { ok: false, error }.

import { errorMessage } from "../log";
import { Secret } from "../secret";
import { runSnapshotJob, type SnapshotJob } from "./job";

declare const self: Worker;

self.onmessage = async (event: MessageEvent<SnapshotJob>) => {
  const job = event.data;
  // this thread has its own scrub registry: register the keys so no error message can carry them
  new Secret(job.r2.accessKeyId);
  new Secret(job.r2.secretAccessKey);
  try {
    self.postMessage({ ok: true, result: await runSnapshotJob(job) });
  } catch (err) {
    self.postMessage({ ok: false, error: errorMessage(err) });
  }
};
