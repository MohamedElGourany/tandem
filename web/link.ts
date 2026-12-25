const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A new document id: 26 characters with 5 random bits each. */
export function newDocumentId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(26)), (byte) => ALPHABET[byte & 31]).join("");
}

/**
 * The document named by an address. The id is in the part after "#", which
 * browsers do not send to the server when they load the page.
 */
export function documentInLink(hash: string): string | null {
  return /^#([0-9a-hjkmnp-tv-z]{26})$/.exec(hash)?.[1] ?? null;
}
