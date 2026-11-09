import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_CORRECTION_CYCLES = 2;

export function defaultStateDirectory() {
  return join(homedir(), ".local", "share", "software-factory", "coordinator");
}

export async function loadTask(taskPath) {
  const task = JSON.parse(await readFile(taskPath, "utf8"));
  validateTask(task);
  return task;
}

export async function runTask(task, phaseRunner, stateDirectory = defaultStateDirectory(), { signal, resumeChecks = false } = {}) {
  validateTask(task);
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lock = await acquireLease(stateDirectory, task.id);
  const statePath = join(stateDirectory, `${task.id}.json`);

  try {
    const state = await loadOrStartState(task, statePath, resumeChecks);

    const phase = async (name, context = {}) => {
      state.currentPhase = name;
      state.history.push({ phase: name, status: "started", at: new Date().toISOString() });
      await persist(statePath, state);

      const rawResult = await phaseRunner.run(name, {
        task,
        inputIdentity: state.inputIdentity,
        currentHead: state.currentHead,
        correctionCycles: state.correctionCycles,
        signal,
        ...context,
      });
      const result = normalizeResult(name, rawResult);

      state.history.push({ phase: name, status: "completed", result, at: new Date().toISOString() });
      await persist(statePath, state);
      return result;
    };

    try {
      if (!resumeChecks) {
        const readiness = await phase("readiness");
        if (readiness.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: readiness.questions });
        }
        if (readiness.result !== "ready") {
          return await finish(statePath, state, "triage", { reason: readiness.reason });
        }

        const implementation = await phase("implementation");
        if (implementation.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: implementation.questions });
        }
        state.currentHead = requireHead(implementation.head, "implementation head");
        await persist(statePath, state);
      }

      while (true) {
        const checks = await phase("checks", { head: state.currentHead });
        if (checks.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: checks.questions });
        }
        if (checks.result !== "passed") {
          if (resumeChecks && state.correctionCycles < MAX_CORRECTION_CYCLES) {
            const correction = await phase("correction", {
              head: state.currentHead,
              findings: checks.findings ?? [],
            });
            if (correction.result === "question") {
              return await finish(statePath, state, "needs-human", {
                questions: correction.questions,
                findings: checks.findings ?? [],
              });
            }
            const correctedHead = requireHead(correction.head, "correction head");
            if (correctedHead === state.currentHead) throw new Error("Correction must produce a new head");
            state.currentHead = correctedHead;
            state.correctionCycles += 1;
            await persist(statePath, state);
            continue;
          }
          return await finish(statePath, state, "checks-failed", { findings: checks.findings ?? [] });
        }

        const review = await phase("review", { head: state.currentHead });
        if (review.reviewedHead !== state.currentHead || review.specRevision !== state.inputIdentity.specRevision) {
          throw new Error("Review identity does not match the current head and input specification");
        }
        state.reviewedHeads.push({ head: review.reviewedHead, specRevision: review.specRevision });
        await persist(statePath, state);

        if (review.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: review.questions, findings: review.findings ?? [] });
        }
        if (review.result === "approved") {
          return await finish(statePath, state, "human-review", { findings: [] });
        }
        if (review.result !== "blocking") {
          throw new Error(`Unsupported review result: ${review.result}`);
        }
        if (state.correctionCycles >= MAX_CORRECTION_CYCLES) {
          return await finish(statePath, state, "human-review", { findings: review.findings ?? [] });
        }

        const correction = await phase("correction", {
          head: state.currentHead,
          findings: review.findings ?? [],
        });
        if (correction.result === "question") {
          return await finish(statePath, state, "needs-human", {
            questions: correction.questions,
            findings: review.findings ?? [],
          });
        }
        const correctedHead = requireHead(correction.head, "correction head");
        if (correctedHead === state.currentHead) {
          throw new Error("Correction must produce a new head");
        }
        state.currentHead = correctedHead;
        state.correctionCycles += 1;
        await persist(statePath, state);
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      await finish(statePath, state, "failed");
      throw error;
    }
  } finally {
    try {
      await phaseRunner.close?.();
    } finally {
      await releaseLease(lock, task.id);
    }
  }
}

