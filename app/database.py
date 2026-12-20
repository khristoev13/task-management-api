from sqlalchemy import event
from sqlmodel import Session, SQLModel, create_engine

DATABASE_URL = "sqlite:///./tasks.db"

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
)


@event.listens_for(engine, "connect")
def _set_sqlite_pragmas(dbapi_connection, _):
    # WAL: reads don't block on writes, and commits append to a log
    # instead of rewriting the database file.
    dbapi_connection.execute("PRAGMA journal_mode=WAL")
    # Safe with WAL: no corruption; a power loss may drop the last commits.
    dbapi_connection.execute("PRAGMA synchronous=NORMAL")


def create_db_and_tables():
    SQLModel.metadata.create_all(engine)


def get_session():
    with Session(engine) as session:
        yield session
