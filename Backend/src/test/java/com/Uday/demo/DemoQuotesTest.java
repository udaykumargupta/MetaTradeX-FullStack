package com.Uday.demo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** The quote cache, the shared fetch, the outage back-off, the last good quote and the tick size. */
class DemoQuotesTest {

    private final RestTemplate http = mock(RestTemplate.class);
    private final MovingClock clock = new MovingClock();
    private final DemoQuotes quotes = new DemoQuotes(http, "http://md", clock);

    private static JsonNode json(String s) throws Exception {
        return new ObjectMapper().readTree(s);
    }

    @Test
    void aQuoteIsReusedFor750Milliseconds() throws Exception {
        when(http.getForObject(contains("/v1/quote"), eq(JsonNode.class))).thenReturn(json("{\"bid\":\"100\",\"ask\":\"101\",\"last\":\"100.5\"}"));
        DemoQuotes.Quote q = quotes.quote("linear", "BTCUSDT");
        assertEquals(clock.now, q.at());
        clock.plusMillis(700);
        assertSame(q, quotes.quote("linear", "BTCUSDT"));
        verify(http, times(1)).getForObject(anyString(), eq(JsonNode.class));
        clock.plusMillis(100);
        assertNotSame(q, quotes.quote("linear", "BTCUSDT"));
        verify(http, times(2)).getForObject(anyString(), eq(JsonNode.class));
    }

    @Test
    void afterAFailureTheMarketAnswers503ForFiveSecondsWithoutAsking() throws Exception {
        when(http.getForObject(contains("/v1/quote"), eq(JsonNode.class)))
                .thenThrow(new ResourceAccessException("down"))
                .thenReturn(json("{\"bid\":\"100\",\"ask\":\"101\"}"));
        assertEquals(503, assertThrows(ResponseStatusException.class, () -> quotes.quote("linear", "BTCUSDT")).getStatusCode().value());
        clock.plusMillis(4000);
        assertEquals(503, assertThrows(ResponseStatusException.class, () -> quotes.quote("linear", "BTCUSDT")).getStatusCode().value());
        verify(http, times(1)).getForObject(anyString(), eq(JsonNode.class));
        clock.plusMillis(1000);
        assertEquals(0, new BigDecimal("100.5").compareTo(quotes.quote("linear", "BTCUSDT").last()));
        verify(http, times(2)).getForObject(anyString(), eq(JsonNode.class));
    }

    @Test
    void aListingFailureBacksOffTheMarketForFiveSecondsToo() throws Exception {
        when(http.getForObject(contains("/v1/resolve"), eq(JsonNode.class)))
                .thenThrow(new ResourceAccessException("down"))
                .thenReturn(json("{\"base\":\"BTC\",\"tickSize\":\"0.10\",\"sizeDecimals\":3}"));
        assertEquals(503, assertThrows(ResponseStatusException.class, () -> quotes.market("linear", "BTCUSDT")).getStatusCode().value());
        clock.plusMillis(4000);
        assertEquals(503, assertThrows(ResponseStatusException.class, () -> quotes.market("linear", "BTCUSDT")).getStatusCode().value());
        assertEquals(503, assertThrows(ResponseStatusException.class, () -> quotes.quote("linear", "BTCUSDT")).getStatusCode().value());
        verify(http, times(1)).getForObject(anyString(), eq(JsonNode.class));
        clock.plusMillis(1000);
        assertEquals("BTC", quotes.market("linear", "BTCUSDT").base());
        verify(http, times(2)).getForObject(anyString(), eq(JsonNode.class));
    }

    @Test
    void callersAskingForTheSameMarketAtOnceShareOneFetch() throws Exception {
        CountDownLatch asked = new CountDownLatch(1), answer = new CountDownLatch(1);
        when(http.getForObject(contains("/v1/quote"), eq(JsonNode.class))).thenAnswer(i -> {
            asked.countDown();
            assertTrue(answer.await(5, TimeUnit.SECONDS));
            return json("{\"bid\":\"100\",\"ask\":\"101\",\"last\":\"100.5\"}");
        });
        AtomicReference<DemoQuotes.Quote> first = new AtomicReference<>(), second = new AtomicReference<>();
        Thread a = new Thread(() -> first.set(quotes.quote("linear", "BTCUSDT")));
        a.start();
        assertTrue(asked.await(5, TimeUnit.SECONDS));
        Thread b = new Thread(() -> second.set(quotes.quote("linear", "BTCUSDT")));
        b.start();
        waitUntilWaiting(b); // b waits for a's fetch
        answer.countDown();
        a.join(5000);
        b.join(5000);
        assertNotNull(first.get());
        assertSame(first.get(), second.get());
        verify(http, times(1)).getForObject(anyString(), eq(JsonNode.class));
    }

