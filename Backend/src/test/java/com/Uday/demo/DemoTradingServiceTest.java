package com.Uday.demo;

import com.Uday.model.User;
import jakarta.persistence.EntityManager;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.InOrder;
import org.springframework.beans.BeanUtils;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionOperations;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** The demo account's rules, with in-memory repositories and set prices. */
class DemoTradingServiceTest {

    private final List<DemoPosition> positionRows = new ArrayList<>();
    private final List<DemoOrder> orderRows = new ArrayList<>();
    private DemoAccount stored;
    private long ids;
    private final TestClock clock = new TestClock();
    private DemoAccountRepository accounts;
    private DemoPositionRepository positions;
    private DemoOrderRepository orders;
    private DemoQuotes quotes;
    private DemoTradingService service;
    private User user;

    @BeforeEach
    void setUp() {
        accounts = mock(DemoAccountRepository.class);
        when(accounts.lockByUserId(7L)).thenAnswer(i -> Optional.ofNullable(stored));
        when(accounts.save(any())).thenAnswer(i -> stored = i.getArgument(0));
        when(accounts.saveAndFlush(any())).thenAnswer(i -> stored = i.getArgument(0));
        when(accounts.existsByUserId(7L)).thenAnswer(i -> stored != null);

        positions = mock(DemoPositionRepository.class);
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
        when(positions.findByUserIdAndCategoryAndSymbol(eq(7L), anyString(), anyString())).thenAnswer(i -> positionRows.stream()
                .filter(p -> p.getCategory().equals(i.getArgument(1)) && p.getSymbol().equals(i.getArgument(2))).findFirst());
        when(positions.findMarketsOf(7L)).thenAnswer(i -> positionRows.stream()
                .map(p -> new DemoMarketRef(p.getUserId(), p.getCategory(), p.getSymbol())).distinct().toList());
        when(positions.findLinearMarkets()).thenAnswer(i -> positionRows.stream().filter(p -> p.getCategory().equals("linear"))
                .map(p -> new DemoMarketRef(p.getUserId(), p.getCategory(), p.getSymbol())).distinct().toList());

        orders = mock(DemoOrderRepository.class);
        when(orders.save(any())).thenAnswer(i -> { // an upsert: the id is given on the first save
            DemoOrder o = i.getArgument(0);
            if (o.getId() == null) {
                o.setId(++ids);
                orderRows.add(0, o);
            }
            return o;
        });
        when(orders.findByUserIdAndStatusOrderByIdAsc(eq(7L), anyString())).thenAnswer(i -> orderRows.stream()
                .filter(o -> o.getStatus().equals(i.getArgument(1))).sorted(Comparator.comparing(DemoOrder::getId)).toList());
        when(orders.findHistory(eq(7L), anyString(), any())).thenAnswer(i -> history(i.getArgument(1), null));
        when(orders.findHistoryBySymbol(eq(7L), anyString(), anyString(), any())).thenAnswer(i -> history(i.getArgument(1), i.getArgument(2)));
        when(orders.findByOrderIdAndUserId(anyString(), eq(7L))).thenAnswer(i -> orderRows.stream()
                .filter(o -> o.getOrderId().equals(i.getArgument(0))).findFirst());
        when(orders.findOpenMarkets()).thenAnswer(i -> openMarkets());
        when(orders.findOpenMarketsOf(7L)).thenAnswer(i -> openMarkets());
        doAnswer(i -> {
            orderRows.clear();
            return null;
        }).when(orders).deleteByUserId(7L);

        quotes = mock(DemoQuotes.class);
        when(quotes.market("linear", "BTCUSDT")).thenReturn(new DemoQuotes.Market("linear", "BTCUSDT", "BTC", 3));
        when(quotes.market("spot", "BTCUSDT")).thenReturn(new DemoQuotes.Market("spot", "BTCUSDT", "BTC", 6));
        when(quotes.market("linear", "ETHUSDT")).thenReturn(new DemoQuotes.Market("linear", "ETHUSDT", "ETH", 2));
        price("50000", "50000");
        ethPrice("3000");

        service = new DemoTradingService(accounts, positions, orders, quotes, clock);
        user = new User();
        user.setId(7L);
    }

    /** The history query: everything but open orders, by last change (then id), newest first, 30 at most. */
    private List<DemoOrder> history(String category, String symbol) {
        return orderRows.stream()
                .filter(o -> !o.getStatus().equals("New") && o.getCategory().equals(category) && (symbol == null || o.getSymbol().equals(symbol)))
                .sorted(Comparator.comparing((DemoOrder o) -> o.getUpdatedAt() == null ? o.getCreatedAt() : o.getUpdatedAt())
                        .thenComparing(DemoOrder::getId).reversed())
                .limit(30)
                .toList();
    }

    private List<DemoMarketRef> openMarkets() {
        return orderRows.stream().filter(o -> o.getStatus().equals("New"))
                .map(o -> new DemoMarketRef(o.getUserId(), o.getCategory(), o.getSymbol())).distinct().toList();
    }

    /** The live quote from now on: bid, ask, and the last price at the bid. */
    private void price(String bid, String ask) {
        when(quotes.quote(anyString(), eq("BTCUSDT"))).thenReturn(new DemoQuotes.Quote(new BigDecimal(bid), new BigDecimal(ask), new BigDecimal(bid)));
    }

