package com.Uday.demo;

import com.Uday.model.User;
import jakarta.annotation.PreDestroy;
import jakarta.persistence.EntityManager;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.domain.PageRequest;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionOperations;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Demo trading: market and limit orders on perpetuals (long and short, with leverage) and spot, at live prices,
 * with play USDT. Nothing is sent to an exchange.
 *
 * The rules, close to a USDT perpetual account in one-way mode:
 * - a buy adds to a long or reduces a short (a sell the other way); an order bigger than the position closes it
 *   and opens the other side with the rest;
 * - a market order fills at once at the best ask (buy) / best bid (sell); so does a GTC limit order that is
 *   marketable when placed (buy at or above the ask, sell at or below the bid), as a taker. A post-only one is
 *   cancelled instead. Any other limit order rests (status New) until the price reaches it, then fills in full
 *   at its own price as a maker. Taker fees 0.055% (perpetuals) and 0.1% (spot); maker 0.02% and 0.1%;
 * - the available balance is the wallet balance plus unrealised profit and loss, minus the margin of open
 *   positions and the margin held for open orders: per perpetual market the larger of the buy and the sell
 *   side's cost (initial margin of the part that would open a position, plus a taker fee), the part that would
 *   only close the position costing no margin; spot buy orders hold their value plus fee, spot sell orders lock
 *   their coins. Opening needs its margin plus the fee out of it, when placed and again when filling;
 * - reduce-only orders only ever close: refused with no position to reduce, trimmed to the position, and
 *   cancelled once the position is closed or flipped;
 * - a perpetual position may have a take profit and a stop loss on the last price; when one is crossed the whole
 *   position closes at that price as a taker. Orders may carry TP/SL for the position they leave;
 * - a perpetual position is liquidated at its liquidation price (isolated-margin estimate, 0.5% maintenance
 *   margin) once the last price has crossed it; its reduce-only orders and the orders that would add to it are
 *   cancelled;
 * - process() works through all of that whenever the account is read or traded, and every second for every
 *   account with open orders or positions (DemoMatcher): per market, the crossed events in the order the price
 *   reached them (farthest from the last price first). While a perpetual position has no price at all (no live
 *   quote and no last good one), nothing that takes funds fills (it stays New) or is placed (503): its loss can't
 *   be counted, so the available balance can't be trusted. Closing and reduce-only orders go on as usual;
 * - a rejected order (not enough balance, or coins to sell) is kept in the history, as on an exchange; malformed
 *   input is a 400 with no row.
 *
 * Transactions: every step locks the account first and only then loads its positions and orders; quotes are
 * read before the lock. A step that can refuse after processing (cancel, TP/SL, placing while a position has no
 * price) commits the processing first.
 * Each transaction reads the rows afresh (see fresh()).
 */
@Service
public class DemoTradingService {

    static final BigDecimal STARTING_BALANCE = new BigDecimal("10000");
    static final BigDecimal PERP_FEE = new BigDecimal("0.00055");
    static final BigDecimal PERP_MAKER_FEE = new BigDecimal("0.0002");
    static final BigDecimal SPOT_FEE = new BigDecimal("0.001");
    static final BigDecimal MAINTENANCE = new BigDecimal("0.005");
    static final BigDecimal BAND_UP = new BigDecimal("1.10");
    static final BigDecimal BAND_DOWN = new BigDecimal("0.90");
    static final int DEFAULT_LEVERAGE = 10;
    static final int MAX_LEVERAGE = 50;
    static final String NEW = "New", FILLED = "Filled", CANCELLED = "Cancelled", REJECTED = "Rejected";
    static final String GTC = "GTC", POST_ONLY = "PostOnly";
    private static final int SCALE = 10;
    private static final int HISTORY = 30;
    private static final int OPEN_LIST = 50;

    private static final Pattern SYMBOL = Pattern.compile("[A-Z0-9]{2,30}");
    private static final Set<String> CATEGORIES = Set.of("linear", "spot");
    private static final List<String> SIDES = List.of("Buy", "Sell");

    private final DemoAccountRepository accounts;
    private final DemoPositionRepository positions;
    private final DemoOrderRepository orders;
    private final DemoQuotes quotes;
    private final Clock clock;
    private final TransactionOperations tx;
    /** Fetches a request's quotes side by side (a market nobody is watching costs an exchange call); tests: the caller's thread. */
    private final Executor fetcher;
    /** How long a request or the matcher waits for the quotes of markets other than the request's own. */
    Duration quoteWait = Duration.ofMillis(1500);

