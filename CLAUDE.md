# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project purpose

A practice project for Python API automation testing: a small FastAPI + SQLModel task CRUD API, with the PyTest suite as the main deliverable. Changes to the API usually need matching tests in `tests/test_tasks.py`, and changes to endpoints or the response shape may also need `tests/k6-tests.js` updated.

## Commands

Use the project virtualenv (`.venv`). Python 3.11+ is required (`datetime.UTC`); CI runs on 3.12.

```bash
pip install -r requirements.txt

uvicorn app.main:app --reload          # run the API (Swagger UI at /docs)

pytest                                  # all tests (-ra -v via pytest.ini)
pytest tests/test_tasks.py::test_create_task                      # single test
pytest "tests/test_tasks.py::test_update_task_status[todo_to_done]"  # single parametrized case (by pytest.param id)
pytest -k boundary                      # by keyword
pytest --cov=app --cov-report=term-missing   # coverage, same as CI
k6 run tests/k6-tests.js                # performance tests; needs a running server (BASE_URL env overrides host)
```

No linter or formatter is configured; `pyrightconfig.json` only points basedpyright at `.venv`.

## Architecture

- `app/models.py` separates **API schemas** (`TaskCreate`, `TaskUpdate`, `TaskResponse` — plain Pydantic `BaseModel`) from the **table model** (`Task`, SQLModel `table=True`). All input validation (title 1–100 chars, `TaskStatus` enum) lives on the Pydantic schemas; the table has no constraints. `TaskCreate` intentionally has no `status` — new tasks are always `todo`, and status changes only go through PATCH.
- `app/main.py` holds all endpoints; the DB session is injected via `SessionDep = Annotated[Session, Depends(get_session)]`.
- PATCH uses `model_dump(exclude_unset=True)`. Because `TaskUpdate` fields are optional, an explicit `null` for `title`/`status` passes Pydantic validation, so the handler rejects it manually with a 422 whose `detail` is a **string** ("Title cannot be null" / "Status cannot be null") — unlike Pydantic validation errors, where `detail` is a list of error objects. Tests assert on both shapes.
- `Task` sets `sqlite_autoincrement` so ids of deleted tasks are never reused (covered by `test_deleted_task_id_is_not_reused`). `create_all` doesn't alter existing tables, so delete an old local `tasks.db` to pick up table changes.
- `app/database.py` uses a relative SQLite path (`sqlite:///./tasks.db`), so the DB file is created in the current working directory. A `connect` event listener enables WAL (Write-Ahead Logging) mode with `synchronous=NORMAL` so concurrent reads don't block on writes (the k6 latency thresholds depend on this, especially on slow CI disks). WAL adds `tasks.db-wal`/`tasks.db-shm` files next to the DB.

### Test DB wiring (spans `app/main.py` and `tests/conftest.py`)

- The `client` fixture creates a fresh in-memory SQLite engine per test (`StaticPool`, so all sessions share one connection) and overrides the `get_session` dependency.
- The app's `lifespan` only calls `create_db_and_tables()` when `app.dependency_overrides` is empty. This is what stops tests from creating the real `tasks.db`. Keep that check if you change startup logic, and don't add production dependency overrides without accounting for it.
- The fixture calls `SQLModel.metadata.create_all(engine)`, which creates every table model registered by importing `app.main`. A new table model only needs to be imported (directly or indirectly) by `app.main`.

## Test conventions

Follow the existing style in `tests/test_tasks.py`:
- Always attach the response body to status assertions: `assert response.status_code == 201, response.text`.
- After failed creates/updates, verify nothing changed with a follow-up GET (empty list, or the task equals its original state). After successful updates, verify persistence with a GET.
- Compare whole objects via `expected = {**original, "field": new_value}` rather than checking single fields.
- Parametrize with `pytest.param(..., id="descriptive_id")`.
- Validation tests assert the exact Pydantic error `type` (e.g. `string_too_short`, `enum`, `missing`) and `loc` (e.g. `["body", "title"]`), so upgrading Pydantic or FastAPI may change these values.
- `Faker` (module-level `fake`) is used for arbitrary titles and descriptions.

## Performance tests (`tests/k6-tests.js`)

- Each iteration runs a full create → get → list → patch → delete → get-404 lifecycle against a live server, so it writes to the real `tasks.db`.
- Per-endpoint p95/p99 thresholds are generated from `LATENCY_BUDGETS`, keyed by the `endpoint` request tag; a new request needs a tag and a budget entry.
- The post-delete GET marks 404 as expected via `responseCallback` so it doesn't count toward `http_req_failed`.

## CI

`.github/workflows/tests.yml` runs on push/PR to `main`. It runs pytest with `--junitxml=reports/junit.xml --cov=app`, uploads the JUnit report as an artifact, and publishes it as a check via `mikepenz/action-junit-report` (this needs the `checks: write` permission). A second `performance` job (`needs: test`) starts `uvicorn` in the background, waits for `/health`, and runs `k6 run tests/k6-tests.js` (k6 comes from `grafana/setup-k6-action`). k6 exits non-zero when a threshold fails, and that fails the job. `reports/`, `*.db` and `.coverage` are gitignored.
