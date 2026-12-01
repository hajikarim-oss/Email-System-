from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Set

import numpy as np
from rank_bm25 import BM25Okapi

from ai_engine.db.mongo import MonkeyMongoDB


TOKEN_RE = re.compile(r"[a-z0-9]+")


def tokenize(text: str) -> List[str]:
    return TOKEN_RE.findall(str(text or "").lower())


CITY_SYNONYMS: Dict[str, Set[str]] = {
    "bangalore": {"bangalore", "bengaluru", "blr"},
    "bengaluru": {"bangalore", "bengaluru", "blr"},
    "mumbai": {"mumbai", "bombay", "navi mumbai", "thane"},
    "bombay": {"mumbai", "bombay", "navi mumbai", "thane"},
    "delhi": {"delhi", "new delhi", "delhi ncr", "ncr", "gurugram", "gurgaon", "noida"},
    "ncr": {"delhi", "new delhi", "delhi ncr", "ncr", "gurugram", "gurgaon", "noida"},
    "gurugram": {"gurugram", "gurgaon", "delhi ncr"},
    "gurgaon": {"gurugram", "gurgaon", "delhi ncr"},
    "kolkata": {"kolkata", "calcutta"},
    "chennai": {"chennai", "madras"},
    "hyderabad": {"hyderabad", "secunderabad", "telangana"},
    "pune": {"pune", "poona"},
}


def expand_city_aliases(cities: List[str]) -> Set[str]:
    out: Set[str] = set()
    for c in cities:
        cl = str(c or "").strip().lower()
        if not cl:
            continue
        out.add(cl)
        if cl in CITY_SYNONYMS:
            out.update(CITY_SYNONYMS[cl])
    return out


@dataclass
class RetrievalFilters:
    min_followers: int = 0
    max_followers: int = 100_000_000
    max_rate_inr: Optional[int] = None
    india_only: bool = True
    languages: Optional[List[str]] = None
    cities: Optional[List[str]] = None
    excluded_creator_ids: Optional[Set[str]] = None


@dataclass
class RetrievedCandidate:
    doc: Dict[str, Any]
    rrf_score: float
    vector_score: float
    bm25_score: float


class CreatorRetriever(ABC):
    """Decoupled retrieval interface (swappable from Pure-Python NumPy+BM25 to Atlas $vectorSearch)."""

    @abstractmethod
    async def rebuild_index(self) -> int:
        ...

    @abstractmethod
    def search(
        self,
        *,
        query_text: str,
        query_embedding: Optional[List[float]],
        filters: RetrievalFilters,
        top_k: int = 40,
        rrf_k: int = 60,
        vector_weight: float = 0.65,
        bm25_weight: float = 0.35,
    ) -> List[RetrievedCandidate]:
        ...


