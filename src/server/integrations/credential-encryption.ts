import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface CredentialEnvelope {
  ciphertext: string;
  nonce: string;
  authTag: string;
  keyVersion: number;
}

function encryptionKey(): Buffer {
  const value = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error('TENANT_CREDENTIAL_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hexadecimal characters.');
  }
  return Buffer.from(value, 'hex');
}

function aad(tenantId: string): Buffer {
  return Buffer.from(`counseldesk:${tenantId}:supabase:credential:v2`, 'utf8');
}

/**
 * Version 2 uses AES-256-GCM with tenant/provider AAD so an envelope cannot be
 * moved between firm rows. Version 1 is readable for migration only; it was
 * written by the former Worker implementation without AAD.
 */
export function encryptTenantCredential(value: string, tenantId: string): CredentialEnvelope {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), nonce);
  cipher.setAAD(aad(tenantId));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64url'),
    nonce: nonce.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
    keyVersion: 2,
  };
}

export function decryptTenantCredential(
  row: CredentialEnvelope,
  tenantId: string,
): string {
  if (row.keyVersion !== 1 && row.keyVersion !== 2) {
    throw new Error('Unsupported credential envelope version.');
  }
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(row.nonce, 'base64url'));
  if (row.keyVersion === 2) decipher.setAAD(aad(tenantId));
  decipher.setAuthTag(Buffer.from(row.authTag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(row.ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
