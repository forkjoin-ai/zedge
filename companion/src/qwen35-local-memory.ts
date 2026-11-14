import { totalmem } from 'os';

/**
 * qwen35-4b is a ~2.7 GB knot; the host needs room for weights, KV/state,
 * tokenizer and the shim. Below this the lane refuses locally and zedge falls
 * back to its existing small-model/server paths instead of thrashing.
 */
const MIN_LOCAL_QWEN35_BYTES = 12 * 1024 * 1024 * 1024;

export function qwen35LocalLaneEligible(
  totalBytes: number = totalmem()
): boolean {
  return Number.isFinite(totalBytes) && totalBytes >= MIN_LOCAL_QWEN35_BYTES;
}

export function qwen35LocalLaneRefusalReason(
  totalBytes: number = totalmem()
): string | null {
  return qwen35LocalLaneEligible(totalBytes)
    ? null
    : 'local qwen35 needs at least 12 GiB RAM; falling back';
}
