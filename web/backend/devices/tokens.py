"""Device tokens: `pabd_` + 32 random bytes (url-safe base64). Only a SHA-256 hash is stored."""

import hashlib
import secrets

TOKEN_PREFIX = "pabd_"
PREFIX_LENGTH = 12  # characters kept in clear so users can tell tokens apart


def generate_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def looks_like_token(value: str) -> bool:
    return value.startswith(TOKEN_PREFIX) and 20 <= len(value) <= 128
