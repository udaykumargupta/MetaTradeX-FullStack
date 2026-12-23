package com.Uday.exchange;

import com.Uday.model.User;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class TestnetTradingServiceTest {

    private static final String KEY = "AbCdEfGh12345678";
    private static final String SECRET = "SeCrEt1234567890abcdef";

    private final ObjectMapper json = new ObjectMapper();
    private BybitClient bybit;
    private ExchangeKeyRepository keys;
    private KeyCipher cipher;
    private TestnetTradingService service;
    private User user;

    @BeforeEach
    void setUp() {
        bybit = mock(BybitClient.class);
        keys = mock(ExchangeKeyRepository.class);
        cipher = new KeyCipher(new byte[32]);
        service = new TestnetTradingService(bybit, keys, cipher);
        user = new User();
        user.setId(7L);
        when(keys.findByUserId(7L)).thenReturn(Optional.empty());
        when(keys.save(any())).thenAnswer(i -> i.getArgument(0));
    }

    private JsonNode apiInfo(String body) throws Exception {
        return json.readTree(body);
    }

    private void keyInfo(String body) throws Exception {
        when(bybit.get(eq("/v5/user/query-api"), anyMap(), any())).thenReturn(apiInfo(body));
    }

    private static HttpStatus status(ResponseStatusException e) {
        return HttpStatus.valueOf(e.getStatusCode().value());
    }

    @Test
    void connectSavesATradingKeyWithTheSecretEncrypted() throws Exception {
        keyInfo("{\"readOnly\":0,\"permissions\":{\"ContractTrade\":[\"Order\",\"Position\"],\"Spot\":[\"SpotTrade\"],\"Wallet\":[\"AccountTransfer\"]}}");

        Map<String, Object> out = service.connect(user, new TestnetTradingService.ConnectRequest(" " + KEY + " ", SECRET));

        ArgumentCaptor<ExchangeKey> saved = ArgumentCaptor.forClass(ExchangeKey.class);
        verify(keys).save(saved.capture());
        assertNotEquals(SECRET, saved.getValue().getSecretEncrypted());
        assertEquals(SECRET, cipher.decrypt(saved.getValue().getSecretEncrypted(), ExchangeKey.context(7L)));
        assertEquals(KEY, saved.getValue().getApiKey(), "trimmed");
        assertEquals(true, out.get("connected"));
        assertEquals("AbCd…5678", out.get("apiKey"));
        assertFalse(out.toString().contains(SECRET));
    }

    @Test
    void connectRefusesWithdrawReadOnlyNonTradingAndMalformedKeys() throws Exception {
        keyInfo("{\"readOnly\":0,\"permissions\":{\"ContractTrade\":[\"Order\"],\"Wallet\":[\"AccountTransfer\",\"Withdraw\"]}}");
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class,
                () -> service.connect(user, new TestnetTradingService.ConnectRequest(KEY, SECRET)))));

        keyInfo("{\"readOnly\":1,\"permissions\":{\"ContractTrade\":[\"Order\"]}}");
        assertThrows(ResponseStatusException.class, () -> service.connect(user, new TestnetTradingService.ConnectRequest(KEY, SECRET)));

        keyInfo("{\"readOnly\":0,\"permissions\":{\"Wallet\":[\"AccountTransfer\"],\"ContractTrade\":[]}}");
        assertThrows(ResponseStatusException.class, () -> service.connect(user, new TestnetTradingService.ConnectRequest(KEY, SECRET)));

        verify(keys, never()).save(any());

        reset(bybit);
        assertThrows(ResponseStatusException.class, () -> service.connect(user, new TestnetTradingService.ConnectRequest("short", SECRET)));
        assertThrows(ResponseStatusException.class, () -> service.connect(user, new TestnetTradingService.ConnectRequest(KEY, "has spaces 123")));
        assertThrows(ResponseStatusException.class, () -> service.connect(user, null));
        verifyNoInteractions(bybit); // checked before anything is sent
    }

    @Test
    void ordersNeedAConnectedKeyAndAValidMarketOrder() throws Exception {
        assertEquals(HttpStatus.CONFLICT, status(assertThrows(ResponseStatusException.class,
                () -> service.placeOrder(user, new TestnetTradingService.OrderRequest("linear", "BTCUSDT", "Buy", "0.001")))));

        ExchangeKey k = new ExchangeKey();
        k.setUser(user);
        k.setApiKey(KEY);
        k.setSecretEncrypted(cipher.encrypt(SECRET, ExchangeKey.context(7L)));
        when(keys.findByUserId(7L)).thenReturn(Optional.of(k));

        for (TestnetTradingService.OrderRequest bad : new TestnetTradingService.OrderRequest[]{
                new TestnetTradingService.OrderRequest("option", "BTCUSDT", "Buy", "1"),
                new TestnetTradingService.OrderRequest("linear", "BTC/USDT", "Buy", "1"),
                new TestnetTradingService.OrderRequest("linear", "BTCUSDT", "Long", "1"),
                new TestnetTradingService.OrderRequest("linear", "BTCUSDT", "Buy", "0"),
                new TestnetTradingService.OrderRequest("linear", "BTCUSDT", "Buy", "-1"),
                new TestnetTradingService.OrderRequest("linear", "BTCUSDT", "Buy", "abc")}) {
            assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> service.placeOrder(user, bad))), bad.toString());
        }
        verifyNoInteractions(bybit);

        when(bybit.post(eq("/v5/order/create"), anyMap(), any())).thenReturn(apiInfo("{\"orderId\":\"o-1\",\"orderLinkId\":\"mtx-x\"}"));
        assertEquals("o-1", service.placeOrder(user, new TestnetTradingService.OrderRequest("spot", "ethusdt", "Sell", "0.0100")).get("orderId"));

        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> body = ArgumentCaptor.forClass(Map.class);
        ArgumentCaptor<BybitClient.Credentials> creds = ArgumentCaptor.forClass(BybitClient.Credentials.class);
        verify(bybit).post(eq("/v5/order/create"), body.capture(), creds.capture());
        assertEquals("ETHUSDT", body.getValue().get("symbol"));
        assertEquals("Market", body.getValue().get("orderType"));
        assertEquals("0.01", body.getValue().get("qty"));
        assertEquals("baseCoin", body.getValue().get("marketUnit"));
        assertTrue(body.getValue().get("orderLinkId").toString().startsWith("mtx-"));
        assertEquals(SECRET, creds.getValue().apiSecret(), "signed with the user's own decrypted secret");
    }
}
