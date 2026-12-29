package com.Uday.demo;

/** A market a user has an open order or a position in (what the matcher and the quote pre-fetch look at). */
public record DemoMarketRef(Long userId, String category, String symbol) {

    /** How a market is named in maps of quotes and marks: "linear:BTCUSDT". */
    static String key(String category, String symbol) {
        return category + ":" + symbol;
    }

    public String key() {
        return key(category, symbol);
    }
}
