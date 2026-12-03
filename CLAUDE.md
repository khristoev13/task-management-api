# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project purpose

A practice project for Python API automation testing: a small FastAPI + SQLModel task CRUD API, with the PyTest suite as the main deliverable. Changes to the API usually need matching tests in `tests/test_tasks.py`.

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
```

No linter or formatter is configured.

## Architecture

- `app/models.py` separates **API schemas** (`TaskCreate`, `TaskUpdate`, `TaskResponse` — plain Pydantic `BaseModel`) from the **table model** (`Task`, SQLModel `table=True`). All input validation (title 1–100 chars, `TaskStatus` enum) lives on the Pydantic schemas; the table has no constraints. `TaskCreate` intentionally has no `status` — new tasks are always `todo`, and status changes only go through PATCH.
- `app/main.py` holds all endpoints; the DB session is injected via `SessionDep = Annotated[Session, Depends(get_session)]`.
- PATCH uses `model_dump(exclude_unset=True)`. Because `TaskUpdate` fields are optional, an explicit `null` for `title`/`status` passes Pydantic validation, so the handler rejects it manually with a 422 whose `detail` is a **string** ("Title cannot be null" / "Status cannot be null") — unlike Pydantic validation errors, where `detail` is a list of error objects. Tests assert on both shapes.
- `app/database.py` uses a relative SQLite path (`sqlite:///./tasks.db`), so the DB file is created in the current working directory.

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

## CI

`.github/workflows/tests.yml` runs on push/PR to `main`. It runs pytest with `--junitxml=reports/junit.xml --cov=app`, uploads the JUnit report as an artifact, and publishes it as a check via `mikepenz/action-junit-report` (this needs the `checks: write` permission). `reports/`, `*.db` and `.coverage` are gitignored.
