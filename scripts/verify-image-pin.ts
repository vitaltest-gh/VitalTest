import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { verifyImagePin } from "../apps/action/src/verifyImagePin.js";

const digestPath = resolve(
  process.argv[2] ?? "apps/action/image-digest.json"
);

const result = verifyImagePin(digestPath, {
  inspectImage: (imageRef) => {
    const res = spawnSync(
      "docker",
      ["buildx", "imagetools", "inspect", imageRef, "--raw"],
      { encoding: "utf8" }
    );
    if (res.status === 0) {
      // Also fetch config labels via --format '{{json .}}' when available.
      const fmt = spawnSync(
        "docker",
        ["buildx", "imagetools", "inspect", imageRef, "--format", "{{json .}}"],
        { encoding: "utf8" }
      );
      if (fmt.status === 0) {
        return { status: 0, stdout: fmt.stdout, stderr: fmt.stderr };
      }
    }
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  },
  isAncestorOfHead: (rev) => {
    const res = spawnSync("git", ["merge-base", "--is-ancestor", rev, "HEAD"], {
      stdio: "ignore",
    });
    return res.status === 0;
  },
  isCleanSinceRevision: (rev, paths) => {
    const res = spawnSync("git", ["diff", "--quiet", rev, "HEAD", "--", ...paths], {
      stdio: "ignore",
    });
    return res.status === 0;
  },
});

if (result.ok) {
  console.log(result.message);
  process.exit(0);
} else {
  console.error(`ERROR: ${result.message}`);
  process.exit(1);
}
