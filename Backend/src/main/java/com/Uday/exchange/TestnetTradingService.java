package com.Uday.exchange;

import com.Uday.model.User;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;

/**
 * Trading on the exchange's testnet with the user's own API key: MetaTradeX signs and forwards their orders,
 * and reads back their balance, positions and orders. Test funds only; the key never leaves the server.
 */
@Service
public class TestnetTradingService {

    private static final Pattern KEY = Pattern.compile("[A-Za-z0-9]{8,64}");
    private static final Pattern SECRET = Pattern.compile("[A-Za-z0-9]{8,128}");
    private static final Pattern SYMBOL = Pattern.compile("[A-Z0-9]{2,30}");
    private static final Set<String> CATEGORIES = Set.of("linear", "spot");
    private static final Set<String> SIDES = Set.of("Buy", "Sell");

    private final BybitClient bybit;
    private final ExchangeKeyRepository keys;
    private final KeyCipher cipher;

    @Autowired
    public TestnetTradingService(@Value("${bybit.testnet.url}") String baseUrl, ExchangeKeyRepository keys, KeyCipher cipher) {
        this(new BybitClient(restTemplate(), baseUrl), keys, cipher);
    }

    TestnetTradingService(BybitClient bybit, ExchangeKeyRepository keys, KeyCipher cipher) {
        this.bybit = bybit;
        this.keys = keys;
        this.cipher = cipher;
    }

    private static RestTemplate restTemplate() {
        SimpleClientHttpRequestFactory f = new SimpleClientHttpRequestFactory();
        f.setConnectTimeout(5000);
        f.setReadTimeout(10000);
        return new RestTemplate(f);
    }

    /** What the connect form submits. toString hides the secret. */
    public record ConnectRequest(String apiKey, String apiSecret) {
        @Override
        public String toString() {
            return "ConnectRequest[apiKey=" + ExchangeKeys.mask(apiKey) + "]";
        }
    }

    /** A market order: qty in the base coin (e.g. BTC), side Buy or Sell. */
    public record OrderRequest(String category, String symbol, String side, String qty) {
    }

    // ---- the key -------------------------------------------------------------------------------------------

    public Map<String, Object> status(User user) {
        return keys.findByUserId(user.getId()).map(TestnetTradingService::describe).orElseGet(() -> Map.of("connected", false));
    }

    /** Checks the key with the testnet, then saves it (replacing any earlier one). */
    @Transactional
    public Map<String, Object> connect(User user, ConnectRequest req) {
        String apiKey = req == null || req.apiKey() == null ? "" : req.apiKey().trim();
        String secret = req == null || req.apiSecret() == null ? "" : req.apiSecret().trim();
        if (!KEY.matcher(apiKey).matches() || !SECRET.matcher(secret).matches()) {
            throw bad("That doesn't look like an API key and secret. Copy both from the testnet's API management page.");
        }
        JsonNode info = bybit.get("/v5/user/query-api", Map.of(), new BybitClient.Credentials(apiKey, secret));
        if (info.path("readOnly").asInt(0) == 1) {
            throw bad("This key is read-only. Create it with Read-Write access so it can place orders.");
        }
        JsonNode perms = info.path("permissions");
        List<String> groups = new ArrayList<>();
        boolean withdraw = false;
        for (Iterator<Map.Entry<String, JsonNode>> it = perms.fields(); it.hasNext(); ) {
            Map.Entry<String, JsonNode> e = it.next();
            List<String> values = new ArrayList<>();
            e.getValue().forEach(v -> values.add(v.asText()));
            withdraw |= values.stream().anyMatch(v -> v.toLowerCase(Locale.ROOT).contains("withdraw"));
            if (!values.isEmpty()) {
                groups.add(e.getKey() + ": " + String.join(", ", values));
            }
        }
        if (withdraw) {
            throw bad("This key can withdraw funds. Make one without the Withdraw permission: MetaTradeX only needs to trade.");
        }
        boolean trades = has(perms, "ContractTrade") || has(perms, "Spot") || has(perms, "Derivatives");
        if (!trades) {
            throw bad("This key can't trade. Give it the Contract (Orders, Positions) or Spot trade permission.");
        }

        ExchangeKey k = keys.findByUserId(user.getId()).orElseGet(ExchangeKey::new);
        k.setUser(user);
        k.setApiKey(apiKey);
        k.setSecretEncrypted(cipher.encrypt(secret, ExchangeKey.context(user.getId())));
        k.setPermissions(String.join("; ", groups));
        k.setConnectedAt(Instant.now());
        return describe(keys.save(k));
    }

    @Transactional
    public Map<String, Object> disconnect(User user) {
        keys.findByUserId(user.getId()).ifPresent(keys::delete);
        return Map.of("connected", false);
    }