class PurePythonHybridRetriever(CreatorRetriever):
    """Pure-Python Hybrid Retriever: NumPy Cosine Similarity + BM25Okapi + Hard Metadata Filters + RRF.

    Runs in <20ms for 7K-50K creators with zero cloud/Atlas lock-in.
    """

    def __init__(self, mongo: MonkeyMongoDB):
        self.mongo = mongo
        self._docs: List[Dict[str, Any]] = []
        self._matrix: Optional[np.ndarray] = None  # shape: (N, D), L2-normalized float32
        self._has_vec: Optional[np.ndarray] = None  # shape: (N,), bool
        self._bm25: Optional[BM25Okapi] = None

    @property
    def doc_count(self) -> int:
        return len(self._docs)

    @property
    def embedded_count(self) -> int:
        if self._has_vec is None:
            return 0
        return int(np.sum(self._has_vec))

    async def rebuild_index(self) -> int:
        docs: List[Dict[str, Any]] = []
        cursor = self.mongo.creator_vectors.find({}, {"_id": 0})
        async for d in cursor:
            docs.append(d)

        self._docs = docs
        if not docs:
            self._matrix = None
            self._has_vec = None
            self._bm25 = None
            return 0

        # Build BM25 corpus over full dossier + category + sub_genres + handle
        tokenized_corpus = [
            tokenize(
                " ".join(
                    [
                        str(d.get("primary_handle") or ""),
                        str(d.get("full_name") or ""),
                        str(d.get("category") or ""),
                        " ".join(d.get("sub_genres") or []),
                        " ".join(d.get("languages") or []),
                        str(d.get("city") or ""),
                        str(d.get("dossier_text") or d.get("dossier_short") or ""),
                    ]
                )
            )
            for d in docs
        ]
        self._bm25 = BM25Okapi(tokenized_corpus)

        # Build L2-normalized NumPy embedding matrix
        dim = 0
        for d in docs:
            emb = d.get("embedding")
            if isinstance(emb, list) and len(emb) > 0:
                dim = len(emb)
                break

        if dim > 0:
            mat = np.zeros((len(docs), dim), dtype=np.float32)
            has_vec = np.zeros(len(docs), dtype=bool)
            for idx, d in enumerate(docs):
                emb = d.get("embedding")
                if isinstance(emb, list) and len(emb) == dim:
                    arr = np.asarray(emb, dtype=np.float32)
                    norm = float(np.linalg.norm(arr))
                    if norm > 1e-8:
                        mat[idx] = arr / norm
                        has_vec[idx] = True
            self._matrix = mat
            self._has_vec = has_vec
        else:
            self._matrix = None
            self._has_vec = np.zeros(len(docs), dtype=bool)

        return len(docs)

    def _passes_filters(self, doc: Dict[str, Any], filters: RetrievalFilters) -> bool:
        cid = doc.get("canonical_creator_id")
        if filters.excluded_creator_ids and cid in filters.excluded_creator_ids:
            return False
        if filters.india_only and not doc.get("india_signal", True):
            return False
        ps = doc.get("platform_stats") or {}
        followers = int(ps.get("ig_followers") or 0)
        if followers < filters.min_followers or followers > filters.max_followers:
            return False
        if filters.max_rate_inr and filters.max_rate_inr > 0:
            rc = doc.get("rate_card") or {}
            rate = int(rc.get("quoted_reel_inr") or rc.get("estimated_reel_inr") or 0)
            # Allow 25% negotiation headroom over target per-creator cap
            if rate > int(filters.max_rate_inr * 1.25):
                return False
        if filters.languages:
            wanted_langs = {l.lower() for l in filters.languages}
            creator_langs = {str(l).lower() for l in (doc.get("languages") or [])}
            if creator_langs and not (wanted_langs & creator_langs):
                return False
        if filters.cities:
            wanted_cities = expand_city_aliases(filters.cities)
            c_city = str(doc.get("city") or "").lower()
            c_state = str(doc.get("state") or "").lower()
            c_dossier = str(doc.get("dossier_short") or "").lower()
            if not any(wc in c_city or wc in c_state or f" {wc}" in c_dossier for wc in wanted_cities):
                return False
        return True

    def search(
        self,
        *,
        query_text: str,
        query_embedding: Optional[List[float]],
        filters: RetrievalFilters,
        top_k: int = 40,
        rrf_k: int = 60,
        vector_weight: float = 0.65,
        bm25_weight: float = 0.35,
    ) -> List[RetrievedCandidate]:
        if not self._docs:
            return []

        n = len(self._docs)
        eligible_indices = [i for i in range(n) if self._passes_filters(self._docs[i], filters)]
        if not eligible_indices:
            return []

        # 1. BM25 scores
        q_tokens = tokenize(query_text)
        bm25_all = self._bm25.get_scores(q_tokens) if (self._bm25 and q_tokens) else np.zeros(n, dtype=np.float32)

        # 2. Vector cosine scores
        vec_all = np.zeros(n, dtype=np.float32)
        use_vector = False
        if query_embedding and self._matrix is not None and len(query_embedding) == self._matrix.shape[1]:
            q_arr = np.asarray(query_embedding, dtype=np.float32)
            q_norm = float(np.linalg.norm(q_arr))
            if q_norm > 1e-8:
                with np.errstate(divide="ignore", over="ignore", invalid="ignore"):
                    vec_all = np.nan_to_num(self._matrix @ (q_arr / q_norm), nan=0.0, posinf=0.0, neginf=0.0)
                use_vector = True

        # 3. Rank within eligible set and fuse via weighted Reciprocal Rank Fusion (RRF)
        bm25_ranked = sorted(eligible_indices, key=lambda i: float(bm25_all[i]), reverse=True)
        bm25_rank_map = {idx: rank + 1 for rank, idx in enumerate(bm25_ranked)}

        if use_vector:
            vec_ranked = sorted(eligible_indices, key=lambda i: float(vec_all[i]), reverse=True)
            vec_rank_map = {idx: rank + 1 for rank, idx in enumerate(vec_ranked)}
        else:
            vec_rank_map = {}

        candidates: List[RetrievedCandidate] = []
        for idx in eligible_indices:
            b_rank = bm25_rank_map[idx]
            if use_vector and self._has_vec is not None and self._has_vec[idx]:
                v_rank = vec_rank_map[idx]
                rrf = (vector_weight / (rrf_k + v_rank)) + (bm25_weight / (rrf_k + b_rank))
            else:
                rrf = 1.0 / (rrf_k + b_rank)

            candidates.append(
                RetrievedCandidate(
                    doc=self._docs[idx],
                    rrf_score=round(float(rrf), 6),
                    vector_score=round(float(vec_all[idx]), 4),
                    bm25_score=round(float(bm25_all[idx]), 4),
                )
            )

        candidates.sort(key=lambda c: c.rrf_score, reverse=True)
        return candidates[:top_k]
