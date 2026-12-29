package com.Uday.demo;

import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Live (mainnet) prices and market details for demo trading, from the MarketData service: the same data the
 * trade screen's chart and order book show. Demo orders fill at these prices; nothing is sent to an exchange.
 *
 * Quotes are cached briefly (750 ms), so the matcher and the requests of the same second share one HTTP call,
 * and callers asking for the same market at the same moment wait for one fetch together. After a failure a
 * market answers 503 for 5 s without asking again; the first failure of an outage is logged at WARN and the
 * recovery at INFO (not a line per second). The last good quote of each market is kept (lastGood) for valuing
 * positions while the market has no live price.
 */
@Component
public class DemoQuotes {

    private static final Logger log = LoggerFactory.getLogger(DemoQuotes.class);
    static final Duration FRESH = Duration.ofMillis(750);
    static final Duration DOWN = Duration.ofSeconds(5);

    /** The top of the book and the last price, and when it was read (null: treat as fresh). */
    public record Quote(BigDecimal bid, BigDecimal ask, BigDecimal last, Instant at) {

        public Quote(BigDecimal bid, BigDecimal ask, BigDecimal last) {
            this(bid, ask, last, null);
        }

        /** The price a market order fills at: the best ask for a buy, the best bid for a sell. */
        public BigDecimal fill(String side) {
            return "Buy".equals(side) ? ask : bid;
        }
    }

    /** What an order needs to know about its market: prices are whole multiples of tickSize. */
    public record Market(String category, String symbol, String base, int sizeDecimals, BigDecimal tickSize) {

        public Market(String category, String symbol, String base, int sizeDecimals) {
            this(category, symbol, base, sizeDecimals, new BigDecimal("0.01"));
        }
    }

    private record Failure(Instant at, String reason) {
    }

    private final RestTemplate http;
    private final String baseUrl;
    private final Clock clock;
    private final Map<String, Market> markets = new ConcurrentHashMap<>();
    /** The last good quote of each market, whatever its age (fresh for 750 ms). */
    private final Map<String, Quote> recent = new ConcurrentHashMap<>();
    /** The fetch under way per market: whoever asks meanwhile waits for it instead of asking again. */
    private final Map<String, CompletableFuture<Quote>> inFlight = new ConcurrentHashMap<>();
    private final Map<String, Failure> down = new ConcurrentHashMap<>();
    private final Map<String, Boolean> outage = new ConcurrentHashMap<>();

    @Autowired
    public DemoQuotes(@Value("${marketdata.url}") String baseUrl) {
        this(quick(), baseUrl);
    }

    DemoQuotes(RestTemplate http, String baseUrl) {
        this(http, baseUrl, Clock.systemUTC());
    }

    DemoQuotes(RestTemplate http, String baseUrl, Clock clock) {
        this.http = http;
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.clock = clock;
    }

    private static RestTemplate quick() {
        SimpleClientHttpRequestFactory f = new SimpleClientHttpRequestFactory();
        f.setConnectTimeout(2000);
        f.setReadTimeout(4000);
        return new RestTemplate(f);
    }

    /**
     * The market, checked with the exchange's listing (cached). 400 when there is no such market; 503 when the
     * listing can't be read, with the same 5 s back-off as quotes (the market's quote answers 503 meanwhile too).
     */
    public Market market(String category, String symbol) {
        String key = category + ":" + symbol;
        Market m = markets.get(key);
        if (m != null) {
            return m;
        }
        Instant now = clock.instant();
        backingOff(key, now);
        JsonNode n;
        try {
            n = get("/v1/resolve", category, symbol);
        } catch (ResponseStatusException e) {
            failed(key, category, symbol, now, e);
            throw e;
        }
        m = new Market(category, symbol, n.path("base").asText(symbol), n.path("sizeDecimals").asInt(8), tick(n));
        markets.put(key, m);
        return m;
    }

