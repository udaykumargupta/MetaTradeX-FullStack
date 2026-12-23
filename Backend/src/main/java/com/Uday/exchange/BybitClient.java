package com.Uday.exchange;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.HexFormat;
import java.util.Map;
import java.util.StringJoiner;
import java.util.function.LongSupplier;

/**
 * The exchange's private V5 REST API, signed with a user's API key (HMAC-SHA256 of
 * timestamp + apiKey + recvWindow + query-or-body, as the exchange documents it).
 * A reply with retCode != 0 becomes a {@link BybitException}; a network failure a 502.
 * Neither the secret nor the signature is ever logged or put into an error.
 */
public class BybitClient {

    static final String RECV_WINDOW = "5000";

    private final RestTemplate http;
    private final String baseUrl;
    private final ObjectMapper json = new ObjectMapper();
    private final LongSupplier clock;

    public BybitClient(RestTemplate http, String baseUrl) {
        this(http, baseUrl, System::currentTimeMillis);
    }

    BybitClient(RestTemplate http, String baseUrl, LongSupplier clock) {
        this.http = http;
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.clock = clock;
    }

    /** A user's API key pair. */
    public record Credentials(String apiKey, String apiSecret) {
        @Override
        public String toString() {
            return "Credentials[apiKey=" + ExchangeKeys.mask(apiKey) + "]"; // never the secret
        }
    }

    /** GET path?params, signed over the exact query string sent. */
    public JsonNode get(String path, Map<String, String> params, Credentials c) {
        StringJoiner q = new StringJoiner("&");
        params.forEach((k, v) -> {
            if (v != null && !v.isEmpty()) {
                q.add(enc(k) + "=" + enc(v));
            }
        });
        String query = q.toString();
        URI uri = URI.create(baseUrl + path + (query.isEmpty() ? "" : "?" + query));
        return send(HttpMethod.GET, uri, null, query, c);
    }

    /** POST path with a JSON body, signed over the exact body sent. */
    public JsonNode post(String path, Map<String, ?> body, Credentials c) {
        String payload;
        try {
            payload = json.writeValueAsString(body);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("unserializable order", e);
        }
        return send(HttpMethod.POST, URI.create(baseUrl + path), payload, payload, c);
    }

    private JsonNode send(HttpMethod method, URI uri, String body, String signed, Credentials c) {
        String ts = Long.toString(clock.getAsLong());
        HttpHeaders h = new HttpHeaders();
        h.set("X-BAPI-API-KEY", c.apiKey());
        h.set("X-BAPI-TIMESTAMP", ts);
        h.set("X-BAPI-RECV-WINDOW", RECV_WINDOW);
        h.set("X-BAPI-SIGN", sign(c.apiSecret(), ts + c.apiKey() + RECV_WINDOW + signed));
        if (body != null) {
            h.setContentType(MediaType.APPLICATION_JSON);
        }
        JsonNode reply;
        try {
            reply = http.exchange(uri, method, new HttpEntity<>(body, h), JsonNode.class).getBody();
        } catch (RestClientException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "The exchange testnet did not answer");
        }
        if (reply == null) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "The exchange testnet sent an empty reply");
        }
        int code = reply.path("retCode").asInt(-1);
        if (code != 0) {
            throw new BybitException(code, reply.path("retMsg").asText("unknown error"));
        }
        return reply.path("result");
    }

    static String sign(String secret, String payload) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return HexFormat.of().formatHex(mac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("HmacSHA256 unavailable", e);
        }
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }
}
