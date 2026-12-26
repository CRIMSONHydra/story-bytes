"""The one PostgreSQL connect helper for every ingestion script (DB_* env, port 5433 by default)."""

import os

import psycopg2
from dotenv import load_dotenv

load_dotenv()

DEFAULT_PORT = "5433"


def connect(**extra):
    """A new connection from DB_HOST/PORT/NAME/USER/PASSWORD. `extra` goes to psycopg2.connect."""
    return psycopg2.connect(
        host=os.getenv("DB_HOST", "localhost"),
        port=os.getenv("DB_PORT", DEFAULT_PORT),
        dbname=os.getenv("DB_NAME", "postgres"),
        user=os.getenv("DB_USER", "postgres"),
        password=os.getenv("DB_PASSWORD", "postgres"),
        **extra,
    )
