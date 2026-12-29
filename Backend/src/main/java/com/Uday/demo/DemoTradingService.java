package com.Uday.demo;

import com.Uday.model.User;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.PageRequest;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Clock;
import java.util.*;
import java.util.regex.Pattern;

/**
 * Demo trading: market orders on perpetuals (long and short, with leverage) and spot, filled at the live price
 * (best ask for a buy, best bid for a sell) with play USDT. Nothing is sent to an exchange.
 *
 * The rules, close to a USDT perpetual account in one-way mode:
 * - a buy adds to a long or reduces a short (a sell the other way); an order bigger than the position closes it
 *   and opens the other side with the rest;
 * - opening needs initial margin (value / leverage) plus the fee out of the available balance, which is the
 *   wallet balance plus unrealised profit and loss minus the margin of open positions;
 * - closing settles the realised profit or loss into the wallet balance; taker fees 0.055% (perpetuals) and
 *   0.1% (spot) are taken from it;
 * - a perpetual position is liquidated at its liquidation price (isolated-margin estimate, 0.5% maintenance
 *   margin) once the live price has crossed it, which is checked whenever the account is read or traded;
 * - a rejected order (not enough balance, or coins to sell) is kept in the history, as on an exchange.
 */
@Service
public class DemoTradingService {

    static final BigDecimal STARTING_BALANCE = new BigDecimal("10000");
    static final BigDecimal PERP_FEE = new BigDecimal("0.00055");
    static final BigDecimal SPOT_FEE = new BigDecimal("0.001");
    static final BigDecimal MAINTENANCE = new BigDecimal("0.005");
    static final int DEFAULT_LEVERAGE = 10;
    static final int MAX_LEVERAGE = 50;
    private static final int SCALE = 10;
    private static final int HISTORY = 30;

    private static final Pattern SYMBOL = Pattern.compile("[A-Z0-9]{2,30}");
    private static final Set<String> CATEGORIES = Set.of("linear", "spot");
    private static final Set<String> SIDES = Set.of("Buy", "Sell");

    private final DemoAccountRepository accounts;
    private final DemoPositionRepository positions;
    private final DemoOrderRepository orders;
    private final DemoQuotes quotes;
    private final Clock clock;