    @Autowired
    public DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes,
                              PlatformTransactionManager transactions, EntityManager em) {
        this(accounts, positions, orders, quotes, Clock.systemUTC(), fresh(new TransactionTemplate(transactions), em), quotePool());
    }

    DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes, Clock clock) {
        this(accounts, positions, orders, quotes, clock, TransactionOperations.withoutTransaction());
    }

    DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes, Clock clock,
                       TransactionOperations tx) {
        this(accounts, positions, orders, quotes, clock, tx, Runnable::run);
    }

    DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes, Clock clock,
                       TransactionOperations tx, Executor fetcher) {
        this.accounts = accounts;
        this.positions = positions;
        this.orders = orders;
        this.quotes = quotes;
        this.clock = clock;
        this.tx = tx;
        this.fetcher = fetcher;
    }

    private static ExecutorService quotePool() {
        return Executors.newFixedThreadPool(4, r -> {
            Thread t = new Thread(r, "demo-quotes");
            t.setDaemon(true);
            return t;
        });
    }

    @PreDestroy
    void stopFetching() {
        if (fetcher instanceof ExecutorService pool) {
            pool.shutdownNow();
        }
    }

    /**
     * An order: qty in the base coin (e.g. BTC); leverage (1-50, default 10) for a new perpetual position;
     * orderType Market (default) or Limit with a price and timeInForce GTC (default) or PostOnly; on perpetuals
     * reduceOnly, and takeProfit / stopLoss for the position it leaves.
     */
    public record OrderRequest(String category, String symbol, String side, String qty, Integer leverage, String orderType, String price,
                               String timeInForce, Boolean reduceOnly, String takeProfit, String stopLoss) {

        public OrderRequest(String category, String symbol, String side, String qty, Integer leverage) {
            this(category, symbol, side, qty, leverage, null, null, null, null, null, null);
        }
    }

    /** Cancel every open order in a category, or one symbol's. */
    public record CancelAllRequest(String category, String symbol) {
    }

    /** A position's take profit and stop loss: null leaves one as it is, "" or "0" clears it. */
    public record TpslRequest(String symbol, String takeProfit, String stopLoss) {
    }

    /** An account as process() leaves it: its positions, open orders and the last prices read (by market). */
    static final class AccountState {
        final DemoAccount account;
        final List<DemoPosition> positions;
        final List<DemoOrder> open;
        final Map<String, BigDecimal> marks = new HashMap<>();
        /**
         * The perpetual positions' symbols with no price at all this run (no live quote and no last good one, e.g.
         * right after a restart): their profit and loss can't be counted, so the available balance can't be trusted
         * and nothing that takes funds may fill or be placed until they have one. Closing stays allowed.
         */
        final Set<String> unpriced = new TreeSet<>();
        final Instant now;
        /** Positions this run changed: the quotes were read before the run, yet their price still applies to them. */
        final Set<DemoPosition> touched = Collections.newSetFromMap(new IdentityHashMap<>());
        private int changes;

        AccountState(DemoAccount account, List<DemoPosition> positions, List<DemoOrder> open, Instant now) {
            this.account = account;
            this.positions = positions;
            this.open = open;
            this.now = now;
        }

        DemoPosition position(String category, String symbol) {
            return positions.stream().filter(p -> p.getCategory().equals(category) && p.getSymbol().equals(symbol)).findFirst().orElse(null);
        }

        List<DemoOrder> orders(String category, String symbol) {
            return open.stream().filter(o -> o.getCategory().equals(category) && o.getSymbol().equals(symbol)).toList();
        }

        BigDecimal mark(DemoPosition p) {
            return marks.getOrDefault(key(p.getCategory(), p.getSymbol()), p.getAvgPrice());
        }

        /**
         * The time of the next order change in this run: now plus one microsecond per change, so the history (latest
         * change first) lists the changes of one run in the order they happened. Postgres keeps microseconds.
         */
        Instant stamp() {
            return now.plus(++changes, ChronoUnit.MICROS);
        }
    }

    /** A checked order request. */
    private record Ticket(String category, String symbol, String side, BigDecimal qty, int leverage, boolean limit, BigDecimal price,
                          String timeInForce, boolean reduceOnly, BigDecimal takeProfit, BigDecimal stopLoss, DemoQuotes.Market market) {
    }

    /** One TP/SL field of a request: untouched, cleared (value null) or set. */
    private record Change(boolean touched, BigDecimal value) {
    }

    /** Something the price has crossed: a resting order (rank 0), a take profit / stop loss (1), a liquidation (2). */
    private record Event(int rank, BigDecimal price, DemoOrder order, String kind) {
    }

    // ---- reading the account -------------------------------------------------------------------------------

    public Map<String, Object> balance(User user) {
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, true);
        return inTx(() -> balance(process(account(user), qs)));
    }

    /**
     * Everything the trade screen shows for one market, from one processing of the account (so the parts agree):
     * balance as balance(), positions as positions(symbol) (none for spot), openOrders as openOrders(category,
     * symbol) and orders (the history) as orders(category, symbol).
     */
    public Map<String, Object> state(User user, String category, String symbol) {
        String cat = checkCategory(category);
        if (blank(symbol)) {
            throw bad("A symbol is required");
        }
        String only = checkSymbol(symbol);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, true);
        return inTx(() -> {
            AccountState s = process(account(user), qs);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("balance", balance(s));
            out.put("positions", linear(cat) ? positions(s, only) : List.of());
            out.put("openOrders", openOrders(s, cat, only));
            out.put("orders", history(user.getId(), cat, only));
            return out;
        });
    }

    private Map<String, Object> balance(AccountState s) {
        DemoAccount a = s.account;
        BigDecimal upnl = BigDecimal.ZERO, spotValue = BigDecimal.ZERO;
        BigDecimal orderIM = totalOrderIM(s, null);
        List<Map<String, Object>> coins = new ArrayList<>();
        Map<String, Object> usdt = new LinkedHashMap<>();
        coins.add(usdt);
        for (DemoPosition p : s.positions) {
            BigDecimal mark = s.mark(p);
            if (linear(p)) {
                upnl = upnl.add(pnl(p, mark, p.getSize()));
            } else {
                BigDecimal value = p.getSize().multiply(mark);
                BigDecimal locked = lockedCoins(s, p.getCategory(), p.getSymbol(), null);
                spotValue = spotValue.add(value);
                Map<String, Object> c = new LinkedHashMap<>();
                c.put("coin", p.getBase());
                c.put("walletBalance", str(p.getSize()));
                c.put("equity", str(p.getSize()));
                c.put("usdValue", money(value));
                c.put("avgPrice", str(p.getAvgPrice()));
                c.put("locked", str(locked));
                c.put("free", str(p.getSize().subtract(locked).max(BigDecimal.ZERO)));
                coins.add(c);
            }
        }
        usdt.put("coin", "USDT");
        usdt.put("walletBalance", money(a.getBalance()));
        usdt.put("equity", money(a.getBalance().add(upnl)));
        usdt.put("usdValue", money(a.getBalance().add(upnl)));
        usdt.put("locked", money(orderIM));

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("demo", true);
        out.put("startingBalance", money(STARTING_BALANCE));
        out.put("totalEquity", money(a.getBalance().add(spotValue).add(upnl)));
        out.put("totalWalletBalance", money(a.getBalance().add(spotValue)));
        out.put("totalAvailableBalance", money(available(s, null).max(BigDecimal.ZERO)));
        out.put("totalOrderIM", money(orderIM));
        out.put("unrealisedPnl", money(upnl));
        out.put("coins", coins);
        return out;
    }

    /** Open perpetual positions, all or one symbol's. */
    public List<Map<String, Object>> positions(User user, String symbol) {
        String only = symbol == null || symbol.isBlank() ? null : checkSymbol(symbol);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, false);
        return inTx(() -> positions(process(account(user), qs), only));
    }

    private static List<Map<String, Object>> positions(AccountState s, String only) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (DemoPosition p : s.positions) {
            if (linear(p) && (only == null || only.equals(p.getSymbol()))) {
                out.add(describe(p, s.mark(p)));
            }
        }
        return out;
    }

    /** The order history in a category (everything but open orders), all or one symbol's, latest change first. */
    public List<Map<String, Object>> orders(User user, String category, String symbol) {
        String cat = checkCategory(category);
        String only = symbol == null || symbol.isBlank() ? null : checkSymbol(symbol);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, false);
        return inTx(() -> {
            process(account(user), qs); // fills, TP/SL and liquidations show up in the history
            return history(user.getId(), cat, only);
        });
    }

    /** The history as stored (after processing, in the same transaction). */
    private List<Map<String, Object>> history(Long userId, String cat, String only) {
        PageRequest page = PageRequest.of(0, HISTORY);
        List<DemoOrder> list = only == null
                ? orders.findHistory(userId, cat, page)
                : orders.findHistoryBySymbol(userId, cat, only, page);
        return list.stream().map(DemoTradingService::describe).toList();
    }

    /** The open (resting) orders in a category, all or one symbol's, newest first. */
    public List<Map<String, Object>> openOrders(User user, String category, String symbol) {
        String cat = checkCategory(category);
        String only = symbol == null || symbol.isBlank() ? null : checkSymbol(symbol);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, false);
        return inTx(() -> openOrders(process(account(user), qs), cat, only));
    }

    private static List<Map<String, Object>> openOrders(AccountState s, String cat, String only) {
        return s.open.stream()
                .filter(o -> o.getCategory().equals(cat) && (only == null || only.equals(o.getSymbol())))
                .sorted(Comparator.comparing(DemoOrder::getCreatedAt).thenComparing(DemoOrder::getId, Comparator.nullsLast(Comparator.naturalOrder())).reversed())
                .limit(OPEN_LIST)
                .map(DemoTradingService::describe)
                .toList();
    }

    // ---- trading -------------------------------------------------------------------------------------------

    public Map<String, Object> placeOrder(User user, OrderRequest req) {
        Ticket t = check(req);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), t.category(), t.symbol(), false);
        DemoQuotes.Quote q = qs.get(key(t.category(), t.symbol()));
        checkPrices(t, q);
        String[] unpriced = new String[1];
        Map<String, Object> out = inTx(() -> {
            DemoAccount a = account(user);
            AccountState s = process(a, qs);
            if (!s.unpriced.isEmpty() && takesFunds(s, t.category(), t.symbol(), t.side(), t.qty(), t.reduceOnly())) {
                unpriced[0] = s.unpriced.iterator().next();
                return null; // refused below, once the processing is committed
            }
            DemoOrder o = place(s, t, q);
            accounts.save(a);
            return describe(o);
        });
        if (out == null) {
            // a position has no price at all, so the available balance can't be trusted: only closing is allowed
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "No live price for " + unpriced[0] + " right now");
        }
        return out;
    }

    /** Cancels an open order: 404 when there is no such order of the user's, 400 when it is no longer open. */
    public Map<String, Object> cancel(User user, String orderId) {
        String id = orderId == null ? "" : orderId.trim();
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, false);
        inTx(() -> process(account(user), qs)); // it may have filled meanwhile: that stays even if this refuses
        return inTx(() -> {
            account(user);
            DemoOrder o = orders.findByOrderIdAndUserId(id, user.getId())
                    .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No such order"));
            if (!NEW.equals(o.getStatus())) {
                throw bad("This order is no longer open");
            }
            o.setStatus(CANCELLED);
            o.setRejectReason(null);
            o.setUpdatedAt(clock.instant());
            return describe(orders.save(o));
        });
    }

    /** Cancels every open order in a category (or one symbol's); answers the orders cancelled. */
    public List<Map<String, Object>> cancelAll(User user, CancelAllRequest req) {
        if (req == null) {
            throw bad("Category must be linear or spot");
        }
        String cat = checkCategory(req.category());
        String only = req.symbol() == null || req.symbol().isBlank() ? null : checkSymbol(req.symbol());
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), null, null, false);
        return inTx(() -> {
            AccountState s = process(account(user), qs);
            List<DemoOrder> mine = s.open.stream()
                    .filter(o -> o.getCategory().equals(cat) && (only == null || only.equals(o.getSymbol())))
                    .toList();
            for (DemoOrder o : mine) {
                cancel(s, o, null);
            }
            return mine.stream().map(DemoTradingService::describe).toList();
        });
    }

    /** Sets, changes or clears a perpetual position's take profit and stop loss; answers the position. */
    public Map<String, Object> setTpsl(User user, TpslRequest req) {
        if (req == null) {
            throw bad("Missing take profit / stop loss");
        }
        String symbol = checkSymbol(req.symbol());
        DemoQuotes.Market market = quotes.market("linear", symbol);
        Change tp = change(req.takeProfit(), "Take profit", market);
        Change sl = change(req.stopLoss(), "Stop loss", market);
        created(user);
        Map<String, DemoQuotes.Quote> qs = prefetch(user.getId(), "linear", symbol, false);
        BigDecimal last = qs.get(key("linear", symbol)).last();
        inTx(() -> process(account(user), qs)); // fills and liquidations stay even if this refuses
        return inTx(() -> {
            account(user);
            DemoPosition p = positions.findByUserIdAndCategoryAndSymbol(user.getId(), "linear", symbol)
                    .orElseThrow(() -> bad("No open position in " + symbol));
            BigDecimal liq = liqPrice(p);
            boolean isLong = long_(p);
            if (tp.touched() && tp.value() != null) {
                if (isLong && tp.value().compareTo(last) <= 0) {
                    throw bad("Take profit must be above the last price (" + fmt(last) + ")");
                }
                if (!isLong && tp.value().compareTo(last) >= 0) {
                    throw bad("Take profit must be below the last price (" + fmt(last) + ")");
                }
            }
            if (sl.touched() && sl.value() != null) {
                BigDecimal v = sl.value();
                if (isLong && v.compareTo(last) >= 0) {
                    throw bad("Stop loss must be below the last price (" + fmt(last) + ")");
                }
                if (isLong && v.compareTo(liq) <= 0) {
                    throw bad("Stop loss must be above the liquidation price (" + fmt(liq) + ")");
                }
                if (!isLong && v.compareTo(last) <= 0) {
                    throw bad("Stop loss must be above the last price (" + fmt(last) + ")");
                }
                if (!isLong && v.compareTo(liq) >= 0) {
                    throw bad("Stop loss must be below the liquidation price (" + fmt(liq) + ")");
                }
            }
            if (tp.touched()) {
                p.setTakeProfit(tp.value());
            }
            if (sl.touched()) {
                p.setStopLoss(sl.value());
            }
            if (tp.touched() || sl.touched()) {
                p.setTpslUpdatedAt(clock.instant());
                positions.save(p);
            }
            return describe(p, last);
        });
    }

    /** Back to the starting balance, with no positions, no orders and an empty history. */
    public Map<String, Object> reset(User user) {
        created(user);
        inTx(() -> {
            DemoAccount a = account(user);
            positions.deleteByUserId(user.getId());
            orders.deleteByUserId(user.getId());
            a.setBalance(STARTING_BALANCE);
            a.setResetAt(clock.instant());
            return accounts.save(a);
        });
        return balance(user);
    }

    // ---- the matcher's side ----------------------------------------------------------------------------------

    /** The markets to watch, with whose they are: those with open orders, and perpetual positions. */
    public List<DemoMarketRef> watchList() {
        List<DemoMarketRef> out = new ArrayList<>(orders.findOpenMarkets());
        out.addAll(positions.findLinearMarkets());
        return out;
    }

    /** Processes one account with the quotes read (in its own transaction); nothing when it has no account. */
    public void match(Long userId, Map<String, DemoQuotes.Quote> qs) {
        inTx(() -> accounts.lockByUserId(userId).map(a -> process(a, qs)));
    }

    // ---- placing an order ------------------------------------------------------------------------------------

    private DemoOrder place(AccountState s, Ticket t, DemoQuotes.Quote q) {
        boolean perp = linear(t.category());
        DemoOrder o = order(s, t.category(), t.symbol(), t.side(), t.limit() ? "Limit" : "Market", t.qty());
        if (perp) {
            o.setReduceOnly(t.reduceOnly());
            o.setLeverage(t.reduceOnly() ? null : t.leverage());
            o.setTakeProfit(t.takeProfit());
            o.setStopLoss(t.stopLoss());
        }
        if (t.limit()) {
            o.setPrice(t.price());
            o.setTimeInForce(t.timeInForce());
        }
        DemoPosition held = s.position(t.category(), t.symbol());
        if (t.reduceOnly() && (held == null || held.getSide().equals(t.side()))) {
            reject(s, o, "Reduce-only: no position to reduce");
            return orders.save(o);
        }
        boolean buy = "Buy".equals(t.side());
        boolean marketable = !t.limit() || (buy ? t.price().compareTo(q.ask()) >= 0 : t.price().compareTo(q.bid()) <= 0);
        if (marketable && POST_ONLY.equals(t.timeInForce())) {
            finish(s, o, CANCELLED, "Post-only order would have filled immediately");
            return orders.save(o);
        }
        if (marketable) {
            if (t.reduceOnly()) {
                o.setQty(o.getQty().min(held.getSize()));
            }
            BigDecimal price = q.fill(t.side());
            String refused = perp
                    ? perp(s, t.market(), o, price, PERP_FEE, t.leverage(), available(s, null), "Insufficient available balance")
                    : spot(s, t.market(), o, price, SPOT_FEE, available(s, null), freeCoins(s, t.category(), t.symbol(), null), "Insufficient balance");
            if (refused != null) {
                reject(s, o, refused);
            }
            return orders.save(o);
        }
        String refused = null;
        if (t.reduceOnly()) {
            BigDecimal room = held.getSize().subtract(sum(s.orders(t.category(), t.symbol()).stream().filter(DemoTradingService::reduceOnly)));
            if (room.signum() <= 0) {
                refused = "Reduce-only: no position to reduce";
            } else {
                o.setQty(o.getQty().min(room));
            }
        } else if (perp) {
            List<DemoOrder> before = s.orders(t.category(), t.symbol());
            List<DemoOrder> after = new ArrayList<>(before);
            after.add(o);
            Map<DemoOrder, BigDecimal> parts = new IdentityHashMap<>();
            BigDecimal extra = orderIM(t.category(), held, after, parts).subtract(orderIM(t.category(), held, before, null));
            if (parts.get(o).signum() > 0 && extra.compareTo(available(s, null)) > 0) {
                refused = "Insufficient available balance";
            }
        } else if (buy) {
            if (t.qty().multiply(t.price()).multiply(BigDecimal.ONE.add(SPOT_FEE)).compareTo(available(s, null)) > 0) {
                refused = "Insufficient available balance";
            }
        } else if (t.qty().compareTo(freeCoins(s, t.category(), t.symbol(), null)) > 0) {
            refused = "Insufficient " + t.market().base();
        }
        if (refused != null) {
            reject(s, o, refused);
            return orders.save(o);
        }
        finish(s, o, NEW, null);
        orders.save(o);
        s.open.add(o);
        return o;
    }

    /**
     * Fills o in full at price on its perpetual market (fee rate feeRate), opening a new position with
     * leverage; answers why not (short of funds, o left untouched) or null once filled. Applies the order's
     * TP/SL to the position it leaves and cancels the reduce-only orders of a position it closes or flips.
     */
    private String perp(AccountState s, DemoQuotes.Market market, DemoOrder o, BigDecimal price, BigDecimal feeRate, int leverage,
                        BigDecimal available, String shortOfFunds) {
        DemoAccount a = s.account;
        DemoPosition held = s.position(o.getCategory(), o.getSymbol());
        BigDecimal qty = o.getQty();
        BigDecimal value = qty.multiply(price);
        BigDecimal fee = scaled(value.multiply(feeRate));
        boolean adding = held != null && held.getSide().equals(o.getSide());
        BigDecimal closing = held == null || adding ? BigDecimal.ZERO : qty.min(held.getSize());
        BigDecimal opening = qty.subtract(closing);
        int lev = adding ? held.getLeverage() : leverage;

        if (opening.signum() > 0) {
            BigDecimal need = divide(opening.multiply(price), lev).add(fee);
            BigDecimal freed = closing.signum() > 0 ? margin(held, closing) : BigDecimal.ZERO;
            if (need.compareTo(available.add(freed)) > 0) {
                return shortOfFunds;
            }
        }
        BigDecimal realised = closing.signum() > 0 ? pnl(held, price, closing) : BigDecimal.ZERO;
        a.setBalance(a.getBalance().add(realised).subtract(fee));

        DemoPosition left = null; // the position on the order's side it leaves, if any
        boolean ended = false;    // the old position closed in full or flipped
        if (held == null) {
            left = position(a.getUser().getId(), market, o.getSide(), qty, price, lev);
            touch(s, left);
            positions.save(left);
            s.positions.add(left);
        } else if (adding) {
            BigDecimal size = held.getSize().add(qty);
            held.setAvgPrice(scaled(held.getSize().multiply(held.getAvgPrice()).add(value).divide(size, SCALE, RoundingMode.HALF_UP)));
            held.setSize(size);
            touch(s, held);
            positions.save(held);
            left = held;
        } else if (closing.compareTo(held.getSize()) < 0) {
            held.setSize(held.getSize().subtract(closing));
            touch(s, held);
            positions.save(held);
        } else if (opening.signum() > 0) {
            held.setSide(o.getSide());
            held.setSize(opening);
            held.setAvgPrice(price);
            held.setLeverage(leverage);
            touch(s, held);
            if (held.getTakeProfit() != null || held.getStopLoss() != null) {
                held.setTakeProfit(null);
                held.setStopLoss(null);
                held.setTpslUpdatedAt(s.now);
            }
            positions.save(held);
            left = held;
            ended = true;
        } else {
            removePosition(s, held);
            ended = true;
        }
        if (left != null && (o.getTakeProfit() != null || o.getStopLoss() != null)) {
            if (o.getTakeProfit() != null) {
                left.setTakeProfit(o.getTakeProfit());
            }
            if (o.getStopLoss() != null) {
                left.setStopLoss(o.getStopLoss());
            }
            left.setTpslUpdatedAt(s.now);
            positions.save(left);
        }
        fill(s, o, price, value, fee, realised);
        if (ended) {
            cancelReduceOnly(s, o.getCategory(), o.getSymbol(), "Position closed");
        }
        return null;
    }

    /** Fills o at price on its spot market, or answers why not: USDT short (buy) or coins not free (sell). */
    private String spot(AccountState s, DemoQuotes.Market market, DemoOrder o, BigDecimal price, BigDecimal feeRate, BigDecimal available,
                        BigDecimal free, String shortOfUsdt) {
        DemoAccount a = s.account;
        DemoPosition held = s.position(o.getCategory(), o.getSymbol());
        BigDecimal qty = o.getQty();
        BigDecimal value = qty.multiply(price);
        BigDecimal fee = scaled(value.multiply(feeRate));
        if ("Buy".equals(o.getSide())) {
            if (value.add(fee).compareTo(available) > 0) {
                return shortOfUsdt;
            }
            a.setBalance(a.getBalance().subtract(value).subtract(fee));
            if (held == null) {
                DemoPosition p = position(a.getUser().getId(), market, "Buy", qty, price, 1);
                touch(s, p);
                positions.save(p);
                s.positions.add(p);
            } else {
                BigDecimal size = held.getSize().add(qty);
                held.setAvgPrice(scaled(held.getSize().multiply(held.getAvgPrice()).add(value).divide(size, SCALE, RoundingMode.HALF_UP)));
                held.setSize(size);
                touch(s, held);
                positions.save(held);
            }
            fill(s, o, price, value, fee, BigDecimal.ZERO);
            return null;
        }
        if (held == null || free.compareTo(qty) < 0) {
            return "Insufficient " + market.base();
        }
        BigDecimal realised = scaled(price.subtract(held.getAvgPrice()).multiply(qty));
        a.setBalance(a.getBalance().add(value).subtract(fee));
        held.setSize(held.getSize().subtract(qty));
        if (held.getSize().signum() == 0) {
            removePosition(s, held);
        } else {
            touch(s, held);
            positions.save(held);
        }
        fill(s, o, price, value, fee, realised);
        return null;
    }

    // ---- process: resting orders, TP/SL and liquidation ----------------------------------------------------------

    /**
     * Brings the account up to date with the quotes (by market key): fills the resting orders the price has
     * reached, closes positions at their take profit / stop loss, liquidates. Per market (by category, then
     * symbol; a market without a quote is skipped) the crossed event farthest from the last price goes first
     * (ties: orders in fill priority, then TP/SL, then liquidation), then the state is looked at again, until
     * nothing is crossed. Must run after the account lock: it loads the positions and open orders itself and
     * answers them as they stand afterwards.
     */
    AccountState process(DemoAccount a, Map<String, DemoQuotes.Quote> qs) {
        Long userId = a.getUser().getId();
        AccountState s = new AccountState(a, new ArrayList<>(positions.findByUserIdOrderByIdAsc(userId)),
                new ArrayList<>(orders.findByUserIdAndStatusOrderByIdAsc(userId, NEW)), clock.instant());
        TreeMap<String, String[]> markets = new TreeMap<>();
        s.positions.forEach(p -> markets.put(p.getCategory() + "\u0000" + p.getSymbol(), new String[]{p.getCategory(), p.getSymbol()}));
        s.open.forEach(o -> markets.put(o.getCategory() + "\u0000" + o.getSymbol(), new String[]{o.getCategory(), o.getSymbol()}));
        for (String[] m : markets.values()) { // every mark first: a fill's funds check values the later markets too
            DemoQuotes.Quote q = qs.get(key(m[0], m[1]));
            if (q == null) {
                // no live price this time: value it at its last good price rather than its entry (a loss still counts);
                // nothing fills, closes or is liquidated at that price (the loop below uses live quotes only)
                q = quotes.lastGood(m[0], m[1]);
            }
            if (q != null) {
                s.marks.put(key(m[0], m[1]), q.last());
            } else if (linear(m[0]) && s.position(m[0], m[1]) != null) {
                s.unpriced.add(m[1]); // its loss can't be counted at all: nothing that takes funds fills this run
            }
        }
        for (String[] m : markets.values()) {
            DemoQuotes.Quote q = qs.get(key(m[0], m[1]));
            if (q == null) {
                continue;
            }
            for (Event e = next(s, m[0], m[1], q); e != null; e = next(s, m[0], m[1], q)) {
                switch (e.kind()) {
                    case "Limit" -> fillResting(s, e.order());
                    case "Liquidation" -> liquidate(s, s.position(m[0], m[1]), e.price());
                    default -> closeAt(s, s.position(m[0], m[1]), e.price(), e.kind());
                }
            }
        }
        accounts.save(a);
        return s;
    }

    /** The crossed event the price reached first in the market, or null when nothing is crossed. */
    private static Event next(AccountState s, String category, String symbol, DemoQuotes.Quote q) {
        BigDecimal last = q.last();
        List<Event> crossed = new ArrayList<>();
        DemoPosition p = s.position(category, symbol);
        // a position whose side, size or entry changed after this price was read is neither liquidated nor closed by it,
        // unless this very run changed it: the run works through the price path that quote shows
        if (p != null && linear(p) && (q.at() == null || p.getUpdatedAt() == null || s.touched.contains(p) || !p.getUpdatedAt().isAfter(q.at()))) {
            boolean isLong = long_(p);
            BigDecimal liq = liqPrice(p);
            if (isLong ? last.compareTo(liq) <= 0 : last.compareTo(liq) >= 0) {
                crossed.add(new Event(2, liq, null, "Liquidation"));
            }
            if (q.at() == null || p.getTpslUpdatedAt() == null || !p.getTpslUpdatedAt().isAfter(q.at())) {
                BigDecimal tp = p.getTakeProfit(), sl = p.getStopLoss();
                if (tp != null && (isLong ? last.compareTo(tp) >= 0 : last.compareTo(tp) <= 0)) {
                    crossed.add(new Event(1, tp, null, "TakeProfit"));
                }
                if (sl != null && (isLong ? last.compareTo(sl) <= 0 : last.compareTo(sl) >= 0)) {
                    crossed.add(new Event(1, sl, null, "StopLoss"));
                }
            }
        }
        for (DemoOrder o : s.orders(category, symbol)) {
            if (q.at() != null && o.getCreatedAt().isAfter(q.at())) {
                continue; // placed after this price was read
            }
            if (!s.unpriced.isEmpty() && takesFunds(s, o.getCategory(), o.getSymbol(), o.getSide(), o.getQty(), reduceOnly(o))) {
                continue; // a position has no price, so the funds check can't be trusted: it stays New for a later run
            }
            BigDecimal price = o.getPrice();
            boolean hit = "Buy".equals(o.getSide())
                    ? q.ask().compareTo(price) <= 0 || last.compareTo(price) < 0
                    : q.bid().compareTo(price) >= 0 || last.compareTo(price) > 0;
            if (hit) {
                crossed.add(new Event(0, price, o, "Limit"));
            }
        }
        return crossed.stream().min((x, y) -> {
            int c = x.price().subtract(last).abs().compareTo(y.price().subtract(last).abs());
            if (c != 0) {
                return -c;
            }
            c = Integer.compare(x.rank(), y.rank());
            return c != 0 || x.order() == null ? c : fillPriority(x.order(), y.order());
        }).orElse(null);
    }

    /** A resting order the price reached: fills in full at its price as a maker, or is cancelled. */
    private void fillResting(AccountState s, DemoOrder o) {
        s.open.remove(o); // the funds check counts the other orders only
        DemoQuotes.Market market = quotes.market(o.getCategory(), o.getSymbol());
        String refused;
        if (linear(o.getCategory())) {
            DemoPosition held = s.position(o.getCategory(), o.getSymbol());
            if (reduceOnly(o)) {
                if (held == null || held.getSide().equals(o.getSide())) {
                    cancel(s, o, "Position closed");
                    return;
                }
                o.setQty(o.getQty().min(held.getSize()));
            }
            BigDecimal available = available(s, null);
            if (!reduceOnly(o)) {
                // the market's other orders are held against the position this fill leaves, not the one before it:
                // a bracket's other side may only close the position once this side has filled
                List<DemoOrder> others = s.orders(o.getCategory(), o.getSymbol());
                available = available.add(orderIM(o.getCategory(), held, others, null))
                        .subtract(orderIM(o.getCategory(), afterFill(held, o), others, null));
            }
            refused = perp(s, market, o, o.getPrice(), PERP_MAKER_FEE, leverage(o), available, "Insufficient available balance");
        } else {
            refused = spot(s, market, o, o.getPrice(), SPOT_FEE, available(s, null), freeCoins(s, o.getCategory(), o.getSymbol(), null),
                    "Insufficient available balance");
        }
        if (refused != null) {
            cancel(s, o, refused);
        } else {
            orders.save(o);
        }
    }

    /**
     * The side, size and leverage of the perpetual position filling o in full would leave (null: none), as a
     * throwaway position for orderIM; the real change is perp()'s.
     */
    private static DemoPosition afterFill(DemoPosition held, DemoOrder o) {
        String side = o.getSide();
        BigDecimal size = o.getQty();
        int lev = leverage(o);
        if (held != null && held.getSide().equals(side)) {
            size = held.getSize().add(size);
            lev = held.getLeverage();
        } else if (held != null) {
            int c = held.getSize().compareTo(size);
            if (c == 0) {
                return null;
            }
            if (c > 0) {
                side = held.getSide();
                size = held.getSize().subtract(size);
                lev = held.getLeverage();
            } else {
                size = size.subtract(held.getSize());
            }
        }
        DemoPosition p = new DemoPosition();
        p.setSide(side);
        p.setSize(size);
        p.setLeverage(lev);
        return p;
    }

    /** Closes the whole position at its take profit / stop loss price, as a taker. */
    private void closeAt(AccountState s, DemoPosition p, BigDecimal trigger, String kind) {
        DemoAccount a = s.account;
        BigDecimal qty = p.getSize();
        BigDecimal value = qty.multiply(trigger);
        BigDecimal fee = scaled(value.multiply(PERP_FEE));
        BigDecimal realised = pnl(p, trigger, qty);
        a.setBalance(a.getBalance().add(realised).subtract(fee));
        DemoOrder o = order(s, p.getCategory(), p.getSymbol(), long_(p) ? "Sell" : "Buy", "Market", qty);
        o.setReduceOnly(true);
        o.setStopOrderType(kind);
        o.setTriggerPrice(trigger);
        fill(s, o, trigger, value, fee, realised);
        orders.save(o);
        removePosition(s, p);
        cancelReduceOnly(s, p.getCategory(), p.getSymbol(), "Position closed");
    }

    /** Closes the position at its liquidation price with the loss, no fee; cancels the orders that would add to it. */
    private void liquidate(AccountState s, DemoPosition p, BigDecimal liq) {
        DemoAccount a = s.account;
        BigDecimal realised = pnl(p, liq, p.getSize());
        a.setBalance(a.getBalance().add(realised));
        DemoOrder o = order(s, p.getCategory(), p.getSymbol(), long_(p) ? "Sell" : "Buy", "Liquidation", p.getSize());
        fill(s, o, liq, p.getSize().multiply(liq), BigDecimal.ZERO, realised);
        orders.save(o);
        removePosition(s, p);
        for (DemoOrder other : s.orders(p.getCategory(), p.getSymbol())) {
            if (reduceOnly(other) || other.getSide().equals(p.getSide())) {
                cancel(s, other, "Liquidation");
            }
        }
    }

    // ---- funds -----------------------------------------------------------------------------------------------

    /**
     * Wallet balance plus unrealised profit and loss, minus the margin of open perpetual positions and the
     * margin held for open orders (leaving out one order: the one about to fill).
     */
    private static BigDecimal available(AccountState s, DemoOrder without) {
        BigDecimal v = s.account.getBalance();
        for (DemoPosition p : s.positions) {
            if (linear(p)) {
                v = v.add(pnl(p, s.mark(p), p.getSize())).subtract(margin(p, p.getSize()));
            }
        }
        return v.subtract(totalOrderIM(s, without));
    }

    /** The margin held for all open orders, market by market. */
    private static BigDecimal totalOrderIM(AccountState s, DemoOrder without) {
        Map<String, List<DemoOrder>> byMarket = new LinkedHashMap<>();
        for (DemoOrder o : s.open) {
            if (o != without) {
                byMarket.computeIfAbsent(key(o.getCategory(), o.getSymbol()), k -> new ArrayList<>()).add(o);
            }
        }
        BigDecimal total = BigDecimal.ZERO;
        for (List<DemoOrder> list : byMarket.values()) {
            DemoOrder first = list.get(0);
            total = total.add(orderIM(first.getCategory(), s.position(first.getCategory(), first.getSymbol()), list, null));
        }
        return total;
    }

    /**
     * The margin held for one market's open orders. Spot: the buy orders' value plus fee. Perpetual: per side,
     * initial margin of the part of each order that would open a position plus a taker fee on all of it; on the
     * side opposite the position the orders close it first (in fill priority; the position less what reduce-only
     * orders already close). Both sides can't open at once, so the larger side counts. parts, when given,
     * receives each order's opening part.
     */
    static BigDecimal orderIM(String category, DemoPosition held, List<DemoOrder> list, Map<DemoOrder, BigDecimal> parts) {
        if (!"linear".equals(category)) {
            BigDecimal v = BigDecimal.ZERO;
            for (DemoOrder o : list) {
                if ("Buy".equals(o.getSide())) {
                    v = v.add(o.getQty().multiply(o.getPrice()).multiply(BigDecimal.ONE.add(SPOT_FEE)));
                }
                if (parts != null) {
                    parts.put(o, o.getQty());
                }
            }
            return scaled(v);
        }
        BigDecimal closingOrders = sum(list.stream().filter(DemoTradingService::reduceOnly));
        BigDecimal worst = BigDecimal.ZERO;
        for (String side : SIDES) {
            boolean netted = held != null && !held.getSide().equals(side);
            BigDecimal credit = netted ? held.getSize().subtract(closingOrders).max(BigDecimal.ZERO) : BigDecimal.ZERO;
            BigDecimal cost = BigDecimal.ZERO;
            List<DemoOrder> mine = list.stream().filter(o -> !reduceOnly(o) && side.equals(o.getSide()))
                    .sorted(DemoTradingService::fillPriority).toList();
            for (DemoOrder o : mine) {
                int lev = held != null && !netted ? held.getLeverage() : leverage(o);
                BigDecimal value = o.getQty().multiply(o.getPrice());
                BigDecimal open = o.getQty().subtract(credit).max(BigDecimal.ZERO);
                credit = credit.subtract(o.getQty()).max(BigDecimal.ZERO);
                cost = cost.add(divide(open.multiply(o.getPrice()), lev)).add(value.multiply(PERP_FEE));
                if (parts != null) {
                    parts.put(o, open);
                }
            }
            worst = worst.max(cost);
        }
        if (parts != null) {
            list.stream().filter(DemoTradingService::reduceOnly).forEach(o -> parts.put(o, BigDecimal.ZERO));
        }
        return scaled(worst);
    }

    /** Coins held in the spot market less those locked in open sell orders (leaving out one order). */
    private static BigDecimal freeCoins(AccountState s, String category, String symbol, DemoOrder without) {
        DemoPosition held = s.position(category, symbol);
        return (held == null ? BigDecimal.ZERO : held.getSize()).subtract(lockedCoins(s, category, symbol, without));
    }

    private static BigDecimal lockedCoins(AccountState s, String category, String symbol, DemoOrder without) {
        return sum(s.orders(category, symbol).stream().filter(o -> o != without && "Sell".equals(o.getSide())));
    }

    /** Sells by price low to high, buys high to low; then the oldest first. */
    static int fillPriority(DemoOrder x, DemoOrder y) {
        if (x.getSide().equals(y.getSide())) {
            int c = x.getPrice().compareTo(y.getPrice());
            if (c != 0) {
                return "Buy".equals(x.getSide()) ? -c : c;
            }
        }
        int c = x.getCreatedAt().compareTo(y.getCreatedAt());
        if (c != 0) {
            return c;
        }
        return Comparator.nullsLast(Comparator.<Long>naturalOrder()).compare(x.getId(), y.getId());
    }

    // ---- the rules -----------------------------------------------------------------------------------------

    /** The price at which the position's margin is gone but for the maintenance margin. */
    static BigDecimal liqPrice(DemoPosition p) {
        BigDecimal f = BigDecimal.ONE.divide(BigDecimal.valueOf(p.getLeverage()), SCALE, RoundingMode.HALF_UP);
        BigDecimal factor = long_(p) ? BigDecimal.ONE.subtract(f).add(MAINTENANCE) : BigDecimal.ONE.add(f).subtract(MAINTENANCE);
        return scaled(p.getAvgPrice().multiply(factor).max(BigDecimal.ZERO));
    }

    /** Profit or loss of closing qty of the position at price. */
    static BigDecimal pnl(DemoPosition p, BigDecimal price, BigDecimal qty) {
        BigDecimal move = price.subtract(p.getAvgPrice());
        return scaled((long_(p) ? move : move.negate()).multiply(qty));
    }

    private static BigDecimal margin(DemoPosition p, BigDecimal qty) {
        return divide(qty.multiply(p.getAvgPrice()), p.getLeverage());
    }

    private static boolean linear(DemoPosition p) {
        return linear(p.getCategory());
    }

    private static boolean linear(String category) {
        return "linear".equals(category);
    }

    private static boolean long_(DemoPosition p) {
        return "Buy".equals(p.getSide());
    }

    private static boolean reduceOnly(DemoOrder o) {
        return Boolean.TRUE.equals(o.getReduceOnly());
    }

    /**
     * Whether filling an order would take funds from the available balance: a spot buy, or a perpetual order that
     * is not reduce-only and goes beyond closing the position held (adds to it, opens one, or flips it). A pure
     * close or a spot sell takes none.
     */
    private static boolean takesFunds(AccountState s, String category, String symbol, String side, BigDecimal qty, boolean reduceOnly) {
        if (!linear(category)) {
            return "Buy".equals(side);
        }
        if (reduceOnly) {
            return false;
        }
        DemoPosition held = s.position(category, symbol);
        return held == null || held.getSide().equals(side) || qty.compareTo(held.getSize()) > 0;
    }

    private static int leverage(DemoOrder o) {
        return o.getLeverage() == null ? DEFAULT_LEVERAGE : o.getLeverage();
    }

    // ---- checks --------------------------------------------------------------------------------------------

    /** The order's own fields, checked before any quote or lock (400 when malformed). */
    private Ticket check(OrderRequest req) {
        if (req == null) {
            throw bad("Missing order");
        }
        String category = checkCategory(req.category());
        String symbol = checkSymbol(req.symbol());
        if (!SIDES.contains(req.side())) {
            throw bad("Side must be Buy or Sell");
        }
        BigDecimal qty;
        try {
            qty = new BigDecimal(req.qty() == null ? "" : req.qty().trim());
        } catch (NumberFormatException e) {
            throw bad("Enter a quantity");
        }
        if (qty.signum() <= 0) {
            throw bad("The quantity must be more than zero");
        }
        fits(qty, "The quantity");
        boolean perp = linear(category);
        if (!perp && req.leverage() != null) {
            throw bad("Leverage is for perpetuals only");
        }
        int leverage = req.leverage() == null ? DEFAULT_LEVERAGE : req.leverage();
        if (leverage < 1 || leverage > MAX_LEVERAGE) {
            throw bad("Leverage must be 1x to " + MAX_LEVERAGE + "x");
        }
        String type = blank(req.orderType()) ? "Market" : req.orderType().trim();
        if (!type.equals("Market") && !type.equals("Limit")) {
            throw bad("Order type must be Market or Limit");
        }
        boolean limit = type.equals("Limit");
        String tif = null;
        BigDecimal price = null;
        if (limit) {
            tif = blank(req.timeInForce()) ? GTC : req.timeInForce().trim();
            if (!tif.equals(GTC) && !tif.equals(POST_ONLY)) {
                throw bad("Time in force must be GTC or PostOnly");
            }
            try {
                price = new BigDecimal(req.price() == null ? "" : req.price().trim());
            } catch (NumberFormatException e) {
                throw bad("Enter a price");
            }
            if (price.signum() <= 0) {
                throw bad("The price must be more than zero");
            }
            fits(price, "The price");
        } else if (!blank(req.timeInForce())) {
            throw bad("Time in force is for limit orders only");
        } else if (!blank(req.price())) {
            throw bad("A price is for limit orders only");
        }
        boolean reduceOnly = Boolean.TRUE.equals(req.reduceOnly());
        if (!perp && reduceOnly) {
            throw bad("Reduce-only is for perpetuals only");
        }
        if (!perp && (!blank(req.takeProfit()) || !blank(req.stopLoss()))) {
            throw bad("TP/SL is for perpetuals only");
        }
        DemoQuotes.Market market = quotes.market(category, symbol);
        Change tp = change(req.takeProfit(), "Take profit", market);
        Change sl = change(req.stopLoss(), "Stop loss", market);
        if (reduceOnly && (tp.value() != null || sl.value() != null)) {
            throw bad("TP/SL can't be combined with reduce-only");
        }
        qty = qty.stripTrailingZeros();
        if (qty.scale() > market.sizeDecimals()) {
            throw bad(symbol + " trades in steps of " + BigDecimal.ONE.movePointLeft(market.sizeDecimals()).toPlainString());
        }
        if (limit) {
            onTick(price, "Price", market);
        }
        return new Ticket(category, symbol, req.side(), qty, leverage, limit, price, tif, reduceOnly, tp.value(), sl.value(), market);
    }

    /** The checks against the live quote: the limit price band, and TP/SL on the right side of the price. */
    private static void checkPrices(Ticket t, DemoQuotes.Quote q) {
        boolean buy = "Buy".equals(t.side());
        if (t.limit()) {
            BigDecimal tick = t.market().tickSize();
            if (buy) {
                BigDecimal max = q.last().multiply(BAND_UP).divide(tick, 0, RoundingMode.FLOOR).multiply(tick);
                if (t.price().compareTo(max) > 0) {
                    throw bad("Buy price can be at most " + fmt(max));
                }
            } else {
                BigDecimal min = q.last().multiply(BAND_DOWN).divide(tick, 0, RoundingMode.CEILING).multiply(tick);
                if (t.price().compareTo(min) < 0) {
                    throw bad("Sell price must be at least " + fmt(min));
                }
            }
        }
        BigDecimal ref = !t.limit() ? q.fill(t.side()) : buy ? t.price().min(q.ask()) : t.price().max(q.bid());
        BigDecimal tp = t.takeProfit(), sl = t.stopLoss();
        if (buy && tp != null && tp.compareTo(ref) <= 0) {
            throw bad("TP must be above the price for Buy/Long");
        }
        if (buy && sl != null && sl.compareTo(ref) >= 0) {
            throw bad("SL must be below the price for Buy/Long");
        }
        if (!buy && tp != null && tp.compareTo(ref) >= 0) {
            throw bad("TP must be below the price for Sell/Short");
        }
        if (!buy && sl != null && sl.compareTo(ref) <= 0) {
            throw bad("SL must be above the price for Sell/Short");
        }
    }

    /** A TP/SL field: null untouched, "" or "0" cleared, else a price above zero on the market's tick. */
    private static Change change(String raw, String what, DemoQuotes.Market market) {
        if (raw == null) {
            return new Change(false, null);
        }
        if (raw.isBlank()) {
            return new Change(true, null);
        }
        BigDecimal v;
        try {
            v = new BigDecimal(raw.trim());
        } catch (NumberFormatException e) {
            throw bad(what + " must be a price");
        }
        if (v.signum() == 0) {
            return new Change(true, null);
        }
        if (v.signum() < 0) {
            throw bad(what + " must be more than zero");
        }
        fits(v, what);
        onTick(v, what, market);
        return new Change(true, v);
    }

    /** The order columns hold at most 20 digits before the decimal point (numeric(30,10)). */
    private static void fits(BigDecimal v, String what) {
        if (v.precision() - v.scale() > 20) {
            throw bad(what + " is too large");
        }
    }

    private static void onTick(BigDecimal v, String what, DemoQuotes.Market market) {
        if (v.remainder(market.tickSize()).signum() != 0) {
            throw bad(what + " must be in steps of " + market.tickSize().toPlainString());
        }
    }

    // ---- helpers -------------------------------------------------------------------------------------------

    /**
     * The quotes a request needs, read before the lock: the order's own market (which must have one), every market
     * something can happen in (perpetual positions and open orders), and with holdings also the spot coins held,
     * which only the balance values. They are fetched side by side (see fetch); a market with no price right now,
     * or none within the wait, is left out and processed next time.
     */
    private Map<String, DemoQuotes.Quote> prefetch(Long userId, String category, String symbol, boolean holdings) {
        List<DemoMarketRef> refs = new ArrayList<>();
        for (DemoMarketRef r : positions.findMarketsOf(userId)) {
            if (holdings || "linear".equals(r.category())) {
                refs.add(r);
            }
        }
        refs.addAll(orders.findOpenMarketsOf(userId));
        return fetch(refs, category, symbol);
    }

    /**
     * The live quotes of the markets (each fetched once, side by side on the quote pool), for the matcher: a market
     * with no price right now, or none within the wait, is left out.
     */
    public Map<String, DemoQuotes.Quote> fetchQuotes(Collection<DemoMarketRef> refs) {
        return fetch(refs, null, null);
    }

    /**
     * Fetches the markets' quotes side by side, waiting about 1.5 s at most (quoteWait) for them: a slow exchange
     * must not keep a request (and its database connection) waiting. The own market (symbol, if any) is fetched on
     * this thread meanwhile, as long as it takes; with no price for it the request fails. The answer is a copy:
     * a late quote doesn't change it afterwards.
     */
    private Map<String, DemoQuotes.Quote> fetch(Collection<DemoMarketRef> refs, String category, String symbol) {
        Map<String, DemoQuotes.Quote> out = new ConcurrentHashMap<>();
        Set<String> asked = new HashSet<>();
        if (symbol != null) {
            asked.add(key(category, symbol));
        }
        List<CompletableFuture<Void>> jobs = new ArrayList<>();
        for (DemoMarketRef r : refs) {
            if (!asked.add(r.key())) {
                continue;
            }
            jobs.add(CompletableFuture.runAsync(() -> {
                try {
                    quotes.market(r.category(), r.symbol());
                    out.put(r.key(), quotes.quote(r.category(), r.symbol()));
                } catch (RuntimeException e) {
                    // no price for it right now (DemoQuotes logs outages once)
                }
            }, fetcher));
        }
        CompletableFuture<Void> wave = CompletableFuture.allOf(jobs.toArray(CompletableFuture[]::new))
                .completeOnTimeout(null, quoteWait.toMillis(), TimeUnit.MILLISECONDS);
        if (symbol != null) {
            out.put(key(category, symbol), quotes.quote(category, symbol));
        }
        wave.join();
        return new HashMap<>(out);
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.execute(status -> work.get());
    }

    /**
     * Transactions that start from the rows as they are: under open-in-view a request's EntityManager outlives
     * each transaction, and an entity an earlier one loaded would otherwise be answered as it was then (and written
     * back over what the matcher committed meanwhile). Nothing is pending between transactions, so clearing loses
     * nothing.
     */
    static TransactionOperations fresh(TransactionOperations tx, EntityManager em) {
        return new TransactionOperations() {
            @Override
            public <T> T execute(TransactionCallback<T> action) {
                return tx.execute(status -> {
                    em.clear();
                    return action.doInTransaction(status);
                });
            }
        };
    }

    /**
     * Makes the user's account on first use, in a transaction of its own and before the usual lock-first one:
     * with no row there is nothing to lock, so the first requests of a first visit may all try to insert it. The
     * unique user_id lets one win; the others' DataIntegrityViolationException just means it exists now.
     */
    private void created(User user) {
        if (accounts.existsByUserId(user.getId())) {
            return;
        }
        try {
            inTx(() -> {
                DemoAccount a = new DemoAccount();
                a.setUser(user);
                a.setBalance(STARTING_BALANCE);
                a.setCreatedAt(clock.instant());
                return accounts.saveAndFlush(a);
            });
        } catch (DataIntegrityViolationException e) {
            // made by a request running at the same time
        }
    }

    /** The account, locked until the transaction ends (made by created() first; made here too if it is missing). */
    private DemoAccount account(User user) {
        return accounts.lockByUserId(user.getId()).orElseGet(() -> {
            DemoAccount a = new DemoAccount();
            a.setUser(user);
            a.setBalance(STARTING_BALANCE);
            a.setCreatedAt(clock.instant());
            return accounts.save(a);
        });
    }

    static String key(String category, String symbol) {
        return DemoMarketRef.key(category, symbol);
    }

    private DemoOrder order(AccountState s, String category, String symbol, String side, String type, BigDecimal qty) {
        DemoOrder o = new DemoOrder();
        o.setUserId(s.account.getUser().getId());
        o.setOrderId("demo-" + UUID.randomUUID().toString().replace("-", ""));
        o.setCategory(category);
        o.setSymbol(symbol);
        o.setSide(side);
        o.setOrderType(type);
        o.setQty(qty);
        o.setFilledQty(BigDecimal.ZERO);
        o.setValue(BigDecimal.ZERO);
        o.setFee(BigDecimal.ZERO);
        o.setRealisedPnl(BigDecimal.ZERO);
        o.setCreatedAt(s.stamp());
        return o;
    }

    /** A position changed by this run: updatedAt is the run's time, and the run's quotes still apply to it. */
    private static void touch(AccountState s, DemoPosition p) {
        p.setUpdatedAt(s.now);
        s.touched.add(p);
    }

    private void removePosition(AccountState s, DemoPosition p) {
        positions.delete(p);
        positions.flush(); // deletes run after inserts at flush time: a new position in this market must not clash
        s.positions.remove(p);
    }

    private void cancelReduceOnly(AccountState s, String category, String symbol, String why) {
        for (DemoOrder o : s.orders(category, symbol)) {
            if (reduceOnly(o)) {
                cancel(s, o, why);
            }
        }
    }

    private void cancel(AccountState s, DemoOrder o, String why) {
        finish(s, o, CANCELLED, why);
        orders.save(o);
        s.open.remove(o);
    }

    private static void fill(AccountState s, DemoOrder o, BigDecimal price, BigDecimal value, BigDecimal fee, BigDecimal realised) {
        o.setFilledQty(o.getQty());
        o.setAvgPrice(price);
        o.setValue(scaled(value));
        o.setFee(fee);
        o.setRealisedPnl(realised);
        finish(s, o, FILLED, null);
    }

    private static void reject(AccountState s, DemoOrder o, String why) {
        finish(s, o, REJECTED, why);
    }

    /** A status change; a row made in this run (not saved yet) keeps updatedAt = createdAt. */
    private static void finish(AccountState s, DemoOrder o, String status, String why) {
        o.setStatus(status);
        o.setRejectReason(why);
        o.setUpdatedAt(o.getId() == null ? o.getCreatedAt() : s.stamp());
    }

    private static DemoPosition position(Long userId, DemoQuotes.Market m, String side, BigDecimal qty, BigDecimal price, int leverage) {
        DemoPosition p = new DemoPosition();
        p.setUserId(userId);
        p.setCategory(m.category());
        p.setSymbol(m.symbol());
        p.setBase(m.base());
        p.setSide(side);
        p.setSize(qty);
        p.setAvgPrice(price);
        p.setLeverage(leverage);
        return p;
    }

    private static Map<String, Object> describe(DemoPosition p, BigDecimal mark) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("symbol", p.getSymbol());
        m.put("side", p.getSide());
        m.put("size", str(p.getSize()));
        m.put("avgPrice", str(p.getAvgPrice()));
        m.put("markPrice", str(mark));
        m.put("unrealisedPnl", money(pnl(p, mark, p.getSize())));
        m.put("leverage", String.valueOf(p.getLeverage()));
        m.put("liqPrice", str(liqPrice(p)));
        m.put("positionValue", money(p.getSize().multiply(mark)));
        m.put("positionIM", money(margin(p, p.getSize())));
        m.put("takeProfit", orZero(p.getTakeProfit()));
        m.put("stopLoss", orZero(p.getStopLoss()));
        return m;
    }

    private static Map<String, Object> describe(DemoOrder o) {
        boolean market = !"Limit".equals(o.getOrderType());
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("orderId", o.getOrderId());
        m.put("symbol", o.getSymbol());
        m.put("side", o.getSide());
        m.put("orderType", o.getOrderType());
        m.put("qty", str(o.getQty()));
        m.put("cumExecQty", str(o.getFilledQty()));
        m.put("avgPrice", orZero(o.getAvgPrice()));
        m.put("cumExecValue", money(o.getValue()));
        m.put("cumExecFee", str(o.getFee()));
        m.put("realisedPnl", money(o.getRealisedPnl()));
        m.put("orderStatus", o.getStatus());
        m.put("rejectReason", o.getRejectReason() == null ? "" : o.getRejectReason());
        m.put("createdTime", String.valueOf(o.getCreatedAt().toEpochMilli()));
        m.put("price", market ? "0" : orZero(o.getPrice()));
        m.put("timeInForce", market ? "IOC" : o.getTimeInForce() == null ? GTC : o.getTimeInForce());
        m.put("reduceOnly", reduceOnly(o));
        m.put("leverage", o.getLeverage() == null ? "" : String.valueOf(o.getLeverage()));
        m.put("takeProfit", orZero(o.getTakeProfit()));
        m.put("stopLoss", orZero(o.getStopLoss()));
        m.put("triggerPrice", orZero(o.getTriggerPrice()));
        m.put("stopOrderType", o.getStopOrderType() == null ? "" : o.getStopOrderType());
        m.put("leavesQty", str(o.getQty().subtract(o.getFilledQty())));
        m.put("updatedTime", String.valueOf((o.getUpdatedAt() == null ? o.getCreatedAt() : o.getUpdatedAt()).toEpochMilli()));
        return m;
    }

    private static BigDecimal sum(java.util.stream.Stream<DemoOrder> list) {
        return list.map(DemoOrder::getQty).reduce(BigDecimal.ZERO, BigDecimal::add);
    }

    private static BigDecimal divide(BigDecimal v, int by) {
        return v.divide(BigDecimal.valueOf(by), SCALE, RoundingMode.HALF_UP);
    }

    private static BigDecimal scaled(BigDecimal v) {
        return v.setScale(SCALE, RoundingMode.HALF_UP);
    }

    private static String str(BigDecimal v) {
        return v.stripTrailingZeros().toPlainString();
    }

    private static String orZero(BigDecimal v) {
        return v == null ? "0" : str(v);
    }

    private static String money(BigDecimal v) {
        return v.setScale(4, RoundingMode.HALF_UP).toPlainString();
    }

    /** A price for a message: 52,976.6. */
    private static String fmt(BigDecimal v) {
        DecimalFormat f = new DecimalFormat("#,##0.##########", DecimalFormatSymbols.getInstance(Locale.US));
        return f.format(v);
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    private static String checkCategory(String category) {
        if (category == null || !CATEGORIES.contains(category)) {
            throw bad("Category must be linear or spot");
        }
        return category;
    }

    private static String checkSymbol(String symbol) {
        String s = symbol == null ? "" : symbol.trim().toUpperCase(Locale.ROOT);
        if (!SYMBOL.matcher(s).matches()) {
            throw bad("Unknown symbol");
        }
        return s;
    }

    private static ResponseStatusException bad(String why) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, why);
    }
}