    // ---- reading the account -------------------------------------------------------------------------------

    public Map<String, Object> balance(User user) {
        JsonNode acct = bybit.get("/v5/account/wallet-balance", Map.of("accountType", "UNIFIED"), creds(user)).path("list").path(0);
        List<Map<String, Object>> coins = new ArrayList<>();
        acct.path("coin").forEach(c -> {
            if (num(c, "walletBalance").signum() != 0 || num(c, "equity").signum() != 0) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("coin", c.path("coin").asText());
                m.put("walletBalance", c.path("walletBalance").asText());
                m.put("equity", c.path("equity").asText());
                m.put("usdValue", c.path("usdValue").asText());
                m.put("locked", c.path("locked").asText());
                coins.add(m);
            }
        });
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("totalEquity", acct.path("totalEquity").asText());
        out.put("totalWalletBalance", acct.path("totalWalletBalance").asText());
        out.put("totalAvailableBalance", acct.path("totalAvailableBalance").asText());
        out.put("coins", coins);
        return out;
    }

    public List<Map<String, Object>> positions(User user, String symbol) {
        Map<String, String> q = new LinkedHashMap<>();
        q.put("category", "linear");
        if (symbol != null && !symbol.isBlank()) {
            q.put("symbol", checkSymbol(symbol));
        } else {
            q.put("settleCoin", "USDT");
        }
        List<Map<String, Object>> out = new ArrayList<>();
        bybit.get("/v5/position/list", q, creds(user)).path("list").forEach(p -> {
            if (num(p, "size").signum() != 0) {
                out.add(pick(p, "symbol", "side", "size", "avgPrice", "markPrice", "unrealisedPnl", "leverage", "liqPrice", "positionValue"));
            }
        });
        return out;
    }

    public List<Map<String, Object>> orders(User user, String category, String symbol) {
        Map<String, String> q = new LinkedHashMap<>();
        q.put("category", checkCategory(category));
        if (symbol != null && !symbol.isBlank()) {
            q.put("symbol", checkSymbol(symbol));
        }
        q.put("limit", "20");
        List<Map<String, Object>> out = new ArrayList<>();
        bybit.get("/v5/order/history", q, creds(user)).path("list").forEach(o ->
                out.add(pick(o, "orderId", "symbol", "side", "orderType", "qty", "cumExecQty", "avgPrice", "cumExecValue", "orderStatus", "rejectReason", "createdTime")));
        return out;
    }

    // ---- trading -------------------------------------------------------------------------------------------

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
        BybitClient.Credentials c = creds(user);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("category", category);
        body.put("symbol", symbol);
        body.put("side", req.side());
        body.put("orderType", "Market");
        body.put("qty", qty.stripTrailingZeros().toPlainString());
        if ("spot".equals(category)) {
            body.put("marketUnit", "baseCoin"); // spot market buys default to a quote-coin amount
        }
        body.put("orderLinkId", "mtx-" + UUID.randomUUID().toString().replace("-", "").substring(0, 24));
        JsonNode r = bybit.post("/v5/order/create", body, c);
        return Map.of("orderId", r.path("orderId").asText(), "orderLinkId", r.path("orderLinkId").asText());
    }

    // ---- helpers -------------------------------------------------------------------------------------------

    private BybitClient.Credentials creds(User user) {
        ExchangeKey k = keys.findByUserId(user.getId())
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.CONFLICT, "Connect your Bybit testnet API key first"));
        try {
            return new BybitClient.Credentials(k.getApiKey(), cipher.decrypt(k.getSecretEncrypted(), ExchangeKey.context(user.getId())));
        } catch (IllegalStateException e) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "The saved key can no longer be read. Connect it again.");
        }
    }

    private static Map<String, Object> describe(ExchangeKey k) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("connected", true);
        m.put("apiKey", ExchangeKeys.mask(k.getApiKey()));
        m.put("permissions", k.getPermissions());
        m.put("connectedAt", k.getConnectedAt() == null ? null : k.getConnectedAt().toString());
        return m;
    }

    private static boolean has(JsonNode perms, String group) {
        return perms.path(group).isArray() && perms.path(group).size() > 0;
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

    private static BigDecimal num(JsonNode n, String field) {
        try {
            return new BigDecimal(n.path(field).asText("0").isEmpty() ? "0" : n.path(field).asText("0"));
        } catch (NumberFormatException e) {
            return BigDecimal.ZERO;
        }
    }

    private static Map<String, Object> pick(JsonNode n, String... fields) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (String f : fields) {
            m.put(f, n.path(f).asText(""));
        }
        return m;
    }

    private static ResponseStatusException bad(String why) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, why);
    }
}