    @Autowired
    public DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes) {
        this(accounts, positions, orders, quotes, Clock.systemUTC());
    }

    DemoTradingService(DemoAccountRepository accounts, DemoPositionRepository positions, DemoOrderRepository orders, DemoQuotes quotes, Clock clock) {
        this.accounts = accounts;
        this.positions = positions;
        this.orders = orders;
        this.quotes = quotes;
        this.clock = clock;
    }

    /** A market order: qty in the base coin (e.g. BTC); leverage (1-50, default 10) for a new perpetual position. */
    public record OrderRequest(String category, String symbol, String side, String qty, Integer leverage) {
    }

    // ---- reading the account -------------------------------------------------------------------------------

    @Transactional
    public Map<String, Object> balance(User user) {
        DemoAccount a = account(user);
        List<DemoPosition> open = new ArrayList<>(positions.findByUserIdOrderByIdAsc(user.getId()));
        Map<Long, BigDecimal> marks = settle(a, open);

        BigDecimal upnl = BigDecimal.ZERO, spotValue = BigDecimal.ZERO;
        List<Map<String, Object>> coins = new ArrayList<>();
        Map<String, Object> usdt = new LinkedHashMap<>();
        coins.add(usdt);
        for (DemoPosition p : open) {
            BigDecimal mark = marks.getOrDefault(p.getId(), p.getAvgPrice());
            if (linear(p)) {
                upnl = upnl.add(pnl(p, mark, p.getSize()));
            } else {
                BigDecimal value = p.getSize().multiply(mark);
                spotValue = spotValue.add(value);
                Map<String, Object> c = new LinkedHashMap<>();
                c.put("coin", p.getBase());
                c.put("walletBalance", str(p.getSize()));
                c.put("equity", str(p.getSize()));
                c.put("usdValue", money(value));
                c.put("avgPrice", str(p.getAvgPrice()));
                coins.add(c);
            }
        }
        usdt.put("coin", "USDT");
        usdt.put("walletBalance", money(a.getBalance()));
        usdt.put("equity", money(a.getBalance().add(upnl)));
        usdt.put("usdValue", money(a.getBalance().add(upnl)));

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("demo", true);
        out.put("startingBalance", money(STARTING_BALANCE));
        out.put("totalEquity", money(a.getBalance().add(spotValue).add(upnl)));
        out.put("totalWalletBalance", money(a.getBalance().add(spotValue)));
        out.put("totalAvailableBalance", money(available(a, open, marks).max(BigDecimal.ZERO)));
        out.put("unrealisedPnl", money(upnl));
        out.put("coins", coins);
        return out;
    }

    /** Open perpetual positions, all or one symbol's. */
    @Transactional
    public List<Map<String, Object>> positions(User user, String symbol) {
        String only = symbol == null || symbol.isBlank() ? null : checkSymbol(symbol);
        DemoAccount a = account(user);
        List<DemoPosition> open = new ArrayList<>(positions.findByUserIdOrderByIdAsc(user.getId()));
        Map<Long, BigDecimal> marks = settle(a, open);
        List<Map<String, Object>> out = new ArrayList<>();
        for (DemoPosition p : open) {
            if (linear(p) && (only == null || only.equals(p.getSymbol()))) {
                out.add(describe(p, marks.getOrDefault(p.getId(), p.getAvgPrice())));
            }
        }
        return out;
    }

    /** The latest orders in a category, all or one symbol's, newest first. */
    @Transactional
    public List<Map<String, Object>> orders(User user, String category, String symbol) {
        String cat = checkCategory(category);
        String only = symbol == null || symbol.isBlank() ? null : checkSymbol(symbol);
        DemoAccount a = account(user);
        settle(a, new ArrayList<>(positions.findByUserIdOrderByIdAsc(user.getId()))); // a liquidation shows up in the history
        PageRequest page = PageRequest.of(0, HISTORY);
        List<DemoOrder> list = only == null
                ? orders.findByUserIdAndCategoryOrderByIdDesc(user.getId(), cat, page)
                : orders.findByUserIdAndCategoryAndSymbolOrderByIdDesc(user.getId(), cat, only, page);
        return list.stream().map(DemoTradingService::describe).toList();
    }

    // ---- trading -------------------------------------------------------------------------------------------

    @Transactional
    public Map<String, Object> placeOrder(User user, OrderRequest req) {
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
        int leverage = req.leverage() == null ? DEFAULT_LEVERAGE : req.leverage();
        if (leverage < 1 || leverage > MAX_LEVERAGE) {
            throw bad("Leverage must be 1x to " + MAX_LEVERAGE + "x");
        }
        DemoQuotes.Market market = quotes.market(category, symbol);
        qty = qty.stripTrailingZeros();
        if (qty.scale() > market.sizeDecimals()) {
            throw bad(symbol + " trades in steps of " + BigDecimal.ONE.movePointLeft(market.sizeDecimals()).toPlainString());
        }
        DemoQuotes.Quote quote = quotes.quote(category, symbol);

        DemoAccount a = account(user);
        List<DemoPosition> open = new ArrayList<>(positions.findByUserIdOrderByIdAsc(user.getId()));
        Map<Long, BigDecimal> marks = settle(a, open);
        BigDecimal available = available(a, open, marks);
        BigDecimal price = quote.fill(req.side());
        DemoPosition held = open.stream()
                .filter(p -> p.getCategory().equals(category) && p.getSymbol().equals(symbol))
                .findFirst().orElse(null);

        DemoOrder o = order(user.getId(), category, symbol, req.side(), "Market", qty);
        if ("linear".equals(category)) {
            perp(a, held, market, o, price, leverage, available);
        } else {
            spot(a, held, market, o, price, available);
        }
        accounts.save(a);
        return describe(orders.save(o));
    }

    /** Back to the starting balance, with no positions and an empty history. */
    @Transactional
    public Map<String, Object> reset(User user) {
        DemoAccount a = account(user);
        positions.deleteByUserId(user.getId());
        orders.deleteByUserId(user.getId());
        a.setBalance(STARTING_BALANCE);
        a.setResetAt(clock.instant());
        accounts.save(a);
        return balance(user);
    }

    private void perp(DemoAccount a, DemoPosition held, DemoQuotes.Market market, DemoOrder o, BigDecimal price, int leverage, BigDecimal available) {
        BigDecimal qty = o.getQty();
        BigDecimal value = qty.multiply(price);
        BigDecimal fee = scaled(value.multiply(PERP_FEE));
        boolean adding = held != null && held.getSide().equals(o.getSide());
        BigDecimal closing = held == null || adding ? BigDecimal.ZERO : qty.min(held.getSize());
        BigDecimal opening = qty.subtract(closing);
        int lev = adding ? held.getLeverage() : leverage;

        if (opening.signum() > 0) {
            BigDecimal need = divide(opening.multiply(price), lev).add(fee);
            BigDecimal freed = closing.signum() > 0 ? margin(held, closing) : BigDecimal.ZERO;
            if (need.compareTo(available.add(freed)) > 0) {
                reject(o, "Insufficient available balance");
                return;
            }
        }
        BigDecimal realised = closing.signum() > 0 ? pnl(held, price, closing) : BigDecimal.ZERO;
        a.setBalance(a.getBalance().add(realised).subtract(fee));

        if (held == null) {
            positions.save(position(a.getUser().getId(), market, o.getSide(), qty, price, lev));
        } else if (adding) {
            BigDecimal size = held.getSize().add(qty);
            held.setAvgPrice(scaled(held.getSize().multiply(held.getAvgPrice()).add(value).divide(size, SCALE, RoundingMode.HALF_UP)));
            held.setSize(size);
            positions.save(held);
        } else if (closing.compareTo(held.getSize()) < 0) {
            held.setSize(held.getSize().subtract(closing));
            positions.save(held);
        } else if (opening.signum() > 0) {
            held.setSide(o.getSide());
            held.setSize(opening);
            held.setAvgPrice(price);
            held.setLeverage(leverage);
            positions.save(held);
        } else {
            positions.delete(held);
        }
        fill(o, price, value, fee, realised);
    }

    private void spot(DemoAccount a, DemoPosition held, DemoQuotes.Market market, DemoOrder o, BigDecimal price, BigDecimal available) {
        BigDecimal qty = o.getQty();
        BigDecimal value = qty.multiply(price);
        BigDecimal fee = scaled(value.multiply(SPOT_FEE));
        if ("Buy".equals(o.getSide())) {
            if (value.add(fee).compareTo(available) > 0) {
                reject(o, "Insufficient balance");
                return;
            }
            a.setBalance(a.getBalance().subtract(value).subtract(fee));
            if (held == null) {
                positions.save(position(a.getUser().getId(), market, "Buy", qty, price, 1));
            } else {
                BigDecimal size = held.getSize().add(qty);
                held.setAvgPrice(scaled(held.getSize().multiply(held.getAvgPrice()).add(value).divide(size, SCALE, RoundingMode.HALF_UP)));
                held.setSize(size);
                positions.save(held);
            }
            fill(o, price, value, fee, BigDecimal.ZERO);
            return;
        }
        if (held == null || held.getSize().compareTo(qty) < 0) {
            reject(o, "Insufficient " + market.base());
            return;
        }
        BigDecimal realised = scaled(price.subtract(held.getAvgPrice()).multiply(qty));
        a.setBalance(a.getBalance().add(value).subtract(fee));
        held.setSize(held.getSize().subtract(qty));
        if (held.getSize().signum() == 0) {
            positions.delete(held);
        } else {
            positions.save(held);
        }
        fill(o, price, value, fee, realised);
    }

    // ---- the rules -----------------------------------------------------------------------------------------

    /**
     * Reads the live price of every open position and liquidates each perpetual one the price has crossed the
     * liquidation price of. Returns the prices read, by position id (a position whose price can't be read now
     * keeps its entry price for the totals).
     */
    private Map<Long, BigDecimal> settle(DemoAccount a, List<DemoPosition> open) {
        Map<Long, BigDecimal> marks = new HashMap<>();
        for (Iterator<DemoPosition> it = open.iterator(); it.hasNext(); ) {
            DemoPosition p = it.next();
            BigDecimal mark;
            try {
                mark = quotes.quote(p.getCategory(), p.getSymbol()).last();
            } catch (ResponseStatusException e) {
                continue;
            }
            marks.put(p.getId(), mark);
            if (!linear(p)) {
                continue;
            }
            BigDecimal liq = liqPrice(p);
            boolean crossed = long_(p) ? mark.compareTo(liq) <= 0 : mark.compareTo(liq) >= 0;
            if (crossed) {
                BigDecimal realised = pnl(p, liq, p.getSize());
                a.setBalance(a.getBalance().add(realised));
                DemoOrder o = order(p.getUserId(), p.getCategory(), p.getSymbol(), long_(p) ? "Sell" : "Buy", "Liquidation", p.getSize());
                fill(o, liq, p.getSize().multiply(liq), BigDecimal.ZERO, realised);
                orders.save(o);
                positions.delete(p);
                accounts.save(a);
                it.remove();
            }
        }
        return marks;
    }

    /** Wallet balance plus unrealised profit and loss, minus the margin held by open perpetual positions. */
    static BigDecimal available(DemoAccount a, List<DemoPosition> open, Map<Long, BigDecimal> marks) {
        BigDecimal v = a.getBalance();
        for (DemoPosition p : open) {
            if (linear(p)) {
                v = v.add(pnl(p, marks.getOrDefault(p.getId(), p.getAvgPrice()), p.getSize())).subtract(margin(p, p.getSize()));
            }
        }
        return v;
    }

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
        return "linear".equals(p.getCategory());
    }

    private static boolean long_(DemoPosition p) {
        return "Buy".equals(p.getSide());
    }

    // ---- helpers -------------------------------------------------------------------------------------------

    private DemoAccount account(User user) {
        return accounts.lockByUserId(user.getId()).orElseGet(() -> {
            DemoAccount a = new DemoAccount();
            a.setUser(user);
            a.setBalance(STARTING_BALANCE);
            a.setCreatedAt(clock.instant());
            return accounts.save(a);
        });
    }

    private DemoOrder order(Long userId, String category, String symbol, String side, String type, BigDecimal qty) {
        DemoOrder o = new DemoOrder();
        o.setUserId(userId);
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
        o.setCreatedAt(clock.instant());
        return o;
    }

    private static void fill(DemoOrder o, BigDecimal price, BigDecimal value, BigDecimal fee, BigDecimal realised) {
        o.setFilledQty(o.getQty());
        o.setAvgPrice(price);
        o.setValue(scaled(value));
        o.setFee(fee);
        o.setRealisedPnl(realised);
        o.setStatus("Filled");
    }

    private static void reject(DemoOrder o, String why) {
        o.setStatus("Rejected");
        o.setRejectReason(why);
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
        return m;
    }

    private static Map<String, Object> describe(DemoOrder o) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("orderId", o.getOrderId());
        m.put("symbol", o.getSymbol());
        m.put("side", o.getSide());
        m.put("orderType", o.getOrderType());
        m.put("qty", str(o.getQty()));
        m.put("cumExecQty", str(o.getFilledQty()));
        m.put("avgPrice", o.getAvgPrice() == null ? "0" : str(o.getAvgPrice()));
        m.put("cumExecValue", money(o.getValue()));
        m.put("cumExecFee", str(o.getFee()));
        m.put("realisedPnl", money(o.getRealisedPnl()));
        m.put("orderStatus", o.getStatus());
        m.put("rejectReason", o.getRejectReason() == null ? "" : o.getRejectReason());
        m.put("createdTime", String.valueOf(o.getCreatedAt().toEpochMilli()));
        return m;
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

    private static String money(BigDecimal v) {
        return v.setScale(4, RoundingMode.HALF_UP).toPlainString();
    }

    private static String checkCategory(String category) {
        if (!CATEGORIES.contains(category)) {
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
