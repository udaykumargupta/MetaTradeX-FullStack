//! Ports `exchange/KeyCipher.java`: users' exchange API secrets encrypted at rest with AES-256-GCM.
//!
//! Stored form (compatible with the Java app): `"v1:" + base64(iv(12 bytes) || ciphertext || tag(16 bytes))`,
//! with the context string (the owner, see `context`) as the associated data, so a secret copied onto another
//! user's row does not decrypt.
//!
//! The key is `EXCHANGE_KEY_SECRET`: the base64 of 32 bytes. Unlike the Java app there is no key-file fallback
//! (Vercel has no writable home directory): without the variable the testnet endpoints that need the key answer
//! 503.

use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;

const PREFIX: &str = "v1:";
const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

/// Why a value could not be decrypted (never carries the secret).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CipherError(pub &'static str);

impl std::fmt::Display for CipherError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

/// AES-256-GCM with a per-value random IV.
#[derive(Clone)]
pub struct KeyCipher {
    cipher: Aes256Gcm,
}

impl std::fmt::Debug for KeyCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("KeyCipher(..)") // never the key
    }
}

/// The encryption context of a user's key: binds the secret to its owner (`ExchangeKey.context`).
pub fn context(user_id: i64) -> String {
    format!("bybit-testnet:user:{user_id}")
}

/// Base64 the way Java's basic decoder reads it: padding accepted but not required.
fn decode_base64(s: &str) -> Option<Vec<u8>> {
    match STANDARD.decode(s) {
        Ok(v) => Some(v),
        Err(_) => STANDARD_NO_PAD.decode(s).ok(),
    }
}

impl KeyCipher {
    /// A cipher over a raw 32-byte key.
    pub fn new(raw_key: &[u8]) -> Result<KeyCipher, String> {
        if raw_key.len() != 32 {
            return Err(format!(
                "the exchange key secret must be 32 bytes (base64), got {}",
                raw_key.len()
            ));
        }
        match Aes256Gcm::new_from_slice(raw_key) {
            Ok(cipher) => Ok(KeyCipher { cipher }),
            Err(_) => Err("the exchange key secret must be 32 bytes (base64)".to_string()),
        }
    }

    /// A cipher over `EXCHANGE_KEY_SECRET` (base64 of 32 bytes; surrounding whitespace ignored).
    pub fn from_base64(value: &str) -> Result<KeyCipher, String> {
        match decode_base64(value.trim()) {
            Some(raw) => KeyCipher::new(&raw),
            None => Err("the exchange key secret is not valid base64".to_string()),
        }
    }

    /// Encrypts `plaintext` bound to `context`, with a fresh random IV.
    pub fn encrypt(&self, plaintext: &str, context: &str) -> Result<String, CipherError> {
        let iv: [u8; IV_BYTES] = rand::random::<[u8; IV_BYTES]>();
        let payload = Payload {
            msg: plaintext.as_bytes(),
            aad: context.as_bytes(),
        };
        let sealed: Vec<u8> = self
            .cipher
            .encrypt(GenericArray::from_slice(&iv), payload)
            .map_err(|_| CipherError("could not encrypt"))?;
        let mut all: Vec<u8> = Vec::with_capacity(IV_BYTES + sealed.len());
        all.extend_from_slice(&iv);
        all.extend_from_slice(&sealed);
        Ok(format!("{PREFIX}{}", STANDARD.encode(&all)))
    }

    /// Decrypts a value made by `encrypt` with this key for this context; an error otherwise.
    pub fn decrypt(&self, stored: &str, context: &str) -> Result<String, CipherError> {
        let body = match stored.strip_prefix(PREFIX) {
            Some(b) => b,
            None => return Err(CipherError("not an encrypted secret")),
        };
        let all = match decode_base64(body) {
            Some(v) => v,
            None => return Err(CipherError("could not decrypt the stored secret")),
        };
        if all.len() < IV_BYTES + TAG_BYTES {
            return Err(CipherError("could not decrypt the stored secret"));
        }
        let (iv, sealed) = all.split_at(IV_BYTES);
        let payload = Payload {
            msg: sealed,
            aad: context.as_bytes(),
        };
        let plain: Vec<u8> = self
            .cipher
            .decrypt(GenericArray::from_slice(iv), payload)
            .map_err(|_| CipherError("could not decrypt the stored secret"))?;
        String::from_utf8(plain).map_err(|_| CipherError("could not decrypt the stored secret"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zero_key() -> KeyCipher {
        KeyCipher::new(&[0u8; 32]).unwrap()
    }

    #[test]
    fn round_trips_and_never_repeats_a_ciphertext() {
        let cipher = zero_key();
        let a = cipher.encrypt("my-api-secret", "ctx:1").unwrap();
        let b = cipher.encrypt("my-api-secret", "ctx:1").unwrap();
        assert_ne!(a, b, "a fresh IV each time");
        assert!(a.starts_with("v1:"));
        assert!(!a.contains("my-api-secret"));
        assert_eq!(cipher.decrypt(&a, "ctx:1").unwrap(), "my-api-secret");
    }

    #[test]
    fn refuses_another_owners_context_a_tampered_value_or_another_key() {
        let cipher = zero_key();
        let stored = cipher.encrypt("my-api-secret", "ctx:1").unwrap();
        assert!(cipher.decrypt(&stored, "ctx:2").is_err());

        // a data character, away from the base64 padding
        let mid = stored.len() / 2;
        let mut chars: Vec<char> = stored.chars().collect();
        chars[mid] = if chars[mid] == 'A' { 'B' } else { 'A' };
        let tampered: String = chars.into_iter().collect();
        assert!(cipher.decrypt(&tampered, "ctx:1").is_err());

        let mut other = [0u8; 32];
        other[0] = 1;
        assert!(KeyCipher::new(&other)
            .unwrap()
            .decrypt(&stored, "ctx:1")
            .is_err());
        assert!(cipher.decrypt("plain-text", "ctx:1").is_err());
        assert!(cipher.decrypt("v1:", "ctx:1").is_err());
        assert!(cipher.decrypt("v1:!!!", "ctx:1").is_err());
    }

    #[test]
    fn reads_a_value_made_by_the_java_scheme() {
        // AES-256-GCM, key = 32 zero bytes, iv = 01..0c, aad = "bybit-testnet:user:7", made outside this code
        // with the same layout the Java KeyCipher writes ("v1:" + base64(iv || ciphertext || tag)).
        let stored = "v1:AQIDBAUGBwgJCgsMbiGUUGINRbiwaYNuzLpNroX1bdicytp4eEa9tN0R+MmtTUByuV4=";
        assert_eq!(
            zero_key().decrypt(stored, &context(7)).unwrap(),
            "SeCrEt1234567890abcdef"
        );
        assert!(zero_key().decrypt(stored, &context(8)).is_err());
    }

    #[test]
    fn the_key_must_be_32_bytes_of_base64() {
        assert!(KeyCipher::from_base64("c2hvcnQ=").is_err(), "a short key");
        assert!(KeyCipher::from_base64("not base64 at all!").is_err());
        let k = STANDARD.encode([7u8; 32]);
        assert!(KeyCipher::from_base64(&format!("  {k}\n")).is_ok());
        assert!(
            KeyCipher::from_base64(k.trim_end_matches('=')).is_ok(),
            "padding optional"
        );
        assert_eq!(context(42), "bybit-testnet:user:42");
    }

    #[test]
    fn debug_hides_the_key() {
        assert_eq!(format!("{:?}", zero_key()), "KeyCipher(..)");
    }
}
