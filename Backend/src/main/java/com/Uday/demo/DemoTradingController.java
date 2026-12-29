package com.Uday.demo;

import com.Uday.model.User;
import com.Uday.service.UserService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Map;

/**
 * The signed-in user's demo trading account (play USDT, live prices, nothing sent to an exchange):
 *   GET  /api/exchange/demo/balance                  balances (created with 10,000 USDT on first use)
 *   GET  /api/exchange/demo/positions                open perpetual positions (?symbol=)
 *   GET  /api/exchange/demo/orders                   order history, latest change first (?category=linear|spot&symbol=)
 *   GET  /api/exchange/demo/open-orders              open (resting) limit orders, newest first (?category=&symbol=)
 *   GET  /api/exchange/demo/state                    one market's screen at once (?category=linear|spot&symbol=, symbol required):
 *                                                    { balance, positions, openOrders, orders } as the four reads above
 *                                                    answer them, from one processing of the account
 *   POST /api/exchange/demo/orders                   a market or limit order, answered with the order (Filled, New, Cancelled or Rejected)
 *   POST /api/exchange/demo/orders/{orderId}/cancel  cancels an open order
 *   POST /api/exchange/demo/orders/cancel-all        cancels every open order in { category, symbol? }
 *   POST /api/exchange/demo/positions/tpsl           sets a position's { symbol, takeProfit, stopLoss } ("" clears)
 *   POST /api/exchange/demo/reset                    back to the starting balance
 * The answers have the same shape as the testnet account's. Errors answer { "message": "..." }.
 */
@RestController
@RequestMapping("/api/exchange/demo")
public class DemoTradingController {

    private final DemoTradingService demo;
    private final UserService users;

    public DemoTradingController(DemoTradingService demo, UserService users) {
        this.demo = demo;
        this.users = users;
    }

    @GetMapping("/balance")
    public Map<String, Object> balance(@RequestHeader("Authorization") String jwt) throws Exception {
        return demo.balance(user(jwt));
    }

    @GetMapping("/positions")
    public List<Map<String, Object>> positions(@RequestHeader("Authorization") String jwt,
                                               @RequestParam(required = false) String symbol) throws Exception {
        return demo.positions(user(jwt), symbol);
    }

    @GetMapping("/orders")
    public List<Map<String, Object>> orders(@RequestHeader("Authorization") String jwt,
                                            @RequestParam(defaultValue = "linear") String category,
                                            @RequestParam(required = false) String symbol) throws Exception {
        return demo.orders(user(jwt), category, symbol);
    }

    @GetMapping("/open-orders")
    public List<Map<String, Object>> openOrders(@RequestHeader("Authorization") String jwt,
                                                @RequestParam(defaultValue = "linear") String category,
                                                @RequestParam(required = false) String symbol) throws Exception {
        return demo.openOrders(user(jwt), category, symbol);
    }

    @GetMapping("/state")
    public Map<String, Object> state(@RequestHeader("Authorization") String jwt,
                                     @RequestParam(defaultValue = "linear") String category,
                                     @RequestParam(required = false) String symbol) throws Exception {
        return demo.state(user(jwt), category, symbol);
    }

    @PostMapping("/orders")
    public Map<String, Object> placeOrder(@RequestHeader("Authorization") String jwt,
                                          @RequestBody DemoTradingService.OrderRequest req) throws Exception {
        return demo.placeOrder(user(jwt), req);
    }

    @PostMapping("/orders/{orderId}/cancel")
    public Map<String, Object> cancel(@RequestHeader("Authorization") String jwt, @PathVariable String orderId) throws Exception {
        return demo.cancel(user(jwt), orderId);
    }

    @PostMapping("/orders/cancel-all")
    public List<Map<String, Object>> cancelAll(@RequestHeader("Authorization") String jwt,
                                               @RequestBody DemoTradingService.CancelAllRequest req) throws Exception {
        return demo.cancelAll(user(jwt), req);
    }

    @PostMapping("/positions/tpsl")
    public Map<String, Object> setTpsl(@RequestHeader("Authorization") String jwt,
                                       @RequestBody DemoTradingService.TpslRequest req) throws Exception {
        return demo.setTpsl(user(jwt), req);
    }

    @PostMapping("/reset")
    public Map<String, Object> reset(@RequestHeader("Authorization") String jwt) throws Exception {
        return demo.reset(user(jwt));
    }

    /** 400 / 404 / 503 with { message } (404: no such order of the user's). */
    @ExceptionHandler(ResponseStatusException.class)
    public ResponseEntity<Map<String, String>> refused(ResponseStatusException e) {
        return ResponseEntity.status(e.getStatusCode()).body(Map.of("message", e.getReason() == null ? "Request failed" : e.getReason()));
    }

    /** A body that isn't the JSON expected (e.g. reduceOnly: "yes"). */
    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ResponseEntity<Map<String, String>> unreadable(HttpMessageNotReadableException e) {
        return ResponseEntity.status(HttpStatus.BAD_REQUEST).body(Map.of("message", "The request isn't valid JSON for this endpoint"));
    }

    private User user(String jwt) throws Exception {
        return users.findUserProfileByJwt(jwt);
    }
}
