import http from "k6/http";
import { check, sleep } from "k6";
import { Trend } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8000";
const JSON_HEADERS = { "Content-Type": "application/json" };
const REQUEST_TIMEOUT = "5s";

// Latency budgets in ms as [p95, p99]. Writes get more headroom than reads
// because every write commits to SQLite. list_tasks is a read, but under
// load its tail is as heavy as the writes', so it sits between the two.
// Calibrated to ~2x the GitHub Actions baseline at the 100 VU plateau
// (p95: writes ≤24 ms, list ≤25 ms, single-task reads ≤14 ms) to absorb
// runner noise. Re-baseline whenever `stages` changes.
const LATENCY_BUDGETS = {
  create_task: [50, 100],
  get_task: [25, 50],
  list_tasks: [40, 80],
  update_task: [50, 100],
  delete_task: [50, 100],
  get_deleted_task: [25, 50],
};

// End-to-end time of one create → delete lifecycle, excluding think time.
const taskLifecycleDuration = new Trend("task_lifecycle_duration", true);

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  stages: [
    { duration: "30s", target: 100 },
    { duration: "1m", target: 100 },
    { duration: "10s", target: 0 },
  ],
  thresholds: {
    // Pass/fail criterion, plus an early abort if the API is clearly broken
    // (e.g. hanging or down) instead of waiting out the whole run.
    http_req_failed: [
      "rate<0.01",
      { threshold: "rate<0.10", abortOnFail: true, delayAbortEval: "10s" },
    ],
    checks: ["rate>0.99"],
    task_lifecycle_duration: ["p(95)<200"],
    ...Object.fromEntries(
      Object.entries(LATENCY_BUDGETS).map(([endpoint, [p95, p99]]) => [
        `http_req_duration{endpoint:${endpoint}}`,
        [`p(95)<${p95}`, `p(99)<${p99}`],
      ]),
    ),
  },
};

// `endpoint` drives the per-endpoint thresholds; `name` groups URLs that
// contain different task ids into one entry in the results.
function params(endpoint, name, extra = {}) {
  return {
    headers: JSON_HEADERS,
    timeout: REQUEST_TIMEOUT,
    tags: { endpoint, name },
    ...extra,
  };
}

function parseJson(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}

function isSameTask(actual, expected) {
  return (
    actual !== null &&
    ["id", "title", "description", "status", "created_at"].every(
      (field) => actual[field] === expected[field],
    )
  );
}

export function setup() {
  const response = http.get(`${BASE_URL}/health`, {
    timeout: REQUEST_TIMEOUT,
  });
  if (response.status !== 200) {
    throw new Error(
      `API at ${BASE_URL} is not healthy: status=${response.status} error=${response.error}`,
    );
  }
}

export default function () {
  const startedAt = Date.now();
  const title = `k6 task VU${__VU}-ITER${__ITER}`;
  const description = `Created by k6 at ${new Date().toISOString()}`;

  // CREATE
  const createResponse = http.post(
    `${BASE_URL}/tasks`,
    JSON.stringify({ title, description }),
    params("create_task", "POST /tasks"),
  );
  const task = parseJson(createResponse);
  const created = check(createResponse, {
    "create: status is 201": (r) => r.status === 201,
    "create: returns new todo task": () =>
      task !== null &&
      Number.isInteger(task.id) &&
      task.title === title &&
      task.description === description &&
      task.status === "todo",
  });
  if (!created) {
    // Nothing to read, update or delete without a task id.
    sleep(1);
    return;
  }
  const taskUrl = `${BASE_URL}/tasks/${task.id}`;

  // READ one
  const getResponse = http.get(taskUrl, params("get_task", "GET /tasks/{id}"));
  check(getResponse, {
    "get: status is 200": (r) => r.status === 200,
    "get: returns the created task": (r) => isSameTask(parseJson(r), task),
  });

  // READ all
  const listResponse = http.get(
    `${BASE_URL}/tasks`,
    params("list_tasks", "GET /tasks"),
  );
  check(listResponse, {
    "list: status is 200": (r) => r.status === 200,
    "list: contains the created task": (r) => {
      const tasks = parseJson(r);
      return Array.isArray(tasks) && tasks.some((t) => isSameTask(t, task));
    },
  });

  // UPDATE
  const update = { title: `${title} (updated)`, status: "in_progress" };
  const updateResponse = http.patch(
    taskUrl,
    JSON.stringify(update),
    params("update_task", "PATCH /tasks/{id}"),
  );
  check(updateResponse, {
    "update: status is 200": (r) => r.status === 200,
    "update: returns the updated task": (r) =>
      isSameTask(parseJson(r), { ...task, ...update }),
  });

  // DELETE
  const deleteResponse = http.del(
    taskUrl,
    null,
    params("delete_task", "DELETE /tasks/{id}"),
  );
  check(deleteResponse, {
    "delete: status is 204": (r) => r.status === 204,
  });

  // Verify deletion. 404 is the expected outcome here, so it must not count
  // towards http_req_failed.
  const getDeletedResponse = http.get(
    taskUrl,
    params("get_deleted_task", "GET /tasks/{id} (deleted)", {
      responseCallback: http.expectedStatuses(404),
    }),
  );
  check(getDeletedResponse, {
    "get deleted: status is 404": (r) => r.status === 404,
  });

  taskLifecycleDuration.add(Date.now() - startedAt);
  sleep(1);
}
