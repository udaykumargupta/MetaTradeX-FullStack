package com.Uday.exchange;

import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withServerError;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class BybitClientTest {

    private static final BybitClient.Credentials KEY = new BybitClient.Credentials("testkey", "testsecret");

    private MockRestServiceServer server;
    private BybitClient client;

    @BeforeEach
    void setUp() {
        RestTemplate rest = new RestTemplate();
        server = MockRestServiceServer.bindTo(rest).build();
        client = new BybitClient(rest, "https://testnet.example/", () -> 1_700_000_000_000L);
    }

    // Expected signatures computed outside the code under test:
    //   printf '%s' '<ts><key><recv><payload>' | openssl dgst -sha256 -hmac testsecret

    @Test
    void getSignsTheExactQueryString() {
        server.expect(requestTo("https://testnet.example/v5/account/wallet-balance?accountType=UNIFIED&coin=USDT"))
                .andExpect(method(HttpMethod.GET))
                .andExpect(header("X-BAPI-API-KEY", "testkey"))
                .andExpect(header("X-BAPI-TIMESTAMP", "1700000000000"))
                .andExpect(header("X-BAPI-RECV-WINDOW", "5000"))
                .andExpect(header("X-BAPI-SIGN", "3d0f63498fa25097a1d185b1ea2e9607a319ea6eb6f8518b96124c56c7e10c41"))
                .andRespond(withSuccess("{\"retCode\":0,\"retMsg\":\"OK\",\"result\":{\"list\":[]}}", MediaType.APPLICATION_JSON));

        Map<String, String> params = new LinkedHashMap<>();
        params.put("accountType", "UNIFIED");
        params.put("coin", "USDT");
        params.put("empty", ""); // left out of the query (and the signature)
        JsonNode result = client.get("/v5/account/wallet-balance", params, KEY);

        assertTrue(result.path("list").isArray());
        server.verify();
    }

    @Test
    void postSignsTheExactBody() {
        server.expect(requestTo("https://testnet.example/v5/order/create"))
                .andExpect(method(HttpMethod.POST))
                .andExpect(content().string("{\"category\":\"linear\",\"symbol\":\"BTCUSDT\"}"))
                .andExpect(header("X-BAPI-SIGN", "f42da2d9c4b8c2d6d28353a1599894049533ee04291205fdda32dd85ed4de04b"))
                .andRespond(withSuccess("{\"retCode\":0,\"result\":{\"orderId\":\"abc\"}}", MediaType.APPLICATION_JSON));

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("category", "linear");
        body.put("symbol", "BTCUSDT");
        assertEquals("abc", client.post("/v5/order/create", body, KEY).path("orderId").asText());
        server.verify();
    }

    @Test
    void refusalsAndOutagesBecomeErrorsWithoutTheSecret() {
        server.expect(requestTo("https://testnet.example/v5/user/query-api"))
                .andRespond(withSuccess("{\"retCode\":10003,\"retMsg\":\"API key is invalid.\"}", MediaType.APPLICATION_JSON));
        BybitException refused = assertThrows(BybitException.class, () -> client.get("/v5/user/query-api", Map.of(), KEY));
        assertEquals(10003, refused.getRetCode());
        assertEquals(HttpStatus.BAD_REQUEST, refused.getStatusCode());
        assertTrue(refused.getReason().contains("API key is invalid"));

        server.reset();
        server.expect(requestTo("https://testnet.example/v5/user/query-api")).andRespond(withServerError());
        ResponseStatusException down = assertThrows(ResponseStatusException.class, () -> client.get("/v5/user/query-api", Map.of(), KEY));
        assertEquals(HttpStatus.BAD_GATEWAY, down.getStatusCode());

        assertFalse(KEY.toString().contains("testsecret"));
    }
}
