/**
 * Application-level AES-256-GCM envelope encryption for sensitive Identity Vault fields
 * (`password`, `appPassword`, `totpSecret`, `oauthRefreshToken`, `lpaUri`).
 *
 * Uses the standard Web Crypto API (`crypto.subtle`) so it runs identically in both
 * Convex V8 isolates and Node 22 runtimes with zero external dependencies.
 *
 * Format: `enc:v1:<base64-iv-12B>:<base64-ciphertext-plus-gcm-tag>`
 * Legacy plaintext values (not prefixed with `enc:v1:`) pass through `decryptVaultSecret`
 * unchanged for zero-downtime migration.
 */

const ENC_PREFIX = 'enc:v1:';

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function resolveMasterKey(override?: string): string | undefined {
  const raw = override !== undefined ? override : process.env.VAULT_MASTER_KEY;
  const clean = raw?.trim();
  return clean || undefined;
}

async function importAesKey(masterKey: string): Promise<CryptoKey> {
  let keyMaterial: Uint8Array;
  if (/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    keyMaterial = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      keyMaterial[i] = parseInt(masterKey.slice(i * 2, i * 2 + 2), 16);
    }
  } else {
    const encoded = new TextEncoder().encode(masterKey);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    keyMaterial = new Uint8Array(digest);
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    keyMaterial as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function isEncryptedVaultSecret(value?: string | null): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

export function isVaultEncryptionConfigured(override?: string): boolean {
  return Boolean(resolveMasterKey(override));
}

export async function encryptVaultSecret(
  plaintext: string | undefined,
  masterKeyOverride?: string,
): Promise<string | undefined> {
  if (plaintext === undefined || plaintext === '') return undefined;
  if (plaintext.startsWith(ENC_PREFIX)) return plaintext;
  const masterKey = resolveMasterKey(masterKeyOverride);
  if (!masterKey) {
    throw new Error(
      'VAULT_MASTER_KEY is required to encrypt vault secret; set it via npx convex env set VAULT_MASTER_KEY <64-hex>',
    );
  }

  const key = await importAesKey(masterKey);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(plaintext);
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    data as BufferSource,
  );
  return `${ENC_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(encrypted))}`;
}

export async function decryptVaultSecret(
  stored: string | undefined,
  masterKeyOverride?: string,
): Promise<string | undefined> {
  if (stored === undefined || stored === '') return undefined;
  if (!stored.startsWith(ENC_PREFIX)) return stored;

  const masterKey = resolveMasterKey(masterKeyOverride);
  if (!masterKey) {
    throw new Error(
      'VAULT_MASTER_KEY is required to decrypt vault secret; set it via npx convex env set VAULT_MASTER_KEY <64-hex>',
    );
  }

  const rest = stored.slice(ENC_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) {
    throw new Error('Malformed encrypted vault secret');
  }
  const iv = base64ToBytes(rest.slice(0, sep));
  const ciphertext = base64ToBytes(rest.slice(sep + 1));
  if (iv.length !== 12 || ciphertext.length < 16) {
    throw new Error('Invalid AES-256-GCM vault ciphertext length');
  }

  const key = await importAesKey(masterKey);
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  return new TextDecoder().decode(decrypted);
}
