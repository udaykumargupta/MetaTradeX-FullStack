package com.Uday.exchange;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;

import static org.junit.jupiter.api.Assertions.*;

class KeyCipherTest {

    private final KeyCipher cipher = new KeyCipher(new byte[32]);

    @Test
    void roundTripsAndNeverRepeatsACiphertext() {
        String a = cipher.encrypt("my-api-secret", "ctx:1");
        String b = cipher.encrypt("my-api-secret", "ctx:1");
        assertNotEquals(a, b, "a fresh IV each time");
        assertFalse(a.contains("my-api-secret"));
        assertEquals("my-api-secret", cipher.decrypt(a, "ctx:1"));
    }

    @Test
    void refusesAnotherOwnersContextATamperedValueOrAnotherKey() {
        String stored = cipher.encrypt("my-api-secret", "ctx:1");
        assertThrows(IllegalStateException.class, () -> cipher.decrypt(stored, "ctx:2"));

        int mid = stored.length() / 2; // a data character, away from the base64 padding
        String tampered = stored.substring(0, mid) + (stored.charAt(mid) == 'A' ? 'B' : 'A') + stored.substring(mid + 1);
        assertThrows(IllegalStateException.class, () -> cipher.decrypt(tampered, "ctx:1"));

        byte[] other = new byte[32];
        other[0] = 1;
        assertThrows(IllegalStateException.class, () -> new KeyCipher(other).decrypt(stored, "ctx:1"));
        assertThrows(IllegalStateException.class, () -> cipher.decrypt("plain-text", "ctx:1"));
    }

    @Test
    void createsAnOwnerOnlyKeyFileOnceAndReusesIt(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("nested/exchange-key");
        KeyCipher first = new KeyCipher("", file.toString());
        String stored = first.encrypt("s", "c");

        assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(file)));
        assertEquals("s", new KeyCipher(" ", file.toString()).decrypt(stored, "c"), "same key on the next start");
        assertThrows(IllegalArgumentException.class, () -> new KeyCipher("c2hvcnQ=", file.toString()), "a short key");
    }
}
