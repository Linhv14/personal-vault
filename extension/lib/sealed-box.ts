import { blake2b } from "blakejs";
import nacl from "tweetnacl";
import { concat, fromBase64, toBase64, utf8Encode } from "#core/bytes.js";

export function sealedBox(message: string, recipientBase64: string): string {
  const recipient = fromBase64(recipientBase64);
  if (recipient.length !== nacl.box.publicKeyLength) {
    throw new Error("Not a sealed-box public key");
  }
  const ephemeral = nacl.box.keyPair();
  const nonce = blake2b(concat(ephemeral.publicKey, recipient), undefined, nacl.box.nonceLength);
  const boxed = nacl.box(utf8Encode(message), nonce, recipient, ephemeral.secretKey);
  ephemeral.secretKey.fill(0);
  return toBase64(concat(ephemeral.publicKey, boxed));
}
