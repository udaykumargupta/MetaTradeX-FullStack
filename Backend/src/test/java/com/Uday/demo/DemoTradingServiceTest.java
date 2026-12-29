package com.Uday.demo;

import com.Uday.model.User;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** The demo account's rules, with in-memory repositories and set prices. */
class DemoTradingServiceTest {

    private final List<DemoPosition> positionRows = new ArrayList<>();
    private final List<DemoOrder> orderRows = new ArrayList<>();
    private DemoAccount stored;
    private long ids;
    private DemoQuotes quotes;
    private DemoTradingService service;
    private User user;

    @BeforeEach
    void setUp() {
        DemoAccountRepository accounts = mock(DemoAccountRepository.class);
        when(accounts.lockByUserId(7L)).thenAnswer(i -> Optional.ofNullable(stored));
        when(accounts.save(any())).thenAnswer(i -> stored = i.getArgument(0));

        DemoPositionRepository positions = mock(DemoPositionRepository.class);
        when(positions.findByUserIdOrderByIdAsc(7L)).thenAnswer(i -> List.copyOf(positionRows));
        when(positions.save(any())).thenAnswer(i -> {
            DemoPosition p = i.getArgument(0);
            if (p.getId() == null) {
                p.setId(++ids);
                positionRows.add(p);
            }
            return p;
        });
        doAnswer(i -> positionRows.remove(i.<DemoPosition>getArgument(0))).when(positions).delete(any());
        doAnswer(i -> {
            positionRows.clear();
            return null;
        }).when(positions).deleteByUserId(7L);

        DemoOrderRepository orders = mock(DemoOrderRepository.class);
        when(orders.save(any())).thenAnswer(i -> {
            orderRows.add(0, i.getArgument(0));
            return i.getArgument(0);
        });
        when(orders.findByUserIdAndCategoryOrderByIdDesc(eq(7L), anyString(), any()))
                .thenAnswer(i -> orderRows.stream().filter(o -> o.getCategory().equals(i.getArgument(1))).toList());
        when(orders.findByUserIdAndCategoryAndSymbolOrderByIdDesc(eq(7L), anyString(), anyString(), any()))
                .thenAnswer(i -> orderRows.stream().filter(o -> o.getCategory().equals(i.getArgument(1)) && o.getSymbol().equals(i.getArgument(2))).toList());
        doAnswer(i -> {
            orderRows.clear();
            return null;
        }).when(orders).deleteByUserId(7L);

        quotes = mock(DemoQuotes.class);
        when(quotes.market("linear", "BTCUSDT")).thenReturn(new DemoQuotes.Market("linear", "BTCUSDT", "BTC", 3));
        when(quotes.market("spot", "BTCUSDT")).thenReturn(new DemoQuotes.Market("spot", "BTCUSDT", "BTC", 6));
        price("50000", "50000");

        service = new DemoTradingService(accounts, positions, orders, quotes, Clock.fixed(Instant.parse("2026-12-29T10:00:00Z"), ZoneOffset.UTC));
        user = new User();
        user.setId(7L);
    }

    /** The live quote from now on: bid, ask, and the last price at the bid. */
    private void price(String bid, String ask) {
        when(quotes.quote(anyString(), eq("BTCUSDT"))).thenReturn(new DemoQuotes.Quote(new BigDecimal(bid), new BigDecimal(ask), new BigDecimal(bid)));
    }

    private Map<String, Object> order(String category, String side, String qty, Integer leverage) {
        return service.placeOrder(user, new DemoTradingService.OrderRequest(category, "BTCUSDT", side, qty, leverage));
    }

    private BigDecimal balanceField(String field) {
        return new BigDecimal((String) service.balance(user).get(field));
    }

    private static void same(String want, Object got) {
        assertEquals(0, new BigDecimal(want).compareTo(new BigDecimal(String.valueOf(got))), "want " + want + ", got " + got);
    }

    private static HttpStatus status(ResponseStatusException e) {
        return HttpStatus.valueOf(e.getStatusCode().value());
    }

    @Test
    void aNewAccountStartsWithTenThousandUsdt() {
        same("10000", balanceField("totalWalletBalance"));
        same("10000", balanceField("totalAvailableBalance"));
        assertTrue(service.positions(user, null).isEmpty());
    }