    /**
     * The live quote (at most 750 ms old). 503 when there is none right now. Concurrent callers for the same market
     * share one fetch (and its 503).
     */
    public Quote quote(String category, String symbol) {
        String key = category + ":" + symbol;
        Quote cached = fresh(key, clock.instant());
        if (cached != null) {
            return cached;
        }
        CompletableFuture<Quote> mine = new CompletableFuture<>();
        CompletableFuture<Quote> running = inFlight.putIfAbsent(key, mine);
        if (running != null) {
            try {
                return running.join();
            } catch (CompletionException e) {
                throw e.getCause() instanceof RuntimeException r ? r : e;
            }
        }
        try {
            Quote q = load(key, category, symbol);
            mine.complete(q);
            return q;
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);
            throw e;
        } finally {
            inFlight.remove(key, mine);
        }
    }

    /**
     * The last good quote of the market, however old, or null when it never had one. Only for valuing what is
     * held while the live price is missing: nothing should fill or close at it.
     */
    public Quote lastGood(String category, String symbol) {
        return recent.get(category + ":" + symbol);
    }

    /** The cached quote while under 750 ms old, else null. */
    private Quote fresh(String key, Instant now) {
        Quote cached = recent.get(key);
        return cached != null && cached.at() != null && Duration.between(cached.at(), now).compareTo(FRESH) < 0 ? cached : null;
    }

    /** One fetch (unless one that just finished left a fresh quote), with the back-off and the outage log. */
    private Quote load(String key, String category, String symbol) {
        Instant now = clock.instant();
        Quote cached = fresh(key, now);
        if (cached != null) {
            return cached;
        }
        backingOff(key, now);
        Quote q;
        try {
            q = fetch(category, symbol, now);
        } catch (ResponseStatusException e) {
            failed(key, category, symbol, now, e);
            throw e;
        }
        down.remove(key);
        if (outage.remove(key) != null) {
            log.info("Live demo prices for {} {} are back", category, symbol);
        }
        recent.put(key, q);
        return q;
    }

    /** 503 without asking while the market's last failure is under 5 s old. */
    private void backingOff(String key, Instant now) {
        Failure failed = down.get(key);
        if (failed != null && Duration.between(failed.at(), now).compareTo(DOWN) < 0) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, failed.reason());
        }
    }

    /** Notes a 503 for the back-off; the first of an outage is logged. */
    private void failed(String key, String category, String symbol, Instant now, ResponseStatusException e) {
        if (e.getStatusCode().value() == HttpStatus.SERVICE_UNAVAILABLE.value()) {
            down.put(key, new Failure(now, e.getReason()));
            if (outage.putIfAbsent(key, Boolean.TRUE) == null) {
                log.warn("No live demo price for {} {}: {} (asking again every {} s)", category, symbol, e.getReason(), DOWN.toSeconds());
            }
        }
    }

    private Quote fetch(String category, String symbol, Instant now) {
        JsonNode n = get("/v1/quote", category, symbol);
        BigDecimal bid = price(n, "bid"), ask = price(n, "ask"), last = price(n, "last");
        if (bid == null || ask == null) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "No live price for " + symbol + " right now. Try again in a moment.");
        }
        return new Quote(bid, ask, last == null ? bid.add(ask).divide(BigDecimal.valueOf(2)) : last, now);
    }

    private JsonNode get(String path, String category, String symbol) {
        String url = UriComponentsBuilder.fromHttpUrl(baseUrl + path)
                .queryParam("category", category)
                .queryParam("symbol", symbol)
                .toUriString();
        try {
            JsonNode n = http.getForObject(url, JsonNode.class);
            if (n == null) {
                throw new RestClientException("empty answer");
            }
            return n;
        } catch (HttpClientErrorException e) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "There is no " + symbol + " market");
        } catch (RestClientException e) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Live prices are unavailable right now. Try again in a moment.");
        }
    }

    /** The price step: the listing's tickSize string ("0.10"), else 10^-priceDecimals. */
    private static BigDecimal tick(JsonNode n) {
        try {
            BigDecimal t = new BigDecimal(n.path("tickSize").asText("").trim());
            if (t.signum() > 0) {
                return t;
            }
        } catch (NumberFormatException e) {
            // fall back below
        }
        return BigDecimal.ONE.movePointLeft(Math.max(0, n.path("priceDecimals").asInt(2)));
    }

    private static BigDecimal price(JsonNode n, String field) {
        try {
            BigDecimal p = new BigDecimal(n.path(field).asText(""));
            return p.signum() > 0 ? p : null;
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