    @Test
    void aSharedFetchThatFailsGivesEveryCallerThe503() throws Exception {
        CountDownLatch asked = new CountDownLatch(1), answer = new CountDownLatch(1);
        when(http.getForObject(contains("/v1/quote"), eq(JsonNode.class))).thenAnswer(i -> {
            asked.countDown();
            assertTrue(answer.await(5, TimeUnit.SECONDS));
            throw new ResourceAccessException("down");
        });
        AtomicReference<Throwable> first = new AtomicReference<>(), second = new AtomicReference<>();
        Thread a = new Thread(() -> first.set(assertThrows(RuntimeException.class, () -> quotes.quote("linear", "BTCUSDT"))));
        a.start();
        assertTrue(asked.await(5, TimeUnit.SECONDS));
        Thread b = new Thread(() -> second.set(assertThrows(RuntimeException.class, () -> quotes.quote("linear", "BTCUSDT"))));
        b.start();
        waitUntilWaiting(b);
        answer.countDown();
        a.join(5000);
        b.join(5000);
        assertEquals(503, ((ResponseStatusException) first.get()).getStatusCode().value());
        assertEquals(503, assertInstanceOf(ResponseStatusException.class, second.get()).getStatusCode().value());
        verify(http, times(1)).getForObject(anyString(), eq(JsonNode.class));
    }

    @Test
    void theLastGoodQuoteIsKeptThroughAnOutage() throws Exception {
        assertNull(quotes.lastGood("linear", "BTCUSDT"));
        when(http.getForObject(contains("/v1/quote"), eq(JsonNode.class)))
                .thenReturn(json("{\"bid\":\"100\",\"ask\":\"101\",\"last\":\"100.5\"}"))
                .thenThrow(new ResourceAccessException("down"));
        DemoQuotes.Quote good = quotes.quote("linear", "BTCUSDT");
        clock.plusMillis(60_000);
        assertThrows(ResponseStatusException.class, () -> quotes.quote("linear", "BTCUSDT"));
        assertSame(good, quotes.lastGood("linear", "BTCUSDT"));
    }

    /** Until the thread is parked (waiting for the fetch under way). */
    private static void waitUntilWaiting(Thread t) throws InterruptedException {
        for (int i = 0; i < 500 && t.getState() != Thread.State.WAITING; i++) {
            Thread.sleep(10);
        }
        assertEquals(Thread.State.WAITING, t.getState());
    }

    @Test
    void theTickSizeComesFromTheListingString() throws Exception {
        when(http.getForObject(contains("symbol=BTCUSDT"), eq(JsonNode.class)))
                .thenReturn(json("{\"base\":\"BTC\",\"tickSize\":\"0.10\",\"priceDecimals\":1,\"sizeDecimals\":3}"));
        when(http.getForObject(contains("symbol=XUSDT"), eq(JsonNode.class)))
                .thenReturn(json("{\"base\":\"X\",\"priceDecimals\":4,\"sizeDecimals\":0}"));
        assertEquals("0.10", quotes.market("linear", "BTCUSDT").tickSize().toPlainString());
        assertEquals("0.0001", quotes.market("linear", "XUSDT").tickSize().toPlainString());
        assertEquals("0.01", new DemoQuotes.Market("linear", "A", "A", 2).tickSize().toPlainString());
        assertNull(new DemoQuotes.Quote(BigDecimal.ONE, BigDecimal.TEN, BigDecimal.TEN).at());
    }

    private static final class MovingClock extends Clock {
        Instant now = Instant.parse("2026-12-29T10:00:00Z");

        void plusMillis(long ms) {
            now = now.plusMillis(ms);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }
}