    @Test
    void aLongOpensAtTheAskAndClosesAtTheBidWithTheProfitAndFees() {
        Map<String, Object> open = order("linear", "Buy", "0.1", 10);
        assertEquals("Filled", open.get("orderStatus"));
        assertTrue(((String) open.get("orderId")).length() <= 40, "fits demo_order.order_id");
        same("50000", open.get("avgPrice"));
        same("2.75", open.get("cumExecFee")); // 5,000 × 0.055%
        same("9997.25", balanceField("totalWalletBalance"));
        same("9497.25", balanceField("totalAvailableBalance")); // less 500 initial margin

        Map<String, Object> pos = service.positions(user, "BTCUSDT").get(0);
        assertEquals("Buy", pos.get("side"));
        same("0.1", pos.get("size"));
        same("45250", pos.get("liqPrice")); // 50,000 × (1 − 1/10 + 0.5%)

        price("51000", "51010");
        same("100", service.positions(user, "BTCUSDT").get(0).get("unrealisedPnl"));
        Map<String, Object> close = order("linear", "Sell", "0.1", null);
        same("51000", close.get("avgPrice"));
        same("100", close.get("realisedPnl"));
        same("10094.445", balanceField("totalWalletBalance")); // 9,997.25 + 100 − 2.805
        assertTrue(service.positions(user, "BTCUSDT").isEmpty());
    }

    @Test
    void anOrderBiggerThanThePositionClosesItAndOpensTheOtherSide() {
        order("linear", "Buy", "0.1", 10);
        order("linear", "Sell", "0.3", 5);

        List<Map<String, Object>> open = service.positions(user, null);
        assertEquals(1, open.size());
        assertEquals("Sell", open.get(0).get("side"));
        same("0.2", open.get(0).get("size"));
        assertEquals("5", open.get(0).get("leverage"));
    }

    @Test
    void addingToAPositionAveragesTheEntryAndKeepsItsLeverage() {
        order("linear", "Buy", "0.1", 10);
        price("52000", "52000");
        order("linear", "Buy", "0.1", 25);

        Map<String, Object> pos = service.positions(user, null).get(0);
        same("0.2", pos.get("size"));
        same("51000", pos.get("avgPrice"));
        assertEquals("10", pos.get("leverage"));
    }

    @Test
    void anOrderWithoutTheMarginIsRejectedAndKeptInTheHistory() {
        Map<String, Object> o = order("linear", "Buy", "1", 1); // needs 50,000 + fee
        assertEquals("Rejected", o.get("orderStatus"));
        assertEquals("Insufficient available balance", o.get("rejectReason"));
        same("10000", balanceField("totalWalletBalance"));
        assertTrue(service.positions(user, null).isEmpty());
        assertEquals("Rejected", service.orders(user, "linear", "BTCUSDT").get(0).get("orderStatus"));
    }

    @Test
    void aPositionThePriceCrossesTheLiquidationPriceOfIsLiquidated() {
        order("linear", "Buy", "0.1", 10);
        price("45000", "45010");

        assertTrue(service.positions(user, null).isEmpty());
        same("9522.25", balanceField("totalWalletBalance")); // 9,997.25 − 0.1 × (50,000 − 45,250)
        Map<String, Object> liq = service.orders(user, "linear", null).get(0);
        assertEquals("Liquidation", liq.get("orderType"));
        assertEquals("Sell", liq.get("side"));
        same("45250", liq.get("avgPrice"));
    }

    @Test
    void spotBuysCoinsAndSellsOnlyWhatIsHeld() {
        Map<String, Object> buy = order("spot", "Buy", "0.01", null);
        assertEquals("Filled", buy.get("orderStatus"));
        same("0.5", buy.get("cumExecFee")); // 500 × 0.1%
        Map<String, Object> bal = service.balance(user);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> coins = (List<Map<String, Object>>) bal.get("coins");
        same("9499.5", coins.get(0).get("walletBalance"));
        assertEquals("BTC", coins.get(1).get("coin"));
        same("0.01", coins.get(1).get("walletBalance"));
        assertTrue(service.positions(user, null).isEmpty()); // spot holdings are not positions

        Map<String, Object> tooMuch = order("spot", "Sell", "0.02", null);
        assertEquals("Rejected", tooMuch.get("orderStatus"));
        assertEquals("Insufficient BTC", tooMuch.get("rejectReason"));

        price("51000", "51010");
        Map<String, Object> sell = order("spot", "Sell", "0.01", null);
        same("10", sell.get("realisedPnl"));
        same("10008.99", balanceField("totalWalletBalance")); // 9,499.5 + 510 − 0.51
    }

    @Test
    void badOrdersAreRefusedWithoutTouchingTheAccount() {
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "0.0001", 10))));
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "0.1", 0))));
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "0.1", 51))));
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("linear", "Hold", "0.1", 10))));
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("inverse", "Buy", "0.1", 10))));
        assertEquals(HttpStatus.BAD_REQUEST, status(assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "-1", 10))));
        assertTrue(orderRows.isEmpty());
    }

    @Test
    void resetGoesBackToTheStartingBalance() {
        order("linear", "Buy", "0.1", 10);
        Map<String, Object> after = service.reset(user);
        same("10000", after.get("totalWalletBalance"));
        assertTrue(positionRows.isEmpty());
        assertTrue(orderRows.isEmpty());
    }
}
