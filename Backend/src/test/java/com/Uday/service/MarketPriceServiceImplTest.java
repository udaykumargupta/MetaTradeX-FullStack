package com.Uday.service;

import com.Uday.domain.OrderType;
import com.Uday.model.Coin;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestTemplate;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class MarketPriceServiceImplTest {

    private static final String QUOTE = "http://md.test/v1/quote?base=btc";

    private MockRestServiceServer server;
    private MarketPriceServiceImpl service;

    @BeforeEach
    void setUp() {
        RestTemplate rest = new RestTemplate();
        server = MockRestServiceServer.bindTo(rest).build();
        service = new MarketPriceServiceImpl(rest, "http://md.test/");
    }

    private static Coin btc() {
        Coin coin = new Coin();
        coin.setSymbol("btc");
        return coin;
    }

    private void quote(String json) {
        server.expect(requestTo(QUOTE)).andRespond(withSuccess(json, MediaType.APPLICATION_JSON));
    }

    @Test
    void buyFillsAtTheAskAndSellAtTheBid() {
        quote("{\"bid\":\"45537.6\",\"ask\":\"45537.7\",\"last\":\"45537.6\",\"live\":true}");
        quote("{\"bid\":\"45537.6\",\"ask\":\"45537.7\",\"last\":\"45537.6\",\"live\":true}");
        assertEquals(45537.7, service.fillPrice(btc(), OrderType.BUY));
        assertEquals(45537.6, service.fillPrice(btc(), OrderType.SELL));
        server.verify();
    }

    @Test
    void noPriceWhenTheServiceHasNoMarketOrIsDown() {
        server.expect(requestTo(QUOTE)).andRespond(withStatus(HttpStatus.NOT_FOUND));
        server.expect(requestTo(QUOTE)).andRespond(withStatus(HttpStatus.BAD_GATEWAY));
        quote("{\"bid\":\"\",\"ask\":\"0\"}");
        assertNull(service.fillPrice(btc(), OrderType.BUY));
        assertNull(service.fillPrice(btc(), OrderType.BUY));
        assertNull(service.fillPrice(btc(), OrderType.BUY));
        server.verify();
    }

    @Test
    void noRequestWithoutASymbol() {
        assertNull(service.fillPrice(new Coin(), OrderType.BUY));
        assertNull(service.fillPrice(null, OrderType.SELL));
        server.verify();
    }
}
