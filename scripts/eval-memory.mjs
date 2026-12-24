/**
 * Public memory evaluation entry point. The old retrieval-only score depended on
 * unverified claims and automatic cold-memory retrieval, which the integrity
 * policy intentionally rejects. Use the current synthetic evidence/transport
 * evaluator instead; it runs entirely in a temporary workspace with fake APIs.
 */
import './eval-memory-quality.mjs';