    /** ETHUSDT's live quote from now on: bid, ask and last all at price. */
    private void ethPrice(String price) {
        BigDecimal p = new BigDecimal(price);
        when(quotes.quote(anyString(), eq("ETHUSDT"))).thenReturn(new DemoQuotes.Quote(p, p, p));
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

    // ---- helpers for limit orders and TP/SL ----

    /** The live quote from now on, with its own last price (read "now": never stale). */
    private void quote(String bid, String ask, String last) {
        quote(bid, ask, last, null);
    }

    private void quote(String bid, String ask, String last, Instant at) {
        when(quotes.quote(anyString(), eq("BTCUSDT"))).thenReturn(new DemoQuotes.Quote(new BigDecimal(bid), new BigDecimal(ask), new BigDecimal(last), at));
    }

    private Map<String, Object> place(String category, String side, String qty, Integer leverage, String type, String price, String tif,
                                      Boolean reduceOnly, String tp, String sl) {
        return service.placeOrder(user, new DemoTradingService.OrderRequest(category, "BTCUSDT", side, qty, leverage, type, price, tif, reduceOnly, tp, sl));
    }

    /** A GTC limit order on the perpetual, 10x. */
    private Map<String, Object> limit(String side, String qty, String price) {
        return place("linear", side, qty, 10, "Limit", price, null, null, null, null);
    }

    private Map<String, Object> reduceOnlyLimit(String side, String qty, String price) {
        return place("linear", side, qty, null, "Limit", price, null, true, null, null);
    }

    private Map<String, Object> tpsl(String tp, String sl) {
        return service.setTpsl(user, new DemoTradingService.TpslRequest("BTCUSDT", tp, sl));
    }

    private List<Map<String, Object>> openOrders() {
        return service.openOrders(user, "linear", "BTCUSDT");
    }

    private List<Map<String, Object>> history() {
        return service.orders(user, "linear", "BTCUSDT");
    }

    private Map<String, Object> position() {
        List<Map<String, Object>> open = service.positions(user, "BTCUSDT");
        return open.isEmpty() ? null : open.get(0);
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> coin(String name) {
        return ((List<Map<String, Object>>) service.balance(user).get("coins")).stream()
                .filter(c -> name.equals(c.get("coin"))).findFirst().orElseThrow();
    }

    private String refusal(Runnable call) {
        ResponseStatusException e = assertThrows(ResponseStatusException.class, call::run);
        assertEquals(HttpStatus.BAD_REQUEST, status(e));
        return e.getReason();
    }

    /** A clock the tests can move. */
    private static final class TestClock extends Clock {
        Instant now = Instant.parse("2026-12-29T10:00:00Z");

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

        void tick() {
            now = now.plusSeconds(1);
        }
    }

    /** Transactions over the fakes: counted, and a transaction that throws leaves the rows as it found them. */
    private final class RollbackTx implements TransactionOperations {
        int count;

        @Override
        public <T> T execute(TransactionCallback<T> action) {
            count++;
            DemoAccount account = stored;
            DemoAccount accountWas = account == null ? null : copy(account, new DemoAccount());
            List<DemoPosition> positionList = new ArrayList<>(positionRows);
            List<DemoOrder> orderList = new ArrayList<>(orderRows);
            Map<Object, Object> was = new IdentityHashMap<>();
            positionRows.forEach(p -> was.put(p, copy(p, new DemoPosition())));
            orderRows.forEach(o -> was.put(o, copy(o, new DemoOrder())));
            try {
                return action.doInTransaction(new SimpleTransactionStatus());
            } catch (RuntimeException e) {
                was.forEach((live, saved) -> BeanUtils.copyProperties(saved, live));
                positionRows.clear();
                positionRows.addAll(positionList);
                orderRows.clear();
                orderRows.addAll(orderList);
                stored = account;
                if (account != null) {
                    BeanUtils.copyProperties(accountWas, account);
                }
                throw e;
            }
        }

        private static <E> E copy(E from, E to) {
            BeanUtils.copyProperties(from, to);
            return to;
        }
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

    // ---- limit orders ----

    @Test
    void aRestingLimitBuyHoldsItsCostAndLaterFillsAsAMakerAtItsPrice() {
        Map<String, Object> o = limit("Buy", "0.1", "49000");
        assertEquals("New", o.get("orderStatus"));
        same("49000", o.get("price"));
        assertEquals("GTC", o.get("timeInForce"));
        same("0.1", o.get("leavesQty"));
        same("492.695", balanceField("totalOrderIM")); // 4,900 / 10 + 4,900 × 0.055%
        same("9507.305", balanceField("totalAvailableBalance"));
        same("10000", balanceField("totalWalletBalance"));
        assertEquals(1, openOrders().size());
        assertTrue(history().isEmpty(), "open orders are not history");

        quote("48990", "49000", "49000");
        assertTrue(openOrders().isEmpty());
        Map<String, Object> filled = history().get(0);
        assertEquals("Filled", filled.get("orderStatus"));
        assertEquals("Limit", filled.get("orderType"));
        same("49000", filled.get("avgPrice"));
        same("0.98", filled.get("cumExecFee")); // 4,900 × 0.02% maker
        same("0", filled.get("leavesQty"));
        same("9999.02", balanceField("totalWalletBalance"));
        same("0", balanceField("totalOrderIM"));
        Map<String, Object> pos = position();
        assertEquals("Buy", pos.get("side"));
        same("49000", pos.get("avgPrice"));
        assertEquals("10", pos.get("leverage"));
    }

    @Test
    void aMarketableGtcLimitFillsAtTheAskAsATaker() {
        price("50000", "50010");
        Map<String, Object> o = limit("Buy", "0.1", "50100");
        assertEquals("Filled", o.get("orderStatus"));
        assertEquals("Limit", o.get("orderType"));
        same("50100", o.get("price"));
        same("50010", o.get("avgPrice"));
        same("2.75055", o.get("cumExecFee")); // 5,001 × 0.055%
        assertEquals(o.get("createdTime"), o.get("updatedTime"));
        same("50010", position().get("avgPrice"));
    }

    @Test
    void aMarketablePostOnlyOrderIsCancelled() {
        price("50000", "50010");
        Map<String, Object> o = place("linear", "Buy", "0.1", 10, "Limit", "50010", "PostOnly", null, null, null);
        assertEquals("Cancelled", o.get("orderStatus"));
        assertEquals("Post-only order would have filled immediately", o.get("rejectReason"));
        assertEquals("PostOnly", o.get("timeInForce"));
        assertNull(position());
        assertTrue(openOrders().isEmpty());
        same("10000", balanceField("totalWalletBalance"));

        Map<String, Object> resting = place("linear", "Buy", "0.1", 10, "Limit", "49000", "PostOnly", null, null, null);
        assertEquals("New", resting.get("orderStatus"));
    }

    @Test
    void bracketOrdersWithoutAPositionHoldOnlyTheLargerSide() {
        limit("Buy", "0.1", "49000");  // 490 + 2.695
        limit("Sell", "0.05", "51000"); // 255 + 1.4025
        same("492.695", balanceField("totalOrderIM"));
        same("492.695", coin("USDT").get("locked"));
    }

    @Test
    void aPureClosingLimitIsAcceptedEvenWithNothingAvailable() {
        order("linear", "Buy", "0.19", 1); // 9,500 margin + 5.225 fee
        price("47000", "47000");            // −570 unrealised
        assertTrue(new BigDecimal((String) service.balance(user).get("totalAvailableBalance")).signum() == 0);

        Map<String, Object> close = limit("Sell", "0.19", "48000");
        assertEquals("New", close.get("orderStatus"));
        Map<String, Object> more = limit("Buy", "0.01", "46000");
        assertEquals("Rejected", more.get("orderStatus"));
        assertEquals("Insufficient available balance", more.get("rejectReason"));
    }

    @Test
    void cancellingReleasesTheReservationAndOnlyOpenOrdersCanBeCancelled() {
        Map<String, Object> o = limit("Buy", "0.1", "49000");
        String id = (String) o.get("orderId");
        same("9507.305", balanceField("totalAvailableBalance"));

        Map<String, Object> cancelled = service.cancel(user, id);
        assertEquals("Cancelled", cancelled.get("orderStatus"));
        assertEquals("", cancelled.get("rejectReason"));
        same("10000", balanceField("totalAvailableBalance"));
        assertTrue(openOrders().isEmpty());
        assertEquals("Cancelled", history().get(0).get("orderStatus"));

        assertEquals("This order is no longer open", refusal(() -> service.cancel(user, id)));
        String filled = (String) order("linear", "Buy", "0.01", 10).get("orderId");
        assertEquals("This order is no longer open", refusal(() -> service.cancel(user, filled)));
        ResponseStatusException missing = assertThrows(ResponseStatusException.class, () -> service.cancel(user, "demo-nope"));
        assertEquals(HttpStatus.NOT_FOUND, status(missing));
        assertEquals("No such order", missing.getReason());
    }

    @Test
    void cancelAllCancelsTheCategorysOpenOrders() {
        limit("Buy", "0.1", "49000");
        limit("Buy", "0.1", "48000");
        place("spot", "Buy", "0.01", null, "Limit", "49000", null, null, null, null);

        List<Map<String, Object>> cancelled = service.cancelAll(user, new DemoTradingService.CancelAllRequest("linear", "BTCUSDT"));
        assertEquals(2, cancelled.size());
        assertTrue(cancelled.stream().allMatch(o -> "Cancelled".equals(o.get("orderStatus"))));
        assertTrue(openOrders().isEmpty());
        assertEquals(1, service.openOrders(user, "spot", null).size());
        assertEquals(1, service.cancelAll(user, new DemoTradingService.CancelAllRequest("spot", null)).size());
        same("0", balanceField("totalOrderIM"));
    }

    // ---- reduce-only ----

    @Test
    void reduceOnlyIsRejectedWithoutAPositionToReduce() {
        Map<String, Object> market = place("linear", "Sell", "0.1", null, null, null, null, true, null, null);
        assertEquals("Rejected", market.get("orderStatus"));
        assertEquals("Reduce-only: no position to reduce", market.get("rejectReason"));
        order("linear", "Buy", "0.1", 10);
        Map<String, Object> sameSide = reduceOnlyLimit("Buy", "0.1", "49000");
        assertEquals("Rejected", sameSide.get("orderStatus"));
        assertEquals("Reduce-only: no position to reduce", sameSide.get("rejectReason"));
    }

    @Test
    void reduceOnlyIsTrimmedWhenPlacedAndCappedWhenFilled() {
        order("linear", "Buy", "0.1", 10);
        assertEquals("0.06", reduceOnlyLimit("Sell", "0.06", "51000").get("qty"));
        Map<String, Object> trimmed = reduceOnlyLimit("Sell", "0.1", "52000");
        assertEquals("New", trimmed.get("orderStatus"));
        assertEquals("0.04", trimmed.get("qty"));
        assertEquals(true, trimmed.get("reduceOnly"));
        assertEquals("", trimmed.get("leverage"));
        Map<String, Object> none = reduceOnlyLimit("Sell", "0.01", "53000");
        assertEquals("Rejected", none.get("orderStatus"));
        same("0", balanceField("totalOrderIM")); // reduce-only orders hold no margin

        order("linear", "Sell", "0.07", null); // the position is now 0.03
        price("51000", "51010");
        Map<String, Object> filled = history().stream().filter(o -> "Limit".equals(o.get("orderType")) && "Filled".equals(o.get("orderStatus")))
                .findFirst().orElseThrow();
        assertEquals("0.03", filled.get("qty"));
        assertEquals("0.03", filled.get("cumExecQty"));
        same("51000", filled.get("avgPrice"));
        assertNull(position());
        assertTrue(openOrders().isEmpty()); // the other reduce-only order went with the position
        Map<String, Object> other = history().stream().filter(o -> "Cancelled".equals(o.get("orderStatus"))).findFirst().orElseThrow();
        assertEquals("Position closed", other.get("rejectReason"));
    }

    @Test
    void aReduceOnlyMarketOrderIsCappedAtThePosition() {
        order("linear", "Buy", "0.1", 10);
        Map<String, Object> close = place("linear", "Sell", "0.5", null, "Market", null, null, true, null, null);
        assertEquals("Filled", close.get("orderStatus"));
        assertEquals("0.1", close.get("qty"));
        assertNull(position());
    }

    @Test
    void reduceOnlyOrdersAreCancelledWhenThePositionFlips() {
        order("linear", "Buy", "0.1", 10);
        reduceOnlyLimit("Sell", "0.1", "52000");
        order("linear", "Sell", "0.3", 10);
        assertEquals("Sell", position().get("side"));
        assertTrue(openOrders().isEmpty());
        Map<String, Object> cancelled = history().stream().filter(o -> "Cancelled".equals(o.get("orderStatus"))).findFirst().orElseThrow();
        assertEquals("Position closed", cancelled.get("rejectReason"));
    }

    // ---- TP/SL ----

    @Test
    void takeProfitAndStopLossAreCheckedAgainstTheLastAndLiquidationPrices() {
        assertEquals("No open position in BTCUSDT", refusal(() -> tpsl("52000", null)));
        order("linear", "Buy", "0.1", 10); // liq 45,250
        assertEquals("Take profit must be above the last price (50,000)", refusal(() -> tpsl("49000", null)));
        assertEquals("Stop loss must be below the last price (50,000)", refusal(() -> tpsl(null, "51000")));
        assertEquals("Stop loss must be above the liquidation price (45,250)", refusal(() -> tpsl(null, "45000")));
        assertEquals("Take profit must be in steps of 0.01", refusal(() -> tpsl("52000.005", null)));
        Map<String, Object> set = tpsl("52000", "48000");
        same("52000", set.get("takeProfit"));
        same("48000", set.get("stopLoss"));
        Map<String, Object> kept = tpsl(null, "");
        same("52000", kept.get("takeProfit"));
        assertEquals("0", kept.get("stopLoss"));
        assertEquals("0", tpsl("0", null).get("takeProfit"));
        assertNotNull(positionRows.get(0).getTpslUpdatedAt());

        order("linear", "Sell", "0.2", 10); // now short 0.1 at 50,000, liq 54,750
        assertEquals("Take profit must be below the last price (50,000)", refusal(() -> tpsl("51000", null)));
        assertEquals("Stop loss must be above the last price (50,000)", refusal(() -> tpsl(null, "49000")));
        assertEquals("Stop loss must be below the liquidation price (54,750)", refusal(() -> tpsl(null, "55000")));
        same("45000", tpsl("45000", "54000").get("takeProfit"));
    }

    @Test
    void takeProfitAndStopLossOnAnOrderMustBeOnTheRightSideOfItsPrice() {
        price("50000", "50010");
        assertEquals("TP must be above the price for Buy/Long",
                refusal(() -> place("linear", "Buy", "0.1", 10, "Market", null, null, null, "50005", null)));
        assertEquals("SL must be below the price for Buy/Long", // a limit above the ask fills at the ask
                refusal(() -> place("linear", "Buy", "0.1", 10, "Limit", "50100", null, null, null, "50050")));
        assertEquals("SL must be above the price for Sell/Short",
                refusal(() -> place("linear", "Sell", "0.1", 10, "Limit", "51000", null, null, null, "50500")));
        assertEquals("TP must be below the price for Sell/Short",
                refusal(() -> place("linear", "Sell", "0.1", 10, "Market", null, null, null, "50000", null)));
        assertEquals("TP/SL can't be combined with reduce-only",
                refusal(() -> place("linear", "Sell", "0.1", null, "Market", null, null, true, "45000", null)));
        assertTrue(refusal(() -> place("spot", "Buy", "0.1", null, "Market", null, null, null, "60000", null)).contains("perpetuals"));
        assertTrue(refusal(() -> place("spot", "Buy", "0.1", 5, "Market", null, null, null, null, null)).contains("perpetuals"));
        assertTrue(orderRows.isEmpty());
    }

    @Test
    void aTakeProfitClosesTheWholePositionAtItsPriceWithTheTakerFee() {
        order("linear", "Buy", "0.1", 10);
        tpsl("51000", "48000");
        price("51500", "51510");

        assertNull(position());
        Map<String, Object> tp = history().get(0);
        assertEquals("Market", tp.get("orderType"));
        assertEquals("TakeProfit", tp.get("stopOrderType"));
        same("51000", tp.get("triggerPrice"));
        same("51000", tp.get("avgPrice"));
        assertEquals(true, tp.get("reduceOnly"));
        assertEquals("Sell", tp.get("side"));
        same("100", tp.get("realisedPnl"));
        same("2.805", tp.get("cumExecFee"));
        same("10094.445", balanceField("totalWalletBalance"));
    }

    @Test
    void aGapPastTheStopLossAndTheLiquidationPriceClosesAtTheStopLoss() {
        order("linear", "Buy", "0.1", 10); // liq 45,250
        tpsl(null, "46000");
        price("44000", "44010");

        assertNull(position());
        List<Map<String, Object>> list = history();
        assertEquals("StopLoss", list.get(0).get("stopOrderType"));
        same("46000", list.get(0).get("avgPrice"));
        assertTrue(list.stream().noneMatch(o -> "Liquidation".equals(o.get("orderType"))));
        same("9594.72", balanceField("totalWalletBalance")); // 9,997.25 − 400 − 2.53
    }

    @Test
    void aLiquidationCancelsReduceOnlyOrdersAndOrdersThatWouldAddToThePosition() {
        order("linear", "Buy", "0.1", 10); // liq 45,250
        limit("Buy", "0.01", "44000");
        reduceOnlyLimit("Sell", "0.1", "55000");
        limit("Sell", "0.01", "54000");
        price("45000", "45010");

        assertNull(position());
        assertEquals("Liquidation", history().stream().filter(o -> "Filled".equals(o.get("orderStatus"))).findFirst().orElseThrow().get("orderType"));
        List<Map<String, Object>> open = openOrders();
        assertEquals(1, open.size());
        same("54000", open.get(0).get("price"));
        assertEquals(2, history().stream().filter(o -> "Liquidation".equals(o.get("rejectReason"))).count());
    }

    @Test
    void anOrdersTakeProfitAndStopLossApplyWhenItFillsAndAFlipClearsTheOld() {
        Map<String, Object> o = place("linear", "Buy", "0.1", 10, "Limit", "49000", null, null, "52000", "47000");
        assertEquals("New", o.get("orderStatus"));
        same("52000", o.get("takeProfit"));
        price("49000", "49000");
        Map<String, Object> pos = position();
        same("52000", pos.get("takeProfit"));
        same("47000", pos.get("stopLoss"));

        place("linear", "Sell", "0.3", 10, "Market", null, null, null, "45000", null);
        pos = position();
        assertEquals("Sell", pos.get("side"));
        same("45000", pos.get("takeProfit"));
        assertEquals("0", pos.get("stopLoss"));
    }

    // ---- spot ----

    @Test
    void spotLimitBuysHoldUsdtAndSpotSellsLockCoins() {
        Map<String, Object> buy = place("spot", "Buy", "0.01", null, "Limit", "49000", null, null, null, null);
        assertEquals("New", buy.get("orderStatus"));
        same("490.49", balanceField("totalOrderIM")); // 490 × 1.001
        same("9509.51", balanceField("totalAvailableBalance"));

        order("spot", "Buy", "0.02", null);
        Map<String, Object> sell = place("spot", "Sell", "0.015", null, "Limit", "51000", null, null, null, null);
        assertEquals("New", sell.get("orderStatus"));
        same("0.015", coin("BTC").get("locked"));
        same("0.005", coin("BTC").get("free"));
        Map<String, Object> tooMuch = order("spot", "Sell", "0.01", null);
        assertEquals("Rejected", tooMuch.get("orderStatus"));
        assertEquals("Insufficient BTC", tooMuch.get("rejectReason"));
        assertEquals("Insufficient BTC", place("spot", "Sell", "0.01", null, "Limit", "52000", null, null, null, null).get("rejectReason"));
        assertEquals("Filled", order("spot", "Sell", "0.005", null).get("orderStatus"));

        clock.tick();
        price("51000", "51010"); // the sell fills at its price
        assertEquals(1, service.openOrders(user, "spot", "BTCUSDT").size()); // the buy at 49,000 still rests
        Map<String, Object> filled = service.orders(user, "spot", "BTCUSDT").get(0);
        assertEquals("Limit", filled.get("orderType"));
        same("51000", filled.get("avgPrice"));
        same("0.765", filled.get("cumExecFee")); // 765 × 0.1%
    }

    // ---- history, timing, process ----

    @Test
    void theHistoryLeavesOutOpenOrdersAndListsTheLatestChangeFirst() {
        String first = (String) limit("Buy", "0.1", "49000").get("orderId");
        clock.tick();
        String second = (String) order("linear", "Buy", "0.01", 10).get("orderId");
        clock.tick();
        limit("Buy", "0.1", "40000");
        clock.tick();
        price("49000", "49000"); // fills the first, a second after the market order

        List<Map<String, Object>> list = history();
        assertEquals(2, list.size());
        assertEquals(first, list.get(0).get("orderId"));
        assertEquals(second, list.get(1).get("orderId"));
        assertNotEquals(list.get(0).get("createdTime"), list.get(0).get("updatedTime"));
    }

    @Test
    void anOrderPlacedAfterTheQuoteWasReadIsNotFilledByIt() {
        limit("Buy", "0.1", "49000");
        quote("48900", "48910", "48900", clock.now.minusSeconds(1));
        assertEquals(1, openOrders().size());
        quote("48900", "48910", "48900", clock.now.plusSeconds(1));
        assertTrue(openOrders().isEmpty());
        same("49000", position().get("avgPrice"));
    }

    @Test
    void aTakeProfitSetAfterTheQuoteWasReadDoesNotFireOnIt() {
        order("linear", "Buy", "0.1", 10);
        tpsl("51000", null);
        quote("51500", "51510", "51500", clock.now.minusSeconds(1));
        assertNotNull(position());
        quote("51500", "51510", "51500", clock.now.plusSeconds(1));
        assertNull(position());
    }

    @Test
    void aPositionCanCloseAndReopenInOneRun() {
        order("linear", "Buy", "0.1", 10);
        tpsl("52000", null);
        assertEquals("New", limit("Sell", "0.1", "52100").get("orderStatus")); // a pure close for now
        DemoPosition old = positionRows.get(0);
        Long before = old.getId();
        quote("52500", "52510", "52500"); // the price went through 52,000 (TP) and then 52,100 (the sell)

        Map<String, Object> pos = position();
        assertEquals("Sell", pos.get("side"));
        same("0.1", pos.get("size"));
        same("52100", pos.get("avgPrice"));
        assertNotEquals(before, positionRows.get(0).getId());
        InOrder steps = inOrder(positions); // the old row is gone from the table before the new one goes in
        steps.verify(positions).delete(old);
        steps.verify(positions).flush();
        steps.verify(positions).save(argThat(p -> p != old && "Sell".equals(p.getSide())));
        List<Map<String, Object>> list = history(); // latest change first: the sell filled after the TP closed the long
        assertEquals("Limit", list.get(0).get("orderType"));
        assertEquals("Filled", list.get(0).get("orderStatus"));
        assertEquals("TakeProfit", list.get(1).get("stopOrderType"));
    }

    @Test
    void theChangesOfOneRunAreStampedAMicrosecondApartInTheOrderTheyHappened() {
        order("linear", "Buy", "0.1", 10);
        tpsl("52000", null);
        limit("Sell", "0.1", "52100");
        reduceOnlyLimit("Sell", "0.05", "53000"); // cancelled when the TP closes the long
        clock.tick();
        quote("52500", "52510", "52500");
        history();

        DemoOrder tp = orderRows.stream().filter(o -> "TakeProfit".equals(o.getStopOrderType())).findFirst().orElseThrow();
        DemoOrder cancelled = orderRows.stream().filter(o -> "Cancelled".equals(o.getStatus())).findFirst().orElseThrow();
        DemoOrder sell = orderRows.stream().filter(o -> "Limit".equals(o.getOrderType()) && "Filled".equals(o.getStatus())).findFirst().orElseThrow();
        assertEquals(tp.getCreatedAt(), tp.getUpdatedAt());
        assertEquals(clock.now.plusNanos(1000), tp.getUpdatedAt());
        assertEquals(clock.now.plusNanos(2000), cancelled.getUpdatedAt());
        assertEquals(clock.now.plusNanos(3000), sell.getUpdatedAt());
        assertEquals(List.of(sell.getOrderId(), cancelled.getOrderId(), tp.getOrderId()),
                history().stream().limit(3).map(o -> o.get("orderId")).toList());
    }

    // ---- a fill earlier in the same run (quotes read before the run) ----

    @Test
    void aFillEarlierInTheRunDoesNotStopThePositionsTakeProfit() {
        order("linear", "Buy", "0.1", 10);
        tpsl("52000", null);
        reduceOnlyLimit("Sell", "0.05", "51000");
        clock.tick();
        quote("52500", "52510", "52500", clock.now.minusMillis(500)); // read before this run, after all of the above

        assertNull(position()); // the sell filled at 51,000, then the TP closed the rest at 52,000
        List<Map<String, Object>> list = history();
        Map<String, Object> tp = list.stream().filter(o -> "TakeProfit".equals(o.get("stopOrderType"))).findFirst().orElseThrow();
        same("0.05", tp.get("qty"));
        same("52000", tp.get("avgPrice"));
        Map<String, Object> sell = list.stream().filter(o -> "Limit".equals(o.get("orderType"))).findFirst().orElseThrow();
        assertEquals("Filled", sell.get("orderStatus"));
        same("51000", sell.get("avgPrice"));
    }

    @Test
    void aFillEarlierInTheRunDoesNotStopTheLiquidationItLeadsTo() {
        order("linear", "Buy", "0.1", 10); // liq 45,250
        limit("Buy", "0.05", "46000");
        limit("Buy", "0.05", "44000");
        clock.tick();
        quote("43000", "43010", "43000", clock.now.minusMillis(500)); // a gap down, read before this run

        // the 46,000 buy fills (0.15 at 48,666.67, liq 44,043.33), the liquidation comes before the 44,000 buy
        assertNull(position());
        List<Map<String, Object>> list = history();
        Map<String, Object> liq = list.stream().filter(o -> "Liquidation".equals(o.get("orderType"))).findFirst().orElseThrow();
        same("0.15", liq.get("qty"));
        assertTrue(new BigDecimal((String) liq.get("avgPrice")).subtract(new BigDecimal("44043.3333")).abs().compareTo(new BigDecimal("0.001")) < 0);
        Map<String, Object> last = list.stream().filter(o -> "Cancelled".equals(o.get("orderStatus"))).findFirst().orElseThrow();
        same("44000", last.get("price"));
        assertEquals("Liquidation", last.get("rejectReason"));
        assertTrue(openOrders().isEmpty());
        same("9303.29", balanceField("totalWalletBalance")); // 9,997.25 − 0.46 − 693.50
    }

    // ---- funds at fill time ----

    @Test
    void theFirstSideOfABracketToFillIsNotCancelledForTheOtherSidesMargin() {
        assertEquals("New", limit("Buy", "1", "49000").get("orderStatus"));  // 4,900 + 26.95
        assertEquals("New", limit("Sell", "1", "51000").get("orderStatus")); // 5,100 + 28.05: only the larger side is held
        same("5128.05", balanceField("totalOrderIM"));
        same("4871.95", balanceField("totalAvailableBalance"));

        quote("48990", "49000", "49000"); // the buy fills; the sell now only closes the long
        Map<String, Object> filled = history().get(0);
        assertEquals("Filled", filled.get("orderStatus"));
        same("49000", filled.get("avgPrice"));
        same("1", position().get("size"));
        List<Map<String, Object>> open = openOrders();
        assertEquals(1, open.size());
        assertEquals("Sell", open.get(0).get("side"));
        same("28.05", balanceField("totalOrderIM")); // the closing sell holds its fee only
        same("5062.15", balanceField("totalAvailableBalance")); // 9,990.2 − 4,900 − 28.05
    }

    // ---- input size ----

    @Test
    void valuesTooLargeForTheOrderColumnsAreRefused() {
        assertEquals("The quantity is too large", refusal(() -> order("linear", "Buy", "100000000000000000000000", 10)));
        assertEquals("The price is too large", refusal(() -> limit("Sell", "0.1", "100000000000000000000000")));
        assertEquals("Take profit is too large", refusal(() -> place("linear", "Buy", "0.1", 10, "Market", null, null, null, "1E+23", null)));
        assertEquals("Stop loss is too large", refusal(() -> place("linear", "Sell", "0.1", 10, "Market", null, null, null, null, "1E+23")));
        assertEquals("Take profit is too large", refusal(() -> tpsl("100000000000000000000000", null)));
        assertTrue(orderRows.isEmpty());
        assertEquals("Rejected", limit("Sell", "0.1", "99999999999999999999").get("orderStatus")); // 20 digits fit (and no funds)
    }

    // ---- a market without a live price ----

    @Test
    void aMarketWithoutALivePriceIsValuedAtItsLastGoodPriceForAFillsFundsCheck() {
        service.placeOrder(user, new DemoTradingService.OrderRequest("linear", "ETHUSDT", "Buy", "3", 1)); // 9,000 margin + 4.95 fee
        assertEquals("New", limit("Buy", "0.1", "49000").get("orderStatus")); // holds 492.695 of the 995.05 available
        when(quotes.quote(anyString(), eq("ETHUSDT"))).thenThrow(new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "down"));
        when(quotes.lastGood("linear", "ETHUSDT")).thenReturn(new DemoQuotes.Quote(new BigDecimal("2800"), new BigDecimal("2800"), new BigDecimal("2800")));
        quote("48990", "49000", "49000");

        Map<String, Object> o = history().get(0);
        assertEquals("Cancelled", o.get("orderStatus")); // ETH's −600 still counts: 395.05 available, it needs 490.98
        assertEquals("Insufficient available balance", o.get("rejectReason"));
    }

    @Test
    void nothingClosesAtALastGoodPrice() {
        service.placeOrder(user, new DemoTradingService.OrderRequest("linear", "ETHUSDT", "Buy", "1", 10)); // liq 2,715
        service.setTpsl(user, new DemoTradingService.TpslRequest("ETHUSDT", "3100", null));
        when(quotes.quote(anyString(), eq("ETHUSDT"))).thenThrow(new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "down"));
        when(quotes.lastGood("linear", "ETHUSDT")).thenReturn(new DemoQuotes.Quote(new BigDecimal("3200"), new BigDecimal("3200"), new BigDecimal("3200")));

        same("200", balanceField("unrealisedPnl"));
        List<Map<String, Object>> open = service.positions(user, "ETHUSDT");
        assertEquals(1, open.size()); // its TP at 3,100 stays until a live price crosses it
        same("3200", open.get(0).get("markPrice"));

        when(quotes.lastGood("linear", "ETHUSDT")).thenReturn(new DemoQuotes.Quote(new BigDecimal("2000"), new BigDecimal("2000"), new BigDecimal("2000")));
        assertEquals(1, service.positions(user, "ETHUSDT").size()); // nor is it liquidated at it
    }

    @Test
    void withAPositionThatHasNoPriceAtAllNothingThatTakesFundsFillsOrIsPlaced() {
        service.placeOrder(user, new DemoTradingService.OrderRequest("linear", "ETHUSDT", "Buy", "3", 1)); // 9,000 margin + 4.95 fee
        assertEquals("New", limit("Buy", "0.1", "49000").get("orderStatus"));
        order("linear", "Buy", "0.01", 10); // a BTC position to close later
        // ETH loses its price and has no last good one (as right after a restart): its loss can't be counted
        when(quotes.quote(anyString(), eq("ETHUSDT"))).thenThrow(new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "down"));
        quote("48990", "49000", "49000"); // crosses the BTC buy

        List<Map<String, Object>> open = openOrders();
        assertEquals(1, open.size());
        assertEquals("New", open.get(0).get("orderStatus")); // neither filled nor cancelled: it waits for ETH's price
        ResponseStatusException e = assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "0.01", 10));
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, status(e));
        assertEquals("No live price for ETHUSDT right now", e.getReason());
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, status(assertThrows(ResponseStatusException.class, () -> order("spot", "Buy", "0.01", null))));
        assertEquals("Filled", order("linear", "Sell", "0.01", 10).get("orderStatus")); // closing is still allowed

        ethPrice("3000"); // back: the resting buy fills on the next run
        assertTrue(openOrders().isEmpty());
        same("0.1", position().get("size"));
    }

    // ---- waiting for quotes ----

    @Test
    void aSlowMarketIsLeftOutAfterTheWaitButTheOrdersOwnMarketIsWaitedFor() throws Exception {
        order("linear", "Buy", "0.01", 10);
        service.placeOrder(user, new DemoTradingService.OrderRequest("linear", "ETHUSDT", "Buy", "0.1", 10));
        // the price ETH was bought at is its last good one (without any, nothing that takes funds is placed)
        when(quotes.lastGood("linear", "ETHUSDT")).thenReturn(new DemoQuotes.Quote(new BigDecimal("3000"), new BigDecimal("3000"), new BigDecimal("3000")));
        CountDownLatch release = new CountDownLatch(1);
        when(quotes.quote(anyString(), eq("ETHUSDT"))).thenAnswer(i -> {
            release.await(10, TimeUnit.SECONDS);
            return new DemoQuotes.Quote(new BigDecimal("2000"), new BigDecimal("2000"), new BigDecimal("2000"));
        });
        ExecutorService pool = Executors.newCachedThreadPool();
        try {
            DemoTradingService waiting = new DemoTradingService(accounts, positions, orders, quotes, clock, TransactionOperations.withoutTransaction(), pool);
            waiting.quoteWait = Duration.ofMillis(200);

            long started = System.nanoTime();
            Map<String, DemoQuotes.Quote> got = waiting.fetchQuotes(List.of(new DemoMarketRef(7L, "linear", "BTCUSDT"), new DemoMarketRef(7L, "linear", "ETHUSDT")));
            assertTrue(System.nanoTime() - started < TimeUnit.SECONDS.toNanos(3), "didn't wait for ETHUSDT");
            assertEquals(Set.of("linear:BTCUSDT"), got.keySet());
            assertEquals(1, waiting.positions(user, "ETHUSDT").size()); // processed without ETHUSDT's price
            assertEquals("Filled", waiting.placeOrder(user, new DemoTradingService.OrderRequest("linear", "BTCUSDT", "Buy", "0.01", 10)).get("orderStatus"));

            release.countDown(); // the late quotes arrive: the answer already given stays as it was
            pool.shutdown();
            assertTrue(pool.awaitTermination(5, TimeUnit.SECONDS));
            assertEquals(Set.of("linear:BTCUSDT"), got.keySet());
        } finally {
            release.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    void theOrdersOwnMarketMustHaveAPrice() {
        when(quotes.quote(anyString(), eq("BTCUSDT"))).thenThrow(new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "down"));
        ResponseStatusException e = assertThrows(ResponseStatusException.class, () -> order("linear", "Buy", "0.01", 10));
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, status(e));
        assertTrue(orderRows.isEmpty());
    }

    // ---- first visit ----

    @Test
    void requestsThatAllTryToMakeTheAccountOnAFirstVisitDontFail() {
        when(accounts.saveAndFlush(any())).thenAnswer(i -> {
            DemoAccount theirs = new DemoAccount(); // another request made it meanwhile
            theirs.setUser(user);
            theirs.setBalance(new BigDecimal("10000"));
            theirs.setCreatedAt(clock.now);
            stored = theirs;
            throw new DataIntegrityViolationException("duplicate key value violates unique constraint");
        });
        DemoAccount[] theirs = new DemoAccount[1];
        same("10000", balanceField("totalWalletBalance"));
        theirs[0] = stored;
        assertEquals("Filled", order("linear", "Buy", "0.01", 10).get("orderStatus"));
        assertSame(theirs[0], stored);
        verify(accounts, times(1)).saveAndFlush(any()); // later requests see it exists
    }

    // ---- the screen's state at once ----

    @Test
    void theStateAnswersBalancePositionsOpenOrdersAndHistoryFromOneProcessing() {
        order("linear", "Buy", "0.1", 10);
        limit("Buy", "0.1", "49000");
        limit("Buy", "0.1", "48000");
        clearInvocations(positions, quotes);
        quote("48990", "49000", "49000"); // the 49,000 buy fills in the state's own processing

        Map<String, Object> state = service.state(user, "linear", "BTCUSDT");

        verify(positions, times(1)).findByUserIdOrderByIdAsc(7L); // one process() run
        verify(quotes, times(1)).quote("linear", "BTCUSDT");      // one prefetch
        assertEquals(List.of("balance", "positions", "openOrders", "orders"), List.copyOf(state.keySet()));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> pos = (List<Map<String, Object>>) state.get("positions");
        same("0.2", pos.get(0).get("size"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> open = (List<Map<String, Object>>) state.get("openOrders");
        assertEquals(1, open.size());
        same("48000", open.get(0).get("price"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> hist = (List<Map<String, Object>>) state.get("orders");
        assertEquals("Filled", hist.get(0).get("orderStatus"));
        same("49000", hist.get(0).get("avgPrice"));
        @SuppressWarnings("unchecked")
        Map<String, Object> bal = (Map<String, Object>) state.get("balance");
        same("482.64", bal.get("totalOrderIM")); // the 48,000 buy only: 480 + 2.64

        // exactly what the four reads answer
        assertEquals(service.balance(user), state.get("balance"));
        assertEquals(service.positions(user, "BTCUSDT"), state.get("positions"));
        assertEquals(service.openOrders(user, "linear", "BTCUSDT"), state.get("openOrders"));
        assertEquals(service.orders(user, "linear", "BTCUSDT"), state.get("orders"));

        Map<String, Object> spot = service.state(user, "spot", "BTCUSDT");
        assertEquals(List.of(), spot.get("positions"));
        assertEquals(List.of(), spot.get("openOrders"));
        assertEquals(service.balance(user), spot.get("balance"));
        assertEquals("A symbol is required", refusal(() -> service.state(user, "linear", " ")));
        assertEquals("Category must be linear or spot", refusal(() -> service.state(user, "inverse", "BTCUSDT")));
    }

    @Test
    void theMatcherEntryProcessesAnAccountWithTheQuotesGiven() {
        limit("Buy", "0.1", "49000");
        assertEquals(List.of(new DemoMarketRef(7L, "linear", "BTCUSDT")), service.watchList());
        service.match(7L, Map.of("linear:BTCUSDT", new DemoQuotes.Quote(new BigDecimal("48900"), new BigDecimal("48910"), new BigDecimal("48900"))));
        assertEquals("Filled", orderRows.get(0).getStatus());
        service.match(8L, Map.of()); // no account: nothing
    }

    @Test
    void limitPricesMustBeOnTheTickAndInsideTheBand() {
        when(quotes.market("linear", "BTCUSDT")).thenReturn(new DemoQuotes.Market("linear", "BTCUSDT", "BTC", 3, new BigDecimal("0.10")));
        quote("48160.5", "48160.6", "48160.55");
        assertEquals("Buy price can be at most 52,976.6", refusal(() -> limit("Buy", "0.001", "52976.7")));
        assertEquals("Sell price must be at least 43,344.5", refusal(() -> limit("Sell", "0.001", "43344.4")));
        assertEquals("Price must be in steps of 0.10", refusal(() -> limit("Buy", "0.001", "48000.05")));
        assertEquals("The price must be more than zero", refusal(() -> limit("Buy", "0.001", "0")));
        assertTrue(orderRows.isEmpty());
        assertEquals("Filled", limit("Buy", "0.001", "52976.6").get("orderStatus"));
        assertEquals("New", limit("Sell", "0.001", "52976.6").get("orderStatus")); // the sell side has no upper band
    }

    @Test
    void aFillIsCheckedWithEveryMarketAtItsLivePrice() {
        service.placeOrder(user, new DemoTradingService.OrderRequest("linear", "ETHUSDT", "Buy", "3", 1)); // 9,000 margin + 4.95 fee
        assertEquals("New", limit("Buy", "0.1", "49000").get("orderStatus")); // holds 492.695 of the 995.05 available
        ethPrice("2800");                       // −600 unrealised on ETH: 395.05 available without the order
        quote("48990", "49000", "49000");       // BTCUSDT is processed before ETHUSDT

        Map<String, Object> o = history().get(0);
        assertEquals("Cancelled", o.get("orderStatus")); // it needs 490 + 0.98
        assertEquals("Insufficient available balance", o.get("rejectReason"));
        assertNull(position());
    }

    @Test
    void aPositionChangedAfterTheQuoteWasReadIsNotLiquidatedByIt() {
        order("linear", "Buy", "0.1", 10); // liq 45,250
        quote("45000", "45010", "45000", clock.now.minusSeconds(1));
        assertNotNull(position());
        quote("45000", "45010", "45000", clock.now.plusSeconds(1));
        assertNull(position());
        assertEquals("Liquidation", history().get(0).get("orderType"));
    }

    @Test
    void aRefusedCancelOrTpslKeepsWhatItsFirstTransactionFilled() {
        RollbackTx tx = new RollbackTx();
        service = new DemoTradingService(accounts, positions, orders, quotes, clock, tx);
        String id = (String) limit("Buy", "0.1", "49000").get("orderId");
        quote("48990", "49000", "49000"); // fills it

        int before = tx.count;
        assertEquals("This order is no longer open", refusal(() -> service.cancel(user, id)));
        assertEquals(before + 2, tx.count);
        assertEquals("Filled", orderRows.stream().filter(o -> o.getOrderId().equals(id)).findFirst().orElseThrow().getStatus());
        same("0.1", positionRows.get(0).getSize());

        assertEquals("New", limit("Buy", "0.1", "48500").get("orderStatus"));
        quote("48490", "48500", "48500"); // fills the second
        assertEquals("Take profit must be above the last price (48,500)", refusal(() -> tpsl("48000", null)));
        same("0.2", positionRows.get(0).getSize());
        assertTrue(orderRows.stream().noneMatch(o -> "New".equals(o.getStatus())));

        BigDecimal balance = stored.getBalance(); // and the double does roll a failed transaction back
        assertThrows(IllegalStateException.class, () -> tx.execute(status -> {
            stored.setBalance(BigDecimal.ZERO);
            throw new IllegalStateException("boom");
        }));
        same(balance.toPlainString(), stored.getBalance());
    }

    @Test
    void eachTransactionStartsByClearingTheEntityManager() {
        EntityManager em = mock(EntityManager.class);
        List<String> steps = new ArrayList<>();
        doAnswer(i -> steps.add("clear")).when(em).clear();
        TransactionOperations outer = new TransactionOperations() {
            @Override
            public <T> T execute(TransactionCallback<T> action) {
                steps.add("begin");
                T out = action.doInTransaction(new SimpleTransactionStatus());
                steps.add("commit");
                return out;
            }
        };
        assertEquals("done", DemoTradingService.fresh(outer, em).execute(status -> {
            steps.add("work");
            return "done";
        }));
        assertEquals(List.of("begin", "clear", "work", "commit"), steps);
    }

    @Test
    void onlyTheBalanceAsksForThePriceOfSpotCoinsHeld() {
        assertEquals("Filled", order("spot", "Buy", "0.01", null).get("orderStatus"));
        clearInvocations(quotes);

        service.positions(user, null);
        service.openOrders(user, "spot", null);
        service.orders(user, "spot", null);
        verify(quotes, never()).quote(eq("spot"), anyString()); // nothing can happen to coins held without an order

        service.balance(user);
        verify(quotes).quote("spot", "BTCUSDT"); // the balance values them
    }

    @Test
    void severalMarketsQuotesAreFetchedAtTheSameTime() {
        order("linear", "Buy", "0.01", 10);
        order("spot", "Buy", "0.01", null);
        CountDownLatch started = new CountDownLatch(2);
        AtomicBoolean together = new AtomicBoolean(true);
        Executor threadPerTask = task -> new Thread(() -> {
            started.countDown();
            try {
                together.compareAndSet(true, started.await(2, TimeUnit.SECONDS)); // the other market is under way too
            } catch (InterruptedException e) {
                together.set(false);
            }
            task.run();
        }).start();
        DemoTradingService parallel = new DemoTradingService(accounts, positions, orders, quotes, clock,
                TransactionOperations.withoutTransaction(), threadPerTask);
        clearInvocations(quotes);

        parallel.balance(user);

        assertTrue(together.get(), "the two markets' quotes were fetched side by side");
        verify(quotes).quote("linear", "BTCUSDT");
        verify(quotes).quote("spot", "BTCUSDT");
    }
}
