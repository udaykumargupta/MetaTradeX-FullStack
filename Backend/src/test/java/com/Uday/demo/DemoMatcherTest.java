package com.Uday.demo;

import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;

import java.math.BigDecimal;
import java.util.List;
import java.util.Map;

import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** The matcher reads each market's quote once and processes every account involved, each on its own. */
class DemoMatcherTest {

    @Test
    void eachAccountIsProcessedWithTheQuotesAndOneFailureDoesntStopTheOthers() {
        DemoTradingService demo = mock(DemoTradingService.class);
        List<DemoMarketRef> watch = List.of(
                new DemoMarketRef(1L, "linear", "BTCUSDT"),
                new DemoMarketRef(2L, "linear", "ETHUSDT"),
                new DemoMarketRef(3L, "linear", "BTCUSDT"),
                new DemoMarketRef(3L, "spot", "BTCUSDT"));
        when(demo.watchList()).thenReturn(watch);
        DemoQuotes.Quote btc = new DemoQuotes.Quote(BigDecimal.ONE, BigDecimal.TEN, BigDecimal.TEN);
        Map<String, DemoQuotes.Quote> qs = Map.of("linear:BTCUSDT", btc, "spot:BTCUSDT", btc); // no price for ETHUSDT
        when(demo.fetchQuotes(watch)).thenReturn(qs);
        doThrow(new IllegalStateException("boom")).when(demo).match(eq(1L), any());

        new DemoMatcher(demo).run();

        verify(demo, times(1)).fetchQuotes(watch);
        verify(demo).match(1L, qs);
        verify(demo, never()).match(eq(2L), any()); // no price for its market this time
        verify(demo).match(3L, qs);
    }

    @Test
    void aRunThatCantListTheAccountsIsSkippedAndTheNextOneWorksAgain() {
        DemoTradingService demo = mock(DemoTradingService.class);
        List<DemoMarketRef> watch = List.of(new DemoMarketRef(1L, "linear", "BTCUSDT"));
        Map<String, DemoQuotes.Quote> qs = Map.of("linear:BTCUSDT", new DemoQuotes.Quote(BigDecimal.ONE, BigDecimal.TEN, BigDecimal.TEN));
        when(demo.watchList())
                .thenThrow(new DataAccessResourceFailureException("database down"))
                .thenThrow(new DataAccessResourceFailureException("database down"))
                .thenReturn(watch);
        when(demo.fetchQuotes(watch)).thenReturn(qs);
        DemoMatcher matcher = new DemoMatcher(demo);

        matcher.run(); // logged at WARN, not thrown
        matcher.run(); // not logged again
        verify(demo, never()).match(anyLong(), any());
        matcher.run();
        verify(demo).match(1L, qs);
    }
}
