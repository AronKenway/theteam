import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Local AES-256-GCM secret box backed by a random 32-byte key in dataDir/.secret.key.
 * Used to keep saved SSH passwords encrypted at rest in SQLite.
 */
export class SecretBox {
  private readonly keyPath: string;
  private cachedKey: Buffer | null = null;

  constructor(dataDir: string) {
    this.keyPath = path.join(dataDir, '.secret.key');
  }

  private getKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    if (fs.existsSync(this.keyPath)) {
      const raw = fs.readFileSync(this.keyPath);
      if (raw.length === 32) {
        this.cachedKey = raw;
        return raw;
      }
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true });
    fs.writeFileSync(this.keyPath, key, { mode: 0o600 });
    this.cachedKey = key;
    return key;
  }

  encrypt(plaintext: string): string {
    const key = this.getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(ciphertext: string): string | null {
    if (!ciphertext || !ciphertext.startsWith('v1:')) return null;
    const parts = ciphertext.split(':');
    if (parts.length !== 4) return null;
    try {
      const key = this.getKey();
      const iv = Buffer.from(parts[1], 'base64');
      const tag = Buffer.from(parts[2], 'base64');
      const data = Buffer.from(parts[3], 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}
