package com.Uday.demo;

import com.fasterxml.jackson.databind.JsonNode;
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
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Live (mainnet) prices and market details for demo trading, from the MarketData service: the same data the
 * trade screen's chart and order book show. Demo orders fill at these prices; nothing is sent to an exchange.
 */
@Component
public class DemoQuotes {

    /** The top of the book and the last price. */
    public record Quote(BigDecimal bid, BigDecimal ask, BigDecimal last) {
        /** The price a market order fills at: the best ask for a buy, the best bid for a sell. */
        public BigDecimal fill(String side) {
            return "Buy".equals(side) ? ask : bid;
        }
    }

    /** What an order needs to know about its market. */
    public record Market(String category, String symbol, String base, int sizeDecimals) {
    }

    private final RestTemplate http;
    private final String baseUrl;
    private final Map<String, Market> markets = new ConcurrentHashMap<>();

    @Autowired
    public DemoQuotes(@Value("${marketdata.url}") String baseUrl) {
        this(quick(), baseUrl);
    }

    DemoQuotes(RestTemplate http, String baseUrl) {
        this.http = http;
        this.baseUrl = baseUrl.replaceAll("/+$", "");
    }

    private static RestTemplate quick() {
        SimpleClientHttpRequestFactory f = new SimpleClientHttpRequestFactory();
        f.setConnectTimeout(2000);
        f.setReadTimeout(4000);
        return new RestTemplate(f);
    }

    /** The market, checked with the exchange's listing (cached). 400 when there is no such market. */
    public Market market(String category, String symbol) {
        String key = category + ":" + symbol;
        Market m = markets.get(key);
        if (m != null) {
            return m;
        }
        JsonNode n = get("/v1/resolve", category, symbol);
        m = new Market(category, symbol, n.path("base").asText(symbol), n.path("sizeDecimals").asInt(8));
        markets.put(key, m);
        return m;
    }

    /** The live quote. 503 when there is none right now. */
    public Quote quote(String category, String symbol) {
        JsonNode n = get("/v1/quote", category, symbol);
        BigDecimal bid = price(n, "bid"), ask = price(n, "ask"), last = price(n, "last");
        if (bid == null || ask == null) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "No live price for " + symbol + " right now. Try again in a moment.");
        }
        return new Quote(bid, ask, last == null ? bid.add(ask).divide(BigDecimal.valueOf(2)) : last);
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

    private static BigDecimal price(JsonNode n, String field) {
        try {
            BigDecimal p = new BigDecimal(n.path(field).asText(""));
            return p.signum() > 0 ? p : null;
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
