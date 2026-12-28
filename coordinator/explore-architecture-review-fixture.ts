// The published Explore report with what differs from run to run removed: the run ID, the commit SHA and the elapsed
// times. The architecture-review tests compare two real runs, whose times can round to different seconds.
export const stable = (comment: string) =>
  comment
    .replaceAll(/explore-[a-f0-9-]{36}/gu, "RUN")
    .replaceAll(/\b[a-f0-9]{40}\b/gu, "HEAD")
    .replaceAll(/Run time: \d+s/gu, "Run time: N")
    .replaceAll(/"(runSeconds|seconds)": \d+/gu, '"$1": N');
