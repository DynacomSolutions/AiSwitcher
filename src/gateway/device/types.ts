// Shared by the gateway, the stores and (later) the web console: keep free of Node and Bun imports.

/** One paired device. The device token is stored only as a hash; the prefix finds the row. */
export interface DeviceBinding {
  name: string;
  /** A short label the device sent when it started pairing. */
  label: string;
  tokenPrefix: string;
  /** SHA-256 hex of the secret part of the device token. */
  tokenHash: string;
  /** The gateway apps this device may ask app tokens for. */
  apps: string[];
  state: "active" | "revoked";
  createdAt: string;
  lastSeenAt?: string;
}

/** One pairing session of the remote mode. The sealed grant waits here until the device polls for it. */
export interface DevicePairing {
  id: string;
  label: string;
  /** The device X25519 public key (base64url). */
  devicePub: string;
  /** Random 16 bytes (base64url): the HKDF salt and a part of the verification code. */
  nonce: string;
  createdAt: string;
  expiresAt: string;
  /** SHA-256 hex of the secret the device polls with. */
  pollSecretHash: string;
  approvedBinding?: string;
  /** The sealed grant as JSON text (src/pair/crypto.ts SealedGrant). Set on approval. */
  sealed?: string;
}

/** A device pairing lives five minutes. */
export const DEVICE_PAIRING_TTL_MS = 5 * 60_000;
/** An app token minted for a device lives 24 hours. */
export const DEVICE_APP_TOKEN_TTL_MS = 24 * 3600_000;
