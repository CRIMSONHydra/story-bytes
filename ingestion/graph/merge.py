"""Pure functions for entity name normalization and alias merging.

Kept free of I/O so they are unit-testable without a DB or Gemini. The extractor
(extract_graph.py) uses these to decide whether a name the LLM returned refers to an
entity already known from earlier chapters.
"""

import re
from typing import Dict, Iterable, List, Mapping, Optional, Set, Tuple

# Honorifics / titles stripped before comparing names.
_HONORIFICS = {
    "mr", "mrs", "ms", "miss", "sir", "lord", "lady", "dame", "master", "mistress",
    "king", "queen", "prince", "princess", "duke", "duchess", "count", "countess",
    "st", "saint", "dr", "father", "mother", "brother", "sister", "captain", "general",
}

_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)
_WS_RE = re.compile(r"\s+")


def normalize_name(name: str) -> str:
    """Casefold, strip punctuation, drop leading honorifics, collapse whitespace.

    "The Lord Aldric!" -> "aldric";  "Ruijerd Superdia" -> "ruijerd superdia".
    """
    if not name:
        return ""
    lowered = _PUNCT_RE.sub(" ", name).casefold()
    tokens = [t for t in _WS_RE.split(lowered) if t]
    # Drop a leading article.
    if tokens and tokens[0] in ("the", "a", "an"):
        tokens = tokens[1:]
    # Drop leading honorifics (possibly several, e.g. "lord sir"), but never the last remaining
    # token — a title can BE the name ("the Count" = Edmond Dantès).
    while len(tokens) > 1 and tokens[0] in _HONORIFICS:
        tokens = tokens[1:]
    return " ".join(tokens)


def name_variants(name: str) -> List[str]:
    """Normalized forms worth matching on: the full normalized name plus its last token
    (surname/single-name) so "Eris" matches "Eris Boreas Greyrat"."""
    norm = normalize_name(name)
    if not norm:
        return []
    variants = [norm]
    tokens = norm.split()
    if len(tokens) > 1:
        variants.append(tokens[-1])   # surname / final name
        variants.append(tokens[0])    # given name
    return variants


class EntityIndex:
    """In-memory index of known entities for a story, keyed by normalized name/alias.

    Maps a normalized string -> canonical_name. Built from entities already written for
    earlier chapters; consulted to merge repeat mentions. A name or token that two entities
    share never resolves: a duplicate entity is recoverable, merging two people is not.
    """

    def __init__(self) -> None:
        self._canonical: Dict[str, str] = {}  # normalized canonical -> canonical display
        self._names: Dict[str, Set[str]] = {}  # normalized full name/alias -> canonicals
        self._tokens: Dict[str, Set[str]] = {}  # given name -> canonicals
        self._surnames: Dict[str, Set[str]] = {}  # surname -> canonicals; only ever makes a token ambiguous

    def add(self, canonical_name: str, aliases: Iterable[str] = ()) -> None:
        canon_norm = normalize_name(canonical_name)
        if canon_norm:
            self._canonical[canon_norm] = canonical_name
        for name in (canonical_name, *aliases):
            variants = name_variants(name)
            if not variants:
                continue
            self._names.setdefault(variants[0], set()).add(canonical_name)
            # The given name (or a one-word name) only: a bare surname could be any of the family.
            self._tokens.setdefault(variants[-1], set()).add(canonical_name)
            if len(variants) > 1:
                self._surnames.setdefault(variants[1], set()).add(canonical_name)

    def _full_name(self, norm: str) -> Optional[str]:
        if norm in self._canonical:
            return self._canonical[norm]
        return _only(self._names.get(norm))

    def _single_token(self, token: str) -> Optional[str]:
        """The one entity known by this given name, unless it is also another's surname."""
        given = self._tokens.get(token)
        if not given or _only(given | self._surnames.get(token, set())) is None:
            return None
        return _only(given)

    def resolve(self, name: str, llm_known_entity: Optional[str] = None) -> Optional[str]:
        """Return the canonical name this mention refers to, or None if it's new.

        Order: (a) exact normalized match on the full name; (b) the LLM's own
        known_entity hint (it saw the digest); (c) a given name carried by exactly one
        entity. A surname alone never matches, nor does a title with one name ("Mrs. Greyrat"),
        and a multi-word mention matches on its given name only an entity known by that name
        alone ("Paul Greyrat" -> "Paul").
        """
        for candidate in (name, llm_known_entity):
            norm = normalize_name(candidate or "")
            if not norm:
                continue
            found = self._full_name(norm)
            if found is None and " " not in norm and not _is_titled_single(candidate):
                found = self._single_token(norm)
            if found:
                return found
        tokens = normalize_name(name).split()
        if len(tokens) > 1:
            found = self._single_token(tokens[0])
            if found and normalize_name(found) == tokens[0]:
                return found
        return None

    def canonical_names(self) -> List[str]:
        return sorted(set(self._canonical.values()))