async function loadOrStartState(task, statePath, resumeChecks) {
  if (await exists(statePath)) {
    if (!resumeChecks) throw new Error(`Task ${task.id} already has a state record; use --resume-checks only after checks-failed`);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const identityMatches = state.inputIdentity?.head === task.input.head
      && state.inputIdentity?.specRevision === task.input.specRevision;
    const lastHistory = state.history?.at(-1);
    const lastFailedChecks = lastHistory?.phase === "checks"
      && lastHistory.status === "completed"
      && lastHistory.result?.result === "failed";
    if (state.taskId !== task.id || !identityMatches || state.status !== "checks-failed" || !lastFailedChecks) {
      throw new Error("--resume-checks requires the matching task identity and a saved checks-failed state");
    }
    requireHead(state.currentHead, "saved current head");
    state.status = "running";
    state.currentPhase = "checks";
    delete state.finishedAt;
    delete state.findings;
    delete state.error;
    await persist(statePath, state);
    return state;
  }
  if (resumeChecks) throw new Error(`No saved checks-failed state exists for task ${task.id}`);

  const state = {
    taskId: task.id,
    status: "running",
    currentPhase: "accepted",
    inputIdentity: { head: task.input.head, specRevision: task.input.specRevision },
    currentHead: task.input.head,
    correctionCycles: 0,
    reviewedHeads: [],
    history: [],
    startedAt: new Date().toISOString(),
  };
  await persist(statePath, state);
  return state;
}

async function finish(statePath, state, status, details = {}) {
  state.status = status;
  state.currentPhase = "finished";
  state.finishedAt = new Date().toISOString();
  Object.assign(state, details);
  await persist(statePath, state);
  return state;
}

async function acquireLease(stateDirectory, taskId) {
  const path = join(stateDirectory, "active-task.lock");
  const token = randomUUID();
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      let owner = "unknown owner";
      try {
        const current = JSON.parse(await readFile(path, "utf8"));
        owner = `task ${current.taskId}, pid ${current.pid}`;
      } catch {
        owner = "an unreadable lease";
      }
      throw new Error(`Another task holds the single-active-task lease (${owner})`);
    }
    throw error;
  }
  await handle.writeFile(JSON.stringify({ taskId, pid: process.pid, token, acquiredAt: new Date().toISOString() }));
  await handle.close();
  return { path, token };
}

async function releaseLease(lock, taskId) {
  try {
    const owner = JSON.parse(await readFile(lock.path, "utf8"));
    if (owner.taskId === taskId && owner.token === lock.token) {
      await rm(lock.path);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function persist(path, state) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporaryPath, path);
}

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function validateTask(task) {
  if (!task || typeof task !== "object") throw new Error("Task must be a JSON object");
  if (typeof task.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(task.id)) {
    throw new Error("Task id must contain 1–64 lowercase letters, digits, or hyphens");
  }
  if (!task.input || typeof task.input !== "object") throw new Error("Task input identity is required");
  requireHead(task.input.head, "input head");
  requireHead(task.input.specRevision, "spec revision");
}

function requireHead(value, name) {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) {
    throw new Error(`${name} must be a full 40- or 64-character lowercase Git object id`);
  }
  return value;
}

function normalizeResult(phase, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${phase} phase must return a structured object`);
  }
  if (phase === "readiness") {
    if (!["ready", "not-ready", "question"].includes(value.result)) {
      throw new Error(`Unsupported readiness result: ${value.result}`);
    }
    return {
      result: value.result,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "readiness questions") } : {}),
    };
  }
  if (phase === "implementation" || phase === "correction") {
    if (value.result === "question") {
      return { result: "question", questions: requireStrings(value.questions, `${phase} questions`) };
    }
    if (value.result !== "implemented") throw new Error(`Unsupported ${phase} result: ${value.result}`);
    return {
      result: "implemented",
      head: requireHead(value.head, `${phase} head`),
    };
  }
  if (phase === "checks") {
    if (!["passed", "failed", "question"].includes(value.result)) {
      throw new Error(`Unsupported checks result: ${value.result}`);
    }
    return {
      result: value.result,
      ...(value.findings ? { findings: requireStrings(value.findings, "check findings", { allowEmpty: true }) } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "check questions") } : {}),
    };
  }
  if (phase === "review") {
    if (!["approved", "blocking", "question"].includes(value.result)) {
      throw new Error(`Unsupported review result: ${value.result}`);
    }
    const result = {
      reviewedHead: requireHead(value.reviewedHead, "reviewed head"),
      specRevision: requireHead(value.specRevision, "review specification revision"),
      result: value.result,
      ...(value.findings ? { findings: requireStrings(value.findings, "review findings", { allowEmpty: true }) } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "review questions") } : {}),
    };
    if (value.result === "blocking" && !result.findings?.length) {
      throw new Error("Blocking review must include at least one finding");
    }
    return result;
  }
  throw new Error(`Unknown task phase: ${phase}`);
}

function requireStrings(values, name, { allowEmpty = false } = {}) {
  if (!Array.isArray(values) || (!allowEmpty && values.length === 0) || values.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new Error(`${name} must be ${allowEmpty ? "an array" : "a non-empty array"} of non-empty strings`);
  }
  return values;
}
