// Stable content fingerprints for book dedup and conflict detection (DO-888).
// A fingerprint is `<sha256 hex>:<byte length>` over the raw document bytes, so
// two devices can agree a file is the same without exchanging it. PDF metadata
// (title/author) deliberately does not participate: the fingerprint answers
// "is this the same bytes", not "is this the same book".

/** SHA-256 hex of `data` as a lowercase, zero-padded string. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  // Copy onto a fresh ArrayBuffer-backed view: crypto.subtle expects a plain
  // ArrayBuffer, not a (possibly SharedArrayBuffer-backed) view.
  const bytes = new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** A content fingerprint for an array of bytes, `sha256:size`. */
export async function fingerprintBytes(data: Uint8Array): Promise<string> {
  return `${await sha256Hex(data)}:${data.byteLength}`;
}

/** A content fingerprint for a Blob, `sha256:size`. */
export async function fingerprintBlob(blob: Blob): Promise<string> {
  return fingerprintBytes(new Uint8Array(await blob.arrayBuffer()));
}