def _only(owners: Optional[Set[str]]) -> Optional[str]:
    return next(iter(owners)) if owners and len(owners) == 1 else None


_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u02bc": "'", "\u201c": '"', "\u201d": '"'})
_ARTICLES = ("the", "a", "an")


def linking_name(name: str) -> str:
    """How names compare across volumes: case, spacing and quote style aside, exactly as written.
    Unlike normalize_name it keeps honorifics: "Miss Greyrat" and "Lord Greyrat" are two people."""
    return _WS_RE.sub(" ", name.translate(_QUOTES)).strip().casefold()


def _is_titled_single(name: str) -> bool:
    """A title and one name ("Mr. Greyrat") could be any member of a family."""
    words = _PUNCT_RE.sub(" ", name).casefold().split()
    if words and words[0] in _ARTICLES:
        words = words[1:]
    return len(words) > 1 and len(normalize_name(name).split()) == 1


def _linking_variants(name: str) -> Set[str]:
    """The given name and surname of a name, past any article or title."""
    words = linking_name(name).split()
    while len(words) > 1 and words[0].rstrip(".") in _HONORIFICS.union(_ARTICLES):
        words = words[1:]
    return {words[0], words[-1]} if words else set()


def is_full_name(alias: str, names: Iterable[str]) -> bool:
    """Whether writing `alias` says which person of `names` is meant: several words, or an identity
    that has no fuller name than a single word."""
    return len(linking_name(alias).split()) > 1 or all(len(linking_name(n).split()) == 1 for n in names)


def match_identity(name: str, identities: Mapping[str, Iterable[str]]) -> Tuple[Optional[str], bool]:
    """Which already-known identity `name` refers to, as (key, matched on the full name).

    `identities` maps a key to every name it goes by. Anything two identities share is ambiguous and
    matches neither; a title with a single name neither refers to an identity nor selects one.
    """
    norm = linking_name(name)
    if not norm or _is_titled_single(name):
        return None, False
    full = {key: {linking_name(n) for n in names} for key, names in identities.items()}
    exact = {key for key, names in full.items() if norm in names}
    if exact:
        found = _only(exact)
        return found, found is not None
    tokens = norm.split()
    owners = {key for key, names in identities.items() if any(tokens[0] in _linking_variants(n) for n in names)}
    found = _only(owners)
    if found is not None and not any(
            tokens[0] in _linking_variants(n) for n in identities[found] if not _is_titled_single(n)):
        found = None
    # A full name joins a given name only when the identity is known by that given name alone.
    if found is not None and len(tokens) > 1 and full[found] != {tokens[0]}:
        found = None
    return found, False


def choose_canonical(existing: Optional[str], candidate: str) -> str:
    """When merging, keep the longer (more specific) name as canonical."""
    if not existing:
        return candidate
    return existing if len(existing) >= len(candidate) else candidate


# Small curated antonym map: if a NEW relationship's type is the antonym of an existing
# open edge between the same pair, the old edge should be closed (valid_to = current chapter).
_ANTONYMS: List[Tuple[str, str]] = [
    ("ally_of", "enemy_of"),
    ("friend_of", "enemy_of"),
    ("member_of", "expelled_from"),
    ("serves", "betrays"),
    ("loves", "hates"),
    ("trusts", "distrusts"),
]


def is_antonym(rel_a: str, rel_b: str) -> bool:
    a, b = rel_a.strip().lower(), rel_b.strip().lower()
    for x, y in _ANTONYMS:
        if {a, b} == {x, y}:
            return True
    return False
