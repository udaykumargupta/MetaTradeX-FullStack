package com.Uday.exchange;

/** Small helpers for showing API keys without giving them away. */
public final class ExchangeKeys {

    private ExchangeKeys() {
    }

    /** "AbCd…WxYz" — enough to recognise a key, not to use it. */
    public static String mask(String key) {
        if (key == null || key.length() < 10) {
            return "••••";
        }
        return key.substring(0, 4) + "…" + key.substring(key.length() - 4);
    }
}
